// The aggregation kernels (paris-kernels src/aggregate, src/page/infrastructure/kernels/aggregate.js) against their oracles, the
// JS folds they replace (P7, decision 7): the builder's feedGroups (string keys in a Map) and the SQL executor's
// rxGroup (each aggregate's own init, step and result, src/page/application/engine/expressions/funcs.js), with KERNELS.aggOff as the switch. Columns
// are held every way the page holds them (typed arrays, batches with and without nulls, dictionary codes, text views,
// int64 past 2^53, decimals, dates and timestamps, booleans, several segments, plain arrays), with NaN, -0, Infinity
// and non-ASCII text; keys single and multi-column, NULL groups, no rows; selections; group and value slices; phase
// K's sketch; and what the kernels must hand back to JS (invalid UTF-8, a full arena) without trapping.

import assert from "node:assert/strict";
import { test } from "node:test";
import { aggKernelPlan, feedAggBatch, finishAggStream, newAggStream, newAggStreamKernel } from "../../../../../src/page/application/engine/builder/query.js";
import { specToType } from "../../../../../src/page/application/engine/expressions/core.js";
import { newSession, runScript } from "../../../../../src/page/application/engine/scripts/script.js";
import { ColumnBatch, columnRowsOf, rowsConcat, rowsReader } from "../../../../../src/page/domain/values/index.js";
import { AGG_BUCKETS, AGG_DOMAIN, AGG_OP, AGG_SLICE, AggDecline, AggFull, AggInstance, KERNELS, KernelAgg, KernelSketch, kernelArena } from "../../../../../src/page/infrastructure/kernels/index.js";
import { typeSpec } from "../../../../../src/page/infrastructure/parquet/types.js";
import { rowsFromBatch } from "../../../../../src/page/infrastructure/sources/columns.js";
import { loadMetchurial } from "../../../../conformance/lib.mjs";

let seed = 20261116;
const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
const randInt = (n) => Math.floor(rnd() * n);
const pick = (a) => a[randInt(a.length)];
const enc = new TextEncoder();
const MB = 1048576;

const leafOf = (type, extra = {}) => ({ type, maxRep: 0, maxDef: 1, chain: [], path: ["c"], ...extra });
const SPECS = {
  text: typeSpec(leafOf("BYTE_ARRAY", { logical: { name: "STRING" } })),
  i32: typeSpec(leafOf("INT32")),
  i64: typeSpec(leafOf("INT64")),
  f32: typeSpec(leafOf("FLOAT")),
  f64: typeSpec(leafOf("DOUBLE")),
  bool: typeSpec(leafOf("BOOLEAN")),
  date: typeSpec(leafOf("INT32", { logical: { name: "DATE" } })),
  tsMicros: typeSpec(leafOf("INT64", { logical: { name: "TIMESTAMP", unit: "MICROS", utc: true } })),
  tsNanos: typeSpec(leafOf("INT64", { logical: { name: "TIMESTAMP", unit: "NANOS", utc: true } })),
  dec: typeSpec(leafOf("INT64", { logical: { name: "DECIMAL", precision: 12, scale: 2 }, precision: 12, scale: 2 })),
  dec38: typeSpec(leafOf("FIXED_LEN_BYTE_ARRAY", { logical: { name: "DECIMAL", precision: 38, scale: 4 }, precision: 38, scale: 4, typeLength: 16 })),
};

function validityOf(present) {
  if (present.every(Boolean)) return null;
  const v = new Uint8Array((present.length + 7) >> 3);
  present.forEach((p, i) => { if (p) v[i >> 3] |= 1 << (i & 7); });
  return v;
}

function viewBatch(items) {
  const values = new Uint8Array(16 * items.length), w = new Uint32Array(values.buffer);
  const long = [];
  let used = 0;
  items.forEach((b, j) => {
    if (!b) return;
    w[4 * j] = b.length;
    if (b.length <= 12) values.set(b, 16 * j + 4);
    else { values.set(b.subarray(0, 4), 16 * j + 4); w[4 * j + 2] = used; long.push(b); used += b.length; }
  });
  const bytes = new Uint8Array(Math.max(used, 1));
  let at = 0;
  for (const b of long) { bytes.set(b, at); at += b.length; }
  return new ColumnBatch({ kind: "view", length: items.length, values, validity: validityOf(items.map((b) => !!b)), bytes });
}

