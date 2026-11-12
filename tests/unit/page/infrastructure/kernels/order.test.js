// The order kernels (paris-kernels src/order, src/page/infrastructure/kernels/order.js) and the ranking built on them
// (src/page/application/engine/builder/query.js feedTopK, topKSkips) against their oracle (P7, decision 7): the
// builder's comparator (buildComparator), with rows that tie on every key in the order they come. Keys held as
// dictionary codes, as text views (short, long, multibyte), as typed arrays and as batches with NULLs, NaN and -0;
// one to three keys, both directions, NULLs first and last; bounds above, below and on both sides with every tie
// position; selections; and text the kernel must hand back. Every row in order (order_sort) against the same oracle,
// and keys of SQL types (the executor's) against PostgreSQL's order as the executor's comparator has it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildComparator, feedTopK, newOrderSelect, newTopK, orderSelectEnd, orderSelectFeed, orderSelectPass, quantilesOf, topKRow, topKSkips } from "../../../../../src/page/application/engine/builder/query.js";
import { compareValues, isNull } from "../../../../../src/page/application/engine/expressions/index.js";
import { floatOrder, SELECT_KERNEL_MIN, selectRows, valuesAt } from "../../../../../src/page/application/engine/expressions/select.js";
import { installOrderRanker } from "../../../../../src/page/application/ports/index.js";
import { arraySegment, ColumnBatch, rowsGather, rowsOf } from "../../../../../src/page/domain/values/index.js";
import { KERNELS, openKernelOrder } from "../../../../../src/page/infrastructure/kernels/index.js";
import { typeSpec } from "../../../../../src/page/infrastructure/parquet/types.js";
import { rowsFromBatch } from "../../../../../src/page/infrastructure/sources/columns.js";
import { fuzzOrder } from "../../../../fuzz/fuzz-order.mjs";

let seed = 20261118;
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
  f64: typeSpec(leafOf("DOUBLE")),
};

