// The predicate kernels (paris-kernels src/predicates, src/page/infrastructure/kernels/predicates.js) against their oracle, the
// engine's own per-row evaluation (P7, decision 7): the builder's clauses (compileFilter, matchIndexJs) over
// columns held every way the page holds them (typed arrays, batches with and without nulls, dictionary codes, text
// views, booleans, int64, dates and timestamps, several segments), with NaN, -0, Infinity, empty and non-ASCII text,
// invalid UTF-8 and byte order marks, under PostgreSQL's rules; the scalar and SIMD paths; pieces cut anywhere;
// and the selection pushdown of the page decoder (only the selected rows of a chunk) against the whole chunk.

import assert from "node:assert/strict";
import { test } from "node:test";
import { filterProgram, matchIndex, matchIndexJs } from "../../../../../src/page/application/engine/builder/query.js";
import { predAnd, predCompile, predLeaf, predNot, predOr } from "../../../../../src/page/domain/predicates/index.js";
import { ColumnBatch, rowsConcat, rowsReader } from "../../../../../src/page/domain/values/index.js";
import { bitsToIndex, KERNELS, kernelArena, predicateBits, predicateDictionaryBits, predicateMatchRows } from "../../../../../src/page/infrastructure/kernels/index.js";
import { batchPlan, readColumnChunkBatch, readColumnSelectedBatch } from "../../../../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../../../../src/page/infrastructure/parquet/thrift.js";
import { typeSpec } from "../../../../../src/page/infrastructure/parquet/types.js";
import { pwEncode } from "../../../../../src/page/infrastructure/parquet/write.js";
import { rowsFromBatch } from "../../../../../src/page/infrastructure/sources/columns.js";
import { fuzzPredicateDescriptors, fuzzPredicateText } from "../../../../fuzz/fuzz-predicates.mjs";

let seed = 20261103;
const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
const randInt = (n) => Math.floor(rnd() * n);
const pick = (a) => a[randInt(a.length)];
const enc = new TextEncoder();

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
  tsMillis: typeSpec(leafOf("INT64", { logical: { name: "TIMESTAMP", unit: "MILLIS", utc: true } })),
};

function validityOf(present) {
  if (present.every(Boolean)) return null;
  const v = new Uint8Array((present.length + 7) >> 3);
  present.forEach((p, i) => { if (p) v[i >> 3] |= 1 << (i & 7); });
  return v;
}

/** A view batch over byte strings (null = absent), laid out as the page decoder lays it out. */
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

/** A codes batch: indices into a dictionary of byte strings. */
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

function boolBatch(values) {
  const bits = new Uint8Array((values.length + 7) >> 3);
  values.forEach((v, i) => { if (v) bits[i >> 3] |= 1 << (i & 7); });
  return new ColumnBatch({ kind: "bool", length: values.length, values: bits, validity: validityOf(values.map((v) => v !== null)) });
}

const WORDS = ["", "a", "A", "ab", "abc", "abd", "TN", "TN  ", "TN ", "tn", "Ab%c", "a_b", "longer than twelve", "longer than twelve!",
  "zz", "Zürich", "zurich", "ZÜRICH", "日本語", "日本", "😀", "a😀", "", "￿", "é", "é", "İstanbul", "ſ", "K"];
const BAD = [Uint8Array.of(0xff), Uint8Array.of(0x61, 0xc3), Uint8Array.of(0xef, 0xbb, 0xbf, 0x61), Uint8Array.of(0xef, 0xbb, 0xbf, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x6b),
  Uint8Array.of(0xed, 0xa0, 0x80), Uint8Array.of(0x74, 0x6e, 0xc0, 0xaf)];
const randText = () => (rnd() < 0.08 ? pick(BAD) : enc.encode(rnd() < 0.7 ? pick(WORDS) : pick(WORDS) + pick(WORDS)));
const DOUBLES = [0, -0, 1, -1, 1.5, 2.5, 1e300, -1e300, Infinity, -Infinity, NaN, 3, 0.1, 0.30000000000000004, 1e-310];

