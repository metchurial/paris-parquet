import assert from "node:assert/strict";
import { test } from "node:test";
import zlib from "node:zlib";
import { KERNELS } from "../../../../../src/page/infrastructure/kernels/index.js";
import { gzipDecompress, lz4BlockDecompress, snappyDecompress, zstdDecompress } from "../../../../../src/page/infrastructure/parquet/codecs.js";
import { encCompress, encGzip, encLz4Raw, encSnappy } from "../../../../../src/page/infrastructure/parquet/codecs-encode.js";

let seed = 0x9e3779b1;
function rnd() {
  seed ^= seed << 13; seed >>>= 0;
  seed ^= seed >> 17;
  seed ^= seed << 5; seed >>>= 0;
  return seed / 4294967296;
}
const shapes = {
  empty: () => new Uint8Array(0),
  one: () => new Uint8Array([7]),
  zeros: (n) => new Uint8Array(n),
  constant: (n) => new Uint8Array(n).fill(0x41),
  random: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (rnd() * 256) | 0; return b; },
  text: (n) => {
    const words = ["parquet", "row", "group", "snappy", "column", "page", "dictionary", "null", "a", "the"];
    let s = "";
    while (s.length < n) s += words[(rnd() * words.length) | 0] + (rnd() < 0.2 ? "\n" : " ");
    return new TextEncoder().encode(s.slice(0, n));
  },
  repeated: (n) => {
    const unit = new TextEncoder().encode("the quick brown fox jumps over the lazy dog 0123456789");
    const b = new Uint8Array(n);
    for (let i = 0; i < n; i += unit.length) b.set(unit.subarray(0, Math.min(unit.length, n - i)), i);
    return b;
  },
  farRepeat: (n) => {
    /* a long random prefix then the same again: matches with offsets past 2048 and past 65535 */
    const half = Math.max(1, n >> 1);
    const b = new Uint8Array(n);
    for (let i = 0; i < half; i++) b[i] = (rnd() * 256) | 0;
    for (let i = half; i < n; i++) b[i] = b[i - half];
    return b;
  },
  numbers: (n) => {
    const b = new Uint8Array(n), dv = new DataView(b.buffer);
    for (let i = 0; i + 8 <= n; i += 8) dv.setFloat64(i, Math.floor(rnd() * 1e6) / 100, true);
    return b;
  },
};
const sizes = [0, 1, 2, 3, 4, 5, 11, 12, 13, 15, 16, 17, 60, 61, 64, 255, 256, 257, 1023, 1024, 4095, 4096, 65535, 65536, 65537, 100000, 300000];

const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

test("encSnappy: every shape and size round-trips through snappyDecompress", () => {
  for (const [name, gen] of Object.entries(shapes)) {
    for (const n of sizes) {
      const src = gen(n);
      const enc = encSnappy(src);
      const dec = snappyDecompress(enc, src.length);
      assert.ok(same(src, dec), `snappy ${name} n=${n} differs`);
      const decLen = snappyDecompress(enc);           /* the preamble alone must say the length */
      assert.equal(decLen.length, src.length, `snappy ${name} n=${n} preamble length`);
    }
  }
});

test("encSnappy: compresses what compresses and never balloons what does not", () => {
  const z = encSnappy(shapes.zeros(100000));
  assert.ok(z.length < 6000, "zeros should shrink (64-byte copies at best): " + z.length);
  const r = shapes.random(100000);
  assert.ok(encSnappy(r).length < r.length + r.length / 32 + 64, "random should stay near its size");
  const rep = encSnappy(shapes.repeated(65536));
  assert.ok(rep.length < 4000, "repeated text should shrink: " + rep.length);
});

test("encLz4Raw: every shape and size round-trips through lz4BlockDecompress", () => {
  for (const [name, gen] of Object.entries(shapes)) {
    for (const n of sizes) {
      const src = gen(n);
      const enc = encLz4Raw(src);
      const dec = lz4BlockDecompress(enc, src.length);
      assert.ok(same(src, dec), `lz4 ${name} n=${n} differs`);
    }
  }
  assert.ok(encLz4Raw(shapes.zeros(100000)).length < 1000);
});

test("encGzip: one gzip member that node's zlib and the page's gzipDecompress both read", async () => {
  for (const n of [0, 1, 100, 70000]) {
    const src = shapes.text(n);
    const enc = await encGzip(src);
    assert.ok(same(src, new Uint8Array(zlib.gunzipSync(Buffer.from(enc)))), "zlib n=" + n);
    assert.ok(same(src, await gzipDecompress(enc)), "page n=" + n);
  }
});

test("encCompress: dispatches the five codecs and refuses the rest by name", async () => {
  const src = shapes.text(5000);
  assert.ok(same(src, await encCompress("UNCOMPRESSED", src)));
  assert.ok(same(src, snappyDecompress(await encCompress("SNAPPY", src), src.length)));
  assert.ok(same(src, lz4BlockDecompress(await encCompress("LZ4_RAW", src), src.length)));
  assert.ok(same(src, await gzipDecompress(await encCompress("GZIP", src))));
  assert.ok(same(src, zstdDecompress(await encCompress("ZSTD", src), src.length)));
  for (const c of ["BROTLI", "LZO", "LZ4"]) {
    await assert.rejects(encCompress(c, src), (e) => e.message.includes(c));
  }
});

test("encCompress: ZSTD is the kernel's alone, so with the kernels off it is refused by name", async () => {
  KERNELS.off = true;
  try {
    await assert.rejects(encCompress("ZSTD", shapes.text(100)), /ZSTD.*switched off/);
    /* the other codecs go on in JavaScript, to the same bytes */
    const src = shapes.text(9000);
    assert.ok(same(await encCompress("SNAPPY", src), encSnappy(src)));
  } finally {
    KERNELS.off = false;
  }
});
