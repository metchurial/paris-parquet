// Predicate pushdown: turns a query's WHERE clause into a plan of which row
// groups (and, within a group, which page ranges) could hold a matching row,
// using footer statistics, page indexes, and bloom filters (with its own
// xxh64) before `runWhole` rebuilds the table from only what survived.

import { budgetActions, busy, FIRST_ROWS, grow, isBusy, raiseActions, renderLoadBar, showError, showMemNote, updateButtons, working } from "../../../bootstrap/main.js";
import { packBuckets } from "../../../domain/join/index.js";
import { rowsConcat, rowsReader } from "../../../domain/values/index.js";
import { AGG_BUCKETS, AGG_DOMAIN, AGG_OP, AGG_SLICE, AggDecline, AggFull, AggInstance, aggBucketOf, KernelSketch } from "../../../infrastructure/kernels/aggregate.js";
import { KERNELS } from "../../../infrastructure/kernels/loader.js";
import { Cursor } from "../../../infrastructure/parquet/bytes.js";
import { intersectRanges, mergeRanges, rangeCount, readColumnIndex, readOffsetIndex, unionRanges } from "../../../infrastructure/parquet/encoding.js";
import { thriftStruct } from "../../../infrastructure/parquet/thrift.js";
import { $, groupSelection, loadMore, unfilled } from "../../../infrastructure/sources/columns.js";
import { newTable } from "../../../infrastructure/sources/dataset.js";
import { chunkFor } from "../../../infrastructure/workers/workers.js";
import { holdForAdopt } from "../../../interface/builder/query-builder.js";
import { baseView, bytesHuman, esc, neededColumns, newDisplay, num, setView, state } from "../../../interface/grid/view.js";
import { rawStat, renderMeta } from "../../../interface/panels/metadata.js";
import { progressStep } from "../../../interface/panels/progress.js";
import { openOrderRanker, traceFor } from "../../ports/index.js";
import { affordableGroups, budgetBytes, budgetRefused, bytesText, cellCost, groupsAhead, groupsBytes, heldBytes, Refusal } from "../budget/index.js";
import { aggKept, aggKernelPlan, aggSignature, buildComparator, builderRules, compileFilter, endValueSlice, feedAggBatchAsync, feedTopK, finishAggStream, foldWeighted, hasSetMetrics, isQuantile, matchIndex, metricName, metricSpec, newAcc, newAggStream, newAggStreamKernel, newOrderSelect, newTopK, orderSelectEnd, orderSelectFeed, orderSelectPass, parseOperand, querySql, radixAdvanceStream, radixColumns, radixFeedBatch, radixOpenStream, radixPendingBytes, radixPlanStream, ruledValue, runQuery, sortKey, streamable, textOf, topKBytes, topKColumns, topKPlan, topKReverse, topKRow, topKSkips } from "../builder/index.js";

/* the plan, a sorted scroll's jumps and the refusals: a line per plan or jump, never per row group planned */
const scanTrace = traceFor("engine");

export const PAGE_NARROW_MIN = 4096;
/* and narrowing that leaves most of the group behind is not narrowing */
export const PAGE_NARROW_KEEP = 0.8;

/** Mirrors orGroups: AND binds tighter, so clauses are OR-ed groups of ANDs. */
export function clauseGroups(filters, cols) {
  const groups = [];
  let current = null;
  for (const f of filters) {
    if (!compileFilter(f, cols)) continue;      /* the engine ignores it too */
    if (!current || f.linker === "OR") { current = []; groups.push(current); }
    current.push(f);
  }
  return groups;
}
/** Can the whole WHERE be true for some row, given a verdict per clause? */
export function anyGroupMatches(groups, decide) {
  for (const grp of groups) {
    let ok = true;
    for (let i = 0; i < grp.length; i++) if (!decide(grp[i])) { ok = false; break; }
    if (ok) return true;
  }
  return !groups.length;
}

export const isAscii = (s) => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return false;
  return true;
};

/**
 * The range a column chunk claims, in the space the engine compares in.
 * lo/hi come back null whenever the claim cannot be trusted:
 *  - no statistics at all, or a type whose value we cannot rebuild;
 *  - a repeated column, whose statistics describe leaf values while the
 *    engine compares assembled arrays;
 *  - a byte array with only the deprecated min/max, which some writers
 *    wrote in signed byte order;
 *  - text outside ASCII, where parquet's unsigned byte order and
 *    JavaScript's UTF-16 order can disagree.
 * Truncated statistics stay usable: the spec has them bound the real
 * value rather than replace it.
 */
export function chunkBounds(chunk, leaf, spec) {
  const m = chunk.meta;
  const st = m ? m.statistics : null;
  if (!st) return null;
  const out = { lo: null, hi: null, nulls: st.nullCount == null ? null : st.nullCount,
    values: m.numValues == null ? null : m.numValues };
  if (spec.nested) return out;
  /* a delimited column's statistics, and a database page's (from its own rows), are native values already --
     nothing to decode, just the same sortKey/textOf ordering the engine compares in. */
  if (leaf.delimitedSpec || leaf.nativeSpec) { fillNativeBounds(out, st.min, st.max, spec); return out; }
  const deprecated = st.minValue == null && st.maxValue == null;
  const bytesTyped = leaf.type === "BYTE_ARRAY" || leaf.type === "FIXED_LEN_BYTE_ARRAY";
  if (deprecated && bytesTyped) return out;
  fillBounds(out, st.minValue != null ? st.minValue : st.min,
    st.maxValue != null ? st.maxValue : st.max, leaf, spec);
  return out;
}
/** fillBounds' post-convert half, for a source whose statistics are already native values (delimited), not a parquet-encoded blob to decode. */
export function fillNativeBounds(out, lo, hi, spec) {
  if (lo == null || hi == null) return out;
  const key = sortKey(spec);
  if (key) {
    lo = key(lo); hi = key(hi);
    if (lo !== lo || hi !== hi || lo > hi) return out;
  } else {
    lo = String(textOf(lo, spec)); hi = String(textOf(hi, spec));
    if (!isAscii(lo) || !isAscii(hi) || lo > hi) return out;
  }
  out.lo = lo;
  out.hi = hi;
  return out;
}
/** Turns a pair of statistics blobs into the range the engine compares in. */
export function fillBounds(out, loB, hiB, leaf, spec) {
  if (!loB || !loB.length || !hiB || !hiB.length) return out;
  let lo, hi;
  try {
    lo = spec.convert(rawStat(loB, leaf));
    hi = spec.convert(rawStat(hiB, leaf));
  } catch (_e) { return out; }
  const key = sortKey(spec);
  if (key) {
    lo = key(lo);
    hi = key(hi);
    if (lo !== lo || hi !== hi || lo > hi) return out;      /* NaN, or nonsense */
  } else {
    lo = lo == null ? null : String(textOf(lo, spec));
    hi = hi == null ? null : String(textOf(hi, spec));
    if (lo == null || hi == null || !isAscii(lo) || !isAscii(hi) || lo > hi) return out;
  }
  out.lo = lo;
  out.hi = hi;
  return out;
}

/**
 * The rows of one row group a clause could be true in, from the page index:
 * every page whose own min/max and null count allow a match. null means the
 * index cannot answer, and the whole group stands.
 */
export async function clauseRanges(part, rg, f, col, numRows) {
  if (!col || col.partKey !== undefined || col.spec.nested) return null;
  const leaf = part.leafByPath ? part.leafByPath.get(col.key) : null;
  if (!leaf || leaf.maxRep > 0) return null;
  let chunk = null;
  for (const c of rg.columns) if (c.meta && c.meta.path.join("\u0001") === col.key) { chunk = c; break; }
  if (!chunk || chunk.filePath) return null;
  const ci = await readColumnIndex(part.src, chunk);
  const locs = await readOffsetIndex(part.src, chunk);
  if (!ci || !locs || locs.length !== ci.nullPages.length) return null;
  const out = [];
  for (let p = 0; p < locs.length; p++) {
    const from = locs[p].row;
    const to = p + 1 < locs.length ? locs[p + 1].row : numRows;
    if (to <= from) return null;                       /* an index we misread */
    const b = { lo: null, hi: null, nulls: ci.nullCounts ? ci.nullCounts[p] : null, values: to - from };
    if (ci.nullPages[p]) b.nulls = to - from;
    else fillBounds(b, ci.mins[p], ci.maxes[p], leaf, col.spec);
    if (clauseCanMatch(f, col.spec, b)) out.push([from, to]);
  }
  return mergeRanges(out);
}

/** False only when no row in a chunk with these bounds could satisfy f. */
export function clauseCanMatch(f, spec, b) {
  const p = f.pred;
  const allNull = b.nulls != null && b.values != null && b.nulls >= b.values;
  if (p === "null") return b.nulls !== 0;
  if (p === "notnull") return !allNull;
  if (p === "like") return true;              /* a substring test has no order */
  if (f.value === "" || f.value == null) return true;
  if (allNull) return false;                  /* every comparison is false on null */
  if (b.lo === null || b.hi === null) return true;
  let a, z;
  const key = sortKey(spec);
  if (key) {
    a = parseOperand(f.value, spec);
    if (!isFinite(a)) return true;
    z = f.valueTo == null || f.valueTo === "" ? a : parseOperand(f.valueTo, spec);
    if (!isFinite(z)) z = a;
  } else {
    a = String(f.value);
    z = f.valueTo == null || f.valueTo === "" ? a : String(f.valueTo);
    if (!isAscii(a) || !isAscii(z)) return true;
  }
  switch (p) {
    case "eq": return !(a < b.lo || a > b.hi);
    case "ne": return !(b.lo === b.hi && b.lo === a && b.nulls === 0);
    case "lt": return b.lo < a;
    case "le": return b.lo <= a;
    case "gt": return b.hi > a;
    case "ge": return b.hi >= a;
    case "between": return !(b.hi < a || b.lo > z);
    default: return true;
  }
}

/** The engine's own test, run against a partition column's single value. */
export function partitionCanMatch(f, col, value) {
  const probe = [];
  probe[f.ci] = { rows: [value], spec: col.spec };
  const test = compileFilter(f, probe);
  return !test || test(0);
}

/* xxh64, which is the only hash parquet's bloom filters use. BigInt keeps
   the 64-bit arithmetic honest; one small value is hashed per clause per
   row group, so its cost never shows. */
export const XXP1 = 11400714785074694791n, XXP2 = 14029467366897019727n,
      XXP3 = 1609587929392839161n, XXP4 = 9650029242287828579n,
      XXP5 = 2870177450012600261n;
