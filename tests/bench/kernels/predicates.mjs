#!/usr/bin/env node
/**
 * Predicates evaluated by the kernels against per-row closures (P7, decision 8). Each case
 * is a builder WHERE over columns held as the page holds them, timed four ways, all giving the matching rows' numbers:
 *   - today: matchIndexJs (compileFilter's closure per row) over rows that hold dictionary text as one JS
 *     string reference per row;
 *   - JS: the same closures over the rows as the page keeps them (dictionary text as codes behind the adapter);
 *   - wasm scalar and wasm SIMD: matchIndex, the predicate program in the kernels (rows copied into the arena a piece
 *     at a time, bitmaps combined there, a selection vector made from the result).
 * Generated columns come first (dictionary and plain text, doubles, integers, dates; selectivity sweeps; AND and
 * OR); with --stress FILE, the same is done over columns of a stress file read through the page kernels.
 *
 *   node tests/bench/kernels/predicates.mjs [--runs 15] [--rows 2000000] [--stress FILE.parquet]
 *
 * Writes tests/bench/kernels/results/predicates.json and .md (median / p99 ms per WHERE over `runs` timed runs after two).
 */
import { closeSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { filterProgram, matchIndexJs } from "../../../src/page/application/engine/builder/query.js";
import { ColumnBatch, cellReader, rowsConcat } from "../../../src/page/domain/values/index.js";
import { KERNEL_CLANG, KERNELS, kernelArena, kernelsBudget, predicateIndex } from "../../../src/page/infrastructure/kernels/index.js";
import { batchPlan, readColumnChunkBatch } from "../../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../../src/page/infrastructure/parquet/thrift.js";
import { typeSpec } from "../../../src/page/infrastructure/parquet/types.js";
import { dictionaryChunk, rowsFromBatch } from "../../../src/page/infrastructure/sources/columns.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i < 0 ? dflt : argv[i + 1]; };
const RUNS = Math.max(9, +opt("--runs", 15));
const ROWS = +opt("--rows", 2000000);
const STRESS = opt("--stress", null);
const LOAD_AT_START = os.loadavg()[0];

kernelsBudget(16 * 1024 * 1048576);
if (!kernelArena()) throw new Error("no kernels: " + KERNELS.reason);

let seed = 7;
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
const randInt = (k) => Math.floor(rnd() * k);
const enc = new TextEncoder();
const leafOf = (type, extra = {}) => ({ type, maxRep: 0, maxDef: 1, chain: [], path: ["c"], ...extra });
const SPEC = {
  text: typeSpec(leafOf("BYTE_ARRAY", { logical: { name: "STRING" } })),
  f64: typeSpec(leafOf("DOUBLE")),
  i32: typeSpec(leafOf("INT32")),
  date: typeSpec(leafOf("INT32", { logical: { name: "DATE" } })),
};

function viewBatch(strings) {
  const values = new Uint8Array(16 * strings.length), w = new Uint32Array(values.buffer), long = [];
  let used = 0;
  strings.forEach((s, j) => {
    const b = enc.encode(s);
    w[4 * j] = b.length;
    if (b.length <= 12) values.set(b, 16 * j + 4);
    else { values.set(b.subarray(0, 4), 16 * j + 4); w[4 * j + 2] = used; long.push(b); used += b.length; }
  });
  const bytes = new Uint8Array(Math.max(1, used));
  let at = 0;
  for (const b of long) { bytes.set(b, at); at += b.length; }
  return new ColumnBatch({ kind: "view", length: strings.length, values, validity: null, bytes });
}

/** Dictionary text both ways: as the page keeps it (codes) and as one string per row. */
function dictColumn(words, n, nullEvery = 0) {
  const codes = new Int32Array(n), valid = nullEvery ? new Uint8Array((n + 7) >> 3) : null;
  for (let i = 0; i < n; i++) {
    codes[i] = randInt(words.length);
    if (valid && i % nullEvery) valid[i >> 3] |= 1 << (i & 7);
  }
  const batch = new ColumnBatch({ kind: "codes", length: n, values: codes, validity: valid, dictionary: viewBatch(words) });
  return { now: rowsFromBatch(batch, SPEC.text), before: stringsPerRow(batch) };
}

/** A dictionary chunk as an array of one string reference per row. */
function stringsPerRow(batch, spec = SPEC.text) {
  const dict = cellReader(batch.dictionary, spec.convert, { text: true }), strings = Array.from({ length: batch.dictionary.length }, (_, c) => dict(c));
  const codes = batch.values, valid = batch.validity, out = new Array(batch.length);
  for (let i = 0; i < batch.length; i++) out[i] = valid && !((valid[i >> 3] >> (i & 7)) & 1) ? null : strings[codes[i]];
  return out;
}

const col = (name, spec, rows) => ({ name, spec, rows, leaf: { path: [name] } });

function stats(times) {
  const s = times.slice().sort((a, b) => a - b);
  return { median: +s[s.length >> 1].toFixed(3), p99: +s[Math.min(s.length - 1, Math.floor(s.length * 0.99))].toFixed(3) };
}
function time(fn) {
  for (let i = 0; i < 2; i++) fn();
  const out = [];
  for (let i = 0; i < RUNS; i++) { const t0 = performance.now(); fn(); out.push(performance.now() - t0); }
  return stats(out);
}

function sameRows(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const results = [];
function measure(group, name, filters, colsNow, colsBefore, n) {
  const q = { filters };
  const want = matchIndexJs(q, colsNow, n);
  const before = matchIndexJs(q, colsBefore, n);
  const program = filterProgram(filters, colsNow);
  const simd = predicateIndex(program, colsNow, n), scalar = predicateIndex(program, colsNow, n, { scalar: true });
  if (!sameRows(want, before) || !sameRows(want, simd) || !sameRows(want, scalar)) throw new Error(name + ": the answers differ");
  const row = {
    group, name, rows: n, matched: want.length, share: +(want.length / n).toFixed(4),
    today: time(() => matchIndexJs(q, colsBefore, n)),
    js: time(() => matchIndexJs(q, colsNow, n)),
    scalar: time(() => predicateIndex(program, colsNow, n, { scalar: true })),
    simd: time(() => predicateIndex(program, colsNow, n)),
  };
  row.speedup = +(row.today.median / row.simd.median).toFixed(1);
  row.vsScalar = +(row.scalar.median / row.simd.median).toFixed(1);
  results.push(row);
  console.log(`${group.padEnd(10)} ${name.padEnd(40)} ${String((row.share * 100).toFixed(2)).padStart(6)}%  today ${String(row.today.median).padStart(8)}  js ${String(row.js.median).padStart(8)}  scalar ${String(row.scalar.median).padStart(8)}  simd ${String(row.simd.median).padStart(8)}  ${row.speedup}x`);
}

/* generated columns */
{
  const n = ROWS;
  const words100 = Array.from({ length: 100 }, (_, i) => "w" + String(i).padStart(2, "0") + (i % 3 ? "" : "-and-a-longer-tail"));
  const dict = dictColumn(words100, n);
  const dictNull = dictColumn(words100, n, 4);
  const plainWords = Array.from({ length: n }, () => words100[randInt(100)]);
  const plainBatch = viewBatch(plainWords);
  const plain = rowsFromBatch(plainBatch, SPEC.text);
  const doubles = new Float64Array(n).map(() => Math.round(rnd() * 1e6) / 100);
  const ints = new Int32Array(n).map(() => randInt(1000));
  const days = new Int32Array(n).map(() => 18000 + randInt(1000));
  const dateRows = rowsFromBatch(new ColumnBatch({ kind: "i32", length: n, values: days, validity: null }), SPEC.date);
  const now = [col("d", SPEC.text, dict.now), col("dn", SPEC.text, dictNull.now), col("p", SPEC.text, plain), col("x", SPEC.f64, doubles), col("i", SPEC.i32, ints), col("day", SPEC.date, dateRows)];
  const before = [col("d", SPEC.text, dict.before), col("dn", SPEC.text, dictNull.before), col("p", SPEC.text, plain), col("x", SPEC.f64, doubles), col("i", SPEC.i32, ints), col("day", SPEC.date, dateRows)];
  const f = (ci, pred, value, extra = {}) => ({ id: "f" + ci + pred, ci, pred, value: String(value), linker: "AND", ...extra });
  const cases = [
    ["dict text = (1%)", [f(0, "eq", "w07")]],
    ["dict text = (1%), 1/4 null", [f(1, "eq", "w07")]],
    ["dict text IN-like OR of 3 (3%)", [f(0, "eq", "w07"), f(0, "eq", "w11", { linker: "OR" }), f(0, "eq", "w42", { linker: "OR" })]],
    ["dict text LIKE 'w0%' (10%)", [f(0, "like", "w0%", { pattern: true })]],
    ["dict text < 'w50' (50%)", [f(0, "lt", "w50")]],
    ["plain text = (1%)", [f(2, "eq", "w07")]],
    ["plain text LIKE 'w0%' (10%)", [f(2, "like", "w0%", { pattern: true })]],
    ["plain text LIKE '%-and-%' (34%)", [f(2, "like", "%-and-%", { pattern: true })]],
    ["double < (1%)", [f(3, "lt", 100)]],
    ["double BETWEEN (10%)", [f(3, "between", 1000, { valueTo: 1999.99 })]],
    ["double < (50%)", [f(3, "lt", 5000)]],
    ["int32 = (0.1%)", [f(4, "eq", 7)]],
    ["int32 < (10%)", [f(4, "lt", 100)]],
    ["int32 >= (50%)", [f(4, "ge", 500)]],
    ["date BETWEEN (10%)", [f(5, "between", "2019-04-15", { valueTo: "2019-07-23" })]],
    ["dict = AND double < (0.5%)", [f(0, "eq", "w07"), f(3, "lt", 5000)]],
    ["dict LIKE AND int < (1%)", [f(0, "like", "w0%", { pattern: true }), f(4, "lt", 100)]],
    ["double < OR dict = (2%)", [f(3, "lt", 100), f(0, "eq", "w07", { linker: "OR" })]],
    ["int < AND double < OR text = (5.5%)", [f(4, "lt", 100), f(3, "lt", 5000), f(2, "eq", "w07", { linker: "OR" })]],
  ];
  for (const [name, filters] of cases) measure("generated", name, filters, now, before, n);
}

/* a stress file's columns, read through the page kernels as the page reads them */
if (STRESS) {
  const fd = openSync(STRESS, "r"), size = statSync(STRESS).size;
  const src = { size, async read(a, b) { const buf = new Uint8Array(b - a); readSync(fd, buf, 0, b - a, a); return buf; } };
  const meta = await readFooter(src);
  const NAMES = ["sparse_005", "cat_s_003", "metric_f_000", "count_l_000", "hi_s_000", "day_d_000"];
  const now = [], before = [];
  for (const name of NAMES) {
    const leaf = meta.schema.leaves.find((l) => l.path.join(".") === name);
    const spec = typeSpec(leaf);
    let rowsNow = [], rowsBefore = [];
    for (const rg of meta.rowGroups) {
      const chunk = rg.columns.find((c) => c.meta.path.join(".") === name);
      const codes = spec.kind === "string" && dictionaryChunk(chunk.meta);
      let batch;
      try { batch = await readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, { codes })); }
      catch (_e) { batch = await readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, { codes: false })); }
      const r = rowsFromBatch(batch, spec);
      rowsNow = rowsConcat(rowsNow, r);
      rowsBefore = rowsConcat(rowsBefore, batch.kind === "codes" ? stringsPerRow(batch, spec) : r);
    }
    now.push(col(name, spec, rowsNow));
    before.push(col(name, spec, rowsBefore));
  }
  closeSync(fd);
  const n = meta.numRows;
  const f = (ci, pred, value, extra = {}) => ({ id: "s" + ci + pred, ci, pred, value: String(value), linker: "AND", ...extra });
  const label = path.basename(STRESS);
  const cases = [
    ["sparse_005 = 'alpha' (dict, 1.2%)", [f(0, "eq", "alpha")]],
    ["sparse_005 IS NULL (80%)", [f(0, "null", "")]],
    ["cat_s_003 = 'country-03' (dict, 7.7%)", [f(1, "eq", "country-03")]],
    ["cat_s_003 LIKE 'country-1%' (dict, 31%)", [f(1, "like", "country-1%", { pattern: true })]],
    ["metric_f_000 < 10 (1%)", [f(2, "lt", 10)]],
    ["metric_f_000 BETWEEN 100 AND 199.99 (10%)", [f(2, "between", 100, { valueTo: 199.99 })]],
    ["metric_f_000 < 500 (50%)", [f(2, "lt", 500)]],
    ["count_l_000 = 3 (22%)", [f(3, "eq", 3)]],
    ["hi_s_000 LIKE 'ab%' (plain, 0.4%)", [f(4, "like", "ab%", { pattern: true })]],
    ["hi_s_000 < '03' (plain, 1.2%)", [f(4, "lt", "03")]],
    ["day_d_000 BETWEEN (10%)", [f(5, "between", "2016-07-01", { valueTo: "2017-06-30" })]],
    ["sparse_005 = AND metric < 500 (0.6%)", [f(0, "eq", "alpha"), f(2, "lt", 500)]],
    ["cat_s_003 = OR metric < 10 (8.6%)", [f(1, "eq", "country-03"), f(2, "lt", 10, { linker: "OR" })]],
  ];
  for (const [name, filters] of cases) measure(label, name, filters, now, before, n);
}

