// The memory budget: how many bytes of decoded cells the page is willing to
// hold, an estimate of what decoding a row group costs, and the planning that
// keeps a load inside it. Nothing here touches the page; it reads the footer's
// own numbers and answers "will this fit?" before anything is decoded, so a file
// that would not fit is narrowed or refused with a reason rather than left to
// take the tab down.
//
// What is held is measured, not estimated: the bytes of the column batches and
// typed arrays the rows sit in. What a read will cost before it happens is
// estimated per cell, from costs measured with the stress harness
// (docs/stress-test.md, the calibrate scenario), rounded up and multiplied by
// SAFETY for the buffers a decode holds while it runs, because underestimating
// is the expensive mistake.

import { rowsHeldBytes } from "../../../domain/values/index.js";
import { pageKernelReady } from "../../../infrastructure/kernels/pages.js";
import { rangeCount } from "../../../infrastructure/parquet/encoding.js";
import { groupSelection } from "../../../infrastructure/sources/columns.js";
import { chunkFor } from "../../../infrastructure/workers/workers.js";
import { traceFor } from "../../ports/index.js";

export const MB = 1048576;
/* the pricing in the console: a debug line per decision priced, never per group or column priced on the way */
const budgetTrace = traceFor("engine");

/**
 * The sentence of a refusal for want of memory, as the person reads it (a note with its numbers), also written to the
 * console as the engine's warning in the same words; returns the sentence. A thrown `Refusal` is said by showError.
 * @param {string} text
 * @returns {string}
 */
export function budgetRefused(text) {
  budgetTrace.warn(text);
  return text;
}

/**
 * "This would not fit" is an answer, not a bug: it is shown to the person like any other
 * error, but it is not logged to the console as one.
 */
export class Refusal extends Error {
  constructor(message) { super(message); this.name = "Refusal"; }
}
/** Bytes per decoded cell, by the kind of column, measured. */
export const CELL = { fixed: 20, dictionary: 16, decimal: 120, nested: 120, unknown: 32, stringBase: 180, stringPerByte: 2,
  /* a date or timestamp is converted per row whatever its encoding, so a dictionary saves nothing; a list costs a base and a share per element */
  temporal: 48, nestedBase: 70, nestedPerElement: 18 };
/**
 * Bytes per decoded cell when the page kernels decode into column batches (P7, decision 5), measured with the
 * stress harness's calibrate scenario on a 2 M-row file of every kind (tools/generators/big-fixture.py --extra), one 1 M-row group
 * per kind, after decoding with the kernels. Measured: doubles 8.5, int64 counts 4.5, float32 4.5, int32 and text
 * through a dictionary 4.7 and 4.4, booleans 0.6, short plain text (8 characters) 17.9, decimal(12,2) 18.9 and
 * decimal(38,10) 20.0, a struct's fields 6.8, list<int32> of about 10 elements 54 and list<string> of about 4.5
 * elements 90 per row. Timestamps (14.8) and dates (5.3) were measured on too few cells to judge (under the harness's
 * 40 MB line), so they are priced at twice an int64; long text was not measured, so it keeps the JS per-byte cost.
 */
export const CELL_BATCH = { fixed: 10, dictionary: 8, decimal: 24, nested: 40, unknown: 32, stringBase: 24, stringPerByte: 2,
  temporal: 16, nestedBase: 24, nestedPerElement: 16 };
/** The per-cell costs that describe how this realm decodes: column batches where the page kernels run, JS values otherwise. */
export function cellCosts() {
  return pageKernelReady() ? CELL_BATCH : CELL;
}
/**
 * Estimates are multiplied by this. The per-cell costs above are what a decoded value keeps once
 * decoding is done; what takes a tab down is the peak while it is happening, when a row group's
 * buffers and the arrays built from them are alive together. Measured on a 200-column file, the
 * peak was about twice what the estimate of the retained size gave.
 */
export const SAFETY = 2;

/**
 * The most decoded data the page will hold, in bytes. About a quarter of what a tab can
 * comfortably use: the estimate is not exact, decoding needs headroom for its own buffers,
 * and the rest of the page has to live somewhere too. navigator.deviceMemory (Chromium
 * only, coarse, capped at 8) scales it down on small machines; a stored setting
 * ("paris-parquet-memory-mb") or setBudgetMB() overrides it.
 */
let override = null;
export function setBudgetMB(mb) { override = mb == null ? null : Math.max(0.0001, +mb); }
/* what the start-up probe found (kernelMemoryCeiling): the bytes it asked for and the bytes this browser granted */
let probed = null;
/**
 * Records what the start-up probe found: it grows a block of memory toward the budget, and where the browser
 * grants less (iOS Safari), the budget is held to what it granted.
 * @param {number | null} asked the bytes the probe grew toward
 * @param {number | null} granted the bytes it reached
 */
