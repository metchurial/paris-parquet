// The relations the page derived and holds in memory (a script's result and the parts it is made of, the session's
// temp tables), listed on the left and put back on screen from there; and the key-first join below, which
// tests/integration/check-joins.mjs and tests/browser/files/key-join.mjs reach as window.PARIS.joinKernel.

import { adoptDataset } from "../../../bootstrap/main.js";
import { BitRank, FactorizedJoin, KeyRows, packBuckets, transferPays } from "../../../domain/join/index.js";
import { rowsReader } from "../../../domain/values/index.js";
import { AGG_BUCKETS, AGG_DOMAIN, AggDecline, AggFull, AggInstance, aggDomOfSpec, KernelSketch } from "../../../infrastructure/kernels/aggregate.js";
import { BLOOM_BITS_PER_KEY, JOIN_NONE, KernelBloom, KernelJoinKeys } from "../../../infrastructure/kernels/join.js";
import { KERNELS, kernelArena } from "../../../infrastructure/kernels/loader.js";
import { bitsToIndex } from "../../../infrastructure/kernels/predicates.js";
import { $, groupSelection, loadMore, readSelected } from "../../../infrastructure/sources/columns.js";
import { newTable } from "../../../infrastructure/sources/dataset.js";
import { renderQuery, renderQueryColumns } from "../../../interface/builder/query-builder.js";
import { baseView, esc, newDisplay, num, setView, state } from "../../../interface/grid/view.js";
import { tableChanged } from "../../../interface/panels/explore.js";
import { renderMeta } from "../../../interface/panels/metadata.js";
import { databaseOf } from "../../ports/index.js";
import { budgetBytes, bytesText, groupsAhead, groupsBytes, MB, Refusal } from "../budget/index.js";
import { newQuery, textOf } from "../builder/index.js";
import { chunkBounds, planScan } from "../scan/index.js";

/**
 * Told when a derived relation is put back on screen (the panel on the left marks it). The panel is built later than
 * this module (see the manifest in tools/build/compose.mjs), so it registers itself here rather than being imported.
 */
export const derivedHooks = { onOpen: null };

/**
 * Every relation the page derived this load, in the order they were made, each a table like any other -- already
 * whole, in memory, no file behind it -- so the panel on the left can list them and hand one back to be opened.
 * `kind` says which: a script's result ("script") or a temp table ("temp"); a part of a script result has a `parent`.
 */
export const joined = [];

/**
 * The order of the tables at the top of the list on the left (not their parts): ids, top first. A table new to the list
 * goes on top and pushes the others down; the tables one run makes at once (a script's temp tables) go on top together,
 * in the order they were made. A re-run of the same statement keeps its place. Dragging a row moves it (moveJoined).
 */
const joinedOrder = [];
let freshAt = 0, freshing = false;
function placeOnTop(id) {
  if (joinedOrder.includes(id)) return;
  joinedOrder.splice(freshAt++, 0, id);
  /* what one synchronous run registers is one batch: the next one starts on top again */
  if (!freshing) { freshing = true; queueMicrotask(() => { freshAt = 0; freshing = false; }); }
}
/** The tables at the top of the list (no part), in the order the list shows them. */
export function joinedInOrder() {
  const top = joined.filter((j) => !j.parent);
  const at = (j) => { const i = joinedOrder.indexOf(j.id); return i < 0 ? -1 : i; };
  return top.sort((a, b) => at(a) - at(b));
}
/**
 * Moves a table of the list to just before (or, with `after`, just after) another; its parts go with it, since they are
 * drawn under it. Returns whether anything moved.
 * @param {string} id
 * @param {string} target
 * @param {boolean} after
 */
export function moveJoined(id, target, after) {
  if (id === target) return false;
  for (const j of joinedInOrder()) if (!joinedOrder.includes(j.id)) joinedOrder.push(j.id);
  const from = joinedOrder.indexOf(id);
  if (from < 0 || !joinedOrder.includes(target)) return false;
  joinedOrder.splice(from, 1);
  const to = joinedOrder.indexOf(target) + (after ? 1 : 0);
  joinedOrder.splice(to, 0, id);
  return true;
}

/** The file on screen before a derived relation was put there: closing that relation goes back to it. */
let before = null;

/**
 * Puts a derived relation back on screen, from the panel's list of them; the rows of a script result are the whole
 * answer, so nothing here is re-read.
 */