function codesBatch(dict, codes) {
  return new ColumnBatch({ kind: "codes", length: codes.length, values: Int32Array.from(codes.map((c) => (c === null ? 0 : c))),
    validity: validityOf(codes.map((c) => c !== null)), dictionary: viewBatch(dict) });
}

function numBatch(kind, values) {
  const Type = { i32: Int32Array, f32: Float32Array, f64: Float64Array, i64: BigInt64Array }[kind];
  const arr = new Type(values.length);
  values.forEach((v, i) => { arr[i] = v === null ? (kind === "i64" ? 0n : 0) : v; });
  return new ColumnBatch({ kind, length: values.length, values: arr, validity: validityOf(values.map((v) => v !== null)) });
}

function i128Batch(values, scale) {
  const arr = new BigInt64Array(2 * values.length);
  values.forEach((v, i) => { if (v !== null) { arr[2 * i] = BigInt.asIntN(64, v); arr[2 * i + 1] = BigInt.asIntN(64, v >> 64n); } });
  return new ColumnBatch({ kind: "i128", length: values.length, values: arr, validity: validityOf(values.map((v) => v !== null)), scale });
}

function boolBatch(values) {
  const bits = new Uint8Array((values.length + 7) >> 3);
  values.forEach((v, i) => { if (v) bits[i >> 3] |= 1 << (i & 7); });
  return new ColumnBatch({ kind: "bool", length: values.length, values: bits, validity: validityOf(values.map((v) => v !== null)) });
}

/* text the kernels take: valid UTF-8 with no leading BOM (anything else is JS's, tested on its own below) */
const WORDS = ["", "a", "A", "ab", "abc", "abd", "TN", "TN  ", "tn", "a_b", "longer than twelve", "longer than twelve!",
  "zz", "Zürich", "zurich", "ZÜRICH", "日本語", "日本", "😀", "a😀", "￿", "é", "é", "İstanbul", "ſ", "K"];
const DOUBLES = [0, -0, 1, -1, 1.5, 2.5, 1e300, -1e300, Infinity, -Infinity, NaN, 3, 0.1, 0.30000000000000004, 1e-310];

