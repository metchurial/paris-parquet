// The join kernels (paris-kernels src/join, the join mode of paris-kernels src/aggregate, src/page/infrastructure/kernels/join.js) and
// the key-first join built on them (src/page/application/engine/joins/join.js keyFirstJoin, src/page/application/engine/executor/exec.js rxJoinKernel) against their
// oracles (P7, decision 7): keys compared as application/engine/expressions/core.js valueKey compares them, the pairs a nested loop makes, and
// the executor's own JS join (KERNELS.joinOff). Keys of every domain, held as batches, dictionary codes and plain
// values; NULL keys, empty sides, uniform, Zipf (alpha = 1) and all-distinct keys; multi-column keys; every join type;
// one pass, and slices after phase K under a small budget.

import assert from "node:assert/strict";
import { test } from "node:test";
import { specToType, valueKey } from "../../../../../src/page/application/engine/expressions/core.js";
import { keyFirstJoin, keyJoinPage } from "../../../../../src/page/application/engine/joins/join.js";
import { newSession, runScript } from "../../../../../src/page/application/engine/scripts/script.js";
import { ColumnBatch, rowsReader } from "../../../../../src/page/domain/values/index.js";
import { AGG_DOMAIN, AggInstance, JOIN_NONE, joinDomOfType, KERNELS, KernelBloom, KernelJoinKeys } from "../../../../../src/page/infrastructure/kernels/index.js";
import { typeSpec } from "../../../../../src/page/infrastructure/parquet/types.js";
import { rowsFromBatch } from "../../../../../src/page/infrastructure/sources/columns.js";
import { loadMetchurial } from "../../../../conformance/lib.mjs";

let seed = 20261117;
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

const WORDS = ["", "a", "A", "ab", "TN", "TN  ", "longer than twelve", "Zürich", "zurich", "日本語", "😀", "é", "é"];
const DOUBLES = [0, -0, 1, -1, 1.5, NaN, Infinity, -Infinity, 0.1, 0.30000000000000004, 1e300];

/** `n` key values of a kind, drawn uniform, Zipf (alpha = 1) or all distinct over `d` values, with a share of NULLs. */
function values(kind, n, d, shape, nulls) {
  const draw = (i) => {
    if (rnd() < nulls) return null;
    const x = shape === "distinct" ? i : shape === "zipf" ? Math.min(d - 1, Math.floor(1 / (rnd() + 1 / d)) - 1) : randInt(d);
    switch (kind) {
      case "i32": return x - 3;
      case "i64": return x % 7 === 0 ? 9007199254740993n + BigInt(x) : x;
      case "f64": return x % 5 === 0 ? DOUBLES[x % DOUBLES.length] : x / 4;
      default: return WORDS[x % WORDS.length] + (x >= WORDS.length ? x : "");
    }
  };
  return Array.from({ length: n }, (_v, i) => draw(i));
}

/** The values held the way a scan holds them: a batch (or dictionary codes), or a plain array. */
function held(kind, vals, asBatch) {
  if (!asBatch) return { rows: vals, dom: joinDomOfType(kind === "text" ? { t: "string" } : kind === "f64" ? { t: "double" } : { t: "bigint" }) };
  if (kind === "text") {
    if (rnd() < 0.5) return { rows: rowsFromBatch(viewBatch(vals.map((v) => (v === null ? null : enc.encode(v)))), SPECS.text), dom: { domain: AGG_DOMAIN.text } };
    const dict = [...new Set(vals.filter((v) => v !== null))];
    const codes = Int32Array.from(vals.map((v) => (v === null ? 0 : dict.indexOf(v))));
    const b = new ColumnBatch({ kind: "codes", length: vals.length, values: codes, validity: validityOf(vals.map((v) => v !== null)), dictionary: viewBatch((dict.length ? dict : [""]).map((v) => enc.encode(v))) });
    return { rows: rowsFromBatch(b, SPECS.text), dom: { domain: AGG_DOMAIN.text } };
  }
  const Type = kind === "f64" ? Float64Array : BigInt64Array;
  const arr = new Type(vals.length);
  vals.forEach((v, i) => { if (v !== null) arr[i] = kind === "f64" ? v : BigInt(v); });
  const b = new ColumnBatch({ kind: kind === "f64" ? "f64" : "i64", length: vals.length, values: arr, validity: validityOf(vals.map((v) => v !== null)) });
  return { rows: rowsFromBatch(b, kind === "f64" ? SPECS.f64 : SPECS.i64), dom: { domain: kind === "f64" ? AGG_DOMAIN.float : AGG_DOMAIN.int } };
}