/** Rows of one column, held one of the ways the page holds them, with the values the oracle sees. */
function makeColumn(kind, n) {
  const nullShare = pick([0, 0, 0.1, 0.5, 1]);
  const isNull = () => rnd() < nullShare;
  switch (kind) {
    case "text": {
      const items = Array.from({ length: n }, () => (isNull() ? null : randText()));
      return { spec: SPECS.text, rows: rowsFromBatch(viewBatch(items), SPECS.text) };
    }
    case "codes": {
      const dict = Array.from({ length: pick([1, 3, 16, 17, 40, 300]) }, (_, i) => (i < WORDS.length && rnd() < 0.8 ? enc.encode(WORDS[i]) : randText()));
      const codes = Array.from({ length: n }, () => (isNull() ? null : randInt(dict.length)));
      return { spec: SPECS.text, rows: rowsFromBatch(codesBatch(dict, codes), SPECS.text) };
    }
    case "f64":
    case "f32":
    case "i32": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : kind === "i32" ? pick([0, 1, -1, 3, 7, 2147483647, -2147483648]) + randInt(5) : pick(DOUBLES) * (rnd() < 0.5 ? 1 : randInt(4))));
      return { spec: SPECS[kind], rows: rowsFromBatch(numBatch(kind, vals), SPECS[kind]) };
    }
    case "i64": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : pick([0n, 1n, -1n, 3n, 9007199254740993n, -9007199254740993n, 2n ** 62n, 123456789012345678n]) + BigInt(randInt(3))));
      return { spec: SPECS.i64, rows: rowsFromBatch(numBatch("i64", vals), SPECS.i64) };
    }
    case "bool": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : rnd() < 0.5));
      return { spec: SPECS.bool, rows: rowsFromBatch(boolBatch(vals), SPECS.bool) };
    }
    case "date": {
      const vals = Array.from({ length: n }, () => (isNull() ? null : 18000 + randInt(40) - 20));
      return { spec: SPECS.date, rows: rowsFromBatch(numBatch("i32", vals), SPECS.date) };
    }
    default: {
      const spec = SPECS[kind];
      const vals = Array.from({ length: n }, () => (isNull() ? null : pick([1600000000123456789n, 1600000000123456000n, -1n, 0n, 1n, 1600000000000000000n, 9007199254740993n]) + BigInt(randInt(3) * 1000)));
      return { spec, rows: rowsFromBatch(numBatch("i64", vals), spec) };
    }
  }
}

/** A column of `n` rows in one to three segments (row groups), each held its own way. */
function makeTable(kinds, n) {
  return kinds.map((kind, ci) => {
    let rows = [];
    let spec = null;
    let left = n;
    const parts = pick([1, 1, 2, 3]);
    for (let p = 0; p < parts; p++) {
      const len = p === parts - 1 ? left : randInt(left + 1);
      left -= len;
      const c = makeColumn(kind === "text" && rnd() < 0.5 ? "codes" : kind, len);
      spec = c.spec;
      rows = rows.length ? rowsConcat(rows, c.rows) : c.rows;
      if (rows.length + left > (1 << 20)) break;
    }
    if (!rows.length) rows = makeColumn(kind, 0).rows;
    return { name: "c" + ci, spec, rows, leaf: { path: ["c" + ci] } };
  });
}

/** A literal for a column kind, as the builder's operand text. */
function literal(kind, cols, ci) {
  const read = rowsReader(cols[ci].rows);
  const n = cols[ci].rows.length;
  const fromRow = () => { const v = n ? read(randInt(n)) : null; return v === null || v === undefined ? null : v; };
  switch (kind) {
    case "text": {
      const v = rnd() < 0.6 ? fromRow() : pick(WORDS);
      return v === null ? pick(WORDS) : String(v);
    }
    case "bool": return pick(["true", "false", "1", "0", "yes"]);
    case "date": return pick(["2019-04-15", "2019-04-20", "2019-04-01", "2019-05-10", "1555286400000"]);
    case "tsMicros":
    case "tsNanos":
    case "tsMillis": return pick(["2020-09-13 12:26:40", "2020-09-13 12:26:40.123", "2020-09-13 12:26:40.123456", "1600000000123.456", "1600000000123", "0", "-0.001"]);
    default: {
      const v = fromRow();
      if (v !== null && rnd() < 0.6) return String(typeof v === "bigint" ? v : v);
      return String(pick(DOUBLES.concat([2.5, -3.5, 9007199254740992, 123456789012345680])));
    }
  }
}