/** Rows of one column held one of the ways the page holds them, or as a plain array of the same values. */
function makeColumn(kind, n, card) {
  const nullShare = pick([0, 0, 0.1, 0.5, 1]);
  const isNull = () => rnd() < nullShare;
  const small = (k) => randInt(Math.max(1, Math.min(k, card)));
  let col;
  switch (kind) {
    case "text": {
      const items = Array.from({ length: n }, () => (isNull() ? null : enc.encode(WORDS[small(WORDS.length)] + (card > WORDS.length ? small(card) : ""))));
      col = { spec: SPECS.text, rows: rowsFromBatch(viewBatch(items), SPECS.text) };
      break;
    }
    case "codes": {
      const dict = Array.from({ length: pick([1, 3, 17, 40, 300]) }, (_, i) => enc.encode(WORDS[i % WORDS.length] + (i >= WORDS.length ? i : "")));
      const codes = Array.from({ length: n }, () => (isNull() ? null : randInt(Math.min(dict.length, card))));
      col = { spec: SPECS.text, rows: rowsFromBatch(codesBatch(dict, codes), SPECS.text) };
      break;
    }
    case "f64": case "f32": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : rnd() < 0.3 ? pick(DOUBLES) : small(card) / 4));
      col = { spec: SPECS[kind], rows: rowsFromBatch(numBatch(kind, vals), SPECS[kind]) };
      break;
    }
    case "i32": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : rnd() < 0.1 ? pick([2147483647, -2147483648]) : small(card) - 3));
      col = { spec: SPECS.i32, rows: rowsFromBatch(numBatch("i32", vals), SPECS.i32) };
      break;
    }
    case "i64": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : rnd() < 0.2 ? pick([9007199254740993n, -9007199254740993n, 2n ** 62n, 123456789012345678n]) : BigInt(small(card) - 2)));
      const batch = numBatch("i64", vals);
      col = { spec: SPECS.i64, rows: rowsFromBatch(batch, SPECS.i64) };
      break;
    }
    case "bool": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : rnd() < 0.5));
      col = { spec: SPECS.bool, rows: rowsFromBatch(boolBatch(vals), SPECS.bool) };
      break;
    }
    case "date": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : 18000 + small(card)));
      col = { spec: SPECS.date, rows: rowsFromBatch(numBatch("i32", vals), SPECS.date) };
      break;
    }
    case "tsMicros": case "tsNanos": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : 1600000000123456789n + BigInt(small(card) * 999)));
      col = { spec: SPECS[kind], rows: rowsFromBatch(numBatch("i64", vals), SPECS[kind]) };
      break;
    }
    case "dec": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : BigInt(small(card) * 37 - 100)));
      col = { spec: SPECS.dec, rows: rowsFromBatch(numBatch("i64", vals), SPECS.dec) };
      break;
    }
    default: {
      const vals = Array.from({ length: n }, () => (isNull() ? null : BigInt(small(card)) * 10n ** 20n - 7n));
      col = { spec: SPECS.dec38, rows: rowsFromBatch(i128Batch(vals, 4), SPECS.dec38) };
    }
  }
  /* sometimes the same values as a plain array (the JS decoder's rows, a CSV's, a database's) */
  if (rnd() < 0.2) { const read = rowsReader(col.rows); col.rows = Array.from({ length: n }, (_, i) => { const v = read(i); return v === undefined ? null : v; }); }
  return col;
}

/** A table of `n` rows in one to three segments per column. */
function makeTable(kinds, n, card) {
  return kinds.map((kind, ci) => {
    let rows = [], spec = null, left = n;
    const parts = pick([1, 1, 2, 3]);
    for (let p = 0; p < parts; p++) {
      const len = p === parts - 1 ? left : randInt(left + 1);
      left -= len;
      const c = makeColumn(kind === "text" && rnd() < 0.5 ? "codes" : kind, len, card);
      spec = c.spec;
      rows = rows.length ? rowsConcat(rows, c.rows) : c.rows;
    }
    if (!spec) spec = makeColumn(kind, 0, card).spec;
    return { name: "c" + ci, key: "c" + ci, spec, rows, leaf: { path: ["c" + ci] } };
  });
}

const KINDS = ["text", "f64", "f32", "i32", "i64", "bool", "date", "tsMicros", "tsNanos", "dec", "dec38"];
const NUMERIC = new Set(["f64", "f32", "i32", "i64", "date", "tsMicros", "tsNanos", "dec", "dec38", "bool"]);

/** A value as text that tells -0, NaN, a BigInt and a number apart, for comparing answers exactly. */
const show = (v) => (v === null || v === undefined ? "∅" : typeof v === "bigint" ? v + "n" : Object.is(v, -0) ? "-0" : typeof v === "number" ? String(v) : JSON.stringify(v));
/* rows may be a typed array, a plain array or the adapter over a batch (the kernels' answer stays in batches) */
const rowsOf = (outCols) => (outCols[0] ? Array.from({ length: outCols[0].rows.length }, (_x, i) => outCols.map((c) => show(c.rows[i])).join(" | ")) : []);