export const U64 = (1n << 64n) - 1n;
export const xrot = (x, r) => ((x << r) | (x >> (64n - r))) & U64;
export const xround = (acc, input) => (xrot((acc + input * XXP2) & U64, 31n) * XXP1) & U64;
export function xxh64(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.length;
  let h, p = 0;
  if (len >= 32) {
    let v1 = (XXP1 + XXP2) & U64, v2 = XXP2, v3 = 0n, v4 = (-XXP1) & U64;
    for (; p <= len - 32; p += 32) {
      v1 = xround(v1, dv.getBigUint64(p, true));
      v2 = xround(v2, dv.getBigUint64(p + 8, true));
      v3 = xround(v3, dv.getBigUint64(p + 16, true));
      v4 = xround(v4, dv.getBigUint64(p + 24, true));
    }
    h = (xrot(v1, 1n) + xrot(v2, 7n) + xrot(v3, 12n) + xrot(v4, 18n)) & U64;
    for (const v of [v1, v2, v3, v4]) {
      h = ((h ^ xround(0n, v)) * XXP1 + XXP4) & U64;
    }
  } else {
    h = XXP5;
  }
  h = (h + BigInt(len)) & U64;
  for (; p <= len - 8; p += 8) {
    h = ((xrot(h ^ xround(0n, dv.getBigUint64(p, true)), 27n) * XXP1) + XXP4) & U64;
  }
  if (p <= len - 4) {
    h = ((xrot((h ^ ((BigInt(dv.getUint32(p, true)) * XXP1) & U64)), 23n) * XXP2) + XXP3) & U64;
    p += 4;
  }
  for (; p < len; p++) {
    h = (xrot(h ^ ((BigInt(bytes[p]) * XXP5) & U64), 11n) * XXP1) & U64;
  }
  h = (h ^ (h >> 33n)) * XXP2 & U64;
  h = (h ^ (h >> 29n)) * XXP3 & U64;
  return (h ^ (h >> 32n)) & U64;
}

/* the split-block filter: 32-byte blocks of eight 32-bit words, one bit
   set per word, so a lookup is eight ANDs against one cache line */
export const BLOOM_SALT = [0x47b6137b, 0x44974d91, 0x8824ad5b, 0xa2b7289d,
                    0x705495c7, 0x2df1424b, 0x9efc4947, 0x5c6bfb31];
export function bloomHas(data, hash) {
  const blocks = Math.floor(data.length / 32);
  if (!blocks) return true;
  const block = Number(((hash >> 32n) * BigInt(blocks)) >> 32n);
  const key = Number(BigInt.asUintN(32, hash)) >>> 0;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const base = block * 32;
  for (let i = 0; i < 8; i++) {
    const bit = (Math.imul(key, BLOOM_SALT[i]) >>> 0) >>> 27;
    if ((dv.getUint32(base + i * 4, true) & (1 << bit)) === 0) return false;
  }
  return true;
}
/** Reads a chunk's bloom filter, once, and remembers it on the chunk. */
export async function readBloom(src, chunk) {
  if (chunk.bloom !== undefined) return chunk.bloom;
  chunk.bloom = null;
  const off = chunk.meta ? chunk.meta.bloomFilterOffset : null;
  if (off == null || off <= 0 || off >= src.size) return null;
  try {
    const head = await src.read(off, Math.min(src.size, off + 64));
    const c = new Cursor(head, 0);
    const h = thriftStruct(c);
    const numBytes = h[1] | 0;
    /* every field is a union of one member each; anything else is a filter
       written by a spec we do not know, and is not ours to interpret */
    if (!numBytes || !h[2] || !h[2][1] || !h[3] || !h[3][1] || (h[4] && !h[4][1])) return null;
    const start = off + c.p;
    if (start + numBytes > src.size) return null;
    chunk.bloom = await src.read(start, start + numBytes);
  } catch (_e) { chunk.bloom = null; }
  return chunk.bloom;
}
/**
 * The bytes a bloom filter would have hashed for this operand: the value
 * as parquet stores it physically. Only the types whose text can be turned
 * back into exactly those bytes are offered — a value we might rebuild
 * wrongly would skip a row group that does hold it.
 */
export function bloomBytes(f, col, leaf = col.leaf) {
  if (f.pred !== "eq" || f.value === "" || f.value == null) return null;
  const spec = col.spec;
  if (!leaf || spec.nested || spec.decimal) return null;
  const t = leaf.type;
  if (spec.kind === "string" && t === "BYTE_ARRAY") return new TextEncoder().encode(String(f.value));
  if (spec.kind !== "number") return null;
  const v = parseOperand(f.value, spec);
  if (!isFinite(v) || !Number.isSafeInteger(v)) return null;
  const b = new Uint8Array(t === "INT32" ? 4 : 8);
  const dv = new DataView(b.buffer);
  if (t === "INT32") dv.setInt32(0, v, true);
  else if (t === "INT64") dv.setBigInt64(0, BigInt.asIntN(64, BigInt(v)), true);
  else return null;
  return b;
}

/**
 * Walks every row group and decides, from the footer alone plus any bloom
 * filters, which ones could hold a matching row. Returns null when there
 * is nothing to push down.
 */
export async function planScan(dataset, query, table, onProgress) {
  const cols = table.cols;
  const groups = clauseGroups(query.filters, cols);
  if (!groups.length) return null;
  const t0 = performance.now();
  const keep = new Map();          /* "part:group" -> null for all of it, or row ranges */
  const plan = { keep, total: 0, kept: 0, bytesTotal: 0, bytesKept: 0, rows: 0, rowsTotal: 0,
    byStats: 0, byBloom: 0, byPartition: 0, byPages: 0, narrowed: 0, rowsSkipped: 0,
    files: 0, filesTotal: dataset.parts.length, ms: 0 };
  const chunkOf = (rg, col) => {
    for (const c of rg.columns) if (c.meta && c.meta.path.join("\u0001") === col.key) return c;
    return null;
  };

  for (let pi = 0; pi < dataset.parts.length; pi++) {
    const part = dataset.parts[pi];
    const rgs = part.meta.rowGroups;
    const bytesOf = (rg) => {
      let n = 0;
      for (const c of rg.columns) if (c.meta) n += c.meta.totalCompressedSize;
      return n;
    };
    /* a partition column holds one value for the whole file, so a clause on
       it can rule out every row group at once */
    const fileOut = !anyGroupMatches(groups, (f) => {
      const col = cols[f.ci];
      if (!col || col.partKey === undefined) return true;
      return partitionCanMatch(f, col, part.partValues ? part.partValues[col.partKey] : null);
    });
    for (let gi = 0; gi < rgs.length; gi++) {
      const rg = rgs[gi];
      plan.total++;
      plan.rowsTotal += rg.numRows;
      plan.bytesTotal += bytesOf(rg);
      if (fileOut) { plan.byPartition++; continue; }

      const bounds = new Map();
      const statsSay = (f) => {
        const col = cols[f.ci];
        if (!col || col.partKey !== undefined) return true;   /* partitions done above */
        if (!bounds.has(f.ci)) {
          const chunk = chunkOf(rg, col);
          const leaf = part.leafByPath ? part.leafByPath.get(col.key) : null;
          bounds.set(f.ci, chunk && leaf ? chunkBounds(chunk, leaf, col.spec) : null);
        }
        const b = bounds.get(f.ci);
        return !b || clauseCanMatch(f, col.spec, b);
      };
      if (!anyGroupMatches(groups, statsSay)) { plan.byStats++; continue; }

      /* whatever the statistics could not rule out, a bloom filter might:
         an equality test on unsorted data is exactly what they are for */
      let ruled = null;
      for (const grp of groups) {
        for (const f of grp) {
          const col = cols[f.ci];
          if (!col || col.partKey !== undefined) continue;
          /* the bytes the filter hashed are this file's physical type's: an Iceberg column widened from int to
             long is still INT32 in the files written before */
          const bytes = bloomBytes(f, col, part.leafByPath ? part.leafByPath.get(col.key) : col.leaf);
          if (!bytes) continue;
          const chunk = chunkOf(rg, col);
          if (!chunk || chunk.meta.bloomFilterOffset == null) continue;
          const data = await readBloom(part.src, chunk);
          if (data && !bloomHas(data, xxh64(bytes))) {
            if (!ruled) ruled = new Set();
            ruled.add(f);
          }
        }
      }
      if (ruled && !anyGroupMatches(groups, (f) => !ruled.has(f) && statsSay(f))) {
        plan.byBloom++;
        continue;
      }

      /* the same question one level down: which pages of this group could
         hold a match. Ranges are intersected within an AND and united across
         ORs, so every column reads exactly the same rows. */
      let ranges = null, narrowed = false;
      if (rg.numRows > PAGE_NARROW_MIN) {
        const perGroup = [];
        for (const grp of groups) {
          let acc = null;
          for (const f of grp) {
            const r = await clauseRanges(part, rg, f, cols[f.ci], rg.numRows);
            if (!r) continue;                      /* this clause narrows nothing */
            narrowed = true;
            acc = acc === null ? r : intersectRanges(acc, r);
            if (!acc.length) break;
          }
          perGroup.push(acc === null ? [[0, rg.numRows]] : acc);
        }
        if (narrowed) {
          let all = [];
          for (const g of perGroup) all = unionRanges(all, g);
          ranges = all;
        }
      }
      if (ranges) {
        const rows = rangeCount(ranges);
        if (!rows) { plan.byPages++; plan.rowsSkipped += rg.numRows; continue; }
        /* reading page by page costs a read apiece, so it has to save enough
           pages to be worth not reading the chunk in one go */
        if (rows > rg.numRows * PAGE_NARROW_KEEP) ranges = null;
        else { plan.narrowed++; plan.rowsSkipped += rg.numRows - rows; plan.estimated = true; }
      }
      keep.set(pi + ":" + gi, ranges);
      plan.kept++;
      plan.rows += ranges ? rangeCount(ranges) : rg.numRows;
      plan.bytesKept += ranges ? Math.round(bytesOf(rg) * rangeCount(ranges) / rg.numRows) : bytesOf(rg);
    }
    if (onProgress && dataset.parts.length > 1) await onProgress(pi, dataset.parts.length);
  }
  const files = new Set();
  for (const k of keep.keys()) files.add(k.split(":")[0]);
  plan.files = files.size;
  plan.ms = Math.round(performance.now() - t0);
  /* the plan's report, in the words the page shows under the grid: one line per plan, a builder Run's or a statement's */
  scanTrace.on && scanTrace.info("plan: " + planReport(plan).replace(/<[^>]*>/g, "").replace(/&mdash;/g, "—").replace(/&middot;/g, "·"));
  return plan;
}

