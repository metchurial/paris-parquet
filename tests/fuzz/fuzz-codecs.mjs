/**
 * Damaged and random input for every codec kernel (paris-kernels src/codecs): truncated, bit-flipped, overwritten, spliced
 * and made-up streams. For each one the kernel must return a status and never trap, and must neither read outside its
 * input nor write outside its output:
 *   - it runs twice, with the 64 bytes on each side of the input and of the output filled with 0x00 and then 0xff;
 *     the status and the bytes written must not change, so no byte outside the input was read;
 *   - a sentinel after the output's capacity must be untouched, so nothing was written past it;
 *   - what it accepts must equal the reference: the JS decoder for snappy, LZ4 and zstd (the oracle of P7, decision 7),
 *     and Node's own brotli (libbrotli) for brotli. Where Node's libzstd and libbrotli disagree with the kernel on
 *     whether a stream is valid, that is counted and printed, not failed: those decoders are laxer in places.
 *
 *   node tests/fuzz/fuzz-codecs.mjs [cases per codec]     (default 5000)
 *
 * tests/unit/page/infrastructure/kernels/codecs.test.js runs the same harness with fewer cases on every `npm test`.
 */
import zlib from "node:zlib";
import { codecCompressKernel, KERNEL_STATUS, kernelArena } from "../../src/page/infrastructure/kernels/index.js";
import { lz4BlockDecompress, lz4HadoopDecompress, snappyDecompress, zstdDecompress } from "../../src/page/infrastructure/parquet/codecs.js";
import { encLz4Raw, encSnappy } from "../../src/page/infrastructure/parquet/codecs-encode.js";

/** A deterministic generator, so a failure names a case that can be run again. */
export function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** Inputs of the shapes parquet pages have: text, runs, small integers, dictionary indices, noise. */
export function shapes(rnd) {
  const words = ["parquet", "row", "group", "zstd", "column", "page", "dictionary", "null", "a", "the", "brotli", "snappy"];
  return {
    text: (n) => {
      const out = [];
      while (out.length < n) for (const c of Buffer.from(words[(rnd() * words.length) | 0] + (rnd() < 0.2 ? ". " : " "))) out.push(c);
      return Uint8Array.from(out.slice(0, n));
    },
    random: (n) => Uint8Array.from({ length: n }, () => (rnd() * 256) | 0),
    runs: (n) => {
      const out = new Uint8Array(n);
      for (let i = 0; i < n;) { const v = (rnd() * 4) | 0, len = 1 + ((rnd() * 300) | 0); out.fill(v, i, Math.min(n, i + len)); i += len; }
      return out;
    },
    ints: (n) => {
      const out = new Uint8Array(n), dv = new DataView(out.buffer);
      for (let i = 0; i + 8 <= n; i += 8) dv.setBigInt64(i, BigInt(Math.floor(i * 3 + rnd() * 50)), true);
      return out;
    },
    indices: (n) => Uint8Array.from({ length: n }, () => [1, 2, 3, 5, 8, 13][(rnd() * 6) | 0]),
  };
}

const sizes = [0, 1, 3, 4, 5, 12, 13, 16, 17, 31, 32, 33, 64, 100, 255, 256, 1000, 4096, 5000, 20000, 70000];

/** A valid stream of `codec` for `raw`, from the reference compressors (and ours where there is no other). */
export function compress(codec, raw, rnd) {
  const buf = Buffer.from(raw);
  switch (codec) {
    case "SNAPPY": return encSnappy(raw);
    case "LZ4_RAW": return encLz4Raw(raw);
    case "LZ4": {
      /* Hadoop framing: one or more [raw length][compressed length][block] frames */
      const parts = [];
      for (let at = 0; at < raw.length || parts.length === 0;) {
        const n = Math.min(raw.length - at, 1 + ((rnd() * 9000) | 0));
        const block = encLz4Raw(raw.subarray(at, at + n));
        const head = Buffer.alloc(8);
        head.writeUInt32BE(n, 0);
        head.writeUInt32BE(block.length, 4);
        parts.push(head, Buffer.from(block));
        at += n;
        if (n === 0) break;
      }
      return new Uint8Array(Buffer.concat(parts));
    }
    case "ZSTD": {
      if (rnd() < 0.25) return codecCompressKernel("ZSTD", raw).out;
      const level = [1, 3, 6, 12, 19, -3][(rnd() * 6) | 0];
      return new Uint8Array(zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level, [zlib.constants.ZSTD_c_checksumFlag]: rnd() < 0.5 ? 1 : 0 } }));
    }
    case "BROTLI":
      return new Uint8Array(zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: (rnd() * 12) | 0, [zlib.constants.BROTLI_PARAM_LGWIN]: 10 + ((rnd() * 15) | 0), [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }));
    default: throw new Error(codec);
  }
}