/** The builder's answer over the table, fed in `batches` pieces, by the kernels or (aggOff) by feedGroups. */
function builder(q, cols, n, kernel, opts = {}) {
  KERNELS.aggOff = !kernel;
  try {
    let st;
    if (kernel) {
      const plan = aggKernelPlan(q, cols);
      if (!plan) return null;
      st = newAggStreamKernel(q, cols, opts.inst || AggInstance.open(256 * MB), plan, opts.slice || null, opts.direct || null);
    } else st = newAggStream(q, cols, null);
    const cuts = [0, ...(opts.cuts || []), n];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i], b = cuts[i + 1];
      const part = cols.map((c) => ({ ...c, rows: sliceRows(c.rows, a, b) }));
      feedAggBatch(st, part, b - a);
    }
    if (opts.valueSlices) {
      for (let k = 1; k < opts.valueSlices; k++) {
        st.kernel.agg.settle();
        st.kernel.agg.setSlice(k);
        const rows0 = st.rows, m0 = st.matched;
        feedAggBatch(st, cols, n);
        st.rows = rows0; st.matched = m0;
      }
    }
    return finishAggStream(st);
  } finally {
    KERNELS.aggOff = false;
  }
}

function sliceRows(rows, a, b) {
  if (a === 0 && b === rows.length) return rows;
  const read = rowsReader(rows);
  return Array.from({ length: b - a }, (_, i) => { const v = read(a + i); return v === undefined ? null : v; });
}

const BUILDER_AGGS = ["COUNT", "COUNT_DISTINCT", "SUM", "AVG", "MIN", "MAX", "STD", "STDP", "VAR", "MODE", "NULLS"];

function randomQuery(kinds) {
  const nk = pick([0, 1, 1, 1, 2, 3]);
  const groupBy = [];
  for (let i = 0; i < nk; i++) { const ci = randInt(kinds.length); if (!groupBy.includes(ci)) groupBy.push(ci); }
  const metrics = [{ id: "m0", ci: 0, agg: "COUNT", star: true, alias: "" }];
  const nm = 1 + randInt(5);
  for (let i = 0; i < nm; i++) {
    const ci = randInt(kinds.length), kind = kinds[ci];
    let agg = pick(BUILDER_AGGS);
    if (!NUMERIC.has(kind) && (agg === "SUM" || agg === "AVG" || agg === "STD" || agg === "STDP" || agg === "VAR")) agg = "COUNT_DISTINCT";
    metrics.push({ id: "m" + (i + 1), ci, agg, alias: "" });
  }
  const filters = rnd() < 0.3 ? [{ id: "f0", ci: kinds.indexOf("i32") >= 0 ? kinds.indexOf("i32") : 0, pred: "notnull", value: "", linker: "AND" }] : [];
  return { mode: "agg", groupBy, groupMode: "", metrics, filters, select: [], sort: [], limit: null };
}

test("kernels are ready, and an aggregate gets an instance of its own", () => {
  assert.ok(kernelArena(), "kernels: " + KERNELS.reason);
  const a = AggInstance.open(8 * MB), b = AggInstance.open(8 * MB);
  assert.ok(a && b && a.arena.memory !== b.arena.memory);
  assert.ok(a.capacity() >= 8 * MB - 65536);
});

test("builder: every metric the kernels fold equals feedGroups, over every way a column is held, keys of every kind, NULL groups, selections and batches", () => {
  let compared = 0, js = 0;
  for (let round = 0; round < 260; round++) {
    const kinds = Array.from({ length: 2 + randInt(4) }, () => pick(KINDS));
    const n = pick([0, 1, 7, 64, 300, 2049, 5000]), card = pick([1, 3, 20, 500, 100000]);
    const cols = makeTable(kinds, n, card);
    const q = randomQuery(kinds);
    const cuts = n > 10 && rnd() < 0.4 ? [randInt(n)].sort((x, y) => x - y) : [];
    const got = builder(q, cols, n, true, { cuts });
    if (!got) { js++; continue; }
    const want = builder(q, cols, n, false, { cuts });
    assert.deepEqual(rowsOf(got), rowsOf(want), "round " + round + ": " + JSON.stringify({ kinds, q: q.metrics.map((m) => m.agg + "(" + kinds[m.ci] + ")"), groupBy: q.groupBy.map((ci) => kinds[ci]), n }));
    assert.deepEqual(got.map((c) => c.name), want.map((c) => c.name));
    /* the answer stays in typed arrays and batches: a value is made when its row is read, never one per group up front */
    for (const c of got) if (c.rows.length) assert.ok(ArrayBuffer.isView(c.rows) || columnRowsOf(c.rows), "round " + round + ": " + c.name + " is held as JS values");
    compared++;
  }
  assert.ok(compared > 150, "the kernels took " + compared + " queries and left " + js + " to JS");
});