/** What the scan saved, in the words of what it read rather than skipped. */
export function planReport(plan) {
  const skipped = plan.total - plan.kept;
  if (!skipped) {
    return "read every one of " + num(plan.total) + " row groups &mdash; " +
      "nothing in this file's statistics rules any of them out";
  }
  const why = [];
  if (plan.byStats) why.push(num(plan.byStats) + " by statistics");
  if (plan.byBloom) why.push(num(plan.byBloom) + " by bloom filter");
  if (plan.byPartition) why.push(num(plan.byPartition) + " by partition");
  if (plan.byPages) why.push(num(plan.byPages) + " by page index");
  return "read <b>" + num(plan.kept) + "</b> of " + num(plan.total) + " row groups" +
    (plan.filesTotal > 1 ? " in " + num(plan.files) + " of " + num(plan.filesTotal) + " files" : "") +
    " &middot; " + (plan.estimated ? "about " : "") + "<b>" + bytesHuman(plan.bytesKept) +
      "</b> of " + bytesHuman(plan.bytesTotal) +
    " &middot; skipped " + num(skipped) + " (" + why.join(", ") + ")" +
    (plan.narrowed ? " &middot; and " + num(plan.narrowed) + " narrowed by page to " +
      num(plan.rows) + " of " + num(plan.rowsTotal) + " rows" : "") +
    " in " + num(plan.ms) + " ms";
}

const RUN_STEPS = [
  { label: "Plan", why: "Ruling row groups out from what the file's footer says about each one (min and max, bloom filters, page index), without reading any data." },
  { label: "Check the memory budget", why: "Estimating what the row groups that remain will take once decoded, so a query that would not fit is refused now rather than run out of memory halfway." },
  { label: "Read", why: "Decoding only the columns the query uses, from only the row groups that could match. An aggregate folds each row group into running totals and lets it go, so memory does not grow with the file." },
  { label: "Compute", why: "Working out the answer from what was read." },
];
/* a query with a percentile has one more step: the passes that find it exactly */
const RUN_STEPS_PCT = RUN_STEPS.slice(0, 3).concat([
  { label: "Refine percentiles", why: "Percentiles are exact and found without sorting: the first pass counted values into buckets, and each further pass collects only the bucket a percentile falls in (or narrows it by another 16 bits), so a sorted copy of the column is never held." },
], RUN_STEPS.slice(3));
/** The most hash slices a streamed aggregate is split into: each costs one more read of the file. */
const MAX_SLICES = 64;
/* the most an aggregate's own kernel arena may hold: the module's 1 GiB, less what its static data takes */
const AGG_ARENA_MAX = 1020 * 1048576;
/* what a group's slots cost in the arena beside its record: 8 bytes a slot at a load of 3/8 to 3/4, and the blocks a
   doubled partition left on the free lists */
const AGG_SLOT_BYTES = 24;
/* how far phase K's distinct estimate of a bucket is trusted: 64 registers err by about 13%, so a quarter more */
const AGG_ESTIMATE_MARGIN = 1.25;

/**
 * A single integer key's least value and span over the row groups read, from their footer statistics, when the span
 * is dense enough to find a group by its value (at most 4 ids per row read, and at most 2^27): DuckDB's perfect hash
 * aggregate. A statistic that is wrong costs nothing but speed: a value outside is hashed like any other.
 */
function directRange(dataset, groups, col) {
  let lo = Infinity, hi = -Infinity, rows = 0;
  for (const g of groups) {
    const part = dataset.parts[g.pi];
    if (!part.meta || !part.leafByPath) return null;
    const rg = part.meta.rowGroups[g.gi], chunk = chunkFor(rg, col.key), leaf = part.leafByPath.get(col.key);
    if (!chunk || !leaf) return null;
    const b = chunkBounds(chunk, leaf, col.spec);
    if (!b || typeof b.lo !== "number" || typeof b.hi !== "number") return null;
    lo = Math.min(lo, b.lo);
    hi = Math.max(hi, b.hi);
    rows += g.rows;
  }
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) return null;
  const n = hi - lo + 1;
  return n > 0 && n <= 2 ** 27 && n <= 4 * Math.max(1, rows) ? { min: BigInt(lo), n } : null;
}

/** The bytes the footer says the given columns of the given row groups take in the file, as stored. */
function storedBytes(dataset, table, groups, cis) {
  let bytes = 0;
  for (const g of groups) {
    const rg = dataset.parts[g.pi].meta.rowGroups[g.gi];
    for (const ci of cis) { const c = chunkFor(rg, table.cols[ci].key); bytes += c && c.meta ? c.meta.totalCompressedSize || 0 : 0; }
  }
  return bytes;
}

/* a sorted query has different steps: rank every row group by its sort column alone, then fetch just the winners */
const TOP_STEPS = [
  RUN_STEPS[0],
  RUN_STEPS[1],
  { label: "Rank", why: "Reading only the ORDER BY and WHERE columns of each row group and keeping the best rows seen so far, so the memory held is the rows you asked for, not the file." },
  { label: "Fetch", why: "Reading the other columns of just those rows, and only the pages that hold them." },
];
const tick = () => new Promise((r) => setTimeout(r, 0));

/* a stretch of a sorted scroll holds a multiple of every page size (10 to 3,000 rows), so a page never spans two */
const STRETCH_ALIGN = 6000;
/* rows a stretch holds at most: more makes each one slower to sort and to fetch, fewer makes more passes */
const STRETCH_MAX = 120000;

/**
 * What every ranking pass of one ORDER BY query needs, fixed when it is run: the row groups the plan keeps, the columns
 * a pass reads (the ORDER BY and WHERE columns), the largest group's cost, and how many rows a stretch of a sorted
 * scroll holds.
 */
function rankingOf(dataset, query, cur, scanPlan, hasWhere, stop) {
  /* the query as it was run: the pages of its order are read later, and the builder edits its query in place */
  const q = { ...query, sort: query.sort.map((x) => ({ ...x })), filters: query.filters.map((x) => ({ ...x })) };
  const rank = new Set([...q.sort.map((s) => s.ci), ...q.filters.map((f) => f.ci)].filter((ci) => cur.cols[ci]));
  const plan = scanPlan ? scanPlan.keep : null;
  const probe = newTable(dataset);
  probe.plan = plan;
  probe.need = rank;
  const groups = groupsAhead(dataset, probe, Infinity);
  const cols = [...rank];
  const biggest = groups.reduce((mx, g) => Math.max(mx, groupsBytes(dataset, probe, [g], cols)), 0);
  let perRow = 0;
  for (const ci of neededColumns(probe, true)) perRow += cellCost(dataset, cur.cols[ci]);
  const budget = budgetBytes();
  const fit = Math.max(FIRST_ROWS, Math.floor((budget * 0.4) / Math.max(1, perRow)));
  const stretch = Math.max(STRETCH_ALIGN, Math.floor(Math.min(fit, STRETCH_MAX) / STRETCH_ALIGN) * STRETCH_ALIGN);
  return { dataset, q, cur, plan, scanPlan, hasWhere, stop, rank, cols, groups, biggest, budget, fit, stretch, first: cur.cols[q.sort[0].ci] };
}

/**
 * One pass over the row groups `all`, in that order, each read for the ranking's columns (the ORDER BY and WHERE ones)
 * and handed to `use`; a group `skip` rules out is passed over unread (and handed to `skipped`). The next groups are
 * read while one is used (the workers decode them side by side), as many as `ahead`. `use` may answer false to end the
 * pass there. False when cancelled.
 * @param {any} rc the ranking (rankingOf)
 * @param {any[]} all
 * @param {number} ahead
 * @param {((g: any) => boolean) | null} skip
 * @param {((g: any) => void) | null} skipped
 * @param {(g: any, batch: any, i: number) => boolean | void} use
 * @returns {Promise<boolean>}
 */
async function eachGroup(rc, all, ahead, skip, skipped, use) {
  const { dataset, plan, rank, stop } = rc;
  const readGroup = (g) => {
    const batch = newTable(dataset);
    batch.plan = plan;
    batch.need = rank;
    batch.nextPart = g.pi;
    batch.nextGroup = g.gi;
    return loadMore(dataset, batch, 1).then(() => batch);
  };
  const reading = new Map();
  const drop = (i) => { const p = reading.get(i); if (p) { p.catch(() => {}); reading.delete(i); } };
  /* the page is let in between groups, but not after every one: a timer's turn costs about 4 ms however short */
  let lastYield = performance.now();
  try {
    for (let i = 0; i < all.length; i++) {
      if (stop.asked) return false;
      const g = all[i];
      if (skip && skip(g)) {
        drop(i);
        if (skipped) skipped(g);
        continue;
      }
      const pending = reading.get(i) || readGroup(g);
      reading.delete(i);
      for (let j = i + 1; j <= i + ahead && j < all.length; j++) if (!reading.has(j) && !(skip && skip(all[j]))) reading.set(j, readGroup(all[j]));
      const batch = await pending;
      if (stop.asked) return false;
      if (use(g, batch, i) === false) return true;
      if (performance.now() - lastYield > 50) { await tick(); lastYield = performance.now(); }
    }
  } finally {
    for (const i of [...reading.keys()]) drop(i);
  }
  return true;
}

/* groups a pass reads ahead at most: with eight in flight the four decoding workers each have a group queued behind the
   one they decode, so none waits while this thread ranks (with four in flight they sat idle a third of the pass) */
const READ_AHEAD = 7;
/** How many groups a pass may read ahead beside what it holds: as many as the budget allows, up to READ_AHEAD. */
const aheadOf = (rc, held) => Math.max(0, Math.min(READ_AHEAD, Math.floor((rc.budget - held) / Math.max(1, rc.biggest)) - 1));

/**
 * One pass of a ranking over the file (newTopK's options: a stretch after a row, or backwards): the row groups in the
 * pass's order, each read for its ORDER BY and WHERE columns and ranked, a group whose statistics rule it out passed
 * over unread. Null when cancelled.
 */
