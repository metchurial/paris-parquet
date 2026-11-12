#!/usr/bin/env node
/**
 * The RLE / bit-packed hybrid decoder three ways (P7, decision 8): the JS decoder (rleHybridJs), the
 * kernel's scalar path and its SIMD path. Both kernel columns are what the page pays: copying the page's bytes into
 * the arena, decoding, and copying the values out into a new Int32Array. "SIMD, decode only" leaves the copies out.
 *
 *   node tests/bench/kernels/rle-hybrid.mjs [--runs 21] [--quick]
 *
 * Writes tests/bench/kernels/results/rle-hybrid.json and .md. Times are per call, in milliseconds: the median and the p99
 * of `runs` timed calls after three untimed ones. The "small" table times calls of a few values each, which is what
 * decides RLE_KERNEL_MIN_VALUES.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KERNEL_CLANG, KERNELS, kernelArena, kernelsBudget, rleHybridKernel, rleKernelPays } from "../../../src/page/infrastructure/kernels/index.js";
import { rleHybridJs } from "../../../src/page/infrastructure/parquet/encoding.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i < 0 ? dflt : +argv[i + 1]; };
const RUNS = Math.max(15, opt("--runs", 21));
const QUICK = argv.includes("--quick");
const LOAD_AT_START = os.loadavg()[0];
const SIZES = QUICK ? [1e6] : [1e6, 1e7];
const WIDTHS = [1, 3, 8, 12, 20];

/* a 10 M-value call needs about 80 MB of arena; the page's own pages are far smaller */
kernelsBudget(16 * 1024 * 1048576);
if (!kernelArena()) throw new Error("no kernels: " + KERNELS.reason);

let seed = 99;
const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };

/**
 * `n` values at width `w`. Run-heavy: runs of 8 to 200 repeats (RLE) with one bit-packed stretch of 8 to 64 values
 * after every four runs ("mixed": after every run), about what a sorted or low-cardinality column's dictionary indices look like. Packed-heavy:
 * every value random, so the writer bit-packs all of it, as for a high-cardinality column or random levels.
 */
function encode(n, w, regime) {
  const out = new Uint8Array(Math.ceil(n * (w / 8 + 0.5)) + 1024);
  let o = 0;
  const uvarint = (v) => { while (v >= 128) { out[o++] = (v & 127) | 128; v >>>= 7; } out[o++] = v; };
  const max = 2 ** w;
  const packed = (count) => {
    const groups = Math.ceil(count / 8);
    uvarint(groups * 2 + 1);
    let acc = 0, bits = 0;
    for (let q = 0; q < groups * 8; q++) {
      acc += Math.floor(rnd() * max) * 2 ** bits; bits += w;
      while (bits >= 8) { out[o++] = acc % 256; acc = Math.floor(acc / 256); bits -= 8; }
    }
    return groups * 8;
  };
  let made = 0;
  if (regime === "packed") {
    while (made < n) made += packed(Math.min(n - made, 8 * 4096));
  } else {
    let k = 0;
    const every = regime === "mixed" ? 2 : 5;
    while (made < n) {
      if (++k % every === 0) { made += packed(8 * (1 + Math.floor(rnd() * 8))); continue; }
      const run = 8 + Math.floor(rnd() * 193), v = Math.floor(rnd() * max);
      uvarint(run * 2);
      for (let b = 0, x = v; b < (w + 7) >> 3; b++, x = Math.floor(x / 256)) out[o++] = x % 256;
      made += run;
    }
  }
  return out.slice(0, o);
}

function time(fn) {
  for (let i = 0; i < 3; i++) fn();
  const t = [];
  for (let i = 0; i < RUNS; i++) { const t0 = performance.now(); fn(); t.push(performance.now() - t0); }
  t.sort((a, b) => a - b);
  const q = (p) => t[Math.min(t.length - 1, Math.ceil(p * t.length) - 1)];
  return { median: q(0.5), p99: q(0.99) };
}

/** The kernel alone: input already in the arena, output left there. */
function decodeOnly(bytes, w, n) {
  const arena = kernelArena();
  const at = arena.alloc(bytes.length, 16), out = arena.alloc(n * 4, 16), res = arena.alloc(8, 8);
  arena.u8().set(bytes, at);
  return () => arena.exports.rle_hybrid_decode(at, bytes.length, w, n, out, 0, res);
}