const out = { when: new Date().toISOString(), node: process.version, cpu: os.cpus()[0].model, clang: KERNEL_CLANG, runs: RUNS, rows: ROWS,
  loadAtStart: LOAD_AT_START, loadAtEnd: os.loadavg()[0], results };
const dir = path.join(here, "results");
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, "predicates.json"), JSON.stringify(out, null, 1));
const cell = (s) => s.median + " / " + s.p99;
const md = ["# Predicates on encoded data", "",
  `Node ${process.version}, ${os.cpus()[0].model}, ${KERNEL_CLANG}; ${RUNS} timed runs after 2; load average ${LOAD_AT_START.toFixed(1)} at start, ${os.loadavg()[0].toFixed(1)} at end.`,
  "Each cell is ms per WHERE over every row, median / p99, ending with the matching rows' numbers. today = the per-row closures over rows kept as JS values (dictionary text as one string per row); JS = the same closures over the rows as the page keeps them; wasm = the predicate program in the kernels.", "",
  "| rows | WHERE | share | today | JS | wasm scalar | wasm SIMD | SIMD vs today | SIMD vs scalar |", "|---|---|---:|---:|---:|---:|---:|---:|---:|",
  ...results.map((r) => `| ${r.group} ${(r.rows / 1e6).toFixed(1)} M | ${r.name} | ${(r.share * 100).toFixed(2)}% | ${cell(r.today)} | ${cell(r.js)} | ${cell(r.scalar)} | ${cell(r.simd)} | ${r.speedup}x | ${r.vsScalar}x |`), ""];
writeFileSync(path.join(dir, "predicates.md"), md.join("\n"));
console.log("wrote tests/bench/kernels/results/predicates.{json,md}");