test("builder: a single integer key found by its value (the footer's range) equals the hash table, values outside the range included", () => {
  for (let round = 0; round < 30; round++) {
    const n = pick([10, 1000, 4097]);
    const cols = makeTable(["i32", "f64", "text"], n, pick([5, 50, 5000]));
    const q = { mode: "agg", groupBy: [0], groupMode: "", metrics: [{ id: "a", ci: 1, agg: "SUM", alias: "" }, { id: "b", ci: 2, agg: "MAX", alias: "" }, { id: "c", ci: 0, agg: "COUNT", star: true, alias: "" }], filters: [], select: [], sort: [], limit: null };
    const direct = { min: BigInt(pick([-3, 0, 10])), n: pick([1, 8, 100, 6000]) };
    assert.deepEqual(rowsOf(builder(q, cols, n, true, { direct })), rowsOf(builder(q, cols, n, false)));
  }
});

test("builder: group slices together give every group once, and value slices give the answer of one pass", () => {
  for (let round = 0; round < 40; round++) {
    const kinds = ["text", "i64", "f64", "i32"];
    const n = pick([500, 3000]);
    const cols = makeTable(kinds, n, pick([30, 3000]));
    const metrics = [{ id: "m0", ci: 0, agg: "COUNT", star: true, alias: "" }, { id: "m1", ci: 2, agg: "SUM", alias: "" }, { id: "m2", ci: 3, agg: "COUNT_DISTINCT", alias: "" }, { id: "m3", ci: 0, agg: "MODE", alias: "" }, { id: "m4", ci: 1, agg: "COUNT_DISTINCT", alias: "" }];
    const q = { mode: "agg", groupBy: rnd() < 0.5 ? [0] : [1, 3], groupMode: "", metrics, filters: [], select: [], sort: [], limit: null };
    const want = rowsOf(builder(q, cols, n, false)).sort();
    const P = pick([2, 3, 7]), table = new Uint16Array(AGG_BUCKETS);
    for (let b = 0; b < AGG_BUCKETS; b++) table[b] = randInt(P);
    const inst = AggInstance.open(64 * MB);
    const parts = [];
    for (let k = 0; k < P; k++) {
      inst.reset();
      parts.push(...rowsOf(builder(q, cols, n, true, { inst, slice: { mode: AGG_SLICE.groups, table, k } })));
    }
    assert.deepEqual(parts.sort(), want, "group slices, round " + round);
    inst.reset();
    const valued = rowsOf(builder(q, cols, n, true, { inst, slice: { mode: AGG_SLICE.values, table, k: 0 }, valueSlices: P })).sort();
    assert.deepEqual(valued, want, "value slices, round " + round);
  }
});

test("builder: no rows makes no group (the JS fold makes one on the first row), and with GROUP BY none", () => {
  const cols = makeTable(["i32", "text"], 0, 3);
  for (const groupBy of [[], [0]]) {
    const q = { mode: "agg", groupBy, groupMode: "", metrics: [{ id: "a", ci: 0, agg: "COUNT", star: true, alias: "" }, { id: "b", ci: 1, agg: "MAX", alias: "" }], filters: [], select: [], sort: [], limit: null };
    assert.deepEqual(rowsOf(builder(q, cols, 0, true)), rowsOf(builder(q, cols, 0, false)));
    assert.deepEqual(rowsOf(builder(q, cols, 0, true)), []);
  }
});

