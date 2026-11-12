// Column-chunk loading: reads row groups into `table.cols` incrementally
// (via `loadMore`), catches columns up that were skipped earlier (via
// `fillColumns`), and tracks how much of the dataset is left to read.

import { sourceReaderOf } from "../../application/ports/index.js";
import { batchRows, cellReader, codesSegment, int64AsDouble, physicalReader, rowsConcat, rowsOf, rowsReader, rowsSlice } from "../../domain/values/index.js";
import { progressCancelled } from "../../interface/panels/progress.js";
import { KERNELS, KernelDecline, pageKernelReady, pageKernelTakes, predicateDictionaryBits, predicateMatchRows } from "../kernels/index.js";
import { assemble, batchPlan, becomesText, intersectRanges, rangeCount, readColumnChunk, readColumnChunkBatch, readColumnSelectedBatch, readPage, readRowsRanges, readRowsRangesBatch } from "../parquet/index.js";
import { chunkFor, groupSource, pool, poolWorthIt, readGroupBytes, workerCan, workerColumn } from "../workers/index.js";
import { sniffUtf8 } from "./dataset.js";
import { readDelimitedRows } from "./delimited.js";

/**
 * Whether a chunk's data pages are all dictionary-encoded, as far as the footer says: then a text column keeps its
 * codes and a string per distinct value. A chunk that falls back to plain part way shows it in its page encoding
 * statistics; without them, a plain page met while decoding sends the chunk round again without codes.
 */
export function dictionaryChunk(meta) {
  const listed = !!(meta && meta.encodings && (meta.encodings.indexOf("RLE_DICTIONARY") >= 0 || meta.encodings.indexOf("PLAIN_DICTIONARY") >= 0));
  if (!listed || !meta.encodingStats || !meta.encodingStats.length) return listed;
  for (const st of meta.encodingStats) {
    if ((st.pageType === "DATA_PAGE" || st.pageType === "DATA_PAGE_V2") && st.count > 0 &&
        st.encoding !== "RLE_DICTIONARY" && st.encoding !== "PLAIN_DICTIONARY") return false;
  }
  return true;
}

/**
 * The distinct values of one column chunk, read from its dictionary page alone: the data pages are not read,
 * let alone decoded. Null when the chunk is not dictionary-encoded throughout (a fallback to plain part way, as far
 * as the footer says), has no dictionary page, is not a parquet file's, or is text not settled as such yet.
 */
export async function readColumnDictionary(_dataset, part, rg, col) {
  if (col.partKey !== undefined || part.kind === "delimited" || sourceReaderOf(part) || (col.spec.maybeUtf8 && !col.sniffed)) return null;
  const leaf = part.leafByPath.get(col.key), chunk = chunkFor(rg, col.key);
  if (!leaf || !chunk || chunk.filePath || chunk.encryptedMetadata || chunk.cryptoMetadata) return null;
  const m = chunk.meta;
  if (!dictionaryChunk(m) || !(m.dictionaryPageOffset > 0) || !(m.dataPageOffset > m.dictionaryPageOffset)) return null;
  /* without page statistics, a plain encoding listed beside the dictionary's may be a fallback: not the whole chunk */
  if ((!m.encodingStats || !m.encodingStats.length) && m.encodings.includes("PLAIN") && m.encodings.includes("RLE_DICTIONARY")) return null;
  const buf = await groupSource(part.src, null).read(m.dictionaryPageOffset, m.dataPageOffset);
  const out = { dict: null, convert: col.spec.convert, values: [], defs: [], reps: [] };
  await readPage(buf, 0, m, leaf, out);
  return out.dict;
}

/**
 * A decoded batch as the rows the page keeps (P7, decision 5): a typed array where every row is a present plain
 * number; for text with a dictionary, its codes (as narrow as the dictionary allows) and one JS string per distinct
 * value, read through the adapter, so a predicate can be decided once per dictionary entry and looked up by code;
 * otherwise the adapter over the batch, which makes a JS value only for the rows read.
 * @param {import("../../domain/values/index.js").ColumnBatch} batch
 * @param {object} spec the column's typeSpec
 * @returns {any}
 */
