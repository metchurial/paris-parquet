#!/usr/bin/env node
/**
 * The codec kernels against the JavaScript decoders and encoders (P7, decision 8): each decoder and encoder at page sizes
 * (64 KB to 1 MB) and over a whole column chunk (sixteen 512 KB pages), then small pages, which decide the routing
 * thresholds in src/page/infrastructure/kernels/codecs.js. The kernel columns are what the page pays: copying the bytes
 * into the arena, running, and copying the result out into a new Uint8Array.
 *
 * Brotli has no JS decoder: its comparison is DecompressionStream("brotli") (native code; Node and Safari have it,
 * Chromium does not), timed as the page would await it. The zstd encoder has no JS counterpart either; its row says
 * what it costs and how its output compares in size with libzstd's level 1 (Node's zlib).
 *
 *   node tests/bench/kernels/codecs.mjs [--runs 21] [--quick]
 *
 * Writes tests/bench/kernels/results/codecs.json and .md. Times are per call in milliseconds (small pages: microseconds),
 * the median and the p99 of `runs` timed calls after three untimed ones.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { CODEC_ENCODE_MIN_BYTES, CODEC_KERNEL_MIN_BYTES, codecCompressKernel, codecDecompressKernel, KERNEL_CLANG, KERNELS, kernelArena, kernelsBudget } from "../../../src/page/infrastructure/kernels/index.js";
import { inflate, lz4BlockDecompress, lz4HadoopDecompress, snappyDecompress, zstdDecompress } from "../../../src/page/infrastructure/parquet/codecs.js";
import { encLz4Raw, encSnappy } from "../../../src/page/infrastructure/parquet/codecs-encode.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i < 0 ? dflt : +argv[i + 1]; };
const RUNS = Math.max(15, opt("--runs", 21));
const QUICK = argv.includes("--quick");
const LOAD_AT_START = os.loadavg()[0];
const KB = 1024;

kernelsBudget(16 * 1024 * 1048576);
if (!kernelArena()) throw new Error("no kernels: " + KERNELS.reason);

let seed = 4242;
/* Math.imul: a float multiply would lose the low bits and fall into a short cycle */
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };

/* what parquet pages hold, plain-encoded: int64 ids and amounts, doubles, short strings with their 4-byte lengths */
const DATA = {
  int64: (n) => {
    const b = new Uint8Array(n), dv = new DataView(b.buffer);
    let v = 1000000;
    for (let i = 0; i + 8 <= n; i += 8) { v += Math.floor(rnd() * 40); dv.setBigInt64(i, BigInt(v), true); }
    return b;
  },
  double: (n) => {
    const b = new Uint8Array(n), dv = new DataView(b.buffer);
    for (let i = 0; i + 8 <= n; i += 8) dv.setFloat64(i, Math.round(rnd() * 1e6) / 100, true);
    return b;
  },
  strings: (n) => {
    const words = ["Paris", "Lyon", "Marseille", "Toulouse", "Nice", "Nantes", "Strasbourg", "Bordeaux", "Lille", "Rennes"];
    const b = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const s = new TextEncoder().encode(words[(rnd() * words.length) | 0] + "-" + ((rnd() * 500) | 0));
      if (o + 4 + s.length > n) break;
      new DataView(b.buffer).setUint32(o, s.length, true);
      b.set(s, o + 4);
      o += 4 + s.length;
    }
    return b;
  },
};

const C = zlib.constants;
/* how each codec's pages are made: the writers parquet files come from (pyarrow's defaults: zstd level 1, brotli 8) */
const CODECS = {
  SNAPPY: { make: (raw) => encSnappy(raw), js: (src, n) => snappyDecompress(src, n) },
  LZ4_RAW: { make: (raw) => encLz4Raw(raw), js: (src, n) => lz4BlockDecompress(src, n) },
  LZ4: {
    make: (raw) => {
      const block = encLz4Raw(raw), head = new Uint8Array(8), dv = new DataView(head.buffer);
      dv.setUint32(0, raw.length);
      dv.setUint32(4, block.length);
      const out = new Uint8Array(8 + block.length);
      out.set(head);
      out.set(block, 8);
      return out;
    },
    js: (src, n) => lz4HadoopDecompress(src, n),
  },
  ZSTD: { make: (raw) => new Uint8Array(zlib.zstdCompressSync(raw, { params: { [C.ZSTD_c_compressionLevel]: 1 } })), js: (src, n) => zstdDecompress(src, n) },
  BROTLI: { make: (raw) => new Uint8Array(zlib.brotliCompressSync(raw, { params: { [C.BROTLI_PARAM_QUALITY]: 8 } })), js: null, native: (src) => inflate(src, "brotli") },
};