test("builder: percentiles, RANGE, CV, ROLLUP and CUBE, unsigned and binary columns stay with JS", () => {
  const cols = makeTable(["i32", "f64"], 10, 3);
  const base = { mode: "agg", groupBy: [0], groupMode: "", filters: [], select: [], sort: [], limit: null };
  for (const agg of ["MED", "P90", "RANGE", "CV", "IQR"]) assert.equal(aggKernelPlan({ ...base, metrics: [{ id: "a", ci: 1, agg }] }, cols), null, agg);
  for (const groupMode of ["ROLLUP", "CUBE"]) assert.equal(aggKernelPlan({ ...base, groupMode, metrics: [{ id: "a", ci: 1, agg: "SUM" }] }, cols), null, groupMode);
  const u32 = typeSpec(leafOf("INT32", { logical: { name: "INTEGER", bits: 32, signed: false } }));
  assert.equal(aggKernelPlan({ ...base, metrics: [{ id: "a", ci: 0, agg: "SUM" }] }, [{ ...cols[0], spec: u32 }, cols[1]]), null);
  assert.ok(aggKernelPlan({ ...base, metrics: [{ id: "a", ci: 1, agg: "SUM" }] }, cols));
});

test("text JS reads differently from its bytes (invalid UTF-8, a leading BOM) is declined, never folded as bytes", () => {
  for (const bad of [Uint8Array.of(0xff), Uint8Array.of(0x61, 0xc3), Uint8Array.of(0xef, 0xbb, 0xbf, 0x61), Uint8Array.of(0xed, 0xa0, 0x80)]) {
    for (const how of ["view", "codes"]) {
      const items = [enc.encode("a"), bad, enc.encode("b")];
      const batch = how === "view" ? viewBatch(items) : codesBatch(items, [0, 1, 2]);
      const cols = [{ name: "t", key: "t", spec: SPECS.text, rows: rowsFromBatch(batch, SPECS.text) }];
      for (const metrics of [[{ id: "a", ci: 0, agg: "COUNT", star: true }], [{ id: "a", ci: 0, agg: "COUNT_DISTINCT" }]]) {
        const q = { mode: "agg", groupBy: metrics[0].star ? [0] : [], groupMode: "", metrics, filters: [], select: [], sort: [], limit: null };
        assert.throws(() => builder(q, cols, 3, true), AggDecline);
      }
    }
  }
});

test("a full arena is a status (AggFull), never a trap, and the instance takes the next aggregate after a reset", () => {
  const inst = AggInstance.open(2 * MB);
  const n = 200000;
  const ids = new Float64Array(n);
  for (let i = 0; i < n; i++) ids[i] = i * 7;
  const agg = new KernelAgg(inst, { keys: [{ domain: AGG_DOMAIN.int }], folds: [{ op: AGG_OP.nonNull, dom: { domain: AGG_DOMAIN.int } }] });
  assert.throws(() => agg.feed([ids], [ids], n, null), AggFull);
  inst.reset();
  const small = new KernelAgg(inst, { keys: [{ domain: AGG_DOMAIN.int }], folds: [] });
  small.feed([ids.subarray(0, 1000)], [], 1000, null);
  assert.equal(small.groups(), 1000);
});

test("phase K's sketch: every row counted in its key's bucket, distinct keys estimated within HyperLogLog's error, heavy keys found", () => {
  const inst = AggInstance.open(32 * MB);
  for (const distinct of [10, 1000, 200000]) {
    const n = 300000, keys = new Float64Array(n);
    for (let i = 0; i < n; i++) keys[i] = i < n / 3 ? 42 : (i * 2654435761) % distinct;
    const sk = new KernelSketch(inst, [{ domain: AGG_DOMAIN.int }]);
    sk.feed([keys], n, null);
    const r = sk.read();
    assert.equal(r.rows.reduce((x, y) => x + y, 0), n);
    const est = Array.from(r.distinct).reduce((x, y) => x + y, 0);
    const real = new Set(keys).size;
    assert.ok(Math.abs(est - real) <= Math.max(5, real * 0.12), distinct + " distinct: estimated " + est + " for " + real);
    assert.ok(r.heavy[0].count - r.heavy[0].error >= n / 3, "the key of a third of the rows is the heaviest");
    /* the same keys sliced by the bucket the sketch put them in: a group slice keeps exactly its buckets' rows */
    const table = new Uint16Array(AGG_BUCKETS);
    for (let b = 0; b < AGG_BUCKETS; b++) table[b] = b % 3;
    let total = 0;
    for (let k = 0; k < 3; k++) {
      inst.reset();
      const agg = new KernelAgg(inst, { keys: [{ domain: AGG_DOMAIN.int }], folds: [], slice: { mode: AGG_SLICE.groups, table, k } });
      const folded = agg.feed([keys], [], n, null);
      let want = 0;
      for (let b = 0; b < AGG_BUCKETS; b++) if (table[b] === k) want += r.rows[b];
      assert.equal(folded, want, "slice " + k + " folds the rows phase K counted in its buckets");
      total += folded;
    }
    assert.equal(total, n);
    inst.reset();
  }
});