export function rowsFromBatch(batch, spec) {
  if (batch.kind === "codes") {
    const dict = cellReader(batch.dictionary, spec.convert, { text: !!spec.utf8 }), strings = new Array(batch.dictionary.length);
    for (let c = 0; c < strings.length; c++) strings[c] = dict(c);
    return rowsOf([codesSegment(batch, strings)]);
  }
  const b = spec.identity ? int64AsDouble(batch) : batch;
  return batchRows(b, spec.convert, { identity: !!spec.identity, text: !!spec.utf8 });
}

/**
 * A selection of a row group's rows (selection pushdown): bit r of `bits` is set for each row r read, `count` of
 * them. Where a read takes `sel`, it is either this or a list of row ranges.
 * @typedef {{bits: Uint8Array, count: number}} RowSelection
 */

/** Whether `sel` is a RowSelection rather than row ranges. */
export const isSelection = (sel) => !!sel && !Array.isArray(sel) && sel.bits instanceof Uint8Array;

/** The selected rows of rows read whole, in order. */
function pickRows(rows, sel) {
  const read = rowsReader(rows), bits = sel.bits, out = new Array(sel.count);
  let k = 0;
  for (let i = 0; i < bits.length && k < sel.count; i++) {
    let b = bits[i];
    while (b) {
      const z = 31 - Math.clz32(b & -b);
      const v = read((i << 3) + z);
      out[k++] = v === undefined ? null : v;
      b &= b - 1;
    }
  }
  return out;
}

/** A batch's first non-null physical values, as many as looksUtf8 reads (it stops at 64 that are not empty). */
function physicalSample(batch) {
  const read = physicalReader(batch), valid = batch.validity, out = [];
  const slots = batch.lists ? batch.values.length >> 4 : batch.length;
  let full = 0;
  for (let j = 0; j < slots && full < 64; j++) {
    if (valid && !((valid[j >> 3] >> (j & 7)) & 1)) continue;
    const v = read(j);
    out.push(v);
    if (v.length) full++;
  }
  return out;
}

/**
 * Reads one column chunk through the page kernels into batch-backed rows, or answers null where the JS decoder should
 * read it: no kernels in this realm, a column shape they do not take, or a chunk the kernel declined (damaged, or an
 * encoding it does not decode), which the JS decoder then reads.
 */
async function readColumnRowsBatch(dataset, col, chunk, leaf, sel, numRows, firstGroup, src) {
  const counts = KERNELS.counts;
  if (!pageKernelTakes()) { counts.batchJs++; return null; }
  const sniff = col.spec.maybeUtf8 && !col.sniffed;
  let plan = batchPlan(leaf, { codes: !sniff && col.spec.kind === "string" && dictionaryChunk(chunk.meta) });
  if (!plan) { counts.batchJs++; return null; }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (isSelection(sel)) {
        const batch = await readColumnSelectedBatch(src, chunk, leaf, plan, sel.bits, numRows);
        if (batch.length !== sel.count) throw new KernelDecline("the selection read " + batch.length + " rows of " + sel.count);
        counts.batchKernel++;
        return rowsFromBatch(batch, col.spec);
      }
      if (sel) {
        const parts = await readRowsRangesBatch(src, chunk, leaf, sel, numRows, plan);
        const seen = new Map();
        let rows = [];
        for (const p of parts) {
          if (!seen.has(p.batch)) seen.set(p.batch, rowsFromBatch(p.batch, col.spec));
          rows = rowsConcat(rows, rowsSlice(seen.get(p.batch), p.from, p.to));
        }
        counts.batchKernel++;
        return rows;
      }
      const batch = await readColumnChunkBatch(src, chunk, leaf, plan);
      if (sniff) {
        col.sniffed = true;
        if (await sniffUtf8(dataset, col, physicalSample(batch), firstGroup)) becomesText(col);
      } else col.sniffed = true;
      counts.batchKernel++;
      return rowsFromBatch(batch, col.spec);
    } catch (e) {
      if (e instanceof KernelDecline && e.restart && attempt === 0) { plan = batchPlan(leaf, { codes: false }); continue; }
      counts.batchFallback++;
      return null;
    }
  }
  return null;
}