export function openJoined(id) {
  const j = joined.find((x) => x.id === id);
  if (!j) return;
  /* a part a script result is made of is materialised on the first click, by running the statement again for just that part */
  if (j.ensure && !j.loaded) { j.ensure().then((ok) => { if (ok) openJoined(id); }); return; }
  if (!before && state.table && state.dataset.parts.length) before = { dataset: state.dataset, table: state.table, name: partsName(state.dataset) };
  adoptDerived(j.dataset, j.table, j.name);
  if (derivedHooks.onOpen) derivedHooks.onOpen();
}
/** One of the parts a derived table is made of (a CTE, a derived table, a subquery): it stays in the SQL view when opened from it. */
export function isPart(id) {
  return joined.some((x) => x.id === id && x.parent);
}
/**
 * A part's lineage among the parts of its derived table: `up` is every part it reads, directly or through another (its
 * children, and a CTE another part made first), `down` every part that reads it, up to the result. The tree hangs a CTE
 * under its first reader only; this follows every read. Null unless the table is a part.
 */
export function partLineage(table) {
  const center = joined.find((j) => j.table === table);
  /* the result itself reads every part: marking them all would say nothing, so only a part has a lineage */
  if (!center || !center.parent) return null;
  let root = center;
  while (root.parent) root = joined.find((j) => j.id === root.parent) || { id: root.parent };
  const family = joined.filter((j) => j.id === root.id || j.id.startsWith(root.id + ">"));
  const reads = new Map(family.map((j) => [j.id, new Set(j.reads || [])]));
  for (const j of family) if (j.parent && reads.has(j.parent)) reads.get(j.parent).add(j.id);
  const readers = new Map(family.map((j) => [j.id, new Set()]));
  for (const [id, set] of reads) for (const r of set) if (readers.has(r)) readers.get(r).add(id);
  const reach = (edges) => {
    const seen = new Set(), todo = [center.id];
    while (todo.length) for (const n of edges.get(todo.pop()) || []) if (!seen.has(n)) { seen.add(n); todo.push(n); }
    seen.delete(center.id);
    return seen;
  };
  return { center, family: new Set(family.map((j) => j.id)), up: reach(reads), down: reach(readers) };
}
/** Adds or replaces a derived relation in the list (a script result or a temp table); `id` is stable per source. */
export function registerDerived(entry) {
  const at = joined.findIndex((x) => x.id === entry.id);
  /* a re-run of a script result drops the parts it was made of before the new ones come */
  if (at >= 0 && entry.kind === "script") for (let i = joined.length - 1; i >= 0; i--) if (joined[i].parent && (joined[i].id.startsWith(entry.id + ">"))) joined.splice(i, 1);
  if (at >= 0) {
    const was = joined[at];
    /* a name the person gave it outlives a re-run of the same statement */
    if (was.renamed) { entry.renamed = was.renamed; entry.table.joinFrom = was.renamed; entry.label = was.renamed + " · " + entry.label.split(" · ").slice(1).join(" · "); entry.name = entry.name.replace(/^derived \d+/, was.renamed); }
    joined[at] = entry;
  } else joined.push(entry);
  if (!entry.parent) placeOnTop(entry.id);
}

/**
 * Closes a derived table: it leaves the list with the parts it is made of, and the memory they hold goes with them.
 * One on screen gives way to the file that was open before it, when there was one. Returns the entries that went.
 */
export function closeDerived(id) {
  const drop = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const j of joined) if (j.parent && drop.has(j.parent) && !drop.has(j.id)) { drop.add(j.id); grew = true; }
  }
  const gone = joined.filter((j) => drop.has(j.id));
  for (let i = joined.length - 1; i >= 0; i--) if (drop.has(joined[i].id)) joined.splice(i, 1);
  for (let i = joinedOrder.length - 1; i >= 0; i--) if (drop.has(joinedOrder[i])) joinedOrder.splice(i, 1);
  if (gone.some((j) => j.table === state.table) && before) {
    const { dataset, table, name } = before;
    before = null;
    /* a real file again -- adoptDataset knows how to show it (row groups, its footer and all) */
    adoptDataset(dataset, table, name, dataset.parts.length > 1);
  }
  return gone;
}

/** A file's name as the page shows it: its path, or how many files a folder read as one table holds. */
function partsName(dataset) {
  return dataset.parts.length > 1 ? dataset.parts.length + " files" : dataset.parts[0].path;
}

