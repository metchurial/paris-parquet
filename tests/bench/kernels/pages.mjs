#!/usr/bin/env node
/**
 * Column chunks decoded by the page kernels into a column batch against the JS decoder (P7,
 * decision 8), per encoding and type. Each case is one column chunk the page's own writer makes (UNCOMPRESSED, so the
 * codec is not what is timed), read three ways, each including what the page does with the result:
 *   - JS: readColumnChunk with the column's conversion, then assemble (rows as an array of values);
 *   - wasm scalar and wasm SIMD: readColumnChunkBatch (pages copied into the arena, decoded, copied out), then
 *     rowsFromBatch (the rows the page keeps: a typed array, dictionary strings, or the adapter).
 * Then "read all": every row read back once, as a scan would, through the adapter's reader for the batch and by index
 * for the JS rows, which is where text decoded lazily pays what the JS decoder paid up front.
 *
 *   node tests/bench/kernels/pages.mjs [--runs 15] [--rows 500000]
 *
 * Writes tests/bench/kernels/results/pages.json and .md: median / p99 ms per chunk over `runs` timed calls after two untimed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rowsReader } from "../../../src/page/domain/values/index.js";
import { KERNEL_CLANG, KERNELS, kernelArena, kernelsBudget } from "../../../src/page/infrastructure/kernels/index.js";
import { assemble, batchPlan, readColumnChunk, readColumnChunkBatch } from "../../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../../src/page/infrastructure/parquet/thrift.js";
import { typeSpec } from "../../../src/page/infrastructure/parquet/types.js";
import { pwEncode } from "../../../src/page/infrastructure/parquet/write.js";
import { dictionaryChunk, rowsFromBatch } from "../../../src/page/infrastructure/sources/columns.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i < 0 ? dflt : +argv[i + 1]; };
const RUNS = Math.max(9, opt("--runs", 15));
const ROWS = opt("--rows", 500000);
const LOAD_AT_START = os.loadavg()[0];

kernelsBudget(16 * 1024 * 1048576);
if (!kernelArena()) throw new Error("no kernels: " + KERNELS.reason);

let seed = 99;
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
const randInt = (k) => Math.floor(rnd() * k);
const nul = (every) => (i) => every && i % every === 0;
const WORDS = ["Paris", "Lyon", "Marseille", "Toulouse", "Nice", "Nantes", "Strasbourg", "Bordeaux", "Lille", "Rennes"];

/* name, SQL type, value at row i, writer options, nulls (one row in k) */
const CASES = [
  ["int32 plain", { t: "int" }, () => randInt(2e9) - 1e9, { dictionary: false }, 0],
  ["int32 dictionary", { t: "int" }, () => randInt(200), {}, 0],
  ["int32 delta", { t: "int" }, (i) => i * 3 + randInt(5), { dictionary: false, encodings: { c: "DELTA_BINARY_PACKED" } }, 0],
  ["int64 plain", { t: "bigint" }, () => BigInt(randInt(1e12)), { dictionary: false }, 0],
  ["int64 delta", { t: "bigint" }, (i) => BigInt(i) * 1000n + BigInt(randInt(900)), { dictionary: false, encodings: { c: "DELTA_BINARY_PACKED" } }, 0],
  ["double plain", { t: "double" }, () => Math.round(rnd() * 1e8) / 100, { dictionary: false }, 0],
  ["double plain, 1/5 null", { t: "double" }, () => Math.round(rnd() * 1e8) / 100, { dictionary: false }, 5],
  ["double byte stream split", { t: "double" }, () => Math.round(rnd() * 1e8) / 100, { dictionary: false, encodings: { c: "BYTE_STREAM_SPLIT" } }, 0],
  ["float plain", { t: "float" }, () => Math.fround(rnd() * 100), { dictionary: false }, 0],
  ["boolean", { t: "boolean" }, () => rnd() < 0.3, {}, 7],
  ["text plain (short)", { t: "string" }, () => WORDS[randInt(10)] + "-" + randInt(1e6), { dictionary: false }, 0],
  ["text plain (60 bytes)", { t: "string" }, () => "row " + randInt(1e9) + " " + "lorem ipsum dolor sit amet ".repeat(2), { dictionary: false }, 0],
  ["text delta length", { t: "string" }, () => WORDS[randInt(10)] + "-" + randInt(1e6), { dictionary: false, encodings: { c: "DELTA_LENGTH_BYTE_ARRAY" } }, 0],
  ["text dictionary (codes)", { t: "string" }, () => WORDS[randInt(10)], {}, 9],
  ["decimal(12,2) int64", { t: "decimal", p: 12, s: 2 }, () => (randInt(1e9) / 100).toFixed(2), { dictionary: false }, 0],
  ["decimal(30,4) fixed", { t: "decimal", p: 30, s: 4 }, () => String(randInt(1e9)) + "123456.7890", { dictionary: false }, 0],
  ["date", { t: "date" }, () => randInt(20000) * 86400000, { dictionary: false }, 0],
  ["timestamp", { t: "timestamp" }, (i) => 1.6e12 + i * 1000, { dictionary: false }, 0],
];