function randomFilters(kinds, cols) {
  const out = [];
  const count = 1 + randInt(3);
  for (let i = 0; i < count; i++) {
    const ci = randInt(kinds.length), kind = kinds[ci];
    const pred = kind === "text" ? pick(["eq", "ne", "lt", "le", "gt", "ge", "between", "like", "like", "null", "notnull"])
      : pick(["eq", "ne", "lt", "le", "gt", "ge", "between", "null", "notnull"]);
    const f = { id: "f" + i, ci, pred, value: literal(kind, cols, ci), linker: i && rnd() < 0.4 ? "OR" : "AND" };
    if (pred === "between") f.valueTo = literal(kind, cols, ci);
    if (pred === "like") {
      if (rnd() < 0.5) {
        f.pattern = true;
        const w = f.value;
        f.value = pick([w + "%", "%" + w, "%" + w + "%", w.slice(0, 1) + "_%", "_" + w.slice(1), w, "%", "_", "%a%b%", "a%", "%😀", "_😀%", "Z_rich", "a\\%%", "%\\_%", "\\😀%", "ab\\"]);
      } else f.value = pick([f.value.slice(0, 2), "A", "a", "ü", "TN", "", "%"]) || "a";
    }
    out.push(f);
  }
  return out;
}

const KINDS = ["text", "f64", "f32", "i32", "i64", "bool", "date", "tsMicros", "tsNanos", "tsMillis"];

function same(got, want, what) {
  if (got === null && want === null) return;
  assert.ok(got && want, what + ": one side has no WHERE");
  if (got.length !== want.length || got.some((x, i) => x !== want[i])) {
    assert.fail(what + ": kernel rows " + JSON.stringify(Array.from(got).slice(0, 20)) + " (" + got.length + ") where the oracle has " +
      JSON.stringify(Array.from(want).slice(0, 20)) + " (" + want.length + ")");
  }
}

test("kernels are ready for these tests", () => {
  assert.ok(kernelArena(), "kernels: " + KERNELS.reason);
});

/* three runs of different data, the builder's rules being PostgreSQL's (code-point text order, LIKE with a backslash
   escape, "contains" without regard to case) */
for (const run of [1, 2, 3]) {
  test("builder clauses over generated columns equal compileFilter's per-row answers (run " + run + ")", () => {
    let kernelLeaves = 0;
    for (let round = 0; round < 250; round++) {
      const width = 1 + randInt(3), kinds = Array.from({ length: width }, () => pick(KINDS));
      /* past PRED_PIECE (65,536 rows) now and then, so pieces meet inside a column too */
      const n = round % 50 === 7 ? 70001 : pick([0, 1, 7, 8, 9, 63, 100, 1000, 5000]);
      const cols = makeTable(kinds, n);
      const q = { filters: randomFilters(kinds, cols) };
      const before = KERNELS.counts.predKernel;
      const want = matchIndexJs(q, cols, n);
      const what = "run " + run + " round " + round + " " + JSON.stringify(q.filters) + " over " + kinds.join(",");
      same(matchIndex(q, cols, n), want, what);
      const program = filterProgram(q.filters, cols);
      if (program) {
        for (const opts of [{ scalar: true }, { piece: 8 + randInt(100) }, { kernels: false }]) {
          const r = predicateBits(program, cols, n, opts);
          same(bitsToIndex(r.bits, n, r.count), want, what + " " + JSON.stringify(opts));
        }
      }
      kernelLeaves += KERNELS.counts.predKernel - before;
    }
    assert.ok(kernelLeaves > 500, "the kernels evaluated only " + kernelLeaves + " leaves");
  });
}