function stats(t) {
  t.sort((a, b) => a - b);
  const q = (p) => t[Math.min(t.length - 1, Math.ceil(p * t.length) - 1)];
  return { median: q(0.5), p99: q(0.99) };
}
function time(fn, reps = 1) {
  for (let i = 0; i < 3; i++) fn();
  const t = [];
  for (let i = 0; i < RUNS; i++) { const t0 = performance.now(); for (let r = 0; r < reps; r++) fn(); t.push((performance.now() - t0) / reps); }
  return stats(t);
}
async function timeAsync(fn) {
  for (let i = 0; i < 3; i++) await fn();
  const t = [];
  for (let i = 0; i < RUNS; i++) { const t0 = performance.now(); await fn(); t.push(performance.now() - t0); }
  return stats(t);
}
const same = (a, b) => a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));

const SIZES = QUICK ? [256 * KB] : [64 * KB, 256 * KB, 1024 * KB];
const decode = [];
for (const [codec, c] of Object.entries(CODECS)) {
  for (const kind of Object.keys(DATA)) {
    for (const size of [...SIZES, "chunk"]) {
      const pages = size === "chunk" ? Array.from({ length: 16 }, () => DATA[kind](512 * KB)) : [DATA[kind](size)];
      const comp = pages.map((p) => c.make(p));
      for (let i = 0; i < pages.length; i++) {
        if (!same(codecDecompressKernel(codec, comp[i], pages[i].length).out, pages[i])) throw new Error("kernel disagrees: " + codec + " " + kind);
      }
      const k = time(() => { for (let i = 0; i < pages.length; i++) codecDecompressKernel(codec, comp[i], pages[i].length); });
      const j = c.js ? time(() => { for (let i = 0; i < pages.length; i++) c.js(comp[i], pages[i].length); })
        : await timeAsync(async () => { for (let i = 0; i < pages.length; i++) await c.native(comp[i]); });
      const bytes = pages.reduce((s, p) => s + p.length, 0), cbytes = comp.reduce((s, p) => s + p.length, 0);
      decode.push({ codec, kind, size, bytes, compressed: cbytes, js: j, jsIs: c.js ? "js" : "native DecompressionStream", kernel: k });
      console.log(`decode ${codec} ${kind} ${size}: ${c.js ? "js" : "native"} ${j.median.toFixed(3)} kernel ${k.median.toFixed(3)} ms`);
    }
  }
}

const encode = [];
const ENC = {
  SNAPPY: (raw) => encSnappy(raw),
  LZ4_RAW: (raw) => encLz4Raw(raw),
  ZSTD: null,
};
for (const [codec, js] of Object.entries(ENC)) {
  for (const kind of Object.keys(DATA)) {
    for (const size of SIZES) {
      const raw = DATA[kind](size);
      const out = codecCompressKernel(codec, raw).out;
      if (js && !same(out, js(raw))) throw new Error("encoder kernel disagrees: " + codec);
      const k = time(() => codecCompressKernel(codec, raw));
      const j = js ? time(() => js(raw)) : null;
      const ref = codec === "ZSTD" ? zlib.zstdCompressSync(raw, { params: { [C.ZSTD_c_compressionLevel]: 1 } }).length : null;
      encode.push({ codec, kind, size, out: out.length, js: j, kernel: k, libzstd1: ref });
      console.log(`encode ${codec} ${kind} ${size}: ${j ? "js " + j.median.toFixed(3) : "no js"} kernel ${k.median.toFixed(3)} ms, ${out.length} bytes`);
    }
  }
}

/* small pages: where the fixed cost of entering wasm and the copies decide; each sample is many calls */
const small = [];
for (const codec of ["SNAPPY", "LZ4_RAW", "LZ4", "ZSTD"]) {
  for (const size of [64, 128, 256, 512, 1 * KB, 2 * KB, 4 * KB, 8 * KB, 16 * KB]) {
    const raw = DATA.strings(size), comp = CODECS[codec].make(raw), reps = Math.max(20, Math.floor(400000 / size));
    const j = time(() => CODECS[codec].js(comp, size), reps), k = time(() => codecDecompressKernel(codec, comp, size), reps);
    const us = (t) => ({ median: t.median * 1000, p99: t.p99 * 1000 });
    const route = size >= CODEC_KERNEL_MIN_BYTES[codec] ? "wasm" : "js", faster = k.median < j.median ? "wasm" : "js";
    small.push({ op: "decode", codec, size, js: us(j), kernel: us(k), route, faster });
  }
}
for (const codec of ["SNAPPY", "LZ4_RAW"]) {
  for (const size of [64, 128, 256, 512, 1 * KB, 2 * KB, 4 * KB, 8 * KB, 16 * KB]) {
    const raw = DATA.strings(size), reps = Math.max(20, Math.floor(400000 / size));
    const j = time(() => ENC[codec](raw), reps), k = time(() => codecCompressKernel(codec, raw), reps);
    const us = (t) => ({ median: t.median * 1000, p99: t.p99 * 1000 });
    const route = size >= CODEC_ENCODE_MIN_BYTES[codec] ? "wasm" : "js", faster = k.median < j.median ? "wasm" : "js";
    small.push({ op: "encode", codec, size, js: us(j), kernel: us(k), route, faster });
  }
}