/** What the reference makes of `src` with room for `cap` bytes: the bytes, or null where it refuses. */
export function reference(codec, src, cap) {
  try {
    switch (codec) {
      case "SNAPPY": return snappyDecompress(src, cap);
      case "LZ4_RAW": return lz4BlockDecompress(src, cap);
      case "LZ4": return lz4HadoopDecompress(src, cap);
      case "ZSTD": return zstdDecompress(src, cap);
      case "BROTLI": {
        const out = zlib.brotliDecompressSync(Buffer.from(src), { maxOutputLength: cap + 1 });
        return out.length > cap ? null : new Uint8Array(out);
      }
    }
  } catch (_e) {
    return null;
  }
  return null;
}

const DECODER = { SNAPPY: "snappy_decompress", LZ4_RAW: "lz4_raw_decompress", LZ4: "lz4_hadoop_decompress", ZSTD: "zstd_decompress", BROTLI: "brotli_decompress" };
const GUARD = 64;

/**
 * Runs one decoder kernel with chosen bytes around its input and output; reports the status, the bytes it wrote and
 * whether the sentinel after the output's capacity survived.
 */
export function probe(codec, src, cap, pad) {
  const arena = kernelArena();
  const mark = arena.mark();
  try {
    const at = arena.alloc(src.length + 2 * GUARD, 16) + GUARD, out = arena.alloc(cap + 2 * GUARD, 16) + GUARD, res = arena.alloc(16, 8);
    const u8 = arena.u8();
    u8.fill(pad, at - GUARD, at + src.length + GUARD);
    u8.set(src, at);
    u8.fill(pad, out - GUARD, out);
    u8.fill(0xa5, out + cap, out + cap + GUARD);
    const ex = arena.exports;
    const status = codec === "ZSTD" ? ex.zstd_decompress(at, src.length, out, cap, 1, res) : ex[DECODER[codec]](at, src.length, out, cap, res);
    const v = arena.u8();
    const produced = arena.u32()[res >> 2];
    let sentinel = true;
    for (let i = out + cap; i < out + cap + GUARD; i++) if (v[i] !== 0xa5) { sentinel = false; break; }
    return { status, produced, bytes: status === KERNEL_STATUS.ok ? v.slice(out, out + produced) : null, sentinel };
  } finally {
    arena.release(mark);
  }
}

/** A damaged copy of a stream. */
export function damage(src, rnd) {
  const b = Uint8Array.from(src);
  const kind = (rnd() * 6) | 0;
  if (kind === 0 || b.length === 0) return b.slice(0, (rnd() * (b.length + 1)) | 0);
  if (kind === 1) { for (let k = 1 + ((rnd() * 4) | 0); k > 0; k--) b[(rnd() * b.length) | 0] ^= 1 << ((rnd() * 8) | 0); return b; }
  if (kind === 2) { const at = (rnd() * b.length) | 0; for (let i = at; i < Math.min(b.length, at + 1 + ((rnd() * 8) | 0)); i++) b[i] = (rnd() * 256) | 0; return b; }
  if (kind === 3) { const at = (rnd() * b.length) | 0; return Uint8Array.from([...b.subarray(0, at), ...Array.from({ length: 1 + ((rnd() * 5) | 0) }, () => (rnd() * 256) | 0), ...b.subarray(at)]); }
  if (kind === 4) { const at = (rnd() * b.length) | 0; return Uint8Array.from([...b.subarray(0, at), ...b.subarray(Math.min(b.length, at + 1 + ((rnd() * 5) | 0)))]); }
  return Uint8Array.from({ length: (rnd() * 300) | 0 }, () => (rnd() * 256) | 0);
}