/** A derived relation as the table on screen: the grid, the builder and the SQL view take it like any file's. */
function adoptDerived(dataset, table, description) {
  state.dataset = dataset;
  /* a derived relation has no parts and no footer: nothing for renderMeta() to read */
  state.src = dataset.parts.length ? dataset.parts[0].src : null;
  state.meta = dataset.reference || null;
  state.table = table;
  state.display = newDisplay(table.cols);
  setView(baseView(table));
  state.query = newQuery();
  $("qstat").textContent = "";
  renderQueryColumns();
  renderQuery();
  renderMeta();
  $("fileline").innerHTML = "<b>" + esc(description) + "</b> &middot; " +
    num(table.rowsLoaded) + " rows x " + num(table.cols.length) + " cols";
  tableChanged();                    /* the SQL view takes it too */
}

/* The key-first join (the key-first memo, phase K item 4 and phase P items 2 to 4). The smaller side's keys are
   numbered in a key table in the kernels' arena, with a Bloom filter of them; the larger side (the root of the
   transfer tree: the largest input) streams its key columns past the filter and looks the survivors up. What is kept
   is row ids by key on both sides (domain/join KeyRows), never the pairs: the result's size is exact before any row of
   it is read, and a page of it is the rows on that page, fetched by row ranges. When the key table would not fit, the
   keys alone are read first (phase K: a sketch of their hash buckets) and packed into slices that each fit; each slice
   reads both sides' key columns again rather than writing anything down. */

/** The most passes a sliced join may take: each reads both sides' key columns again. */
const KJ_MAX_SLICES = 64;
/** The share of the budget the key table and the smaller side's row ids may take. */
const KJ_TABLE_SHARE = 0.4;
/** Rows of one key kept as ids at most, as a share of the budget: a heavy key's later rows are found by re-reading. */
const KJ_HEAVY_SHARE = 0.05;
/* what one key costs in a key table beside its row ids: its record, its slots at a load of 3/4, the blocks a doubled
   partition left behind (aggregate.cpp), with the sketch's distinct estimate taken a quarter high */
const KJ_KEY_BYTES = 80;
const KJ_ID_BYTES = 12;
/* the least arena a key table can work in: a call stages up to 2^18 rows of keys and their key numbers beside it */
const KJ_MIN_ARENA = 8 * MB;
const KJ_STAGING = 2 * MB;

/**
 * The kernels' domains of the key pairs on each side, or null where the kernels cannot key both sides alike: the
 * domain of a pair is its two columns' common one (an integer column against a double column is keyed as doubles).
 */
function kjDomains(aCols, bCols, pairs) {
  const out = [];
  for (const [ai, bi] of pairs) {
    const a = aCols[ai], b = bCols[bi];
    if (!a || !b) return null;
    const da = aggDomOfSpec(a.spec), db = aggDomOfSpec(b.spec);
    if (!da || !db) return null;
    /* a partition column's rows are the values its path gives, not a stored batch */
    const own = (d, c) => (c.partKey !== undefined ? { ...d, values: true } : d);
    if (da.domain === db.domain && (da.domain !== AGG_DOMAIN.dec || da.scale === db.scale)) { out.push([own(da, a), own(db, b)]); continue; }
    const num = (d) => d.domain === AGG_DOMAIN.int || d.domain === AGG_DOMAIN.float;
    if (num(da) && num(db) && !da.transform && !db.transform) { out.push([own({ ...da, domain: AGG_DOMAIN.float }, a), own({ ...db, domain: AGG_DOMAIN.float }, b)]); continue; }
    return null;
  }
  return out;
}

/** One input of the join: where its rows come from, and the global id of each row group's first row. */
function kjSide(input, keyCis, doms) {
  const dataset = input.dataset, table = input.table;
  const side = { dataset, table, keyCis, doms, name: input.name, materialized: !dataset.parts.length, starts: null, groups: null, n: 0 };
  if (side.materialized) { side.n = table.rowsLoaded; return side; }
  const groups = [], starts = [];
  let at = 0;
  dataset.parts.forEach((part, pi) => { part.meta.rowGroups.forEach((rg, gi) => { groups.push({ pi, gi }); starts.push(at); at += rg.numRows; }); });
  side.groups = groups;
  side.starts = Float64Array.from(starts);
  side.startOf = new Map(groups.map((g, i) => [g.pi + ":" + g.gi, starts[i]]));
  side.n = at;
  return side;
}

/**
 * The key columns of a side, a row group at a time (the plan's row groups and rows only): each batch's rows, its first
 * row's global id, or each row's id where the read took row ranges, and its number in the order of the scan (what a
 * heavy key's rows are re-read by).
 */