const lib = loadMetchurial();
const SQL_AGGS = ["COUNT(*)", "COUNT(x)", "COUNT(DISTINCT x)", "SUM(x)", "AVG(x)", "MIN(x)", "MAX(x)", "STDDEV(x)", "VAR_POP(x)", "VARIANCE(x)", "STDDEV_POP(x)", "mode() WITHIN GROUP (ORDER BY x)"];

/** A statement's answer through runScript, by the kernels or (aggOff) by rxGroup's own fold: values, or the error. */
async function sql(text, session, kernel) {
  KERNELS.aggOff = !kernel;
  const before = { ...KERNELS.counts };
  try {
    const r = await runScript(text, { lib, session });
    const st = r.statements[0];
    if (st.status !== "done") return { error: st.status + ": " + (st.error ? st.error.message || st.error : JSON.stringify(st.unsupported || "")), kernel: KERNELS.counts.aggKernel - before.aggKernel };
    const cols = st.result.cols.filter((c) => !c.hidden);
    return { rows: rowsOf(cols), cols, kernel: KERNELS.counts.aggKernel - before.aggKernel };
  } finally {
    KERNELS.aggOff = false;
  }
}

test("SQL: rxGroup in the kernels equals its per-row fold (PostgreSQL's types: bigint and numeric sums, exact averages and deviations, the float order), over columns held as batches", async () => {
  let kernelRuns = 0, compared = 0;
  for (let round = 0; round < 70; round++) {
    const kinds = ["i32", "i64", "f64", "f32", "text", "dec", "date", "dec38"];
    const n = pick([0, 5, 300, 3000]);
    const cols = makeTable(kinds, n, pick([2, 40, 2000]));
    const relation = { cols: cols.map((c) => ({ name: c.name, type: specToType(c.spec, null), spec: c.spec, rows: c.rows, nullable: true })), n };
    const session = () => newSession({ sources: [{ name: "t.parquet", path: "t.parquet", relation }] });
    const xk = randInt(kinds.length), x = "c" + xk;
    const keys = pick([[], ["c4"], ["c0"], ["c1", "c4"], ["c6"], ["c2"], ["c5", "c0"]]);
    let aggs = Array.from({ length: 1 + randInt(4) }, () => pick(SQL_AGGS).replace(/\bx\b/g, x));
    if (kinds[xk] === "text" || kinds[xk] === "date") aggs = aggs.map((a) => (/^(SUM|AVG|STDDEV|VAR)/i.test(a) ? "COUNT(DISTINCT " + x + ")" : a));
    const text = "SELECT " + [...keys, ...aggs].join(", ") + " FROM t" + (keys.length ? " GROUP BY " + keys.join(", ") : "");
    const got = await sql(text, session(), true), want = await sql(text, session(), false);
    assert.deepEqual(got.rows || got.error, want.rows || want.error, text);
    if (got.kernel) kernelRuns++;
    compared++;
  }
  assert.ok(kernelRuns > compared / 2, "the kernels ran " + kernelRuns + " of " + compared);
});