function stats(times) {
  const s = times.slice().sort((a, b) => a - b);
  return { median: s[s.length >> 1], p99: s[Math.min(s.length - 1, Math.floor(s.length * 0.99))] };
}
async function time(fn) {
  for (let i = 0; i < 2; i++) await fn();
  const out = [];
  for (let i = 0; i < RUNS; i++) { const t0 = performance.now(); await fn(); out.push(performance.now() - t0); }
  return stats(out);
}

const rows = [];
for (const [name, type, f, opts, every] of CASES) {
  const isNull = nul(every);
  const rel = { n: ROWS, cols: [{ name: "c", type, rows: Array.from({ length: ROWS }, (_, i) => (isNull(i) ? null : f(i))) }] };
  const bytes = await pwEncode(rel, { codec: "UNCOMPRESSED", rowGroupRows: ROWS, pageBytes: 1 << 20, ...opts });
  const src = { size: bytes.length, async read(a, b) { return bytes.subarray(a, b); } };
  const meta = await readFooter(src), leaf = meta.schema.leaves[0], chunk = meta.rowGroups[0].columns[0], spec = typeSpec(leaf);
  const codes = spec.kind === "string" && dictionaryChunk(chunk.meta);
  let jsRows, kernelRows;
  const js = await time(async () => { const raw = await readColumnChunk(src, chunk, leaf, spec.convert); jsRows = assemble(leaf, raw.values, raw.defs, raw.reps, null); });
  const scalar = await time(async () => { rowsFromBatch(await readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, { codes, scalar: true })), spec); });
  const simd = await time(async () => { kernelRows = rowsFromBatch(await readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, { codes })), spec); });
  const scan = async (r) => { const read = rowsReader(r); let k = 0; for (let i = 0; i < ROWS; i++) if (read(i) !== null) k++; return k; };
  const readJs = await time(() => scan(jsRows)), readKernel = await time(() => scan(kernelRows));
  const row = { name, encodings: chunk.meta.encodings.join("/"), bytes: chunk.meta.totalCompressedSize, js, scalar, simd, readJs, readKernel,
    speedup: js.median / simd.median, endToEnd: (js.median + readJs.median) / (simd.median + readKernel.median) };
  rows.push(row);
  const f2 = (x) => x.median.toFixed(2) + " / " + x.p99.toFixed(2);
  console.log(name.padEnd(28), "JS", f2(js).padStart(16), " scalar", f2(scalar).padStart(16), " SIMD", f2(simd).padStart(16),
    (row.speedup.toFixed(1) + "x").padStart(7), " read all JS", f2(readJs).padStart(14), " batch", f2(readKernel).padStart(14), (row.endToEnd.toFixed(1) + "x").padStart(7));
}

const env = { node: process.version, cpu: os.cpus()[0].model, cores: os.cpus().length, clang: KERNEL_CLANG, rows: ROWS, runs: RUNS,
  loadStart: LOAD_AT_START, loadEnd: os.loadavg()[0], when: new Date().toISOString() };
mkdirSync(path.join(here, "results"), { recursive: true });
writeFileSync(path.join(here, "results", "pages.json"), JSON.stringify({ env, rows }, null, 1));
const f2 = (x) => x.median.toFixed(2) + " / " + x.p99.toFixed(2);
const md = ["# Page kernels: column chunks into column batches, against the JS decoder", "",
  `Node ${env.node}, ${env.cpu}, ${env.clang}. One chunk of ${ROWS.toLocaleString("en-US")} rows per case, UNCOMPRESSED, ` +
  `1 MB pages; ms per chunk, median / p99 of ${RUNS} runs after two warm-ups. Load average ${env.loadStart.toFixed(1)} at start, ${env.loadEnd.toFixed(1)} at end.`, "",
  "Decode includes what the page does with the result: the JS rows (readColumnChunk + assemble), or the batch's rows " +
  "(readColumnChunkBatch + rowsFromBatch). \"Read all\" reads every row back once through rowsReader, which is where text " +
  "and converted values in a batch pay their decoding; the last column is decode plus read all, JS over kernel.", "",
  "| case | encodings | JS | wasm scalar | wasm SIMD | decode speed-up | read all, JS rows | read all, batch | decode + read all |",
  "|---|---|---:|---:|---:|---:|---:|---:|---:|",
  ...rows.map((r) => `| ${r.name} | ${r.encodings} | ${f2(r.js)} | ${f2(r.scalar)} | ${f2(r.simd)} | ${r.speedup.toFixed(1)}x | ${f2(r.readJs)} | ${f2(r.readKernel)} | ${r.endToEnd.toFixed(1)}x |`), ""];
writeFileSync(path.join(here, "results", "pages.md"), md.join("\n"));
console.log("\nwrote tests/bench/kernels/results/pages.{json,md}");