async function* kjScan(side, plan) {
  if (side.materialized) {
    yield { keyRows: side.keyCis.map((ci) => side.table.cols[ci].rows), n: side.table.rowsLoaded, base: 0, rowIds: null, batch: 0 };
    return;
  }
  const probe = newTable(side.dataset);
  probe.plan = plan || null;
  const groups = groupsAhead(side.dataset, probe, Infinity);
  side.batches = groups.map((g) => ({ pi: g.pi, gi: g.gi }));
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const batch = newTable(side.dataset);
    batch.need = new Set(side.keyCis);
    batch.plan = probe.plan;
    batch.nextPart = g.pi;
    batch.nextGroup = g.gi;
    await loadMore(side.dataset, batch, 1);
    const n = batch.rowsLoaded;
    if (!n) continue;
    const base = side.startOf.get(g.pi + ":" + g.gi), sel = groupSelection(side.dataset, batch, g.pi, g.gi);
    let rowIds = null;
    if (sel) {
      rowIds = new Uint32Array(n);
      let k = 0;
      for (const [a, b] of sel) for (let r = a; r < b && k < n; r++) rowIds[k++] = base + r;
    }
    yield { keyRows: side.keyCis.map((ci) => batch.cols[ci].rows), n, base, rowIds, batch: i, of: groups.length };
  }
}

/** Sets the bit of every row id of `rows` whose key number is not JOIN_NONE. */
function kjMark(bits, gids, n, base, rowIds) {
  for (let r = 0; r < n; r++) {
    if (gids[r] === JOIN_NONE) continue;
    const id = rowIds ? rowIds[r] : base + r;
    bits[id >> 3] |= 1 << (id & 7);
  }
}

/**
 * The row groups of the larger side worth reading, from the smaller side's keys: the footer's min and max of each row
 * group against the keys themselves when they are few (and its Parquet Bloom filters, which an equality is what they
 * are for), else against the range the smaller side's footer gives its key (the memo's phase K item 4, as Snowflake's
 * join pruning does). One key column, a number or text, only.
 */
async function kjPrune(probe, build, table) {
  const keyCi = probe.keyCis[0], col = probe.table.cols[keyCi];
  if (probe.materialized || !col || col.partKey !== undefined || (col.spec.kind !== "number" && col.spec.kind !== "string") || col.spec.decimal) return null;
  let filters = null;
  if (table.keys() <= 256) {
    const vals = table.keyValues(0).filter((v) => v !== null && v !== undefined);
    if (!vals.length) return null;
    filters = vals.map((v) => ({ ci: keyCi, pred: "eq", value: textOf(typeof v === "bigint" ? Number(v) : v, col.spec), linker: "OR" }));
  } else if (col.spec.kind === "number" && !build.materialized) {
    const bcol = build.table.cols[build.keyCis[0]];
    if (!bcol || bcol.partKey !== undefined) return null;
    let lo = Infinity, hi = -Infinity;
    for (const g of build.groups) {
      const part = build.dataset.parts[g.pi], rg = part.meta.rowGroups[g.gi];
      const chunk = rg.columns.find((c) => c.meta && c.meta.path.join("\u0001") === bcol.key), leaf = part.leafByPath ? part.leafByPath.get(bcol.key) : null;
      const bounds = chunk && leaf ? chunkBounds(chunk, leaf, bcol.spec) : null;
      if (!bounds || typeof bounds.lo !== "number" || typeof bounds.hi !== "number") return null;
      lo = Math.min(lo, bounds.lo);
      hi = Math.max(hi, bounds.hi);
    }
    if (!(lo <= hi)) return null;
    filters = [{ ci: keyCi, pred: "between", value: String(lo), valueTo: String(hi) }];
  }
  return filters ? planScan(probe.dataset, { filters }, probe.table) : null;
}

/** What a side has to say about a key value when a heavy key's rows are looked for again: equal values, equal text. */
function kjKeyText(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Object.is(v, -0) ? "0" : String(v);
  if (typeof v === "bigint") return v.toString();
  return typeof v + ":" + String(v);
}

/**
 * Joins two inputs key first. `a` and `b` are {dataset, table, name}; `pairs` the key columns, [a's, b's] each; `type`
 * inner, left, right, full, semi or anti (SQL's, A on the left). Returns the result factorized, or null where only the
 * JS join runs this shape (no kernels, a key type they do not key alike, delimited files, more than 2^32 rows).
 * Refuses before the work, with the numbers, a join whose keys cannot fit in KJ_MAX_SLICES passes.
 * @param {object} o
 * @param {{dataset: object, table: object, name: string}} o.a
 * @param {{dataset: object, table: object, name: string}} o.b
 * @param {number[][]} o.pairs
 * @param {string} o.type
 * @param {number} [o.budget]
 * @param {number} [o.heavyRows] rows of one key kept as ids at most (a share of the budget when not given)
 * @param {{asked: boolean}} [o.stop]
 * @param {(step: number, fraction: number, text: string) => void} [o.progress]
 * @returns {Promise<object | null>}
 */