const typeOf = { i32: { t: "bigint" }, i64: { t: "bigint" }, f64: { t: "double" }, text: { t: "string" } };
/** A tuple's key as the JS join makes it, null where any part is NULL. */
const tupleKey = (cols, kinds, r) => {
  let k = "";
  for (let c = 0; c < cols.length; c++) { const v = cols[c][r]; if (v === null) return null; k += valueKey(v, typeOf[kinds[c]]) + "\u0001"; }
  return k;
};

test("the key table numbers equal keys alike and only them, NULL in no group, a probe finds the build side's number or none", () => {
  for (let round = 0; round < 60; round++) {
    const nk = pick([1, 1, 2, 3]);
    const kinds = Array.from({ length: nk }, () => pick(["i32", "i64", "f64", "text"]));
    const shape = pick(["uniform", "zipf", "distinct"]);
    const nb = pick([0, 1, 50, 3000]), np = pick([0, 7, 2000]);
    const bv = kinds.map((k) => values(k, nb, pick([3, 40, 5000]), shape, pick([0, 0.2]))), pv = kinds.map((k) => values(k, np, 60, "uniform", pick([0, 0.2])));
    const bh = kinds.map((k, c) => held(k, bv[c], rnd() < 0.6)), ph = kinds.map((k, c) => held(k, pv[c], rnd() < 0.6));
    const doms = bh.map((h) => ({ domain: h.dom.domain }));
    const inst = AggInstance.open(64 * MB);
    const t = new KernelJoinKeys(inst, doms);
    const bg = t.build(bh.map((h) => h.rows), nb, null, bh.map((h) => h.dom));
    const pg = t.probe(ph.map((h) => h.rows), np, null, ph.map((h) => h.dom));
    const byKey = new Map();
    for (let r = 0; r < nb; r++) {
      const k = tupleKey(bv, kinds, r);
      if (k === null) { assert.equal(bg[r], JOIN_NONE, "a NULL key is in no group"); continue; }
      if (byKey.has(k)) assert.equal(bg[r], byKey.get(k), "equal keys, one number: " + k);
      else { assert.ok(![...byKey.values()].includes(bg[r]), "a new key, a new number: " + k); byKey.set(k, bg[r]); }
    }
    assert.equal(t.keys(), byKey.size);
    for (let r = 0; r < np; r++) {
      const k = tupleKey(pv, kinds, r);
      assert.equal(pg[r], k !== null && byKey.has(k) ? byKey.get(k) : JOIN_NONE, "probe row " + r + " " + k);
    }
    assert.equal(t.keys(), byKey.size, "a probe adds no key");
  }
});

test("slices of hash buckets: each slice numbers its own keys, and together they hold each key once", () => {
  const vals = values("text", 5000, 900, "zipf", 0.1), probe = values("text", 3000, 1200, "uniform", 0.1);
  const inst = AggInstance.open(64 * MB), table = new Uint16Array(1024).map(() => randInt(3));
  const seen = new Map();
  let total = 0;
  for (let k = 0; k < 3; k++) {
    inst.reset();
    const t = new KernelJoinKeys(inst, [{ domain: AGG_DOMAIN.text }], { table, k });
    const bg = t.build([vals], vals.length, null, [{ domain: AGG_DOMAIN.text, values: true }]);
    const pg = t.probe([probe], probe.length, null, [{ domain: AGG_DOMAIN.text, values: true }]);
    total += t.keys();
    const mine = new Map();
    vals.forEach((v, r) => { if (bg[r] === JOIN_NONE) return; assert.ok(!seen.has(v) || seen.get(v) === k, "a key in one slice only"); seen.set(v, k); mine.set(v, bg[r]); });
    probe.forEach((v, r) => { assert.equal(pg[r], mine.has(v) ? mine.get(v) : JOIN_NONE); });
  }
  assert.equal(total, new Set(vals.filter((v) => v !== null)).size);
});

test("a Bloom filter has no false negatives, never passes a NULL key, keeps false positives near 1%, and intersects", () => {
  const inst = AggInstance.open(64 * MB);
  for (const kind of ["i64", "f64", "text"]) {
    const keys = values(kind, 20000, 1e9, "distinct", 0.05), other = values(kind, 50000, 1e9, "distinct", 0.05).map((v, i) => (v === null ? null : kind === "text" ? "x" + v : kind === "f64" ? i + 0.5 + 1e7 : i + 1e7));
    const hk = held(kind, keys, true), ho = held(kind, other, rnd() < 0.5);
    const doms = [{ domain: hk.dom.domain }];
    const b = new KernelBloom(inst, doms, 20000);
    b.add([hk.rows], keys.length, null, [hk.dom]);
    const self = b.test([hk.rows], keys.length, null, [hk.dom]);
    keys.forEach((v, r) => { assert.equal((self.bits[r >> 3] >> (r & 7)) & 1, v === null ? 0 : 1, kind + " row " + r); });
    const t = b.test([ho.rows], other.length, null, [ho.dom]);
    const fpr = t.passed / other.filter((v) => v !== null).length;
    assert.ok(fpr < 0.025, kind + ": false positives " + fpr);
  }
  const a = new KernelBloom(inst, [{ domain: AGG_DOMAIN.int }], 1000), c = new KernelBloom(inst, [{ domain: AGG_DOMAIN.int }], 1000);
  a.add([Int32Array.from([1, 2, 3])], 3);
  c.add([Int32Array.from([3, 4])], 2);
  a.and(c);
  const r = a.test([Int32Array.from([1, 2, 3, 4])], 4);
  assert.equal(r.bits[0] & 4, 4, "a key in both stays");
});