export async function readColumnRows(dataset, part, rg, col, sel, took, firstGroup, ctx) {
  if (col.partKey !== undefined) {
    const v = part.partValues ? part.partValues[col.partKey] : null;
    const rows = new Array(took);
    rows.fill(v === undefined ? null : v);
    return rows;
  }
  if (part.kind === "delimited") {
    if (isSelection(sel)) return pickRows(await readDelimitedRows(part, rg, col, null, rg.numRows, ctx), sel);
    return readDelimitedRows(part, rg, col, sel, took, ctx);
  }
  /* a source the engine does not decode itself (a database table) reads its own rows, through the port; a selection
     of them is taken from the whole row group it reads */
  const reader = sourceReaderOf(part);
  if (reader) {
    if (isSelection(sel)) return pickRows(await reader.readColumnRows(dataset, part, rg, col, null, rg.numRows, ctx), sel);
    return reader.readColumnRows(dataset, part, rg, col, sel, took, ctx);
  }
  const leaf = part.leafByPath.get(col.key);
  const chunk = chunkFor(rg, col.key);
  if (!leaf || !chunk) {                          /* this file does not have it */
    /* an Iceberg file that predates a column reads it as its identity-partition value or its default, if any */
    const c = part.constants ? part.constants.get(col.key) : undefined;
    const rows = new Array(took);
    rows.fill(c === undefined || c === null ? null : col.spec.convert(c));
    return rows;
  }
  if (chunk.filePath) {
    throw new Error("Column " + col.name + " lives in a separate file (" + chunk.filePath +
      "), which parquet allows but nothing writes.");
  }
  if (chunk.encryptedMetadata || chunk.cryptoMetadata) throw new Error("Column " + col.name + " is encrypted.");
  const group = ctx ? ctx.group : null;
  if (ctx && ctx.workers && workerCan(part, col, sel, chunk)) {
    try { return await workerColumn(part, chunk, leaf, col, sel, rg.numRows, group); }
    catch (e) {
      if (!pool.off) {
        throw new Error('Could not read column "' + col.name + '" in ' + part.path + ": " + e.message);
      }
      /* the pool gave up; this thread does it instead */
    }
  }
  const src = groupSource(part.src, group);
  try {
    if (sel && !col.sniffed) {
      /* page by page, so the text-or-bytes question has to be settled before
         the first of them rather than from the values at hand */
      col.sniffed = true;
      if (col.spec.maybeUtf8 && await sniffUtf8(dataset, col, [], false)) becomesText(col);
    }
    const fast = await readColumnRowsBatch(dataset, col, chunk, leaf, sel, rg.numRows, firstGroup, src);
    if (fast) return fast;
    if (isSelection(sel)) {
      const raw = await readColumnChunk(src, chunk, leaf, col.spec.convert);
      return pickRows(assemble(leaf, raw.values, raw.defs, raw.reps, null), sel);
    }
    if (sel) return await readRowsRanges(src, chunk, leaf, sel, rg.numRows, col.spec.convert);
    if (col.spec.maybeUtf8 && !col.sniffed) {
      /* the values are what decides whether this column is text, so they have
         to arrive physical and be converted after the answer is in */
      const raw = await readColumnChunk(src, chunk, leaf);
      col.sniffed = true;
      if (await sniffUtf8(dataset, col, raw.values, firstGroup)) becomesText(col);
      return assemble(leaf, raw.values, raw.defs, raw.reps, col.spec.convert);
    }
    col.sniffed = true;
    const raw = await readColumnChunk(src, chunk, leaf, col.spec.convert);
    return assemble(leaf, raw.values, raw.defs, raw.reps, null);
  } catch (e) {
    throw new Error('Could not read column "' + col.name + '" in ' + part.path +
      " (" + chunk.meta.codec + ", " + chunk.meta.encodings.join("/") + "): " + e.message);
  }
}