function validityOf(present) {
  if (present.every(Boolean)) return null;
  const v = new Uint8Array((present.length + 7) >> 3);
  present.forEach((p, i) => { if (p) v[i >> 3] |= 1 << (i & 7); });
  return v;
}
function viewBatch(items) {
  const values = new Uint8Array(16 * Math.max(1, items.length)), w = new Uint32Array(values.buffer);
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

/* text that shares prefixes, crosses the 4- and 12-byte view boundaries, and orders differently by code point than by UTF-16 */
const WORDS = ["", "a", "A", "ab", "abc", "abcd", "abcde", "abcdefghijkl", "abcdefghijklm", "country-00", "country-01",
  "country-10", "Zürich", "zurich", "日本語", "😀", "｡", "é", "é", "longer than twelve bytes", "longer than twelve bytez"];
const DOUBLES = [0, -0, 1, -1, 1.5, NaN, Infinity, -Infinity, 0.1, 0.30000000000000004, 1e300, -1e-300];

function values(kind, n, d, nulls) {
  return Array.from({ length: n }, () => {
    if (rnd() < nulls) return null;
    const x = randInt(d);
    switch (kind) {
      case "i32": return x - 3;
      case "i64": return x % 7 === 0 ? 9007199254740993n + BigInt(x) : x - 5;
      case "f64": return x % 3 === 0 ? DOUBLES[x % DOUBLES.length] : x / 4;
      default: return WORDS[x % WORDS.length] + (x >= WORDS.length ? String(x) : "");
    }
  });
}

/** The values held as a scan holds them: dictionary codes or views for text, a batch or a typed array for numbers. */
function held(kind, vals) {
  if (kind === "text") {
    if (rnd() < 0.5) return rowsFromBatch(viewBatch(vals.map((v) => (v === null ? null : enc.encode(v)))), SPECS.text);
    const dict = [...new Set(vals.filter((v) => v !== null))];
    if (rnd() < 0.3) dict.push(dict[0] || "x");          /* a dictionary may repeat an entry */
    const codes = Uint16Array.from(vals.map((v) => (v === null ? 0 : dict.indexOf(v))));
    const b = new ColumnBatch({ kind: "codes", length: vals.length, values: codes, validity: validityOf(vals.map((v) => v !== null)), dictionary: viewBatch((dict.length ? dict : [""]).map((v) => enc.encode(v))) });
    return rowsFromBatch(b, SPECS.text);
  }
  if (kind === "f64" && !vals.includes(null) && rnd() < 0.4) return Float64Array.from(vals);
  const Type = kind === "f64" ? Float64Array : kind === "i32" ? Int32Array : BigInt64Array;
  const arr = new Type(vals.length);
  vals.forEach((v, i) => { if (v !== null) arr[i] = kind === "i64" ? BigInt(v) : v; });
  const b = new ColumnBatch({ kind: kind === "i64" ? "i64" : kind, length: vals.length, values: arr, validity: validityOf(vals.map((v) => v !== null)) });
  return rowsFromBatch(b, SPECS[kind]);
}

/**
 * The oracle: every row and the bound rows sorted by the builder's comparator, a bound standing just before the row its
 * tie names (so a row tying it on every key falls on the side its position says); the rows between the bounds that the
 * selection holds, the first k of them.
 */
function oracle(kinds, vals, sorts, n, index, k, upper, lower, reverse) {
  const slots = [];
  for (let p = 0; p <= n; p++) {
    if (lower && lower.tie === p) slots.push({ bound: "lower" });
    if (upper && upper.tie === p) slots.push({ bound: "upper" });
    if (p < n) slots.push({ row: reverse ? n - 1 - p : p });
  }
  const cols = kinds.map((kind, c) => ({ spec: SPECS[kind], rows: slots.map((s) => (s.bound ? (s.bound === "upper" ? upper : lower).values[c] : vals[c][s.row])) }));
  const cmp = buildComparator(sorts.map((s, c) => ({ ci: c, dir: s.dir })), cols);
  const order = slots.map((_s, i) => i).sort(cmp);
  const want = index ? new Set(index) : null;
  const out = [];
  let inside = 0, open = !lower;
  for (const i of order) {
    const s = slots[i];
    if (s.bound === "lower") { open = true; continue; }
    if (s.bound === "upper") break;
    if (!open || (want && !want.has(s.row))) continue;
    inside++;
    if (out.length < k) out.push(s.row);
  }
  return { rows: out, inside };
}

const nullsFirstOf = (dir) => dir === "DESC";

test("the kernel's best rows between bounds are the comparator's, ties in the order rows come", () => {
  const ranker = openKernelOrder(256 * MB);
  assert.ok(ranker, "the kernels run here");
  let calls = 0;
  for (let round = 0; round < 300; round++) {
    const nk = pick([1, 1, 2, 3]);
    const kinds = Array.from({ length: nk }, () => pick(["i32", "i64", "f64", "text", "text"]));
    const n = pick([0, 1, 9, 200, 3000]);
    const vals = kinds.map((kind) => values(kind, n, pick([2, 5, 40, 4000]), pick([0, 0, 0.15])));
    const sorts = kinds.map(() => ({ dir: pick(["ASC", "DESC"]) }));
    const keys = kinds.map((kind, c) => ({ rows: held(kind, vals[c]), spec: SPECS[kind], desc: sorts[c].dir === "DESC", nullsFirst: nullsFirstOf(sorts[c].dir) }));
    const index = n && rnd() < 0.3 ? Uint32Array.from([...Array(n).keys()].filter(() => rnd() < 0.5)) : null;
    const k = pick([0, 1, 10, 100, 5000]);
    const boundOf = () => {
      if (!n || rnd() < 0.4) return null;
      const r = randInt(n);
      return { values: vals.map((v) => (rnd() < 0.15 ? null : v[r])), tie: pick([0, n, r, r + 1]) };
    };
    const upper = boundOf(), lower = upper && rnd() < 0.5 ? boundOf() : rnd() < 0.3 ? boundOf() : null;
    const reverse = rnd() < 0.3;
    const got = ranker.top(keys, n, index, k, upper, lower, reverse);
    assert.ok(got, "the kernel ranked kinds " + kinds.join(","));
    const want = oracle(kinds, vals, sorts, n, index, k, upper, lower, reverse);
    assert.deepEqual([...got.rows], want.rows, "round " + round + ": kinds " + kinds.join(",") + ", " + sorts.map((s) => s.dir).join(",") + ", k " + k + ", n " + n);
    assert.equal(got.inside, want.inside, "round " + round + ": rows between the bounds");
    calls++;
  }
  assert.equal(calls, 300);
});

test("every row in order (order_sort) is the comparator's, ties in the order rows come", () => {
  const ranker = openKernelOrder(256 * MB);
  for (let round = 0; round < 300; round++) {
    const nk = pick([1, 1, 2, 3]);
    const kinds = Array.from({ length: nk }, () => pick(["i32", "i64", "f64", "text", "text"]));
    const n = pick([0, 1, 9, 200, 3000]);
    const vals = kinds.map((kind) => values(kind, n, pick([2, 5, 40, 4000]), pick([0, 0, 0.15])));
    const sorts = kinds.map(() => ({ dir: pick(["ASC", "DESC"]) }));
    const keys = kinds.map((kind, c) => ({ rows: held(kind, vals[c]), spec: SPECS[kind], desc: sorts[c].dir === "DESC", nullsFirst: nullsFirstOf(sorts[c].dir) }));
    const index = n && rnd() < 0.3 ? Uint32Array.from([...Array(n).keys()].filter(() => rnd() < 0.5)) : null;
    const total = index ? index.length : n, k = pick([total, total, 0, Math.min(total, 7)]);
    const got = ranker.sort(keys, n, index, k);
    assert.ok(got, "the kernel sorted kinds " + kinds.join(","));
    const want = oracle(kinds, vals, sorts, n, index, k, null, null, false);
    assert.deepEqual([...got.rows], want.rows, "round " + round + ": kinds " + kinds.join(",") + ", " + sorts.map((s) => s.dir).join(",") + ", k " + k + ", n " + n);
  }
});

/* PostgreSQL's order as the executor's comparator (exec.js rxComparator) has it: NULLs where the key says, NaN above
   every number, text by code point, then the order rows came in */
function pgComparator(cols, keys) {
  return (a, b) => {
    for (let j = 0; j < keys.length; j++) {
      const x = cols[j][a], y = cols[j][b], k = keys[j];
      const xn = isNull(x), yn = isNull(y);
      if (xn || yn) { if (xn && yn) continue; return (xn ? -1 : 1) * (k.nullsFirst ? 1 : -1); }
      const c = compareValues(x, y, k.type);
      if (c) return k.desc ? -c : c;
    }
    return a - b;
  };
}
const PG_DOUBLES = [0, -0, 1, -1, 2.5, NaN, -NaN, Infinity, -Infinity, 1e-310, -1e300];
/* bigints as the executor holds them: JS numbers, and BigInts past 2^53 that a double would round together */
const PG_BIGINTS = [0, -1, 1, 2n ** 53n + 1n, 2n ** 53n, -(2n ** 53n) - 1n, 2n ** 62n, -(2n ** 63n) + 1n, 2n ** 63n - 2n, 9007199254740993n];
/* numerics as texts of differing scales (a numeric without a scale), equal values written two ways among them */
const PG_NUMERICS = ["0", "-0.5", "0.50", "1.25", "1.250", "-1.25", "12345678901234.5678", "12345678901234.5679", "-99", "3", "0.001"];
const PG_TEXT = ["", "a", "ab", "b", "Zürich", "zurich", "日本", "😀", "\uffff", "\ue000", "longer than twelve bytes", "longer than twelve bytez"];

test("keys of SQL types order as PostgreSQL does in the executor, in a top-N and in a whole sort", () => {
  const ranker = openKernelOrder(256 * MB);
  const typeOf = { int: { t: "int" }, bigint: { t: "bigint" }, double: { t: "double" }, text: { t: "string" }, date: { t: "date" },
    numeric: { t: "decimal", p: null, s: null }, money: { t: "decimal", p: 12, s: 2 } };
  for (let round = 0; round < 300; round++) {
    const kinds = Array.from({ length: pick([1, 1, 2, 3]) }, () => pick(["int", "bigint", "double", "double", "text", "date", "numeric", "money"]));
    const n = pick([1, 9, 200, 3000]), d = pick([3, 40, 5000]), nulls = pick([0, 0.2]);
    const cols = kinds.map((kind) => Array.from({ length: n }, () => {
      if (rnd() < nulls) return null;
      const x = randInt(d);
      if (kind === "double") return x % 4 === 0 ? PG_DOUBLES[x % PG_DOUBLES.length] : x / 8 - 100;
      if (kind === "text") return PG_TEXT[x % PG_TEXT.length] + (x >= PG_TEXT.length ? String(x % 97) : "");
      if (kind === "date") return Date.UTC(2020, 0, 1) + 86400000 * (x - 50);
      if (kind === "bigint") return x % 3 === 0 ? PG_BIGINTS[x % PG_BIGINTS.length] : x - 20;
      if (kind === "numeric") return x % 2 === 0 ? PG_NUMERICS[x % PG_NUMERICS.length] : (x / 8 - 100).toFixed(x % 3);
      if (kind === "money") return ((x - 50) / 4).toFixed(2);
      return x - 20;
    }));
    const keys = kinds.map((kind, c) => {
      /* as the executor holds them: plain arrays, typed arrays, or an index over either (a HAVING's or a join's) */
      let rows = cols[c];
      if (kind === "double" && !nulls && rnd() < 0.4) rows = Float64Array.from(rows);
      if (rnd() < 0.4) {
        const perm = Int32Array.from([...Array(n).keys()]);
        rows = rowsGather(rowsOf([arraySegment(rows)]), perm);
      }
      const desc = rnd() < 0.5;
      return { rows, type: typeOf[kind], desc, nullsFirst: rnd() < 0.5 ? desc : !desc };
    });
    const all = [...Array(n).keys()].sort(pgComparator(cols, keys));
    const k = pick([1, 10, n]);
    const top = ranker.top(keys, n, null, k), sorted = ranker.sort(keys, n, null, k);
    assert.ok(top && sorted, "the kernel took kinds " + kinds.join(","));
    const what = "round " + round + ": " + kinds.join(",") + " " + keys.map((x) => (x.desc ? "DESC" : "ASC") + (x.nullsFirst ? " NULLS FIRST" : "")).join(",") + ", n " + n + ", k " + k;
    assert.deepEqual([...top.rows], all.slice(0, k), "top: " + what);
    assert.deepEqual([...sorted.rows], all.slice(0, k), "sort: " + what);
  }
});

test("SQL-typed keys the kernel cannot order as the executor does go back to JS", () => {
  const ranker = openKernelOrder(16 * MB);
  const key = (rows, type) => [{ rows, type, desc: false, nullsFirst: false }];
  const sorted = (rows, type) => { const got = ranker.sort(key(rows, type), rows.length, null, rows.length); return got && [...got.rows]; };
  assert.deepEqual(sorted([2n ** 53n + 1n, 1, 2n ** 53n, -3], { t: "bigint" }), [3, 1, 2, 0], "an integer past 2^53 is ordered exactly");
  assert.deepEqual(sorted(["1.50", "-2", "1.5", "0.25"], { t: "decimal", p: null, s: null }), [1, 3, 0, 2], "a numeric by its value, equal values in the order they come");
  assert.equal(sorted([1, -(2n ** 63n), 3], { t: "bigint" }), null, "the least int64 is NULL's word");
  assert.equal(sorted([1, 2n ** 63n - 1n], { t: "bigint" }), null, "and so is the greatest");
  assert.equal(sorted(["1", "NaN"], { t: "decimal", p: null, s: null }), null, "numeric's NaN is JS's");
  assert.equal(sorted(["1", "1e5"], { t: "decimal", p: null, s: null }), null, "an exponent is JS's");
  assert.equal(sorted(["1", "123456789012345678901234567890"], { t: "decimal", p: null, s: null }), null, "past 64 bits is JS's");
  assert.equal(sorted(["1.50", "1.505"], { t: "decimal", p: 10, s: 2 }), null, "more decimals than the type's scale is JS's");
  assert.equal(ranker.sort(key(["a", "\ud800", "b"], { t: "string" }), 3, null, 3), null, "a lone surrogate");
  assert.equal(ranker.sort(key([true, false], { t: "boolean" }), 2, null, 2), null, "booleans are JS's");
  assert.equal(ranker.top(key([{ months: 1 }, { months: 2 }], { t: "interval" }), 2, null, 1), null, "intervals are JS's");
});

test("text JS reads differently from its bytes, and columns the kernel does not order, go back to JS", () => {
  const ranker = openKernelOrder(16 * MB);
  const bad = rowsFromBatch(viewBatch([enc.encode("a"), Uint8Array.from([0xff, 0x61]), enc.encode("b")]), SPECS.text);
  assert.equal(ranker.top([{ rows: bad, spec: SPECS.text, desc: false, nullsFirst: false }], 3, null, 2), null, "invalid UTF-8");
  const bom = rowsFromBatch(viewBatch([enc.encode("a"), Uint8Array.from([0xef, 0xbb, 0xbf, 0x61])]), SPECS.text);
  assert.equal(ranker.top([{ rows: bom, spec: SPECS.text, desc: false, nullsFirst: false }], 2, null, 2), null, "a leading byte order mark");
  const dec = { kind: "number", decimal: true, label: "decimal(12,2)", physical: "INT64", identity: false };
  assert.equal(ranker.top([{ rows: ["1.50", "2.00"], spec: dec, desc: false, nullsFirst: false }], 2, null, 2), null, "decimals are JS's");
  const date = typeSpec(leafOf("INT32", { logical: { name: "DATE" } }));
  assert.equal(ranker.top([{ rows: Int32Array.from([3, 1]), spec: date, desc: false, nullsFirst: false }], 2, null, 2), null, "dates are JS's");
});

test("a ranking fed row group by row group keeps the same rows with the kernels as without", () => {
  installOrderRanker(openKernelOrder);
  try {
    for (let round = 0; round < 40; round++) {
      const kinds = pick([["text"], ["f64"], ["text", "i32"], ["i64", "text"]]);
      const n = 6000, sizes = [1000, 1, 2500, 7, 2492];
      const vals = kinds.map((kind) => values(kind, n, pick([3, 50, 5000]), pick([0, 0.1])));
      const q = { mode: "", filters: [], sort: kinds.map((_k, c) => ({ id: "s" + c, ci: c, dir: pick(["ASC", "DESC"]) })), limit: null };
      const K = pick([1, 10, 100, 3000]);
      const runs = [true, false].map((kernel) => {
        const t = newTopK(q, K, kernel ? 64 * MB : 0);
        assert.equal(!!t.kernel, kernel);
        let at = 0;
        sizes.forEach((size, gi) => {
          const cols = kinds.map((kind, c) => ({ name: "c" + c, spec: SPECS[kind], rows: held(kind, vals[c].slice(at, at + size)) }));
          feedTopK(t, cols, size, 0, gi, null);
          at += size;
        });
        return t.group.map((g, i) => g + ":" + t.row[i]);
      });
      assert.deepEqual(runs[0], runs[1], "round " + round + ": " + kinds.join(","));
    }
  } finally {
    installOrderRanker(null);
  }
  assert.ok(KERNELS.counts.orderKernel > 0);
});

test("a row group whose statistics cannot beat the K-th kept is passed over", () => {
  const q = (dir, keys = 1) => ({ sort: Array.from({ length: keys }, (_v, c) => ({ ci: c, dir })), filters: [] });
  const full = (dir, kth, keys = 1) => {
    const t = newTopK(q(dir, keys), 2);
    t.best = Array.from({ length: keys }, () => ["a", kth]); t.part = [0, 0]; t.group = [0, 0]; t.row = [0, 1];
    return t;
  };
  const spec = SPECS.text;
  assert.equal(topKSkips(full("ASC", "m"), { lo: "n", hi: "z", nulls: 0 }, spec), true, "every value after the K-th");
  assert.equal(topKSkips(full("ASC", "m"), { lo: "m", hi: "z", nulls: 0 }, spec), true, "one key: a tie loses, it comes later");
  assert.equal(topKSkips(full("ASC", "m", 2), { lo: "m", hi: "z", nulls: 0 }, spec), false, "two keys: a tie may win on the second");
  assert.equal(topKSkips(full("ASC", "m"), { lo: "l", hi: "z", nulls: 0 }, spec), false, "a value before the K-th");
  assert.equal(topKSkips(full("ASC", "m"), { lo: "n", hi: "z", nulls: 5 }, spec), true, "NULLs come last ascending");
  assert.equal(topKSkips(full("DESC", "m"), { lo: "a", hi: "l", nulls: 0 }, spec), true, "descending: every value below the K-th");
  assert.equal(topKSkips(full("DESC", "m"), { lo: "a", hi: "l", nulls: 1 }, spec), false, "descending: a NULL comes first");
  assert.equal(topKSkips(full("DESC", "m"), { lo: "a", hi: "l", nulls: null }, spec), false, "descending: NULLs unknown");
  assert.equal(topKSkips(full("DESC", null), { lo: "a", hi: "z", nulls: 0 }, spec), true, "descending, the K-th NULL: every value comes after");
  assert.equal(topKSkips(full("ASC", null), { lo: "a", hi: "z", nulls: 0 }, spec), false, "ascending, the K-th NULL: any value beats it");
  const part = newTopK(q("ASC"), 3);
  part.best = [["a"]]; part.row = [0]; part.part = [0]; part.group = [0];
  assert.equal(topKSkips(part, { lo: "z", hi: "z", nulls: 0 }, spec), false, "a ranking not yet full takes every group");
  const nums = full("ASC", 5);
  nums.best = [[1, 5]];
  assert.equal(topKSkips(nums, { lo: 5.5, hi: 9, nulls: 0 }, SPECS.f64), true);
  assert.equal(topKSkips(nums, { lo: 4.5, hi: 9, nulls: 0 }, SPECS.f64), false);
});

test("stretches of a sorted scroll, forwards from a row and backwards from the end, are the order cut in pieces", () => {
  for (const kernel of [true, false]) {
    installOrderRanker(kernel ? openKernelOrder : null);
    try {
      for (let round = 0; round < 12; round++) {
        const kinds = pick([["text"], ["f64"], ["text", "i32"], ["i64"]]);
        const sizes = [700, 1, 1300, 7, 992], n = 3000;
        const vals = kinds.map((kind) => values(kind, n, pick([3, 50, 4000]), pick([0, 0.1])));
        const q = { mode: "", filters: [], sort: kinds.map((_k, c) => ({ id: "s" + c, ci: c, dir: pick(["ASC", "DESC"]) })), limit: null };
        const cols = kinds.map((kind, c) => ({ spec: SPECS[kind], rows: vals[c] }));
        const all = [...Array(n).keys()].sort(buildComparator(q.sort, cols));
        const groups = [];
        let at = 0;
        for (const size of sizes) { groups.push({ gi: groups.length, at, size }); at += size; }
        const pass = (k, opts) => {
          const t = newTopK(q, k, kernel ? 64 * MB : 0, opts);
          for (const g of opts.reverse ? [...groups].reverse() : groups) {
            feedTopK(t, kinds.map((kind, c) => ({ spec: SPECS[kind], rows: held(kind, vals[c].slice(g.at, g.at + g.size)) })), g.size, 0, g.gi, null);
          }
          return t;
        };
        const global = (t, i) => groups[t.group[i]].at + t.row[i];
        const R = pick([1, 97, 1000]);
        const forward = [];
        let after = null;
        for (let w = 0; forward.length < n && w < 40; w++) {
          const t = pass(R, { after });
          for (let i = 0; i < t.row.length; i++) forward.push(global(t, i));
          if (!t.row.length) break;
          after = topKRow(t, t.row.length - 1);
        }
        const shown = Math.min(forward.length, 40 * R);
        assert.deepEqual(forward.slice(0, shown), all.slice(0, shown), "forwards, R " + R + ", " + kinds.join(",") + (kernel ? " in the kernel" : " in JS"));
        const tail = pass(R, { reverse: true });
        const back = tail.row.map((_r, i) => global(tail, i)).reverse();
        assert.deepEqual(back, all.slice(n - Math.min(R, n)), "the last stretch, backwards");
        if (back.length) {
          const before = pass(R, { reverse: true, after: topKRow(tail, tail.row.length - 1) });
          const prev = before.row.map((_r, i) => global(before, i)).reverse();
          assert.deepEqual(prev, all.slice(Math.max(0, n - 2 * R), n - R), "the stretch before it");
        }
      }
    } finally {
      installOrderRanker(null);
    }
  }
});

test("the rows at a few places of the order (order_select) are the comparator's, ties in the order rows come", () => {
  const ranker = openKernelOrder(256 * MB);
  for (let round = 0; round < 300; round++) {
    const nk = pick([1, 1, 1, 2, 3]);
    const kinds = Array.from({ length: nk }, () => pick(["i32", "i64", "f64", "text", "text"]));
    const n = pick([1, 9, 64, 65, 200, 3000, 70000]);
    const vals = kinds.map((kind) => values(kind, n, pick([2, 5, 40, 4000, 1e9]), pick([0, 0, 0.15])));
    const sorts = kinds.map(() => ({ dir: pick(["ASC", "DESC"]) }));
    const keys = kinds.map((kind, c) => ({ rows: held(kind, vals[c]), spec: SPECS[kind], desc: sorts[c].dir === "DESC", nullsFirst: nullsFirstOf(sorts[c].dir) }));
    const index = n > 1 && rnd() < 0.3 ? Uint32Array.from([...Array(n).keys()].filter(() => rnd() < 0.5)) : null;
    const total = index ? index.length : n;
    if (!total) continue;
    const places = Array.from({ length: pick([1, 2, 4]) }, () => pick([0, total - 1, randInt(total), Math.floor(total / 2)]));
    const got = ranker.select(keys, n, index, places);
    assert.ok(got, "the kernel selected kinds " + kinds.join(","));
    const all = oracle(kinds, vals, sorts, n, index, total, null, null, false).rows;
    assert.deepEqual([...got], places.map((p) => all[p]), "round " + round + ": kinds " + kinds.join(",") + ", " + sorts.map((s) => s.dir).join(",") + ", n " + n + ", places " + places.join(","));
  }
});

test("a percentile's values found by selection are a sort's, in the builder and for SQL's types", () => {
  installOrderRanker(openKernelOrder);
  try {
    for (const n of [SELECT_KERNEL_MIN - 1, SELECT_KERNEL_MIN, 50000]) {
      const doubles = Array.from({ length: n }, () => (rnd() < 0.01 ? pick([NaN, Infinity, -Infinity, -0, 0]) : Math.round((rnd() - 0.5) * 1e6) / 100));
      const places = [0, 1, n >> 1, (n >> 1) + 1, n - 1];
      const sorted = doubles.slice().sort(floatOrder);
      const got = valuesAt(doubles, places, { t: "double" }, floatOrder);
      assert.deepEqual(places.map((p) => got.get(p)), places.map((p) => sorted[p]), "doubles, n " + n);
      const texts = Array.from({ length: n }, () => WORDS[randInt(WORDS.length)] + randInt(50));
      /* text by code point, which is the order of its UTF-8 bytes */
      const bytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
      const tsorted = texts.slice().sort(bytes);
      const tgot = valuesAt(texts, places, { t: "string" }, bytes);
      assert.deepEqual(places.map((p) => tgot.get(p)), places.map((p) => tsorted[p]), "text, n " + n);
      /* bigints past 2^53 and numerics, which a double cannot tell apart, by selection too */
      const big = Array.from({ length: n }, () => (rnd() < 0.5 ? 2n ** 60n + BigInt(randInt(1000)) : randInt(1000) - 500));
      const exact = (a, b) => compareValues(a, b, { t: "bigint" });
      const bsorted = big.slice().sort(exact);
      if (n >= SELECT_KERNEL_MIN) assert.ok(selectRows(big, places, { t: "bigint" }), "the kernels selected the bigints");
      const bgot = valuesAt(big, places, { t: "bigint" }, exact);
      assert.deepEqual(places.map((p) => bgot.get(p)), places.map((p) => bsorted[p]), "bigints, n " + n);
      const nums = Array.from({ length: n }, () => (randInt(2e6) / 10 ** randInt(4) - 100).toFixed(randInt(4)));
      const numeric = { t: "decimal", p: null, s: null }, byValue = (a, b) => compareValues(a, b, numeric);
      const nsorted = nums.slice().sort(byValue);
      if (n >= SELECT_KERNEL_MIN) assert.ok(selectRows(nums, places, numeric), "the kernels selected the numerics");
      const ngot = valuesAt(nums, places, numeric, byValue);
      assert.deepEqual(places.map((p) => ngot.get(p)), places.map((p) => nsorted[p]), "numerics, n " + n);
      const acc = { vals: doubles.filter((x) => x === x && Math.abs(x) !== Infinity) };
      const ps = [0, 0.25, 0.5, 0.75, 0.9, 0.99, 1];
      const js = acc.vals.slice().sort((a, b) => a - b), m = js.length;
      const want = ps.map((p) => { const h = (m - 1) * p, lo = Math.floor(h), d = h - lo; return d ? js[lo] + (js[lo + 1] - js[lo]) * d : js[lo]; });
      assert.deepEqual(quantilesOf(acc, ps), want, "the builder's quantiles, n " + n);
    }
  } finally {
    installOrderRanker(null);
  }
});

/* a whole order's row at a place, the way a far jump in a sorted scroll finds it: counting passes over row groups */
function selectAcross(q, groups, cols, place, few) {
  const os = newOrderSelect(q, place, few, openKernelOrder(64 * MB), cols);
  let passes = 0;
  while (!os.row) {
    orderSelectPass(os);
    for (const g of groups) {
      assert.ok(orderSelectFeed(os, g.cols, g.size, 0, g.gi, null), "the kernel counted");
      if (os.pass.found) break;
    }
    orderSelectEnd(os);
    passes++;
  }
  return { row: os.row, passes };
}

test("radix selection across row groups (order_count) finds the row at any place of the order, ties in file order", () => {
  for (let round = 0; round < 60; round++) {
    const kinds = pick([["text"], ["f64"], ["text", "f64"], ["i32", "text"], ["text", "text"], ["i64"]]);
    const sizes = [1700, 1, 3300, 7, 2992], n = 8000;
    const vals = kinds.map((kind) => values(kind, n, pick([3, 50, 4000, 1e9]), pick([0, 0.1])));
    const q = { mode: "", filters: [], sort: kinds.map((_k, c) => ({ id: "s" + c, ci: c, dir: pick(["ASC", "DESC"]) })), limit: null };
    const cols = kinds.map((kind, c) => ({ spec: SPECS[kind], rows: vals[c] }));
    const all = [...Array(n).keys()].sort(buildComparator(q.sort, cols));
    const groups = [];
    let at = 0;
    for (const size of sizes) {
      groups.push({ gi: groups.length, at, size, cols: kinds.map((kind, c) => ({ spec: SPECS[kind], rows: held(kind, vals[c].slice(at, at + size)) })) });
      at += size;
    }
    for (const place of [0, randInt(n), randInt(n), n - 1]) {
      const few = pick([1, 16, 500]);
      const { row, passes } = selectAcross(q, groups, cols, place, few);
      assert.equal(groups[row.gi].at + row.row, all[place], "round " + round + ": " + kinds.join(",") + " " + q.sort.map((s) => s.dir).join(",") + ", place " + place + ", few " + few);
      assert.ok(passes <= 12, "passes " + passes);
      assert.deepEqual(row.values, q.sort.map((s) => vals[s.ci][all[place]]));
    }
  }
});

test("fuzz: damaged codes and selections are refused, never trapping, and random text agrees with JS (fewer cases than tests/fuzz)", () => {
  const r = fuzzOrder(1500);
  assert.deepEqual(r.problems, []);
  assert.ok(r.kernel > 50 && r.js > 50);
});