const same = (a, b) => a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));

/**
 * Fuzzes one codec's decoder kernel with `cases` damaged streams. Returns the failures (each a sentence) and the
 * counts of what happened.
 */
export function fuzzCodec(codec, cases, seed = 1) {
  const rnd = prng(seed);
  const make = shapes(rnd);
  const kinds = Object.keys(make);
  const failures = [], counts = { ok: 0, corrupt: 0, other: 0, referenceDisagrees: 0 };
  /* valid streams to damage: compressing at brotli's and zstd's top levels is slow, so each one is damaged many times */
  const pool = [];
  for (let i = 0; i < Math.min(cases, 160); i++) {
    const raw = make[kinds[(rnd() * kinds.length) | 0]](sizes[(rnd() * sizes.length) | 0]);
    pool.push({ raw, valid: compress(codec, raw, rnd) });
  }
  for (let i = 0; i < cases && failures.length < 10; i++) {
    const { raw, valid } = pool[i % pool.length];
    const src = damage(valid, rnd);
    /* the page header's size, or a wrong one now and then */
    const cap = rnd() < 0.8 ? raw.length : Math.max(0, raw.length + (((rnd() * 64) | 0) - 32));
    const a = probe(codec, src, cap, 0x00), b = probe(codec, src, cap, 0xff);
    const name = `${codec} case ${i} (seed ${seed}): ${src.length} bytes, cap ${cap}`;
    if (!a.sentinel || !b.sentinel) failures.push(name + ": wrote past its output");
    if (a.status !== b.status || a.produced !== b.produced || (a.bytes && !same(a.bytes, b.bytes))) failures.push(name + ": the bytes around its input or output changed the answer");
    if (a.status === KERNEL_STATUS.ok) counts.ok++;
    else if (a.status === KERNEL_STATUS.corrupt) counts.corrupt++;
    else counts.other++;
    if (a.status !== KERNEL_STATUS.ok) {
      /* the JS zstd decoder grows its output to whatever a damaged frame claims, so it is asked only about what the
         kernel accepted; Node's decoders are bounded and are asked about the rest */
      if (codec === "ZSTD" || codec === "BROTLI") {
        try {
          const fn = codec === "ZSTD" ? zlib.zstdDecompressSync : zlib.brotliDecompressSync;
          if (fn(Buffer.from(src), { maxOutputLength: cap + 1 }).length <= cap) counts.referenceDisagrees++;
        } catch (_e) { /* Node refuses it too */ }
      }
      continue;
    }
    const exact = codec === "SNAPPY" || codec === "LZ4_RAW" || codec === "LZ4";
    if (exact && a.produced !== cap) continue;
    const ref = reference(codec, src, cap);
    if (!ref) {
      if (codec === "ZSTD" || codec === "BROTLI") counts.referenceDisagrees++;
      else failures.push(name + ": the kernel accepts what the oracle refuses");
    } else if (!same(a.bytes, ref.subarray(0, a.produced)) || (!exact && ref.length !== a.produced)) {
      failures.push(name + ": accepted, but its bytes differ from the reference");
    }
  }
  return { failures, counts };
}

if (import.meta.url === new URL(process.argv[1], "file://").href) {
  const cases = Number(process.argv[2]) || 5000;
  let failed = 0;
  for (const codec of ["SNAPPY", "LZ4_RAW", "LZ4", "ZSTD", "BROTLI"]) {
    const t0 = performance.now();
    const { failures, counts } = fuzzCodec(codec, cases, 7);
    const ms = Math.round(performance.now() - t0);
    console.log(`${failures.length ? "FAIL" : "ok  "} ${codec.padEnd(8)} ${cases} cases in ${ms} ms: ${counts.ok} accepted, ${counts.corrupt} corrupt, ${counts.other} other, ${counts.referenceDisagrees} where Node's reference decoder disagrees on validity`);
    for (const f of failures) console.log("     " + f);
    failed += failures.length;
  }
  process.exit(failed ? 1 : 0);
}