export async function keyFirstJoin(o) {
  const t0 = performance.now();
  if (KERNELS.joinOff || !kernelArena()) return null;
  const { a, b, pairs, type } = o;
  const budget = o.budget || budgetBytes();
  const stop = o.stop || { asked: false };
  const say = o.progress || (() => {});
  /* a database side is read through the SQL executor, which pushes the other side's keys to it as = ANY($1) or a range
     (P8, decision 5); delimited files have no row groups to fetch a page of rows from */
  if (!pairs.length || [a, b].some((s) => databaseOf(s.dataset) || s.dataset.parts.some((p) => p.kind === "delimited"))) return null;
  const doms = kjDomains(a.table.cols, b.table.cols, pairs);
  if (!doms) return null;
  const sideA = kjSide(a, pairs.map((p) => p[0]), doms.map((d) => d[0])), sideB = kjSide(b, pairs.map((p) => p[1]), doms.map((d) => d[1]));
  if (sideA.n >= 2 ** 32 || sideB.n >= 2 ** 32) return null;
  const keyDoms = doms.map((d) => ({ domain: d[0].domain, scale: d[0].scale || 0 }));
  /* the largest input is the root of the transfer tree: it is streamed past the other's filter and probed */
  const probeIsA = sideA.n >= sideB.n;
  const build = probeIsA ? sideB : sideA, probe = probeIsA ? sideA : sideB;
  /* which sides keep every row whatever the other has: their row groups are not pruned, and their rows with no partner
     are counted through a bitmap of the rows that have one */
  const keepsA = type === "left" || type === "full" || type === "anti" || type === "semi";
  const keepsB = type === "right" || type === "full";
  const probeKept = probeIsA ? keepsA : keepsB, buildKept = probeIsA ? keepsB : keepsA;
  const report = { build: build.name, probe: probe.name, buildRows: build.n, probeRows: probe.n, slices: 1, phaseK: false,
    bloom: { bytes: 0, tested: 0, passed: 0, abandoned: false }, pruned: null, keys: 0, heavy: 0, ms: 0, peakBytes: 0 };

  /* refused before any work: a row group of the larger side's keys beside the filter must fit, and the smaller side's
     keys at the least they could take */
  const bloomBytes = Math.ceil((Math.max(1, build.n) * BLOOM_BITS_PER_KEY) / 8);
  const groupKeys = probe.materialized ? 0 : groupsAhead(probe.dataset, newTable(probe.dataset), Infinity).reduce((m, g) => Math.max(m, groupsBytes(probe.dataset, probe.table, [g], probe.keyCis)), 0);
  const leastKeys = build.n * KJ_ID_BYTES;
  const tableCap = Math.min(1020 * MB, Math.floor(budget * KJ_TABLE_SHARE));
  if (tableCap < KJ_MIN_ARENA || bloomBytes + groupKeys + leastKeys / KJ_MAX_SLICES > budget || leastKeys > (tableCap - KJ_STAGING) * KJ_MAX_SLICES) {
    throw new Refusal("Not run: the keys of the smaller side (" + num(build.n) + " rows) would take about " + bytesText(leastKeys + bloomBytes) +
      " once read" + (groupKeys ? ", with a row group of the larger side's keys (" + bytesText(groupKeys) + ")," : ",") + " over this page's " + bytesText(budget) + " memory budget. Join a smaller file, or raise the memory.");
  }
  const heavyRows = o.heavyRows || Math.max(1024, Math.floor((budget * KJ_HEAVY_SHARE) / 4));
  /* a side whose rows with no partner are output keeps every id: its bitmap of matched rows is made from them */
  let buildIds = new KeyRows({ heavyRows: buildKept ? Infinity : heavyRows });
  const probeIds = new KeyRows({ heavyRows: probeKept ? Infinity : heavyRows });
  const probeMatched = probeKept ? new Uint8Array((probe.n + 8) >> 3) : null;

  const bloomInst = AggInstance.open(bloomBytes + 8 * MB);
  if (!bloomInst) return null;
  const bloom = new KernelBloom(bloomInst, keyDoms, build.n);
  report.bloom.bytes = bloom.bytes;
  let inst = AggInstance.open(tableCap);
  if (!inst) return null;

  /* one pass, optimistic: the smaller side's keys into one table (and the filter). Past the arena, phase K slices */
  let slices = null, table = null;
  try {
    table = new KernelJoinKeys(inst, keyDoms);
    for await (const x of kjScan(build, null)) {
      if (stop.asked) return { cancelled: true };
      say(0, x.of ? x.batch / x.of : 0.5, "numbering the keys of " + build.name + ": row group " + num(x.batch + 1) + (x.of ? " of " + num(x.of) : ""));
      const gids = table.build(x.keyRows, x.n, null, build.doms);
      buildIds.add(gids, x.n, x.base, x.batch, 0, JOIN_NONE, x.rowIds);
      bloom.add(x.keyRows, x.n, null, build.doms);
      if (inst.used() + buildIds.bytes() > tableCap) throw new AggFull("the smaller side's keys and ids passed " + bytesText(tableCap));
    }
  } catch (e) {
    if (e instanceof AggDecline) return null;
    if (!(e instanceof AggFull)) throw e;
    slices = true;
    /* what the optimistic pass kept is thrown away: each slice adds its own keys' rows again */
    buildIds = new KeyRows({ heavyRows: buildKept ? Infinity : heavyRows });
  }
  if (slices) {
    /* phase K: the smaller side's keys alone, in a sketch of their hash buckets, then packed into slices that fit */
    report.phaseK = true;
    const tk = performance.now();
    inst.reset();
    const sketch = new KernelSketch(inst, build.doms);
    try {
      for await (const x of kjScan(build, null)) {
        if (stop.asked) return { cancelled: true };
        say(0, x.of ? x.batch / x.of : 0.5, "phase K: the keys of " + build.name + " did not fit in one pass, so they are sized first: row group " + num(x.batch + 1) + (x.of ? " of " + num(x.of) : ""));
        sketch.feed(x.keyRows, x.n, null);
        bloom.add(x.keyRows, x.n, null, build.doms);
      }
    } catch (e) {
      if (e instanceof AggDecline) return null;
      throw e;
    }
    const sk = sketch.read();
    const sizes = new Float64Array(AGG_BUCKETS);
    for (let k = 0; k < AGG_BUCKETS; k++) sizes[k] = sk.rows[k] * KJ_ID_BYTES + sk.distinct[k] * 1.25 * KJ_KEY_BYTES;
    const packed = packBuckets(sizes, (tableCap - KJ_STAGING) * 0.75, KJ_MAX_SLICES);
    report.heavy = sk.heavy.filter((h) => h.count > heavyRows).length;
    if (!packed) {
      const total = sizes.reduce((s, x) => s + x, 0), worst = sk.heavy[0];
      throw new Refusal("Not run: the keys of " + build.name + " take about " + bytesText(total) + ", which " + num(KJ_MAX_SLICES) + " passes of " + bytesText(tableCap) +
        " each could not hold" + (worst ? " (its most common key alone has about " + num(worst.count) + " rows)" : "") + ", in this page's " + bytesText(budget) + " memory budget. Join on a more selective key, or raise the memory.");
    }
    slices = packed;
    report.slices = packed.P;
    report.phaseKMs = Math.round(performance.now() - tk);
  }

  /* the larger side's row groups the smaller side's keys rule out, unless every row of it is output anyway */
  let plan = null;
  if (!probeKept && pairs.length === 1 && !slices && table.keys() > 0) {
    say(1, 0, "narrowing " + probe.name + " to the row groups the keys of " + build.name + " can meet");
    plan = await kjPrune(probe, build, table);
    if (plan) report.pruned = { kept: plan.kept, total: plan.total, byStats: plan.byStats, byBloom: plan.byBloom };
  }

  let bloomOn = true, keyBase = 0;
  const probePass = async (tbl, label) => {
    for await (const x of kjScan(probe, plan ? plan.keep : null)) {
      if (stop.asked) return false;
      say(2, x.of ? x.batch / x.of : 0.5, label + "row group " + num(x.batch + 1) + (x.of ? " of " + num(x.of) : "") + " of " + probe.name + ": " + num(probeIds.pairs) + " rows matched so far");
      let index = null;
      if (bloomOn) {
        const t = bloom.test(x.keyRows, x.n, null, probe.doms);
        report.bloom.tested += x.n;
        report.bloom.passed += t.passed;
        KERNELS.counts.bloomRows += x.n;
        KERNELS.counts.bloomPassed += t.passed;
        index = bitsToIndex(t.bits, x.n, t.passed);
        /* LIP: a filter that keeps nearly every row costs a test a row and saves nothing */
        if (!transferPays(report.bloom.tested, report.bloom.passed)) { bloomOn = false; report.bloom.abandoned = true; }
      }
      if (index && !index.length) continue;
      const gids = tbl.probe(x.keyRows, x.n, index, probe.doms);
      probeIds.add(gids, x.n, x.base, x.batch, keyBase, JOIN_NONE, x.rowIds);
      if (probeMatched) kjMark(probeMatched, gids, x.n, x.base, x.rowIds);
      await new Promise((r) => setTimeout(r, 0));
    }
    return true;
  };

  try {
    if (!slices) {
      if (!(await probePass(table, ""))) return { cancelled: true };
      report.keys = table.keys();
      report.peakBytes = Math.max(report.peakBytes, inst.used() + bloom.bytes + buildIds.bytes() + probeIds.bytes());
    } else {
      for (let k = 0; k < slices.P; k++) {
        inst.reset();
        const tbl = new KernelJoinKeys(inst, keyDoms, { table: slices.table, k });
        for await (const x of kjScan(build, null)) {
          if (stop.asked) return { cancelled: true };
          say(0, x.of ? x.batch / x.of : 0.5, "slice " + num(k + 1) + " of " + num(slices.P) + ": the keys of " + build.name + ", row group " + num(x.batch + 1) + (x.of ? " of " + num(x.of) : ""));
          const gids = tbl.build(x.keyRows, x.n, null, build.doms);
          buildIds.add(gids, x.n, x.base, x.batch, keyBase, JOIN_NONE, x.rowIds);
        }
        if (!(await probePass(tbl, "slice " + num(k + 1) + " of " + num(slices.P) + ": "))) return { cancelled: true };
        report.peakBytes = Math.max(report.peakBytes, inst.used() + bloom.bytes + buildIds.bytes() + probeIds.bytes());
        keyBase += tbl.keys();
      }
      report.keys = keyBase;
    }
  } catch (e) {
    if (e instanceof AggDecline) return null;
    if (e instanceof AggFull) throw new Refusal("Not run: a slice of " + build.name + "'s keys still did not fit in " + bytesText(tableCap) + " (there are more keys than phase K estimated). Raise the memory, or join on a more selective key.");
    throw e;
  }
  /* the tables are done with: their arenas go back now, the ids stay */
  inst = null;
  table = null;
  buildIds.finish();
  /* the larger side stays in the order it was read: the output's pairs follow it, so a page reads a stretch of its rows */
  probeIds.finish({ byKey: false });
  /* a key the larger side never met drops out of the pairs by itself; the smaller side's rows that met one are marked
     where its rows with no partner are output (the backward reduction, exact from the probe's counts) */
  let buildMatched = null;
  if (buildKept) {
    buildMatched = new Uint8Array((build.n + 8) >> 3);
    for (let k = 0; k < buildIds.keys(); k++) {
      if (!probeIds.count(k)) continue;
      for (let i = 0, c = buildIds.idCount(k); i < c; i++) { const id = buildIds.rowAt(k, i); buildMatched[id >> 3] |= 1 << (id & 7); }
    }
  }
  const idsA = probeIsA ? probeIds : buildIds, idsB = probeIsA ? buildIds : probeIds;
  const bitsA = probeIsA ? probeMatched : buildMatched, bitsB = probeIsA ? buildMatched : probeMatched;
  const factor = new FactorizedJoin({ type, left: idsA, right: idsB,
    leftMatched: bitsA ? new BitRank(bitsA, sideA.n) : null, rightMatched: bitsB ? new BitRank(bitsB, sideB.n) : null });
  report.peakBytes = Math.max(report.peakBytes, factor.bytes() + bloom.bytes);
  report.heavy = Math.max(report.heavy, [...idsA.runs.keys(), ...idsB.runs.keys()].length);
  report.ms = Math.round(performance.now() - t0);
  return { factor, a: sideA, b: sideB, type, report, total: factor.total };
}