const env = { node: process.version, v8: process.versions.v8, cpu: os.cpus()[0]?.model, cores: os.cpus().length, platform: os.platform() + " " + os.arch(),
  clang: KERNEL_CLANG, runs: RUNS, loadAtStart: LOAD_AT_START, loadAtEnd: os.loadavg()[0] };
const f = (t, d = 2) => t.median.toFixed(d) + " / " + t.p99.toFixed(d);
const sizeName = (s) => (s === "chunk" ? "chunk (16 x 512 KB)" : s / KB + " KB");
const mbps = (bytes, t) => ((bytes / 1048576) / (t.median / 1000)).toFixed(0);
const md = [
  "# Codecs: JS vs wasm", "",
  `${env.node} (V8 ${env.v8}), ${env.cpu} (${env.cores} cores), ${env.platform}; kernels built with ${env.clang}. ${RUNS} timed runs per cell after 3 warm-up runs.`,
  `One-minute load average ${env.loadAtStart.toFixed(1)} at the start and ${env.loadAtEnd.toFixed(1)} at the end: other work shared the machine.`,
  "Milliseconds per page (per chunk on the chunk rows), median / p99. The wasm column includes copying the page into the arena and the result out.",
  "BROTLI's JS column is Node's native DecompressionStream, awaited; Chromium has none, so there the kernel is the only decoder.", "",
  "## Decoders", "",
  "| codec | data | page | compressed | JS | wasm | wasm vs JS | wasm MB/s |", "|---|---|---:|---:|---:|---:|---:|---:|",
  ...decode.map((r) => `| ${r.codec} | ${r.kind} | ${sizeName(r.size)} | ${(r.compressed / r.bytes * 100).toFixed(0)}% | ${f(r.js)} | ${f(r.kernel)} | ${(r.js.median / r.kernel.median).toFixed(1)}x | ${mbps(r.bytes, r.kernel)} |`),
  "", "## Encoders", "",
  "ZSTD has no JS encoder; its last column is the size libzstd level 1 gets on the same page.", "",
  "| codec | data | page | output | JS | wasm | wasm vs JS | wasm MB/s | libzstd -1 |", "|---|---|---:|---:|---:|---:|---:|---:|---:|",
  ...encode.map((r) => `| ${r.codec} | ${r.kind} | ${sizeName(r.size)} | ${(r.out / r.size * 100).toFixed(0)}% | ${r.js ? f(r.js) : "-"} | ${f(r.kernel)} | ${r.js ? (r.js.median / r.kernel.median).toFixed(1) + "x" : "-"} | ${mbps(r.size, r.kernel)} | ${r.libzstd1 ? (r.libzstd1 / r.size * 100).toFixed(0) + "%" : "-"} |`),
  "", "## Small pages", "",
  "Microseconds per call, median / p99, on string pages. \"Routed\" is where the page sends a call of that size; a * marks a size it sends to the slower path.", "",
  "| op | codec | page bytes | JS | wasm | wasm vs JS | routed |", "|---|---|---:|---:|---:|---:|---|",
  ...small.map((s) => `| ${s.op} | ${s.codec} | ${s.size} | ${f(s.js, 1)} | ${f(s.kernel, 1)} | ${(s.js.median / s.kernel.median).toFixed(1)}x | ${s.route}${s.route === s.faster ? "" : " *"} |`),
  "",
].join("\n");
const outDir = path.join(here, "results");
mkdirSync(outDir, { recursive: true });
if (!QUICK) {
  writeFileSync(path.join(outDir, "codecs.json"), JSON.stringify({ env, decode, encode, small }, null, 1) + "\n");
  writeFileSync(path.join(outDir, "codecs.md"), md);
}
console.log("\n" + md);