test("SQL: the kernels' answer goes on as batches through the select list, HAVING, ORDER BY and LIMIT, and equals the per-row fold", async () => {
  let batched = 0;
  for (let round = 0; round < 40; round++) {
    const kinds = ["i32", "i64", "f64", "text", "dec"];
    const n = pick([5, 300, 3000]);
    const cols = makeTable(kinds, n, pick([2, 40, 2000]));
    const relation = { cols: cols.map((c) => ({ name: c.name, type: specToType(c.spec, null), spec: c.spec, rows: c.rows, nullable: true })), n };
    const session = () => newSession({ sources: [{ name: "t.parquet", path: "t.parquet", relation }] });
    const key = pick(["c0", "c3", "c1"]), x = pick(["c0", "c1", "c2", "c4"]);
    /* the key last in ORDER BY: groups have one row each, so the order is the same however the groups were made */
    const text = pick([
      "SELECT " + key + ", COUNT(*) AS n, SUM(" + x + ") AS s, AVG(" + x + ") AS a, MIN(" + x + ") AS m FROM t GROUP BY " + key + " HAVING COUNT(*) > 1 ORDER BY s DESC NULLS LAST, " + key + " NULLS FIRST",
      "SELECT " + key + ", AVG(" + x + ") AS a, COUNT(" + x + ") FROM t GROUP BY " + key + " ORDER BY a, " + key + " NULLS FIRST LIMIT 7 OFFSET 2",
      "SELECT MAX(" + x + "), " + key + " FROM t GROUP BY " + key + " ORDER BY 2 NULLS FIRST LIMIT 20",
      "SELECT DISTINCT COUNT(*) AS n FROM t GROUP BY " + key + " ORDER BY n",
    ]);
    const got = await sql(text, session(), true), want = await sql(text, session(), false);
    assert.deepEqual(got.rows || got.error, want.rows || want.error, text);
    if (!got.kernel || !got.cols) continue;
    /* no column of the answer was copied out into JS values, unless DISTINCT made it: each is the row adapter (which
       reads as an array to whoever takes the answer) over the kernels' batches */
    if (!/DISTINCT/.test(text)) for (const c of got.cols) if (c.rows.length) assert.ok(columnRowsOf(c.rows), text + ": " + c.name + " is held as JS values");
    batched++;
  }
  assert.ok(batched > 10, "the kernels' answer went on as batches " + batched + " times");
});

test("SQL: a GROUP BY () over no rows is one row, SUM of integers past bigint is PostgreSQL's error, and NULL keys group together", async () => {
  const empty = { cols: [{ name: "a", type: { t: "int" }, rows: [], nullable: true }, { name: "s", type: { t: "string" }, rows: [], nullable: true }], n: 0 };
  const s0 = () => newSession({ sources: [{ name: "e.parquet", path: "e.parquet", relation: empty }] });
  for (const text of ["SELECT COUNT(*), SUM(a), MIN(s), AVG(a) FROM e", "SELECT a, COUNT(*) FROM e GROUP BY a"]) {
    const got = await sql(text, s0(), true), want = await sql(text, s0(), false);
    assert.deepEqual(got.rows || got.error, want.rows || want.error, text);
  }
  assert.deepEqual((await sql("SELECT COUNT(*), SUM(a), MIN(s), AVG(a) FROM e", s0(), true)).rows, ["0 | ∅ | ∅ | ∅"]);
  const big = { cols: [{ name: "b", type: { t: "bigint" }, rows: [9223372036854775807n, 9223372036854775807n, 1n, null], nullable: true }, { name: "k", type: { t: "string" }, rows: [null, "x", null, "x"], nullable: true }], n: 4 };
  const s1 = () => newSession({ sources: [{ name: "b.parquet", path: "b.parquet", relation: big }] });
  for (const text of ["SELECT k, SUM(b), AVG(b), COUNT(b) FROM b GROUP BY k", "SELECT SUM(b::int) FROM b"]) {
    const got = await sql(text, s1(), true), want = await sql(text, s1(), false);
    assert.deepEqual(got.rows || got.error, want.rows || want.error, text);
  }
});