/**
 * Values of columns `cis` of a side at row ids `ids` (-1: NULL), each column an array in the order of `ids`. The ids
 * are grouped by row group and read by selection (only the pages that hold them), as two-phase top-N fetches winners.
 */
async function kjFetchSide(side, ids, cis) {
  const n = ids.length, out = cis.map(() => new Array(n).fill(null));
  if (!cis.length || !n) return out;
  if (side.materialized) {
    const readers = cis.map((ci) => rowsReader(side.table.cols[ci].rows));
    for (let x = 0; x < n; x++) { const id = ids[x]; if (id < 0) continue; for (let c = 0; c < cis.length; c++) { const v = readers[c](id); out[c][x] = v === undefined ? null : v; } }
    return out;
  }
  const byGroup = new Map();
  for (let x = 0; x < n; x++) {
    const id = ids[x];
    if (id < 0) continue;
    let lo = 0, hi = side.starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (side.starts[mid] <= id) lo = mid; else hi = mid - 1; }
    let list = byGroup.get(lo);
    if (!list) { list = []; byGroup.set(lo, list); }
    list.push(x);
  }
  for (const [g, list] of byGroup) {
    const { pi, gi } = side.groups[g], start = side.starts[g], rg = side.dataset.parts[pi].meta.rowGroups[gi];
    const local = [...new Set(list.map((x) => ids[x] - start))].sort((p, q) => p - q);
    const bits = new Uint8Array((rg.numRows + 7) >> 3);
    for (const r of local) bits[r >> 3] |= 1 << (r & 7);
    const cols = await readSelected(side.dataset, pi, gi, side.table.cols, cis, { bits, count: local.length });
    const at = new Map(local.map((r, i) => [r, i]));
    const readers = cols.map((rows) => rowsReader(rows));
    for (const x of list) {
      const i = at.get(ids[x] - start);
      for (let c = 0; c < cis.length; c++) { const v = readers[c](i); out[c][x] = v === undefined ? null : v; }
    }
  }
  return out;
}