async function rankPass(rc, k, opts, onGroup) {
  const { dataset, q, plan, hasWhere, groups, first } = rc;
  /* the order kernels stage one row group's sort columns at a time: twice the largest, for its text and the copy */
  const tk = newTopK(q, k, 2 * rc.biggest + 16 * 1048576, opts);
  const all = opts.reverse ? [...groups].reverse() : groups;
  const held = topKBytes(k, tk.sortCis.length);
  /* with no WHERE every row of a group counts as matching, so a group whose statistics show it cannot enter the
     ranking is passed over unread and the count stays exact */
  const skips = (g) => {
    if (hasWhere || !first || first.partKey !== undefined) return false;
    const part = dataset.parts[g.pi], rg = part.meta.rowGroups[g.gi];
    const chunk = chunkFor(rg, first.key), leaf = part.leafByPath ? part.leafByPath.get(first.key) : null;
    return !!chunk && !!leaf && topKSkips(tk, chunkBounds(chunk, leaf, first.spec), first.spec);
  };
  const skipped = (g) => {
    const sel = groupSelection(dataset, { plan }, g.pi, g.gi);
    tk.seen += sel ? rangeCount(sel) : dataset.parts[g.pi].meta.rowGroups[g.gi].numRows;
    KERNELS.counts.orderSkipped++;
  };
  const done = await eachGroup(rc, all, aheadOf(rc, held), skips, skipped, (g, batch, i) => {
    if (onGroup) onGroup(i, all.length, tk.seen);
    feedTopK(tk, batch.cols, batch.rowsLoaded, g.pi, g.gi, groupSelection(dataset, { plan }, g.pi, g.gi));
  });
  return done ? tk : null;
}

/**
 * The row at `place` of the order, by radix selection (builder/query.js newOrderSelect): a few counting passes over
 * the ORDER BY columns, every row group each time, in place of a ranking pass per stretch between here and there. The
 * row comes with how many passes it took; null where the order kernels do not take these columns, or when cancelled.
 */
async function selectRow(rc, place) {
  const { dataset, plan } = rc;
  /* one row group's sort columns staged, its counts and its gathered rows */
  const ranker = openOrderRanker(2 * rc.biggest + 24 * 1048576 + 4 * rc.stretch);
  if (!ranker) return null;
  const os = newOrderSelect(rc.q, place, rc.stretch, ranker, rc.cur.cols);
  let passes = 0;
  while (!os.row) {
    orderSelectPass(os);
    let declined = false;
    const done = await eachGroup(rc, rc.groups, aheadOf(rc, 0), null, null, (g, batch) => {
      if (!orderSelectFeed(os, batch.cols, batch.rowsLoaded, g.pi, g.gi, groupSelection(dataset, { plan }, g.pi, g.gi))) { declined = true; return false; }
      return !os.pass.found;
    });
    if (!done || declined) return null;
    orderSelectEnd(os);
    passes++;
  }
  return { row: os.row, passes };
}

/* row groups of the winners read side by side: each holds a few of them, so a group is a round trip to a worker more
   than it is decoding, and one at a time the hundred winners of a top 100 took as long as ranking the whole file */
const WINNERS_AHEAD = 3;

/** The table of a ranking's rows: their other columns read through a selection per row group, their sort values kept. */
async function winnersOf(rc, tk, refuse) {
  const { dataset, stop } = rc;
  const winners = newTable(dataset);
  winners.plan = topKPlan(tk, (pi, gi) => dataset.parts[pi].meta.rowGroups[gi].numRows);
  /* the sort columns' values of the winners are what the ranking kept: only the other columns are read (a column
     whose type a read may still settle, untyped bytes that turn out to be text, is read in full) */
  const kept = topKColumns(tk);
  for (const ci of [...kept.keys()]) if (winners.cols[ci].spec.maybeUtf8) kept.delete(ci);
  winners.need = new Set([...neededColumns(winners, true)].filter((ci) => !kept.has(ci)));
  const wgroups = groupsAhead(dataset, winners, Infinity);
  const wcols = [...winners.need];
  const wcost = groupsBytes(dataset, winners, wgroups, wcols);
  if (wcost > rc.budget) {
    refuse("the " + num(tk.row.length) + " rows it needs to show, with " + num(wcols.length) + " column" + (wcols.length === 1 ? "" : "s") + ", would take about " +
      bytesText(wcost) + " once decoded, over this page's " + bytesText(rc.budget) + " memory budget. Use a smaller LIMIT or show fewer columns.");
    return null;
  }
  progressStep(3, 0, num(tk.row.length) + " rows in " + num(wgroups.length) + " row group" + (wgroups.length === 1 ? "" : "s"));
  await loadMore(dataset, winners, Infinity, (_pi, _gi, ci, n) => {
    progressStep(3, (winners.groupsLoaded + ci / n) / Math.max(1, wgroups.length), "row group " + num(Math.min(wgroups.length, winners.groupsLoaded + 1)) + " of " + num(wgroups.length));
  }, WINNERS_AHEAD);
  if (stop.asked) { showMemNote("Cancelled: nothing was changed."); return null; }
  for (const [ci, rows] of kept) { winners.cols[ci].rows = rows; winners.cols[ci].filled = winners.reads.length; }
  winners.need = neededColumns(winners, true);
  /* it stands in for a scan: leaving the query reads the file again the ordinary way */
  winners.scan = rc.scanPlan;
  return winners;
}

/* stretches a jump walks, a ranking pass each, before radix selection (a few counting passes, then one ranking) is cheaper */
const WALK_MAX = 3;

/**
 * A sorted scroll held a stretch at a time, as the paged result the grid reads any page of (view.pages):
 * the first stretch is the rows the view holds, and a page past them is read from the stretch it falls in. One
 * stretch is kept besides: paging within it is a slice, and paging past it ranks the next one. A stretch is found
 * from the edge of the nearest one seen: the next from the row the last one ended on, the one before backwards from
 * the row it began on, the last backwards from the end. A stretch further than WALK_MAX from every other one seen starts
 * after the row just before it, which radix selection finds in a few counting passes (selectRow), and the stretches
 * on the way are not ranked; where the kernels cannot count these columns, the jump walks a pass at a time from the
 * nearest. Stretches start on a multiple of every page size, so no page spans two. `jumps` records each stretch
 * reached: how many passes it took and how long.
 * @returns {{total: number, cols: object[], read: (from: number, n: number) => Promise<any[][]>, jumps: object[]}}
 */
function orderPages(rc, tk, total, viewCols, tableCols) {
  const size = rc.stretch, last = Math.floor((total - 1) / size);
  const edges = new Map([[0, { first: topKRow(tk, 0), last: topKRow(tk, tk.row.length - 1) }]]);
  const jumps = [];
  let kept = null;
  /* the stretch's rows in their order, as the winners' table holds them and the order of its row numbers */
  const stretchAt = async (ix) => {
    rc.stop = { asked: false };
    const t0 = performance.now();
    let got = null, passes = 0, selected = 0;
    if (ix === last) { got = await rankPass(rc, total - ix * size, { reverse: true }); passes = 1; }
    else {
      /* from the nearest edge of another stretch seen, or forwards from the start of the order: a stretch seen before
         but not kept is ranked again from its neighbour's edge, since its own first row would be left out */
      let from = -1, best = ix + 1;
      for (const e of edges.keys()) if (e !== ix && Math.abs(e - ix) < best) { best = Math.abs(e - ix); from = e; }
      const picked = best > WALK_MAX ? await selectRow(rc, ix * size - 1) : null;
      if (picked) {
        selected = picked.passes;
        got = await rankPass(rc, size, { after: picked.row });
        passes = selected + 1;
        if (!got || !got.row.length) throw new Error("the order changed under the scroll: Run it again");
      }
      const back = from > ix;
      let after = from < 0 ? null : back ? edges.get(from).first : edges.get(from).last;
      for (let at = back ? from - 1 : from + 1; !picked && (back ? at >= ix : at <= ix); at += back ? -1 : 1) {
        got = await rankPass(rc, size, { reverse: back, after });
        passes++;
        if (!got || !got.row.length) throw new Error("the order changed under the scroll: Run it again");
        after = topKRow(got, got.row.length - 1);
        if (at !== ix) edges.set(at, back ? { first: after, last: topKRow(got, 0) } : { first: topKRow(got, 0), last: after });
      }
    }
    /* a backwards pass ranks the stretch last row first */
    if (got.reverse) topKReverse(got);
    edges.set(ix, { first: topKRow(got, 0), last: topKRow(got, got.row.length - 1) });
    jumps.push({ stretch: ix, passes, selected, ms: Math.round(performance.now() - t0) });
    scanTrace.on && scanTrace.debug("sorted scroll: stretch " + (ix + 1) + " of " + (last + 1) + " ranked in " + passes + " pass" + (passes === 1 ? "" : "es") +
      (selected ? " (" + selected + " to select its first row)" : "") + ", " + jumps[jumps.length - 1].ms + " ms");
    const winners = await winnersOf(rc, got, (why) => { throw new Refusal("Not sorted further: " + why); });
    if (!winners) throw new Error("the stretch was not read");
    const order = Array.from({ length: winners.rowsLoaded }, (_v, i) => i).sort(buildComparator(rc.q.sort, winners.cols));
    return { ix, winners, order };
  };
  return {
    total,
    cols: viewCols,
    jumps,
    async read(from, n) {
      const ix = Math.floor(from / size);
      if (!kept || kept.ix !== ix) { kept = null; kept = await stretchAt(ix); }
      const at = from - ix * size;
      return viewCols.map((col) => {
        const rows = rowsReader(kept.winners.cols[tableCols.indexOf(col)].rows), out = new Array(n);
        for (let i = 0; i < n; i++) out[i] = rows(kept.order[at + i]);
        return out;
      });
    },
  };
}

/** Puts a ranked table on screen: the grid sorts its rows; a stretch of a longer order becomes a paged view of all of it. */
function showRanked(rc, winners, tk, total) {
  const { dataset } = rc;
  winners.scan = winners.scan || { total: dataset.numGroups, kept: rc.groups.length, rows: winners.topk.seen, rowsTotal: dataset.numRows, bytesKept: 0, bytesTotal: 0, ms: 0, narrowed: 0 };
  state.table = winners;
  if (state.display.order.length !== winners.cols.length) state.display = newDisplay(winners.cols);
  renderMeta();
  updateButtons();
  showMemNote(null);
  runQuery();
  const v = state.view;
  if (total > tk.row.length && v && !v.agg) {
    showMemNote("Sorted a stretch at a time: the first " + num(tk.row.length) + " of the " + num(total) + " rows in this order are held, and a page past them " +
      "sorts its stretch when you go there (one more read of the ORDER BY columns). Add a LIMIT to hold just the first rows.");
    setView(Object.assign(v, { count: total, held: v.count, pages: orderPages(rc, tk, total, v.cols, winners.cols), window: null, reading: null }));
  }
}