/**
 * Reads row groups, part by part, until `maxRows` more rows have been added.
 *
 * Only the columns in `table.need` are decoded — what the grid is showing and
 * what the query names. Every group read is written down in `table.reads`, so
 * a column nobody wanted yet can be filled in later over exactly the same
 * groups and rows. With no `need` set, everything is decoded, which is what
 * the tests want.
 *
 * With `ahead`, that many groups past the one being added are read side by side with it (the workers decode them
 * together), and each is added in its turn, so the table is what one group at a time would make. It is for reads of
 * a few rows per group (a ranking's winners), where a group costs a round trip more than its decoding.
 * @param {object} dataset
 * @param {object} table
 * @param {number} maxRows
 * @param {((pi: number, gi: number, ci: number, n: number) => void) | null} [onProgress]
 * @param {number} [ahead]
 * @returns {Promise<number>} rows added
 */
export async function loadMore(dataset, table, maxRows, onProgress, ahead = 0) {
  let added = 0, asked = 0;
  /* the groups being read, in the order they are added */
  const reading = [];
  const addNext = async () => {
    const r = reading.shift();
    let decoded;
    try { decoded = await r.decoded; } catch (e) {
      /* as if the reads after this one had not been started: the table stops where this group was */
      reading.length = 0;
      table.reads.length = r.read + 1;
      Object.assign(table, r.at);
      throw e;
    }
    for (let k = 0; k < r.wanted.length; k++) {
      const col = table.cols[r.wanted[k]];
      appendRows(col, decoded[k]);
      col.filled = r.read + 1;
      if (onProgress) onProgress(r.at.nextPart, r.at.nextGroup, r.wanted[k], table.cols.length);
    }
    added += r.took;
    table.rowsLoaded += r.took;
    if (r.at.nextRow === 0) table.groupsLoaded++;
  };
  while (table.nextPart < dataset.parts.length && asked < maxRows) {
    if (progressCancelled()) break;         /* the popup's Cancel: stop at a row group boundary */
    const part = dataset.parts[table.nextPart];
    const meta = part.meta;
    if (table.nextGroup >= meta.rowGroups.length) { table.nextPart++; table.nextGroup = 0; continue; }
    /* null means the whole group; a list of ranges means only those rows */
    let sel = groupSelection(dataset, table, table.nextPart, table.nextGroup);
    if (sel === undefined) {
      table.nextGroup++;                   /* the plan proved it cannot match, or deletes left nothing of it */
      continue;
    }
    const rg = meta.rowGroups[table.nextGroup];
    const from = table.nextRow || 0;              /* how far into this group an earlier, partial read got */
    let took = sel ? rangeCount(sel) : rg.numRows - from;
    /* a browsing table decodes only as many rows as were asked for, even from the middle of a huge group, and
       picks up there next time: a million-row group is not decoded whole to show a screenful of it */
    if (!sel && table.slice && !table.plan && took > maxRows - asked) took = maxRows - asked;
    const finishes = !!sel || from + took >= rg.numRows;
    if (!sel && (from > 0 || took < rg.numRows)) sel = [[from, from + took]];
    const firstGroup = table.nextPart === 0 && table.nextGroup === 0 && from === 0;
    table.reads.push({ pi: table.nextPart, gi: table.nextGroup, sel, rows: took, firstGroup });
    /* every column of the group is asked for at once: with a pool they
       decode side by side, and without one they queue up */
    const wanted = [];
    for (let ci = 0; ci < table.cols.length; ci++) {
      const col = table.cols[ci];
      if (table.need && !table.need.has(ci) && col.partKey === undefined) continue;
      wanted.push(ci);
    }
    const keys = new Set();
    for (const ci of wanted) if (table.cols[ci].partKey === undefined) keys.add(table.cols[ci].key);
    const decoded = (async () => {
      const ctx = {
        group: part.kind === "delimited" || part.reader || sel || keys.size < 2 ? null : await readGroupBytes(part.src, rg, keys),
        workers: part.kind === "delimited" || part.reader ? false : poolWorthIt(part, rg, table.cols, wanted, sel),
        keys,                                  /* a delimited block is split once, for these columns and no others */
        breathe: table.breathe || null,        /* background work (the cards) lets the page in between two columns */
      };
      return Promise.all(wanted.map((ci) => readColumnRows(dataset, part, rg, table.cols[ci], sel, took, firstGroup, ctx)));
    })();
    decoded.catch(() => {});                 /* a failure is met where the group is added, not as an unhandled one */
    reading.push({ read: table.reads.length - 1, at: { nextPart: table.nextPart, nextGroup: table.nextGroup, nextRow: from }, wanted, took, decoded });
    asked += took;
    if (finishes) { table.nextRow = 0; table.nextGroup++; } else table.nextRow = from + took;
    if (reading.length > ahead) await addNext();
  }
  while (reading.length) await addNext();
  table.truncated = groupsLeft(dataset, table) > 0;
  return added;
}