/**
 * The row id of the `nth` row of key k a heavy key did not keep, in batch `batch` of a side: the batch's key columns
 * are read again and compared with the key's first row, whose id was kept (the block nested loop over row ranges).
 */
async function kjResolveRanged(side, ids, k, batch, nth, cache) {
  const tag = side.name + ":" + k + ":" + batch;
  let rows = cache.get(tag);
  if (!rows) {
    const firstId = ids.firstRow(k);
    const want = (await kjFetchSide(side, [firstId], side.keyCis)).map((c) => kjKeyText(c[0]));
    if (side.materialized) {
      /* rows held whole are one batch: the key's rows are found among them directly */
      const readers = side.keyCis.map((ci) => rowsReader(side.table.cols[ci].rows));
      rows = [];
      for (let r = 0; r < side.n; r++) if (readers.every((rd, c) => kjKeyText(rd(r)) === want[c])) rows.push(r);
      cache.set(tag, rows);
      return rows[nth];
    }
    const g = side.batches[batch];
    const t = newTable(side.dataset);
    t.need = new Set(side.keyCis);
    t.nextPart = g.pi;
    t.nextGroup = g.gi;
    await loadMore(side.dataset, t, 1);
    const base = side.startOf.get(g.pi + ":" + g.gi), sel = groupSelection(side.dataset, t, g.pi, g.gi);
    const readers = side.keyCis.map((ci) => rowsReader(t.cols[ci].rows));
    const local = [];
    if (sel) for (const [p, q] of sel) for (let r = p; r < q; r++) local.push(r); else for (let r = 0; r < t.rowsLoaded; r++) local.push(r);
    rows = [];
    for (let r = 0; r < t.rowsLoaded; r++) if (readers.every((rd, c) => kjKeyText(rd(r)) === want[c])) rows.push(base + local[r]);
    cache.set(tag, rows);
  }
  return rows[nth];
}