export function setMemoryCeiling(asked, granted) { probed = asked > 0 && granted >= 0 ? { asked, granted } : null; }
/** @returns {{asked: number, granted: number} | null} what the probe found, or null before it ran (or where it could not) */
export function memoryCeiling() { return probed; }
/* the most the budget may be: what the probe found the browser grants, where it granted less than it was asked */
const grantedMB = () => (probed && probed.granted < probed.asked ? Math.max(64, Math.floor(probed.granted / MB)) : Infinity);
/* what the machine's reported memory suggests, in MB */
function suggestedMB() {
  const gb = typeof navigator !== "undefined" ? navigator.deviceMemory : undefined;
  return gb ? Math.max(512, Math.min(2048, gb * 256)) : 1536;
}
/** The budget when nothing has been chosen, in MB: what the machine's reported memory suggests, within what the browser grants. */
export function defaultBudgetMB() {
  return Math.min(suggestedMB(), grantedMB());
}
/** The budget asked for, before what the browser grants holds it back: the one chosen, or the suggested one, in bytes. */
export function wantedBudgetBytes() {
  if (override != null) return override * MB;
  const chosen = chosenBudgetMB();
  return (chosen != null ? chosen : suggestedMB()) * MB;
}
/** The budget the person chose in the page ("paris-parquet-memory-mb"), in MB, or null for the default. */
export function chosenBudgetMB() {
  try {
    const v = +localStorage.getItem("paris-parquet-memory-mb");
    return v >= 64 ? v : null;
  } catch (_e) { return null; }
}
export function chooseBudgetMB(mb) {
  override = null;
  try { if (mb == null) localStorage.removeItem("paris-parquet-memory-mb"); else localStorage.setItem("paris-parquet-memory-mb", String(mb)); } catch (_e) { /* not remembered */ }
}
export function budgetBytes() {
  if (override != null) return override * MB;
  return Math.min(wantedBudgetBytes() / MB, grantedMB()) * MB;
}

/**
 * What the browser keeps for the page and for each decoding worker whatever they hold, in MB above an empty tab:
 * their code, compiled, and the browser's own structures for a page (the drawing process's share included) or a worker.
 * The budget does not govern it, and the gauge's account leaves it out; the gauge says it in words. Measured with the
 * stress harness on an Apple M4 (docs/stress-test.md, "The browser's own cost"), page and workers alike since each
 * worker runs a script of its own; an engine not listed was not measured.
 */
export const BROWSER_OWN_MB = { chromium: { page: 65, worker: 5 }, webkit: { page: 110, worker: 3 } };