/** Frees the decoded rows a table holds, so its replacement can be read without both in memory at once. */
function releaseRows(table) {
  /* what was loaded is remembered: when the query goes away the person gets back the rows they had, not a screenful */
  if (!table.scan && !table.topk) state.wantRows = Math.max(state.wantRows || 0, table.rowsLoaded);
  for (const c of table.cols) { c.rows = []; c.filled = 0; }
}
/** After a query is cleared: reads the browsing table back up to the rows that were loaded before it (as far as the budget allows). */
export async function regrow() {
  /* the view is being read back (a run just ended) or something else is loading: wait for it rather than skip the regrow */
  for (let i = 0; i < 400 && isBusy(); i++) await new Promise((r) => setTimeout(r, 50));
  const want = state.wantRows || 0, t = state.table;
  if (!want || !t || t.scan || t.topk || t.rowsLoaded >= want) { if (t && t.rowsLoaded >= want) state.wantRows = 0; return; }
  state.wantRows = 0;
  await grow(want - t.rowsLoaded);
}
/** Reads the first rows back after a run that released them was cancelled or failed. */
async function restoreBrowse(dataset) {
  busy(true, "Restoring the view");
  try {
    const table = newTable(dataset);
    table.slice = true;
    table.need = neededColumns(table);
    await loadMore(dataset, table, FIRST_ROWS);
    state.table = table;
    if (state.query && state.query.active) runQuery(); else setView(baseView(table));
    renderMeta();
    updateButtons();
    describeScope();
  } catch (e) { showError(e); } finally { busy(false); }
}

/**
 * An aggregate over a key-first join's result: COUNT(*) is its exact total, and COUNT, SUM and AVG of a column are
 * folded over the factors, each row of a side read once with the output rows it is in, so the answer covers every row of
 * the join and no pair is made. Any other shape (a GROUP BY, a WHERE, another aggregate) is refused with what it would
 * take, and the rows held are offered instead: it is never answered over nothing.
 */
const JOIN_AGG_STEPS = [{ label: "Fold over the join's factors", why: "Each side's rows that pair are read once, a row group at a time, each counted as many times as it has partners; no pair is made." }];
async function joinedAggregate(q, cur, dataset) {
  const kj = cur.keyJoin, cols = cur.cols;
  const folds = !q.groupBy.length && !q.filters.length && q.metrics.every((m) => (m.star && m.agg === "COUNT") || ((m.agg === "COUNT" || m.agg === "SUM" || m.agg === "AVG") && cols[m.ci]));
  if (!folds) {
    showMemNote("Not run over the whole join: its " + num(kj.total) + " rows are kept as the rows of each side that pair, not as rows, so COUNT, SUM and AVG with no GROUP BY or WHERE are answered over all of them; anything else is answered over rows that are read, and only the first " + num(cur.rowsLoaded) + " are. Load more reads further.",
      [{ label: "Run on the " + num(cur.rowsLoaded) + " rows held", run: () => { showMemNote(null); runQuery(); } }]);
    return;
  }
  const stop = { asked: false };
  busy(true, "Aggregating the whole join", JOIN_AGG_STEPS, () => { stop.asked = true; });
  await tick();
  try {
    const t0 = performance.now(), accs = q.metrics.map(newAcc);
    const cis = [...new Set(q.metrics.filter((m) => !m.star).map((m) => m.ci))];
    for (let x = 0; x < cis.length; x++) {
      const ci = cis[x], spec = cols[ci].spec, mine = q.metrics.map((_m, j) => j).filter((j) => !q.metrics[j].star && q.metrics[j].ci === ci);
      await kj.fold(ci, (v, times) => { for (const j of mine) foldWeighted(accs[j], q.metrics[j], v, times, spec); },
        (f) => progressStep(0, (x + f) / cis.length, cols[ci].name + ": " + Math.round(f * 100) + "% of its rows"));
      if (stop.asked) { showMemNote("Cancelled: nothing was changed."); return; }
    }
    const rules = builderRules();
    const outCols = q.metrics.map((m, j) => {
      if (m.star) accs[j].t = kj.total;
      return { name: metricName(m, cols), spec: metricSpec(m, cols), rows: [m.star ? kj.total : ruledValue(accs[j], m, cols[m.ci].spec, rules)] };
    });
    state.agg = { sig: aggSignature(q), dataset, outCols, rows: kj.total, plan: null, ms: Math.round(performance.now() - t0) };
    showMemNote(null);
    runQuery();
  } catch (e) { showError(e); } finally { busy(false); }
}

/**
 * Runs the query against the whole file, which is what a query means. A WHERE is first planned
 * against the footer so only the row groups that could match are read (the answer is the same as
 * reading everything; the difference is how much came off disk). An aggregate then reads every
 * row of the columns it needs, and a plain query reads the first matches and pages on demand.
 * Either is checked against the memory budget before anything is decoded, and refused with the
 * numbers if it will not fit, rather than quietly answering about fewer rows.
 */
let runWaiting = 0;
/**
 * What the page hands this module that it cannot import (main.js wires it): `database` sends the builder's query over
 * a database table to the database whole, as a script naming only that database's tables is, and resolves once its
 * first rows are on screen.
 * @type {{ database: null | ((sql: string) => Promise<unknown>) }}
 */
export const runHooks = { database: null };