/**
 * Output rows [offset, offset + count) of a key-first join as columns: `layout` lists each output column's side ("a"
 * or "b") and column index. Only these rows are read.
 * @param {object} join what keyFirstJoin returned
 * @param {{side: string, ci: number}[]} layout
 * @param {number} offset
 * @param {number} count
 * @returns {Promise<any[][]>} the columns' values
 */
export async function keyJoinPage(join, layout, offset, count) {
  const page = join.factor.page(offset, count);
  if (page.ranged.length) {
    const cache = new Map();
    for (const r of page.ranged) {
      const side = r.side === "left" ? join.a : join.b, ids = r.side === "left" ? join.factor.left : join.factor.right;
      const id = await kjResolveRanged(side, ids, r.key, r.batch, r.nth, cache);
      (r.side === "left" ? page.left : page.right)[r.at] = id;
    }
  }
  const aCis = [...new Set(layout.filter((l) => l.side === "a").map((l) => l.ci))], bCis = [...new Set(layout.filter((l) => l.side === "b").map((l) => l.ci))];
  const [aVals, bVals] = await Promise.all([kjFetchSide(join.a, page.left, aCis), kjFetchSide(join.b, page.right, bCis)]);
  return layout.map((l) => (l.side === "a" ? aVals[aCis.indexOf(l.ci)] : bVals[bCis.indexOf(l.ci)]));
}