test("three-valued NOT, AND and OR over leaves with NULLs, and JS leaves reached only where the engine reaches them", () => {
  for (let round = 0; round < 200; round++) {
    const n = pick([5, 64, 300]);
    const cols = makeTable(["text", "f64", "i32"], n);
    const reads = cols.map((c) => rowsReader(c.rows));
    /* leaves with SQL's three values: NULL where the column is */
    const leaf = (ci, kernel, cmp) => {
      const test = (v) => (v === null || v === undefined ? null : cmp(v));
      return predLeaf(ci, kernel, (r) => test(reads[ci](r)), test);
    };
    const a = cols[1].rows.length ? reads[1](randInt(n)) : 0;
    const lit = typeof a === "number" && !Number.isNaN(a) ? a : 1;
    const word = String(reads[0](randInt(n)) ?? "a");
    const leaves = [
      () => leaf(0, { type: "text", op: "eq", lits: [word] }, (v) => v === word),
      () => leaf(0, { type: "text", op: "lt", lits: [word] }, (v) => v < word),
      () => leaf(1, { type: "num", op: "gt", lits: [lit], total: true }, (v) => (v !== v ? true : v > lit)),
      () => leaf(1, { type: "num", op: "eq", lits: [lit], total: true }, (v) => v === lit || (v !== v && lit !== lit)),
      () => leaf(2, { type: "num", op: "le", lits: [3], exact: "i64" }, (v) => v <= 3),
      () => predLeaf(2, { type: "null" }, (r) => reads[2](r) === null, (v) => v === null),
      () => predLeaf(0, { type: "null", negated: true }, (r) => reads[0](r) !== null, (v) => v !== null),
    ];
    /* a JS-only leaf that must not be asked about rows the short-circuits never reach */
    const reached = new Set();
    let expectReach = null;
    const jsLeaf = predLeaf(2, null, (r) => { reached.add(r); const v = reads[2](r); return v === null ? null : v % 2 === 0; }, null);
    const build = (depth) => {
      if (depth === 0 || rnd() < 0.3) return pick(leaves)();
      const k = rnd();
      if (k < 0.2) return predNot(build(depth - 1));
      const args = [build(depth - 1), build(depth - 1)];
      return k < 0.6 ? predAnd(args) : predOr(args);
    };
    const tree = rnd() < 0.5 ? predAnd([build(3), jsLeaf]) : predOr([build(3), jsLeaf]);
    const program = predCompile(tree);
    const oracle = [];
    expectReach = new Set();
    for (let r = 0; r < n; r++) {
      const before = reached.size;
      reached.clear();
      if (program.testRow(r) === true) oracle.push(r);
      if (reached.size) expectReach.add(r);
      void before;
    }
    reached.clear();
    const got = predicateBits(program, cols, n);
    same(bitsToIndex(got.bits, n, got.count), Int32Array.from(oracle), "round " + round);
    assert.deepEqual([...reached].sort((x, y) => x - y), [...expectReach].sort((x, y) => x - y), "round " + round + ": the JS leaf was asked about other rows");
  }
});

const source = (bytes) => ({ size: bytes.length, async read(a, b) { return bytes.subarray(a, b); } });

const NP = 3000;
const PUSH_COLS = [
  { name: "t", type: { t: "string" }, rows: Array.from({ length: NP }, (_, i) => (i % 7 === 3 ? null : "w" + (i % 37) + (i % 101 === 0 ? "-a longer value, past twelve bytes" : ""))) },
  { name: "u", type: { t: "string" }, rows: Array.from({ length: NP }, (_, i) => "u" + ((i * 2654435761) % 100000)) },
  { name: "d", type: { t: "double" }, rows: Array.from({ length: NP }, (_, i) => (i % 5 === 0 ? null : i / 3)) },
  { name: "i", type: { t: "int" }, rows: Array.from({ length: NP }, (_, i) => (i * 7919) % 1000) },
  { name: "l", type: { t: "bigint" }, rows: Array.from({ length: NP }, (_, i) => (i % 13 === 0 ? null : BigInt(i) * 1000003n)) },
  { name: "b", type: { t: "boolean" }, rows: Array.from({ length: NP }, (_, i) => (i % 11 === 0 ? null : i % 3 === 0)) },
  { name: "m", type: { t: "decimal", p: 12, s: 2 }, rows: Array.from({ length: NP }, (_, i) => (i % 9 === 0 ? null : (i / 100).toFixed(2))) },
  { name: "day", type: { t: "date" }, rows: Array.from({ length: NP }, (_, i) => (i % 40) * 86400000) },
];
const PUSH_OPTIONS = [
  { codec: "UNCOMPRESSED", pageBytes: 1500 },
  { codec: "SNAPPY", dictionary: false, pageBytes: 2000 },
  { codec: "ZSTD", pageVersion: 2, pageBytes: 900 },
  { codec: "SNAPPY", pageBytes: 700, encodings: { i: "DELTA_BINARY_PACKED", l: "DELTA_BINARY_PACKED", u: "DELTA_LENGTH_BYTE_ARRAY", d: "BYTE_STREAM_SPLIT" } },
];