export async function runWhole() {
  const dataset = state.dataset, q = state.query, cur = state.table;
  if (!dataset || !cur) return;
  if (isBusy()) {
    /* the bar at the top says it is working (the run before, or the rows it is reading back): a run does not start on top
       of it, and is not dropped either; it waits, and a newer Run takes its place */
    const mine = ++runWaiting;
    for (let i = 0; i < 1200 && isBusy(); i++) await new Promise((r) => setTimeout(r, 50));
    if (mine !== runWaiting || isBusy()) { if (mine === runWaiting && state.lastRun) state.lastRun.pending = false; return; }
    if (state.query !== q || state.table !== cur || state.dataset !== dataset) return runWhole();
  }
  if (holdForAdopt()) return;
  const agg = q.mode === "agg" && (q.groupBy.length || q.metrics.length);
  /* a key-first join's result holds its first rows; its whole is the factors' to answer */
  if (agg && cur.keyJoin && cur.keyJoin.fold) { await joinedAggregate(q, cur, dataset); return; }
  const hasWhere = clauseGroups(q.filters, cur.cols).length > 0;
  /* nothing further to read: browsing a file with no filter, or a table that already holds every row
     of every column this query needs. A table that holds every row but lacks a column is NOT topped up:
     that would keep the columns of every earlier query in memory too, so what is held would grow with
     the history of queries instead of with what this one needs. It is rebuilt with just what is needed. */
  const complete = cur.rowsLoaded >= dataset.numRows && !cur.scan && !unfilled(cur, [...neededColumns(cur, true)]).length;
  /* a sorted list of rows is the top of the whole file, not of whichever rows happen to be loaded */
  const top = !agg && q.mode !== "agg" && q.sort.length > 0 && q.limit !== 0 && !complete;
  /* a database table answers its own WHERE, aggregate and ORDER BY in one statement, in its snapshot, rather than being
     paged into the page to be searched here (P8, decision 5): the builder's query goes there as written */
  if (dataset.database && runHooks.database && !complete && (agg || hasWhere || top)) return runHooks.database(querySql());
  if (!top && !hasWhere && !agg && !complete && cur.truncated && !cur.scan && !cur.topk) {
    /* nothing to filter or rank: Run brings in as many rows as the memory budget allows (all of them if they fit, the
       LIMIT if there is one) and says so when it stops short, rather than answering over whatever happened to be loaded */
    const want = q.limit != null ? q.limit - cur.rowsLoaded : Infinity;
    if (want > 0) {
      q.active = true;
      const ran = await grow(want);
      if (ran) return;
    }
    await working("Computing the result", runQuery);
    return;
  }
  if (!top && ((!hasWhere && !agg) || complete)) { await working("Computing the result", runQuery); return; }
  const stop = { asked: false };
  let needRestore = false;
  const pct = !!agg && q.metrics.some((m) => isQuantile(m.agg));
  const steps = top ? TOP_STEPS : pct ? RUN_STEPS_PCT : RUN_STEPS;
  const computeStep = steps.length - 1;
  busy(true, agg ? "Aggregating the whole file" : top ? "Sorting the whole file" : "Searching the whole file", steps, () => { stop.asked = true; });
  await tick();
  try {
    progressStep(0, 0.1, hasWhere ? "reading row group statistics for the WHERE clause" : "no WHERE clause, so every row group is needed");
    const plan = hasWhere ? await planScan(dataset, q, cur, async (i, n) => {
      progressStep(0, (i + 1) / n, "file " + num(i + 1) + " of " + num(n));
      await tick();
    }) : null;
    const table = newTable(dataset);
    if (plan) { table.plan = plan.keep; table.scan = plan; }
    table.need = neededColumns(table, true);

    progressStep(1, 0.3, "estimating the size of the row groups that remain");
    if (top) {
      /* phase 1 ranks: only the sort and WHERE columns of each planned row group are read, one group at a time,
         and the K best rows are kept as sort values plus where they came from */
      const rc = rankingOf(dataset, q, cur, plan, hasWhere, stop);
      /* with no LIMIT, every row when they all fit the budget (a share of it: the ranking and the winners are both
         held), and otherwise the order a stretch at a time */
      const K = q.limit != null ? q.limit : dataset.numRows <= rc.fit ? dataset.numRows : rc.stretch;
      const refuse = (why) => showMemNote(budgetRefused("Not sorted over the whole file: " + why),
        [{ label: "Sort the " + num(cur.rowsLoaded) + " rows already read", run: () => { showMemNote(null); runQuery(); } }].concat(raiseActions(() => runWhole())));
      const held = topKBytes(K, new Set(q.sort.map((s) => s.ci)).size);
      if (rc.biggest + held > rc.budget) {
        refuse("one row group of the ORDER BY and WHERE columns takes about " + bytesText(rc.biggest) + " once decoded, and ranking " + num(K) + " rows about " +
          bytesText(held) + ", over this page's " + bytesText(rc.budget) + " memory budget. Use a smaller LIMIT or sort by fewer columns.");
        return;
      }
      if (heldBytes(dataset, cur) > 0) { releaseRows(cur); state.view = null; needRestore = true; }
      const t0 = performance.now();
      const tk = await rankPass(rc, K, {}, (i, of, seen) => progressStep(2, i / of, "row group " + num(i + 1) + " of " + num(of) +
        ": reading the sort column" + (rc.cols.length > 1 ? "s" : "") + " (" + num(seen) + " rows ranked)"));
      if (!tk) { showMemNote("Cancelled: nothing was changed."); return; }
      /* phase 2: read the winners' other columns, through the rows they sit in */
      const winners = await winnersOf(rc, tk, refuse);
      if (!winners) return;
      winners.topk = { k: K, seen: tk.seen, groups: rc.groups.length, ms: Math.round(performance.now() - t0) };
      showRanked(rc, winners, tk, q.limit == null ? tk.seen : tk.row.length);
      needRestore = false;
      return;
    }
    let groups = groupsAhead(dataset, table, agg ? Infinity : FIRST_ROWS);
    const cols = [...table.need];
    const budget = budgetBytes();
    /* a search with no LIMIT brings in as many of the row groups that could match as fit, not one screenful */
    let wantRows = agg ? Infinity : FIRST_ROWS, capped = false;
    if (!agg && q.limit == null) {
      const every = groupsAhead(dataset, table, Infinity);
      const fit = affordableGroups(dataset, table, every, cols, budget);
      if (fit.groups) { wantRows = fit.all ? Infinity : fit.rows; capped = !fit.all; groups = groupsAhead(dataset, table, wantRows); }
    }
    const cost = groupsBytes(dataset, table, groups, cols);
    if (agg && streamable(q)) {
      /* folded one row group at a time: what has to fit is the largest single group, and the running
         totals, which cannot be known in advance (how many groups, how many distinct values) and are
         watched as they grow instead */
      const biggest = groups.reduce((mx, g) => Math.max(mx, groupsBytes(dataset, table, [g], cols)), 0);
      if (biggest > budget) {
        showMemNote(budgetRefused("Not run over the whole file: one row group of " + num(cols.length) + " column" + (cols.length === 1 ? "" : "s") +
          " would take about " + bytesText(biggest) + " once decoded, over this page's " + bytesText(budget) + " memory budget. Aggregate fewer columns."),
          [{ label: "Run on the " + num(cur.rowsLoaded) + " rows already read", run: () => { showMemNote(null); runQuery(); } }].concat(raiseActions(() => runWhole())));
        return;
      }
      if (heldBytes(dataset, cur) > 0) { releaseRows(cur); state.view = null; needRestore = true; }
      const room = budget - biggest;
      const t0 = performance.now();
      const refuseAgg = (why) => showMemNote(budgetRefused("Not run over the whole file: " + why),
        [{ label: "Run on the " + num(cur.rowsLoaded) + " rows already read", run: () => { showMemNote(null); runQuery(); } }].concat(raiseActions(() => runWhole())));
      /* one pass over every row group, folding each into the totals; false if cancelled or over `limit` */
      const foldPass = async (st, label, limit) => {
        for (let i = 0; i < groups.length; i++) {
          if (stop.asked) return "cancel";
          const g = groups[i], of = groups.length;
          progressStep(2, i / of, label + "row group " + num(i + 1) + " of " + num(of) + ": reading");
          const batch = newTable(dataset);
          batch.plan = table.plan;
          batch.need = table.need;
          batch.nextPart = g.pi;
          batch.nextGroup = g.gi;
          await loadMore(dataset, batch, 1);
          if (stop.asked) return "cancel";
          let lastYield = performance.now();
          try {
            await feedAggBatchAsync(st, batch.cols, batch.rowsLoaded, async (s, S, done, tot) => {
              if (performance.now() - lastYield < 60) return;
              lastYield = performance.now();
              progressStep(2, (i + (s + done / Math.max(1, tot)) / S) / of, label + "row group " + num(i + 1) + " of " + num(of) + (S > 1 ? ": grouping set " + num(s + 1) + " of " + num(S) : ": folding") +
                " (" + num(Math.round((done / Math.max(1, tot)) * 100)) + "%)");
              await tick();
            });
          } catch (e) {
            /* the kernels' arena is full (slice), or a value is JS's to fold (the JS fold takes the whole query) */
            if (e instanceof AggFull) return "over";
            if (e instanceof AggDecline) return "decline";
            throw e;
          }
          if (stop.asked) return "cancel";
          const made = st.kernel ? st.kernel.agg.groups() : st.maps[0].size;
          progressStep(2, (i + 1) / of, label + "row group " + num(i + 1) + " of " + num(of) + ": folded into " + num(made) + " group" + (made === 1 ? "" : "s"));
          if (st.track.bytes > limit) return "over";
          await tick();
        }
        return "ok";
      };
      /* the groups that kept counts instead of values now find their percentiles by narrowing passes: each
         re-reads only the columns it still needs, and collects only the bucket a percentile falls in */
      const refinePass = async (st, label, limit) => {
        radixPlanStream(st);
        let pass = 1;
        while (radixOpenStream(st) && !stop.asked) {
          pass++;
          const pending = radixPendingBytes(st);
          if (st.track.bytes + pending > limit) return { over: pending };
          const need = radixColumns(st);
          for (let i = 0; i < groups.length; i++) {
            if (stop.asked) break;
            const g = groups[i], of = groups.length;
            progressStep(3, i / of, label + "pass " + num(pass) + ", row group " + num(i + 1) + " of " + num(of) + ": collecting the buckets the percentiles fall in");
            const batch = newTable(dataset);
            batch.plan = table.plan;
            batch.need = need;
            batch.nextPart = g.pi;
            batch.nextGroup = g.gi;
            await loadMore(dataset, batch, 1);
            if (stop.asked) break;
            radixFeedBatch(st, batch.cols, batch.rowsLoaded);
            await tick();
          }
          if (stop.asked) break;
          radixAdvanceStream(st);
        }
        return {};
      };
      /* the kernels' solve: optimistic, then phase K and exact slices; {done}, {cancel}, {refused} or {decline} */
      const kernelSolve = async (kp) => {
        const outPerGroup = (q.groupBy.length + q.metrics.length) * 16;
        const ceiling = Math.min(AGG_ARENA_MAX, Math.floor(room * 0.6));
        const inst = AggInstance.open(ceiling);
        if (!inst) return { decline: true };
        const direct = q.groupBy.length === 1 && kp.keys[0].domain === AGG_DOMAIN.int ? directRange(dataset, groups, cur.cols[q.groupBy[0]]) : null;
        let st;
        try { st = newAggStreamKernel(q, cur.cols, inst, kp, null, direct); } catch (e) { if (e instanceof AggFull) return { decline: true }; throw e; }
        const r1 = await foldPass(st, "", Infinity);
        if (r1 === "cancel" || r1 === "decline") return { [r1]: true };
        if (r1 === "ok") {
          const G = st.kernel.agg.groups();
          if (inst.used() + G * outPerGroup > room) {
            refuseAgg("its answer has " + num(G) + " groups, about " + bytesText(G * outPerGroup) + " to show beside the " + bytesText(inst.used()) + " its totals took, over what this page can hold beside a decoded row group (" + bytesText(room) + "). Add a WHERE, or group by fewer or coarser columns.");
            return { refused: true };
          }
          let outCols;
          try { outCols = finishAggStream(st); } catch (e) { if (e instanceof AggDecline) return { decline: true }; throw e; }
          return { done: true, outCols, rows: st.rows, groupsOut: G, note: "", report: { passes: 1, arenaMB: Math.round(inst.used() / 1048576), direct: !!direct } };
        }
        /* phase K: the arena filled with `tripGroups` groups in it. What it held then prices a group; the keys alone,
           read once, say how many groups (or distinct values) each hash bucket will hold */
        const agg1 = st.kernel.agg, tripGroups = agg1.groups(), tripUsed = inst.used(), record = agg1.record;
        const valueFolds = kp.folds.map((_f, j) => j).filter((j) => kp.folds[j].op === AGG_OP.distinct || kp.folds[j].op === AGG_OP.mode);
        const groupBytes = tripGroups * (record + AGG_SLOT_BYTES);
        const mode = valueFolds.length && tripUsed - groupBytes >= groupBytes && groupBytes * 4 < ceiling ? "V" : "G";
        /* with no GROUP BY the totals are one group: what filled the arena is a call's staged inputs, not the totals.
           The JS fold holds one group's totals a row group at a time and watches what they keep (a percentile's
           values), so it answers, or refuses with the totals' own numbers */
        if (mode === "G" && !q.groupBy.length) return { decline: true };
        st = null;
        inst.reset();
        const sketchOn = mode === "G" ? [{ cis: q.groupBy, doms: kp.keys }] : valueFolds.map((j) => ({ cis: [kp.folds[j].ci], doms: [kp.folds[j].dom], fold: kp.folds[j] }));
        const sketches = sketchOn.map((s) => new KernelSketch(inst, s.doms));
        const keyCols = [...new Set(sketchOn.flatMap((s) => s.cis))];
        const kneed = new Set([...keyCols, ...q.filters.map((f) => f.ci)].filter((ci) => cur.cols[ci]));
        const tK = performance.now();
        for (let i = 0; i < groups.length; i++) {
          if (stop.asked) return { cancel: true };
          const g = groups[i], of = groups.length;
          progressStep(2, i / of, "phase K: the totals did not fit, so the " + (mode === "G" ? "group keys" : "distinct values") + " alone are read to size them; row group " + num(i + 1) + " of " + num(of));
          const batch = newTable(dataset);
          batch.plan = table.plan;
          batch.need = kneed;
          batch.nextPart = g.pi;
          batch.nextGroup = g.gi;
          await loadMore(dataset, batch, 1);
          if (stop.asked) return { cancel: true };
          const n = batch.rowsLoaded, index = matchIndex(q, batch.cols, n);
          try { sketchOn.forEach((s, x) => { sketches[x].feed(s.cis.map((ci) => batch.cols[ci].rows), n, index); }); }
          catch (e) { if (e instanceof AggDecline) return { decline: true }; throw e; }
          await tick();
        }
        const secsK = Math.max(0.001, (performance.now() - tK) / 1000);
        /* each bucket's bytes: its estimated groups (distinct keys, less what the heavy keys repeat, never more than its
           rows) at what a group cost before the arena filled; or its distinct values at a value's cost */
        const sizes = new Float64Array(AGG_BUCKETS);
        let estimate = 0, heavyTop = null;
        const reads = sketches.map((s) => s.read());
        if (mode === "G") {
          const s = reads[0], excess = new Float64Array(AGG_BUCKETS);
          for (const h of s.heavy) { const sure = h.count - h.error; if (sure > 1) excess[aggBucketOf(h.hash)] += sure - 1; }
          if (s.heavy.length) heavyTop = s.heavy[0];
          const perGroup = tripGroups ? Math.max(record + AGG_SLOT_BYTES, tripUsed / tripGroups) : record + AGG_SLOT_BYTES;
          for (let b = 0; b < AGG_BUCKETS; b++) {
            if (!s.rows[b]) continue;
            const est = Math.max(1, Math.min(s.rows[b] - excess[b], Math.ceil(s.distinct[b] * AGG_ESTIMATE_MARGIN) + 2));
            estimate += est;
            sizes[b] = est * perGroup;
          }
        } else {
          reads.forEach((s, x) => {
            const f = sketchOn[x].fold, text = f.dom.domain === AGG_DOMAIN.text;
            const entry = 8 * (2 + (f.dom.domain === AGG_DOMAIN.dec ? 1 : 0)) + (text ? 8 : 0) + (f.op === AGG_OP.mode ? 32 : 0) + AGG_SLOT_BYTES;
            for (let b = 0; b < AGG_BUCKETS; b++) {
              if (!s.rows[b]) continue;
              const est = Math.min(s.rows[b], Math.ceil(s.distinct[b] * AGG_ESTIMATE_MARGIN) + 2);
              estimate += est;
              sizes[b] += est * (entry + (text ? s.bytes[b] / s.rows[b] : 0));
            }
          });
        }
        const fixed = (direct ? direct.n * 4 : 0) + (mode === "V" ? 2 * groupBytes : 0) + 16 * 1048576;
        const answer = mode === "G" ? estimate * outPerGroup : 0;
        /* an arena too small for what a slice keeps besides its totals (`fixed`: the direct table, the groups a value
           slice keeps whole, and 16 MB of working room) cannot slice at all: a budget under about 32 MB. Where the
           answer still fits, the JS fold slices in JS instead, as it did before the kernels; where it does not, the
           refusal below says so, before any payload is read */
        if (Math.min(ceiling, room) * 0.85 <= fixed && answer < room) return { decline: true };
        const capacity = Math.min(ceiling, room - answer) * 0.85 - fixed;
        const packed = capacity > 0 ? packBuckets(sizes, capacity, MAX_SLICES) : null;
        const passCols = [...table.need];
        const passBytes = storedBytes(dataset, table, groups, passCols), keyBytes = storedBytes(dataset, table, groups, [...kneed]);
        const speed = Math.max(1, keyBytes) / secsK;
        if (!packed) {
          let total = 0;
          for (let b = 0; b < AGG_BUCKETS; b++) total += sizes[b];
          const P = capacity > 0 ? Math.ceil(total / capacity) : Infinity;
          const what = mode === "G" ? "groups" : "distinct values";
          const sure = heavyTop ? heavyTop.count - heavyTop.error : 0;
          refuseAgg("reading the " + (mode === "G" ? "group keys" : "distinct values") + " alone (" + num(Math.round(secsK * 10) / 10) + " s) estimates about " + num(Math.round(estimate)) + " " + what +
            ", whose running totals come to about " + bytesText(total) + (answer ? " and whose answer, " + num(Math.round(estimate)) + " rows, about " + bytesText(answer) : "") + ". " +
            (Number.isFinite(P) ? "This page can hold " + bytesText(capacity) + " of totals at a time beside a decoded row group, so it would take " + num(P) + " passes over the file (" + bytesText(passBytes) + " read each, about " + num(Math.round((P * passBytes) / speed)) + " s at the speed the key pass measured), more than the " + MAX_SLICES + " allowed. "
              : "The answer alone does not fit beside a decoded row group in this page's " + bytesText(budget) + " memory budget. ") +
            (sure > 0.01 * Math.max(1, reads[0].rows.reduce((x, y) => x + y, 0)) ? "One key alone holds at least " + num(sure) + " rows. " : "") +
            "Group by a column with fewer distinct values, add a WHERE, use fewer or lighter metrics, or raise the memory.");
          return { refused: true };
        }
        let P = packed.P;
        const slices = packed.table;
        const note = (mode === "G" ? "groups" : "distinct values") + " split " + num(P) + " ways after a key-only pass (phase K, " + num(Math.round(secsK * 10) / 10) + " s)";
        progressStep(2, 0, note + "; reading the file again for each");
        const report = { passes: P, phaseK: Math.round(secsK * 1000), estimate: Math.round(estimate), mode, direct: !!direct, arenaMB: 0 };
        if (mode === "V") {
          inst.reset();
          const vst = newAggStreamKernel(q, cur.cols, inst, kp, { mode: AGG_SLICE.values, table: slices, k: 0 }, direct);
          let rows0 = 0;
          for (let k = 0; k < P; k++) {
            if (k > 0) vst.kernel.agg.setSlice(k);
            const rv = await foldPass(vst, "slice " + num(k + 1) + " of " + num(P) + ", ", Infinity);
            if (rv === "cancel" || rv === "decline") return { [rv]: true };
            if (rv === "over") {
              refuseAgg("phase K estimated " + num(P) + " slices of distinct values, and slice " + num(k + 1) + " still did not fit in " + bytesText(ceiling) + ". Use fewer distinct-count metrics, or raise the memory.");
              return { refused: true };
            }
            if (k === 0) rows0 = vst.rows;
            vst.kernel.agg.settle();
            report.arenaMB = Math.max(report.arenaMB, Math.round(inst.used() / 1048576));
          }
          vst.rows = rows0;
          let outCols;
          try { outCols = finishAggStream(vst); } catch (e) { if (e instanceof AggDecline) return { decline: true }; throw e; }
          return { done: true, outCols, rows: rows0, groupsOut: vst.kernel.agg.groups(), note, report };
        }
        let outCols = null, groupsOut = 0, rowsSeen = 0;
        for (let k = 0; k < P; k++) {
          inst.reset();
          const sst = newAggStreamKernel(q, cur.cols, inst, kp, { mode: AGG_SLICE.groups, table: slices, k }, direct);
          const rv = await foldPass(sst, "slice " + num(k + 1) + " of " + num(P) + ", ", Infinity);
          if (rv === "cancel" || rv === "decline") return { [rv]: true };
          if (rv === "over") {
            /* the estimate fell short for this slice: half its buckets become a slice of their own, and it is read again */
            const mine = [];
            for (let b = 0; b < AGG_BUCKETS; b++) if (slices[b] === k) mine.push(b);
            if (P >= MAX_SLICES || mine.length < 2) {
              refuseAgg("phase K planned " + num(P) + " slices and slice " + num(k + 1) + " still did not fit in " + bytesText(ceiling) + " (its keys are more than estimated). Group by a column with fewer distinct values, or raise the memory.");
              return { refused: true };
            }
            mine.sort((x, y) => sizes[y] - sizes[x]);
            mine.forEach((b, j) => { if (j % 2) slices[b] = P; });
            P++;
            report.passes = P;
            k--;
            continue;
          }
          report.arenaMB = Math.max(report.arenaMB, Math.round(inst.used() / 1048576));
          rowsSeen = sst.rows;
          let part;
          try { part = finishAggStream(sst); } catch (e) { if (e instanceof AggDecline) return { decline: true }; throw e; }
          if (!outCols) outCols = part;
          else for (let c = 0; c < outCols.length; c++) outCols[c].rows = rowsConcat(outCols[c].rows, part[c].rows);
          groupsOut = outCols[0] ? outCols[0].rows.length : 0;
        }
        return { done: true, outCols, rows: rowsSeen, groupsOut, note, report };
      };
      /* The kernels' fold: the groups live in an arena of their own, keyed by value or dictionary code instead of
         by a string per row. It starts optimistic, one pass as if everything fits (Spilly's rule: a key-only pass
         costs a read, so it is paid only when one pass would not fit). When the arena fills, phase K reads the keys
         alone, sizes every hash bucket, packs the buckets into slices that each fit, and says before any more work
         how many passes that is, or refuses with the numbers. A value the kernels cannot take as JS would hands the
         whole query to the JS fold below. */
      const kplan = aggKernelPlan(q, cur.cols);
      if (!kplan) KERNELS.counts.aggJs++;
      if (kplan) {
        const kr = await kernelSolve(kplan);
        if (kr.done) KERNELS.counts.aggKernel++;
        if (kr.decline) KERNELS.counts.aggDecline++;
        if (kr.cancel) { showMemNote("Cancelled: nothing was changed."); return; }
        if (kr.refused) return;
        if (kr.done) {
          progressStep(computeStep, 0.5, num(kr.groupsOut) + " group" + (kr.groupsOut === 1 ? "" : "s") + " from " + num(kr.rows) + " rows" + (kr.note ? " (" + kr.note + ")" : ""));
          await tick();
          state.agg = { sig: aggSignature(q), dataset, outCols: kr.outCols, rows: kr.rows, plan, ms: Math.round(performance.now() - t0), kernel: kr.report };
          showMemNote(null);
          runQuery();
          return;
        }
      }
      /* First try the whole thing in one pass. If the running totals outgrow the room, re-read the file in P
         hash slices instead: with mode "G" each slice holds only the groups whose key hashes into it and is
         finished (its answer rows kept, its totals let go) before the next; with mode "V" every group is kept
         but only the distinct values and mode candidates that hash into the slice are, one slice at a time.
         The file is a read-only store, so re-reading replaces spilling. P doubles until it fits, up to MAX_SLICES. */
      let P = 1, mode = null, outCols = null, rowsSeen = 0, groupsOut = 0, sliceNote = "";
      solve: for (;;) {
        const sliceLimit = (rows) => room - rows * (q.groupBy.length + q.metrics.length) * 16;
        outCols = null;
        groupsOut = 0;
        let st = newAggStream(q, cur.cols, P > 1 ? { P, k: 0, mode } : null);
        for (let k = 0; k < (mode === "G" ? P : 1); k++) {
          if (k > 0) st = newAggStream(q, cur.cols, { P, k, mode });
          const label = mode === "G" ? "slice " + num(k + 1) + " of " + num(P) + ", " : "";
          const limit = mode === "G" ? sliceLimit(groupsOut) : room;
          const r = await foldPass(st, label, limit);
          if (r === "cancel") { showMemNote("Cancelled: nothing was changed."); return; }
          if (r === "over") {
            if (P * 2 > MAX_SLICES) {
              refuseAgg("even split " + num(P) + " ways (each re-reading the file) its running totals (" + num(st.maps[0].size) + " groups so far, and the distinct values or " +
                "percentile values kept per group) were estimated at " + bytesText(st.track.bytes) + ", over what this page can hold beside a decoded row group (" + bytesText(room) +
                "). Group by a column with fewer distinct values, or use fewer or lighter metrics.");
              return;
            }
            if (P === 1) {
              /* the totals of the first pass tell what to slice: groups, or the values kept inside a few groups */
              mode = hasSetMetrics(q) && st.track.set >= st.track.group && st.track.group * 2 < room ? "V" : "G";
              if (mode === "G" && !q.groupBy.length) {      /* one group cannot be split by its key */
                refuseAgg("its running totals were estimated at " + bytesText(st.track.bytes) + ", over what this page can hold beside a decoded row group (" + bytesText(room) +
                  "), and with no GROUP BY there are no groups to split them by. Use fewer or lighter metrics.");
                return;
              }
              P = Math.max(2, Math.min(MAX_SLICES, 2 ** Math.ceil(Math.log2(Math.max(2, 1.5 * st.track.bytes / room)))));
            } else P *= 2;
            sliceNote = mode === "G" ? "groups split " + num(P) + " ways" : "distinct values split " + num(P) + " ways";
            progressStep(2, 0, sliceNote + "; reading the file again for each");
            continue solve;
          }
          if (mode === "V") {
            /* the first pass built every group; the rest add only the values of their slice */
            const rows0 = st.rows, matched0 = st.matched;
            endValueSlice(st);
            for (let v = 1; v < P; v++) {
              st.slice = { P, k: v, mode };
              st.rows = 0; st.matched = 0;
              const rv = await foldPass(st, "slice " + num(v + 1) + " of " + num(P) + ", ", room);
              if (rv === "cancel") { showMemNote("Cancelled: nothing was changed."); return; }
              st.rows = rows0; st.matched = matched0;
              if (rv === "over") { if (P * 2 > MAX_SLICES) { refuseAgg("even split " + num(P) + " ways its distinct values did not fit in " + bytesText(room) + ". Use fewer distinct-count metrics."); return; } P *= 2; continue solve; }
              endValueSlice(st);
            }
          }
          if (pct) {
            const rr = await refinePass(st, label, mode === "G" ? sliceLimit(groupsOut) : room);
            if (stop.asked) { showMemNote("Cancelled: nothing was changed."); return; }
            if (rr.over !== undefined) {
              if (P * 2 > MAX_SLICES || !q.groupBy.length) {
                refuseAgg("finding exact percentiles for " + num(st.maps[0].size) + " groups needs about " + bytesText(rr.over) +
                  " more than the running totals already hold, over what this page can hold beside a decoded row group (" + bytesText(room) +
                  "). Group by a column with fewer distinct values, or ask for fewer percentiles.");
                return;
              }
              mode = "G"; P = Math.max(2, P * 2); sliceNote = "groups split " + num(P) + " ways"; continue solve;
            }
          }
          rowsSeen = st.rows;
          const part = finishAggStream(st);
          if (!outCols) outCols = part;
          else for (let c = 0; c < outCols.length; c++) outCols[c].rows = rowsConcat(outCols[c].rows, part[c].rows);
          groupsOut = outCols[0] ? outCols[0].rows.length : 0;
          for (const m of st.maps) m.clear();
        }
        break;
      }
      progressStep(computeStep, 0.5, num(groupsOut) + " group" + (groupsOut === 1 ? "" : "s") + " from " + num(rowsSeen) + " rows" + (P > 1 ? " (" + sliceNote + ")" : ""));
      await tick();
      state.agg = { sig: aggSignature(q), dataset, outCols, rows: rowsSeen, plan, ms: Math.round(performance.now() - t0) };
      showMemNote(null);
      runQuery();          /* shows the kept answer; the browsing table is read back narrow, in the finally below */
      return;
    }
    if (agg && cost > budget) {
      showMemNote(budgetRefused("Not run over the whole file: reading " + num(groups.reduce((n, g) => n + g.rows, 0)) + " rows of " + num(cols.length) +
        " column" + (cols.length === 1 ? "" : "s") + " would take about " + bytesText(cost) + ", over this page's " + bytesText(budget) +
        " memory budget. Narrow it with a WHERE clause on a column the file is sorted or clustered by, or aggregate fewer columns."),
        [{ label: "Run on the " + num(cur.rowsLoaded) + " rows already read", run: () => { showMemNote(null); runQuery(); } }].concat(raiseActions(() => runWhole())));
      return;
    }

    /* the table on screen is about to be replaced, so what it holds is freed first: the old rows and
       the new ones are never in memory together (if this is cancelled or fails, the view is read back) */
    if (heldBytes(dataset, cur) > 0) { releaseRows(cur); state.view = null; needRestore = true; }
    progressStep(2, 0, "row group 1 of " + num(groups.length));
    await tick();
    await loadMore(dataset, table, wantRows, (_pi, _gi, ci, n) => {
      progressStep(2, (table.groupsLoaded + ci / n) / Math.max(1, groups.length),
        "row group " + num(Math.min(groups.length, table.groupsLoaded + 1)) + " of " + num(groups.length) + ", column " + num(ci + 1) + " of " + num(n));
    });
    if (stop.asked) { showMemNote("Cancelled: nothing was changed."); return; }

    progressStep(3, 0.5, num(table.rowsLoaded) + " rows in memory");
    await tick();
    state.table = table;
    needRestore = false;
    if (state.display.order.length !== table.cols.length) state.display = newDisplay(table.cols);
    renderMeta();
    updateButtons();
    if (capped && table.truncated) {
      showMemNote("Loaded " + num(table.rowsLoaded) + " of the " + num(table.scan ? table.scan.rows : dataset.numRows) + " rows that could match and stopped: the next row group would not fit this page's " +
        bytesText(budget) + " memory budget. Every summary and aggregate still covers the whole file. Add a WHERE on a column the file is clustered by, or hide columns you do not need (Columns), or raise the memory.",
        budgetActions(() => runWhole()));
    } else showMemNote(null);
    runQuery();
  } catch (e) {
    showError(e);
  } finally {
    busy(false);
    /* in the finally, not after it: a cancelled run leaves the try block by return, and would skip this */
    if (needRestore) await restoreBrowse(dataset);
  }
}