/**
 * The rows of row group `gi` of part `pi` a read takes: undefined for none (the scan plan ruled the group out, or
 * deletes left no row of it), null for all of them, else row ranges within the group, or a RowSelection where the plan
 * names single rows (a ranking's winners). A part with deletes (an
 * Iceberg data file, src/page/infrastructure/iceberg) gives its live rows per group, and the plan's ranges are narrowed
 * to them, so every reader -- browsing, a scan, top-N, a join -- sees a deleted row as absent and counts alike.
 */
export function groupSelection(dataset, table, pi, gi) {
  const key = pi + ":" + gi;
  if (table.plan && !table.plan.has(key)) return undefined;
  let sel = table.plan ? table.plan.get(key) : null;
  const part = dataset.parts[pi];
  const live = part && part.survivors ? part.survivors(gi) : null;
  if (live && isSelection(sel)) {
    /* a selection keeps only its rows that are live */
    const bits = sel.bits.slice();
    let count = 0;
    for (let r = 0; r < bits.length * 8; r++) {
      if (!((bits[r >> 3] >> (r & 7)) & 1)) continue;
      if (live.some((x) => x[0] <= r && r < x[1])) count++; else bits[r >> 3] &= ~(1 << (r & 7));
    }
    return count ? { bits, count } : undefined;
  }
  if (live) {
    sel = sel ? intersectRanges(sel, live) : live;
    if (!sel.length) return undefined;
  }
  return sel;
}

/**
 * Rows arrive as a plain array, as a typed array of plain numbers (a numeric column with no nulls, from a batch or a
 * worker), or as the adapter over column batches. All three index and measure the same; joining two pieces keeps
 * typed arrays typed and batches as batches (domain/values rowsConcat), so nothing is turned into JS values on the way.
 */
export function appendRows(col, rows) {
  col.rows = rowsConcat(col.rows, rows);
}

/**
 * Selection pushdown (the key-first memo, phase P item 1): columns `cis` of one row group, only the rows `sel` selects,
 * in order. Pages with no selected row are not decompressed, and dictionary indices are unpacked only for the groups of
 * eight that hold a selected row; the rows are the ones a whole read would give at those positions.
 * @param {object} dataset
 * @param {number} pi the part (file)
 * @param {number} gi the row group
 * @param {object[]} cols the table's columns
 * @param {number[]} cis which of them to read
 * @param {RowSelection} sel
 * @returns {Promise<any[]>} rows per column of `cis`
 */
export async function readSelected(dataset, pi, gi, cols, cis, sel) {
  const part = dataset.parts[pi], rg = part.meta.rowGroups[gi];
  const firstGroup = pi === 0 && gi === 0;
  /* with a pool, the columns are decoded side by side in the workers, each sent the selection */
  const ctx = { group: null, workers: poolWorthIt(part, rg, cols, cis, sel) };
  return Promise.all(cis.map((ci) => readColumnRows(dataset, part, rg, cols[ci], sel, sel.count, firstGroup, ctx)));
}

/**
 * Phase K of key-first execution for a WHERE that is one dictionary text column's predicate: the column's
 * pages are read straight into the rows the predicate holds for. The predicate is decided once per dictionary entry,
 * and each page's indices are looked up as they are read (a run of one index is one lookup and a fill; bit-packed
 * indices of 8 bits or fewer sixteen at a time by swizzle), so no codes and no rows are made. Null where this does
 * not apply (no kernels, not dictionary text, a page that fell back to plain): the column is then read as rows.
 * @param {object} dataset
 * @param {number} pi
 * @param {number} gi
 * @param {object} col the column
 * @param {import("../../domain/predicates/index.js").PredProgram} program its predicate (a "col" root)
 * @returns {Promise<RowSelection | null>}
 */