const lib = loadMetchurial();
const show = (v) => (v === null || v === undefined ? "∅" : typeof v === "bigint" ? v + "n" : Object.is(v, -0) ? "-0" : typeof v === "number" ? String(v) : JSON.stringify(v));

/** A statement's rows through runScript, by the join kernels or (joinOff) the executor's JS join, in order. */
async function sql(text, session, kernel) {
  KERNELS.joinOff = !kernel;
  const before = KERNELS.counts.joinKernel;
  try {
    const r = await runScript(text, { lib, session });
    const st = r.statements[0];
    if (st.status !== "done") return { error: st.status + ": " + (st.error ? st.error.message || st.error : JSON.stringify(st.unsupported || "")) };
    const cols = st.result.cols.filter((c) => !c.hidden);
    const rows = cols[0] ? cols[0].rows.map((_x, i) => cols.map((c) => show(rowsReader(c.rows)(i))).join(" | ")) : [];
    return { rows, kernel: KERNELS.counts.joinKernel - before };
  } finally {
    KERNELS.joinOff = false;
  }
}

test("SQL: every join type in the kernels gives the JS join's rows in the JS join's order (multi-column keys, NULLs, residual conditions, casts)", async () => {
  let kernelRuns = 0;
  for (let round = 0; round < 40; round++) {
    const kinds = [pick(["i32", "i64", "f64", "text"]), pick(["i32", "text"])];
    const n1 = pick([0, 3, 200, 2000]), n2 = pick([0, 5, 300]);
    const shape = pick(["uniform", "zipf", "distinct"]);
    const mk = (n, d) => {
      const cols = kinds.map((k, c) => ({ name: "k" + c, kind: k, vals: values(k, n, d, shape, pick([0, 0.15])) }));
      cols.push({ name: "v", kind: "i32", vals: Array.from({ length: n }, () => randInt(100)) });
      return { cols: cols.map((c) => { const h = held(c.kind, c.vals, rnd() < 0.5 && c.kind !== "i32"); const spec = c.kind === "text" ? SPECS.text : c.kind === "f64" ? SPECS.f64 : SPECS.i64; return { name: c.name, type: specToType(spec, null), spec, rows: h.rows, nullable: true }; }), n };
    };
    const t1 = mk(n1, pick([4, 50])), t2 = mk(n2, pick([4, 50]));
    const session = () => newSession({ sources: [{ name: "a.parquet", path: "a.parquet", relation: t1 }, { name: "b.parquet", path: "b.parquet", relation: t2 }] });
    const type = pick(["JOIN", "LEFT JOIN", "RIGHT JOIN", "FULL JOIN"]);
    const on = pick(["a.k0 = b.k0", "a.k0 = b.k0 AND a.k1 = b.k1", "a.k0 = b.k0 AND a.v < b.v", "a.k1 = b.k1"]);
    const statements = [
      "SELECT a.k0, a.k1, a.v, b.k0, b.v FROM a " + type + " b ON " + on,
      "SELECT a.k0, a.v FROM a WHERE EXISTS (SELECT 1 FROM b WHERE " + on + ")",
      "SELECT a.k0, a.v FROM a WHERE NOT EXISTS (SELECT 1 FROM b WHERE " + on + ")",
      "SELECT count(*) FROM a, b WHERE " + on,
    ];
    for (const text of statements) {
      const js = await sql(text, session(), false), kern = await sql(text, session(), true);
      assert.deepEqual(kern.rows, js.rows, text + "\n" + (js.error || ""));
      assert.equal(kern.error, js.error, text);
      kernelRuns += kern.kernel || 0;
    }
  }
  assert.ok(kernelRuns > 50, "the kernels ran the joins: " + kernelRuns);
});