/**
 * The line under the query bar: what the answer on screen covers. It says so every time, because
 * an answer about the first quarter of a percent of a file reads exactly like an answer about all of it.
 */
export function describeScope() {
  const t = state.table, d = state.dataset, q = state.query;
  if (!t || !d) { showPlan(""); return; }
  const total = d.numRows, read = t.rowsLoaded;
  const pctRead = total ? Math.min(100, (read / total) * 100) : 100;
  const share = pctRead >= 10 ? Math.round(pctRead) : pctRead >= 1 ? pctRead.toFixed(1) : pctRead.toFixed(2);
  if (!(q && q.active)) {
    showPlan(read < total ? "Showing the first <b>" + num(read) + "</b> of " + num(total) + " rows (" + share + "%). <b>Run</b> searches the whole file." : "");
    return;
  }
  const kept = aggKept();
  if (kept) {
    showPlan("<b>Whole file.</b> " + (kept.plan ? "Aggregated over " + planReport(kept.plan) + "." : "Searched all " + num(kept.rows) + " rows."));
    return;
  }
  if (t.topk) {
    const names = q.sort.map((s) => (t.cols[s.ci] ? t.cols[s.ci].name : "") + (s.dir === "DESC" ? " descending" : "")).filter(Boolean).join(", ");
    showPlan("<b>Whole file.</b> The " + num(t.rowsLoaded) + " first rows by " + esc(names) + " of " + num(t.topk.seen) + " that match, found by reading only the sort" +
      (q.filters.length ? " and WHERE" : "") + " columns of " + num(t.topk.groups) + " row group" + (t.topk.groups === 1 ? "" : "s") + " in " + num(t.topk.ms) + " ms" +
      (t.scan && t.scan.total > t.scan.kept ? " (" + num(t.scan.total - t.scan.kept) + " more ruled out by the footer)" : "") + ".");
    return;
  }
  if (t.scan) {
    const agg = q.mode === "agg";
    const more = t.truncated ? " Showing matches from the first " + num(t.groupsLoaded) + " of them; <b>Load more</b> reads on." : "";
    showPlan("<b>Whole file.</b> " + (agg ? "Aggregated over " : "") + planReport(t.scan) + "." + (agg ? "" : more));
    return;
  }
  if (read >= total) { showPlan("<b>Whole file.</b> Searched all " + num(total) + " rows."); return; }
  if (q && q.active && q.mode === "agg") {
    /* an aggregate over the loaded rows only: the whole-file run was refused, and the message above says why */
    showPlan("<em>Only the " + num(read) + " rows read so far (" + share + "% of the file), not the whole file.</em> The whole-file run did not fit this page's memory budget.");
    return;
  }
  if (q && q.active) {
    /* a query was run and this is as many rows as fit: saying "use Run" would be telling someone to do what they just did */
    if (q.limit != null && read >= q.limit) { showPlan("<b>Whole file.</b> The first " + num(q.limit) + " rows (LIMIT " + num(q.limit) + ")."); return; }
    showPlan("<em>Showing the first " + num(read) + " of " + num(total) + " rows (" + share + "%): all this page's memory budget holds.</em> " +
      "A <b>WHERE</b>, a sort or an aggregate is answered over the whole file.");
    return;
  }
  showPlan("<em>Only the " + num(read) + " rows read so far (" + share + "% of the file), not the whole file.</em> " +
    "Use <b>Run</b> to search all of it" + (t.truncated ? ", or Load more to read further" : "") + ".");
}
export function showPlan(html) {
  renderLoadBar();
  const el = $("qplan");
  el.innerHTML = html;
  el.hidden = !html;
}
/** A scanned table holds only the rows that could match, so leaving the
    query behind means reading the file again the ordinary way. */
export async function unscan() {
  const dataset = state.dataset;
  if (!dataset || !state.table || !state.table.scan) return;
  busy(true, "reading the file again…");
  await new Promise((r) => setTimeout(r, 0));
  try {
    const table = newTable(dataset);
    table.slice = true;
    await loadMore(dataset, table, FIRST_ROWS);
    state.table = table;
    setView(baseView(table));
    renderMeta();
    updateButtons();
    describeScope();               /* it described the scanned table until this read finished */
  } catch (e) { showError(e); } finally { busy(false); }
  await regrow();
}