export async function readGroupMatch(dataset, pi, gi, col, program) {
  const part = dataset.parts[pi], rg = part.meta.rowGroups[gi];
  if (part.kind === "delimited" || col.partKey !== undefined || !pageKernelReady() || program.root.kind !== "col") return null;
  if (col.spec.kind !== "string" || !col.spec.utf8 || col.spec.nested) return null;
  const leaf = part.leafByPath.get(col.key), chunk = chunkFor(rg, col.key);
  if (!leaf || !chunk || chunk.filePath || chunk.encryptedMetadata || chunk.cryptoMetadata || !dictionaryChunk(chunk.meta)) return null;
  const plan = batchPlan(leaf, { codes: true });
  if (!plan || plan.output !== "codes") return null;
  try {
    const verdicts = await readColumnChunkBatch(groupSource(part.src, null), chunk, leaf, { ...plan, output: "match" }, 0,
      { match: (dict) => predicateDictionaryBits(program, dict) });
    if (verdicts.length !== rg.numRows) return null;
    KERNELS.counts.batchKernel++;
    return predicateMatchRows(program, verdicts);
  } catch (e) {
    if (e instanceof KernelDecline) return null;
    throw e;
  }
}

/** Which columns are behind, of those asked for. */
export function unfilled(table, indexes) {
  const out = [];
  if (!table || !table.reads) return out;
  for (const ci of indexes) {
    const col = table.cols[ci];
    if (col && col.filled < table.reads.length && out.indexOf(ci) < 0) out.push(ci);
  }
  return out;
}
/** Decodes columns over the groups already read, so they catch up. */
export async function fillColumns(dataset, table, indexes, onProgress) {
  const behind = unfilled(table, indexes);
  for (let k = 0; k < behind.length; k++) {
    const col = table.cols[behind[k]];
    for (let r = col.filled; r < table.reads.length; r++) {
      const read = table.reads[r];
      const part = dataset.parts[read.pi];
      const rg = part.meta.rowGroups[read.gi];
      appendRows(col, await readColumnRows(dataset, part, rg, col, read.sel, read.rows, read.firstGroup,
        { group: null, workers: poolWorthIt(part, rg, table.cols, [behind[k]], read.sel) }));
      col.filled = r + 1;
    }
    if (onProgress) await onProgress(k + 1, behind.length, col.name);
  }
  return behind.length;
}

/** How many row groups this table has still to read, the plan included. */
export function groupsLeft(dataset, table) {
  let n = 0;
  for (let pi = table.nextPart; pi < dataset.parts.length; pi++) {
    const groups = dataset.parts[pi].meta.rowGroups.length;
    for (let gi = pi === table.nextPart ? table.nextGroup : 0; gi < groups; gi++) {
      if (groupSelection(dataset, table, pi, gi) !== undefined) n++;
    }
  }
  return n;
}
/** …and how many rows the next `limit` worth of them would add. */
export function rowsAhead(dataset, table, limit) {
  let rows = 0;
  for (let pi = table.nextPart; pi < dataset.parts.length && rows < limit; pi++) {
    const groups = dataset.parts[pi].meta.rowGroups;
    for (let gi = pi === table.nextPart ? table.nextGroup : 0; gi < groups.length && rows < limit; gi++) {
      const sel = groupSelection(dataset, table, pi, gi);
      if (!table.plan && !sel) {
        const rest = groups[gi].numRows - (pi === table.nextPart && gi === table.nextGroup ? table.nextRow || 0 : 0);
        rows += table.slice ? Math.min(rest, limit - rows) : rest;
        continue;
      }
      if (sel !== undefined) rows += sel ? rangeCount(sel) : groups[gi].numRows;
    }
  }
  return rows;
}

export const $ = (id) => document.getElementById(id);