test("selection pushdown: only the selected rows of a chunk, from any encoding, equal those rows of the whole chunk", async () => {
  let checked = 0;
  for (const opts of PUSH_OPTIONS) {
    const bytes = await pwEncode({ n: NP, cols: PUSH_COLS }, { ...opts, rowGroupRows: 2000 });
    const src = source(bytes), meta = await readFooter(src);
    for (const leaf of meta.schema.leaves) {
      const spec = typeSpec(leaf);
      for (const rg of meta.rowGroups) {
        const chunk = rg.columns.find((c) => c.meta.path.join("\u0001") === leaf.path.join("\u0001"));
        for (const variant of [{}, ...(spec.kind === "string" ? [{ codes: true }] : [])]) {
          const plan = batchPlan(leaf, variant);
          let whole;
          try { whole = await readColumnChunkBatch(src, chunk, leaf, plan); } catch (_e) { continue; }
          const all = rowsReader(rowsFromBatch(whole, spec));
          for (const share of [0, 0.001, 0.01, 0.1, 0.5, 1]) {
            const bits = new Uint8Array((rg.numRows + 7) >> 3);
            const want = [];
            for (let r = 0; r < rg.numRows; r++) {
              /* scattered, and in runs, so whole pages and whole groups of eight go unselected */
              const on = share === 1 || (share > 0 && (rnd() < share || (r % 997 < 20 && share >= 0.01)));
              if (on) { bits[r >> 3] |= 1 << (r & 7); want.push(all(r)); }
            }
            const label = leaf.path + " " + JSON.stringify(opts) + " " + JSON.stringify(variant) + " share " + share;
            const got = await readColumnSelectedBatch(src, chunk, leaf, plan, bits, rg.numRows);
            assert.equal(got.length, want.length, label);
            const rows = rowsReader(rowsFromBatch(got, spec));
            for (let k = 0; k < want.length; k++) {
              const a = rows(k), b = want[k];
              assert.ok(Object.is(a, b) || (typeof a === "bigint" && a === b), label + " row " + k + ": " + a + " vs " + b);
            }
            checked++;
          }
        }
      }
    }
  }
  assert.ok(checked > 100, "checked " + checked);
});

test("phase K: a dictionary column's pages read straight into a predicate's verdicts equal the per-row answers", async () => {
  const words = ["alpha", "beta", "gamma", "délta", "a longer word than twelve", "", "Alpha", "TN  "];
  const n = 5000;
  const make = (k) => ({ name: "t", type: { t: "string" }, rows: Array.from({ length: n }, (_, i) => (i % 9 === k ? null : i % 500 < 40 ? words[0] : words[(i * 7 + k) % words.length])) });
  let checked = 0;
  for (const opts of [{ codec: "SNAPPY", pageBytes: 700 }, { codec: "ZSTD", pageVersion: 2, pageBytes: 3000 }, { codec: "UNCOMPRESSED" }]) {
    const bytes = await pwEncode({ n, cols: [make(2)] }, { ...opts, rowGroupRows: 2500 });
    const src = source(bytes), meta = await readFooter(src), leaf = meta.schema.leaves[0], spec = typeSpec(leaf);
    for (const rg of meta.rowGroups) {
      const chunk = rg.columns[0];
      const batch = await readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, { codes: true }));
      const cols = [{ name: "t", spec, rows: rowsFromBatch(batch, spec), leaf: { path: ["t"] } }];
      for (const filters of [[{ ci: 0, pred: "eq", value: "alpha" }], [{ ci: 0, pred: "null", value: "" }, { ci: 0, pred: "eq", value: "beta", linker: "OR" }],
        [{ ci: 0, pred: "like", value: "a", linker: "AND" }], [{ ci: 0, pred: "gt", value: "b" }], [{ ci: 0, pred: "notnull", value: "" }, { ci: 0, pred: "ne", value: "gamma" }]]) {
        const program = filterProgram(filters.map((f, i) => ({ id: "f" + i, linker: "AND", ...f })), cols);
        const want = matchIndexJs({ filters: filters.map((f, i) => ({ id: "f" + i, linker: "AND", ...f })) }, cols, rg.numRows);
        const verdicts = await readColumnChunkBatch(src, chunk, leaf, { ...batchPlan(leaf, { codes: true }), output: "match" }, 0,
          { match: (dict) => predicateDictionaryBits(program, dict) });
        const r = predicateMatchRows(program, verdicts);
        same(bitsToIndex(r.bits, rg.numRows, r.count), want, JSON.stringify(opts) + " " + JSON.stringify(filters));
        checked++;
      }
    }
  }
  assert.ok(checked >= 20);
});

test("fuzz: made-up descriptors never trap or write outside their outputs, and random text agrees with JS (fewer cases than tests/fuzz)", () => {
  const a = fuzzPredicateDescriptors(1500);
  assert.deepEqual(a.problems, []);
  const b = fuzzPredicateText(1500);
  assert.deepEqual(b.problems, []);
  assert.ok(b.values > 20000);
});