const rows = [];
for (const n of SIZES) {
  for (const w of WIDTHS) {
    for (const regime of ["runs", "packed"]) {
      const bytes = encode(n, w, regime);
      const expect = rleHybridJs(bytes, 0, bytes.length, w, n);
      const simd = rleHybridKernel(bytes, 0, bytes.length, w, n);
      const scalar = rleHybridKernel(bytes, 0, bytes.length, w, n, { scalar: true });
      for (const r of [simd, scalar]) {
        if (r.status !== 0 || r.values.length !== n || r.values.some((v, i) => v !== expect[i])) throw new Error("kernel disagrees with JS at n=" + n + " w=" + w + " " + regime);
      }
      const js = time(() => rleHybridJs(bytes, 0, bytes.length, w, n));
      const sc = time(() => rleHybridKernel(bytes, 0, bytes.length, w, n, { scalar: true }));
      const si = time(() => rleHybridKernel(bytes, 0, bytes.length, w, n));
      const mark = kernelArena().mark();
      const only = time(decodeOnly(bytes, w, n));
      kernelArena().release(mark);
      rows.push({ n, width: w, regime, bytes: bytes.length, js, scalar: sc, simd: si, simdDecodeOnly: only });
      console.log(`n=${n} w=${w} ${regime}: js ${js.median.toFixed(2)} scalar ${sc.median.toFixed(2)} simd ${si.median.toFixed(2)} (decode only ${only.median.toFixed(2)}) ms`);
    }
  }
}

/* small calls, as a page's levels or a short dictionary page make: each timed sample is many calls. These decide
   rleKernelPays, so each row also says which path the page routes it to and whether that was the faster one. */
const small = [];
for (const w of [1, 3, 8, 16]) {
  for (const regime of ["runs", "mixed", "packed"]) {
    for (const count of [32, 64, 128, 256, 512, 1024, 2048]) {
      const bytes = encode(count, w, regime), calls = Math.max(50, Math.floor(200000 / count));
      const js = time(() => { for (let i = 0; i < calls; i++) rleHybridJs(bytes, 0, bytes.length, w, count); });
      const si = time(() => { for (let i = 0; i < calls; i++) rleHybridKernel(bytes, 0, bytes.length, w, count); });
      const per = (t) => ({ median: (t.median * 1000) / calls, p99: (t.p99 * 1000) / calls });
      const route = rleKernelPays(bytes.length, w, count) ? "wasm" : "js";
      const faster = per(si).median < per(js).median ? "wasm" : "js";
      small.push({ count, width: w, regime, bytes: bytes.length, calls, jsUs: per(js), simdUs: per(si), route, faster });
      console.log(`small w=${w} ${regime} count=${count}: js ${per(js).median.toFixed(3)} us, simd ${per(si).median.toFixed(3)} us, routed to ${route}`);
    }
  }
}
/* the machine may be busy with other work; the load average says how much, next to numbers it would skew */
const env = { node: process.version, v8: process.versions.v8, cpu: os.cpus()[0]?.model, cores: os.cpus().length, platform: os.platform() + " " + os.arch(),
  clang: KERNEL_CLANG, runs: RUNS, loadAtStart: LOAD_AT_START, loadAtEnd: os.loadavg()[0] };
const f = (t) => t.median.toFixed(2) + " / " + t.p99.toFixed(2);
const speed = (a, b) => (a.median / b.median).toFixed(1) + "x";
const md = [
  "# RLE / bit-packed hybrid decode: JS vs wasm", "",
  `${env.node} (V8 ${env.v8}), ${env.cpu} (${env.cores} cores), ${env.platform}; kernels built with ${env.clang}. ${RUNS} timed runs per cell after 3 warm-up runs.`,
  `One-minute load average ${env.loadAtStart.toFixed(1)} at the start and ${env.loadAtEnd.toFixed(1)} at the end: other work shared the machine.`,
  "Times are milliseconds per call, median / p99. Both wasm columns include copying the input into the arena and the values out.", "",
  "| N | width | data | JS | wasm scalar | wasm SIMD | SIMD vs JS | SIMD decode only |",
  "|---:|---:|---|---:|---:|---:|---:|---:|",
  ...rows.map((r) => `| ${r.n / 1e6} M | ${r.width} | ${r.regime === "runs" ? "run-heavy" : "packed"} | ${f(r.js)} | ${f(r.scalar)} | ${f(r.simd)} | ${speed(r.js, r.simd)} | ${f(r.simdDecodeOnly)} |`),
  "", "Small calls, microseconds per call, median / p99. \"Routed\" is where rleKernelPays sends the call; a * marks a call it",
  "sends to the slower path.", "",
  "| width | data | values | bytes | JS | wasm SIMD | SIMD vs JS | routed |", "|---:|---|---:|---:|---:|---:|---:|---|",
  ...small.map((s) => `| ${s.width} | ${s.regime === "runs" ? "run-heavy" : s.regime} | ${s.count} | ${s.bytes} | ${s.jsUs.median.toFixed(3)} / ${s.jsUs.p99.toFixed(3)} | ${s.simdUs.median.toFixed(3)} / ${s.simdUs.p99.toFixed(3)} | ${(s.jsUs.median / s.simdUs.median).toFixed(1)}x | ${s.route}${s.route === s.faster ? "" : " *"} |`),
  "",
].join("\n");
const outDir = path.join(here, "results");
mkdirSync(outDir, { recursive: true });
if (!QUICK) {
  writeFileSync(path.join(outDir, "rle-hybrid.json"), JSON.stringify({ env, rows, small }, null, 1) + "\n");
  writeFileSync(path.join(outDir, "rle-hybrid.md"), md);
}
console.log("\n" + md);