/** The engine this page runs in, as BROWSER_OWN_MB names them, or null for one it does not know. */
export function browserEngine() {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  if (/Firefox\//.test(ua)) return "gecko";
  if (/Chrom(?:e|ium)\//.test(ua)) return "chromium";
  if (/AppleWebKit\//.test(ua)) return "webkit";
  return null;
}

/**
 * The browser's own cost for the page and `workers` decoding workers, in bytes, in this engine; null where it was not
 * measured.
 * @param {number} workers
 * @returns {number | null}
 */
export function browserOwnBytes(workers) {
  const own = BROWSER_OWN_MB[browserEngine()];
  return own ? (own.page + own.worker * workers) * MB : null;
}

/**
 * What one decoded cell of this column costs, from what the footer says about its chunk.
 * `type` is the physical type, `meta` the column chunk's metadata.
 */
export function cellBytes(spec, type, meta, groupRows, cell = cellCosts()) {
  if (!spec) return cell.unknown;
  if (spec.nested) {
    /* the footer says how many leaf values the chunk holds for how many rows, so a long list is priced as one */
    const per = groupRows && meta && meta.numValues ? meta.numValues / groupRows : 0;
    return Math.max(cell.nested, Math.ceil(cell.nestedBase + cell.nestedPerElement * per));
  }
  if (spec.decimal) return cell.decimal;
  if (spec.kind === "temporal") return cell.temporal;
  return cellBytesPlain(type, meta, cell);
}
/**
 * Whether a chunk's data pages are mostly dictionary-encoded. A writer starts a dictionary and falls back to
 * plain when it grows too big, so a chunk can list a dictionary encoding while nearly every value is stored
 * (and decoded) as a full value: what the pages actually used decides, where the footer says.
 */
function mostlyDictionary(meta) {
  const listed = !!(meta && meta.encodings && (meta.encodings.indexOf("RLE_DICTIONARY") >= 0 || meta.encodings.indexOf("PLAIN_DICTIONARY") >= 0));
  if (!listed || !meta.encodingStats || !meta.encodingStats.length) return listed;
  let dict = 0, all = 0;
  for (const s of meta.encodingStats) {
    if (s.pageType !== "DATA_PAGE" && s.pageType !== "DATA_PAGE_V2") continue;
    all += s.count;
    if (s.encoding === "RLE_DICTIONARY" || s.encoding === "PLAIN_DICTIONARY") dict += s.count;
  }
  return all ? dict / all >= 0.5 : listed;
}
function cellBytesPlain(type, meta, cell) {
  const dict = mostlyDictionary(meta);
  if (type === "BYTE_ARRAY" || type === "FIXED_LEN_BYTE_ARRAY") {
    if (dict) return cell.dictionary;      /* a row holds a reference to a string the dictionary already owns */
    const n = meta && meta.numValues ? meta.numValues : 0;
    const avg = n ? Math.min(1024, Math.max(0, meta.totalUncompressedSize / n - 4)) : 16;
    return cell.stringBase + cell.stringPerByte * avg;
  }
  return dict ? cell.dictionary : cell.fixed;
}

/** Bytes to hold `rows` values of column `col` from one row group, rounded up. */
export function columnGroupBytes(part, rg, col, rows) {
  if (col.partKey !== undefined) return rows * 8;
  const chunk = chunkFor(rg, col.key);
  const leaf = part.leafByPath.get(col.key);
  return Math.ceil(rows * cellBytes(col.spec, leaf ? leaf.type : null, chunk ? chunk.meta : null, rg.numRows) * SAFETY);
}

/**
 * The row groups a load of about `maxRows` more rows would read, in the order loadMore reads
 * them and skipping what a scan plan ruled out: [{ pi, gi, rows }].
 */
export function groupsAhead(dataset, table, maxRows) {
  const out = [];
  let added = 0;
  let pi = table.nextPart, gi = table.nextGroup;
  while (pi < dataset.parts.length && added < maxRows) {
    const groups = dataset.parts[pi].meta.rowGroups;
    if (gi >= groups.length) { pi++; gi = 0; continue; }
    const sel = groupSelection(dataset, table, pi, gi);     /* the plan's rows, less any deleted ones */
    if (sel === undefined) { gi++; continue; }
    let rows = sel ? rangeCount(sel) : groups[gi].numRows - (pi === table.nextPart && gi === table.nextGroup ? table.nextRow || 0 : 0);
    if (!sel && table.slice && !table.plan) rows = Math.min(rows, maxRows - added);     /* what loadMore will actually take */
    out.push({ pi, gi, rows });
    added += rows;
    gi++;
  }
  return out;
}

/** Estimated bytes to decode the given columns of the given groups. */
export function groupsBytes(dataset, table, groups, columns) {
  let bytes = 0;
  for (const g of groups) {
    const part = dataset.parts[g.pi], rg = part.meta.rowGroups[g.gi];
    for (const ci of columns) bytes += columnGroupBytes(part, rg, table.cols[ci], g.rows);
  }
  return bytes;
}

/** What one decoded cell of a column is estimated to cost, from the first row group's description of it. */
export function cellCost(dataset, col) {
  if (col.partKey !== undefined) return 8;
  if (col.costPerCell === undefined) {
    const part = dataset.parts[0], rg = part ? part.meta.rowGroups[0] : null;    /* a joined table has no file behind it */
    const chunk = rg ? chunkFor(rg, col.key) : null;
    const leaf = part ? part.leafByPath.get(col.key) : null;
    col.costPerCell = Math.ceil(cellBytes(col.spec, leaf ? leaf.type : null, chunk ? chunk.meta : null, rg ? rg.numRows : 0) * SAFETY);
  }
  return col.costPerCell;
}
/** What `rows` more rows of the given columns are estimated to cost once decoded. */
export function rowsBytes(dataset, table, columns, rows) {
  let bytes = 0;
  for (const ci of columns) bytes += rows * cellCost(dataset, table.cols[ci]);
  return bytes;
}
/**
 * What the decoded rows the table holds take now: the bytes of the batches and typed arrays behind them, measured, and
 * for rows held as JS values (decoded by the JS reader, or made by an operator) what such a value was measured to cost.
 */
export function heldBytes(dataset, table) {
  let bytes = 0;
  for (let ci = 0; ci < table.cols.length; ci++) {
    const col = table.cols[ci];
    if (col.rows.length) bytes += rowsHeldBytes(col.rows, jsCellCost(dataset, col));
  }
  return bytes;
}
/** What one row of a column costs held as a JS value, from the first row group's description of it. */
function jsCellCost(dataset, col) {
  if (col.partKey !== undefined) return 8;
  if (col.jsCostPerCell === undefined) {
    const part = dataset.parts[0], rg = part ? part.meta.rowGroups[0] : null;
    const chunk = rg ? chunkFor(rg, col.key) : null;
    const leaf = part ? part.leafByPath.get(col.key) : null;
    col.jsCostPerCell = Math.ceil(cellBytes(col.spec, leaf ? leaf.type : null, chunk ? chunk.meta : null, rg ? rg.numRows : 0, CELL));
  }
  return col.jsCostPerCell;
}

/**
 * Which of `columns` (in priority order) fit in `budget` for the given groups. Always keeps
 * at least the first, since a file with nothing decoded shows nothing, and says so if even
 * that one does not fit.
 */
export function fitColumns(dataset, table, columns, groups, budget) {
  const keep = [], drop = [];
  let used = 0;
  for (const ci of columns) {
    const cost = groupsBytes(dataset, table, groups, [ci]);
    if (!keep.length || used + cost <= budget) { keep.push(ci); used += cost; } else drop.push(ci);
  }
  budgetTrace.on && budgetTrace.debug("priced the first read: " + keep.length + " of " + columns.length + " columns, about " + bytesText(used) + " of the " + bytesText(budget) + " budget, " + groups.length + " row groups");
  return { keep, drop, bytes: used, over: keep.length === 1 && used > budget };
}

/**
 * How many of the coming groups can be loaded and still leave the held total under `budget`,
 * for the columns the table is decoding. `all` says whether every one of them fits.
 */
export function affordableGroups(dataset, table, groups, columns, budget) {
  const held = heldBytes(dataset, table);
  let used = held, n = 0, rows = 0;
  for (const g of groups) {
    const cost = groupsBytes(dataset, table, [g], columns);
    if (used + cost > budget) break;
    used += cost; n++; rows += g.rows;
  }
  budgetTrace.on && budgetTrace.debug("priced a read: " + n + " of " + groups.length + " row groups (" + rows.toLocaleString("en-US") + " rows) of " + columns.length + " columns fit, about " +
    bytesText(used) + " with the " + bytesText(held) + " held, of the " + bytesText(budget) + " budget");
  return { groups: n, rows, bytes: used, all: n === groups.length };
}

/** Estimated bytes to decode the given columns for every row group the table has already read. */
export function fillBytes(dataset, table, columns) {
  let bytes = 0;
  for (const ci of columns) {
    const col = table.cols[ci];
    for (let r = col.filled; r < table.reads.length; r++) {
      const read = table.reads[r];
      const part = dataset.parts[read.pi];
      bytes += columnGroupBytes(part, part.meta.rowGroups[read.gi], col, read.rows);
    }
  }
  return bytes;
}

/**
 * Which of the columns the page is about to fill in (behind the reads the table has already
 * made) still fit in `budget` beside what it holds. Whatever does not fit is `drop`.
 */
export function fitFill(dataset, table, columns, budget) {
  const keep = [], drop = [];
  let used = heldBytes(dataset, table);
  for (const ci of columns) {
    const cost = fillBytes(dataset, table, [ci]);
    if (used + cost <= budget) { keep.push(ci); used += cost; } else drop.push(ci);
  }
  budgetTrace.on && columns.length && budgetTrace.debug("priced a fill: " + keep.length + " of " + columns.length + " columns for the rows read fit, about " + bytesText(used) + " of the " + bytesText(budget) + " budget");
  return { keep, drop, bytes: used };
}

/**
 * Estimated bytes to hold every row of `columns`, from wherever `table` has read to, plus what it
 * already holds. For the operations that need whole files at once (a join).
 */
export function loadAllBytes(dataset, table, columns) {
  return heldBytes(dataset, table) + groupsBytes(dataset, table, groupsAhead(dataset, table, Infinity), columns);
}

/** Null if reading all of it fits `budget`; otherwise the sentence that says why not, and what to do. */
export function loadAllRefusal(what, bytes, budget, advice) {
  if (bytes <= budget) return null;
  return "Not run: reading every row of " + what + " would take about " + bytesText(bytes) + " once decoded, over this page's " +
    bytesText(budget) + " memory budget. " + advice;
}

export function bytesText(n) {
  if (n >= 1024 * MB) return (n / (1024 * MB)).toFixed(n >= 10 * 1024 * MB ? 0 : 1) + " GB";
  return Math.max(1, Math.round(n / MB)) + " MB";
}