/** A materialized input of the key-first join: columns of JS values, no file behind them. */
function input(name, cols, n) {
  return { name, dataset: { parts: [], numRows: n }, table: { cols, rowsLoaded: n, dataset: { numRows: n } } };
}
/** The rows a nested loop gives for `type`, as sorted tuples of A's and B's values (B's rows found by key, as equal). */
function nested(type, A, B, pairs, n1, n2) {
  const key = (cols, r, side) => { let k = ""; for (const p of pairs) { const v = cols[p[side]].rows[r]; if (v === null) return null; k += valueKey(v, { t: typeof v === "string" ? "string" : "double" }) + "|"; } return k; };
  const rowA = (r) => A.map((c) => show(r < 0 ? null : c.rows[r])), rowB = (r) => B.map((c) => show(r < 0 ? null : c.rows[r]));
  const out = [], hitB = new Set(), byKey = new Map();
  for (let b = 0; b < n2; b++) { const k = key(B, b, 1); if (k === null) continue; if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(b); }
  for (let a = 0; a < n1; a++) {
    const ka = key(A, a, 0);
    let hit = false;
    for (const b of (ka === null ? null : byKey.get(ka)) || []) {
      hit = true;
      hitB.add(b);
      if (type !== "semi" && type !== "anti") out.push([...rowA(a), ...rowB(b)].join(","));
    }
    if ((type === "semi" && hit) || (type === "anti" && !hit)) out.push(rowA(a).join(","));
    if ((type === "left" || type === "full") && !hit) out.push([...rowA(a), ...rowB(-1)].join(","));
  }
  if (type === "right" || type === "full") for (let b = 0; b < n2; b++) if (!hitB.has(b)) out.push([...rowA(-1), ...rowB(b)].join(","));
  return out.sort();
}

test("keyFirstJoin: every join type, single and multi-column keys, equals the nested loop, in one pass and in slices after phase K", async () => {
  for (let round = 0; round < 36; round++) {
    const type = ["inner", "left", "right", "full", "semi", "anti"][round % 6];
    const sliced = round >= 24;
    const n1 = sliced ? 300000 : pick([0, 9, 400, 3000]), n2 = sliced ? 250000 : pick([0, 6, 250, 2500]);
    const shape = sliced ? "distinct" : pick(["uniform", "zipf", "distinct"]);
    const multi = rnd() < 0.4;
    const col = (name, vals, spec) => ({ name, spec, rows: vals, key: name });
    const A = [col("ka", values("i32", n1, sliced ? 1e6 : 300, shape, 0.1).map((v) => (v === null ? null : Number(v))), SPECS.i64), col("ta", values("text", n1, 20, "uniform", 0.1), SPECS.text), col("va", Array.from({ length: n1 }, (_v, i) => i), SPECS.i64)];
    const B = [col("kb", values("i32", n2, sliced ? 1e6 : 300, shape, 0.1).map((v) => (v === null ? null : Number(v))), SPECS.i64), col("tb", values("text", n2, 20, "uniform", 0.1), SPECS.text), col("vb", Array.from({ length: n2 }, (_v, i) => -i), SPECS.i64)];
    const pairs = multi ? [[0, 0], [1, 1]] : [[0, 0]];
    /* a budget whose 40% share cannot hold 250,000 distinct keys and their ids makes phase K slice them */
    const budget = sliced ? 24 * MB : 512 * MB;
    const res = await keyFirstJoin({ a: input("A", A, n1), b: input("B", B, n2), pairs, type, budget });
    assert.ok(res && !res.cancelled, "the kernels ran it");
    if (sliced) assert.ok(res.report.slices > 1 && res.report.phaseK, "phase K sliced it: " + JSON.stringify(res.report));
    const layout = [...A.map((_c, ci) => ({ side: "a", ci })), ...(type === "semi" || type === "anti" ? [] : B.map((_c, ci) => ({ side: "b", ci })))];
    const want = nested(type, A, B, pairs, n1, n2);
    assert.equal(res.total, want.length, type + (multi ? " multi" : "") + ": the exact total");
    const got = [];
    for (let at = 0; at < res.total; at += 4096) {
      const cols = await keyJoinPage(res, layout, at, 4096);
      for (let i = 0; i < cols[0].length; i++) got.push(cols.map((c) => show(c[i])).join(","));
    }
    assert.deepEqual(got.sort(), want, type + (multi ? " multi" : "") + (sliced ? " sliced" : ""));
  }
});

test("keyFirstJoin refuses before any work, with the numbers, a join whose keys could not fit", async () => {
  const n = 200000, vals = Array.from({ length: n }, (_v, i) => i);
  const A = [{ name: "k", spec: SPECS.i64, rows: vals }], B = [{ name: "k", spec: SPECS.i64, rows: vals }];
  await assert.rejects(keyFirstJoin({ a: input("A", A, n), b: input("B", B, n), pairs: [[0, 0]], type: "inner", budget: 0.5 * MB }), (e) => /^Not run: the keys of the smaller side \(200,000 rows\) would take about .* over this page's 1 MB memory budget/.test(e.message));
});
