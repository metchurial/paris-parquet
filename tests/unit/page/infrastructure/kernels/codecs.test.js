// The codec kernels (paris-kernels src/codecs) against their oracles (P7, decision 7): the JS decoders and encoders of
// src/page/infrastructure/parquet byte for byte, Node's own libzstd and libbrotli, and RFC 7932's test vectors; then damaged input, which
// must give a status, never a trap or a read or write out of bounds (tests/fuzz/fuzz-codecs.mjs is the long run).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import zlib from "node:zlib";
import { CODEC_KERNEL_MIN_BYTES, codecCompressKernel, codecDecompressKernel, KERNEL_STATUS, KERNELS, kernelDecompress } from "../../../../../src/page/infrastructure/kernels/index.js";
import { decompress, lz4BlockDecompress, lz4HadoopDecompress, snappyDecompress, zstdDecompress } from "../../../../../src/page/infrastructure/parquet/codecs.js";
import { encLz4Raw, encSnappy } from "../../../../../src/page/infrastructure/parquet/codecs-encode.js";
import { compress, fuzzCodec, prng, shapes } from "../../../../fuzz/fuzz-codecs.mjs";

const rnd = prng(0x51ed);
const make = shapes(rnd);
const SIZES = [0, 1, 2, 3, 4, 5, 11, 12, 13, 15, 16, 17, 31, 64, 65, 100, 1000, 4097, 65536, 65537, 140000, 300000];
const same = (a, b) => a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));
const sha = (b) => createHash("sha256").update(b).digest("hex");

function each(fn) {
  for (const [shape, gen] of Object.entries(make)) for (const n of SIZES) fn(shape, n, gen(n));
}

test("snappy, LZ4 raw and Hadoop-framed LZ4: the kernel decodes what the JS decoders do, byte for byte", () => {
  each((shape, n, raw) => {
    const what = shape + " n=" + n;
    const s = encSnappy(raw);
    assert.ok(same(codecDecompressKernel("SNAPPY", s, n).out, snappyDecompress(s, n)), "snappy " + what);
    const l = encLz4Raw(raw);
    assert.ok(same(codecDecompressKernel("LZ4_RAW", l, n).out, raw), "lz4 raw " + what);
    assert.ok(same(lz4BlockDecompress(l, n), raw), "lz4 raw oracle " + what);
    const h = compress("LZ4", raw, rnd);
    assert.ok(same(codecDecompressKernel("LZ4", h, n).out, lz4HadoopDecompress(h, n)), "lz4 hadoop " + what);
    /* some writers put a bare block where the framing should be */
    assert.ok(same(codecDecompressKernel("LZ4", l, n).out, raw), "lz4 hadoop, bare block " + what);
  });
});

test("zstd: Node's libzstd at every level, with and without checksums, decodes as the JS decoder does", () => {
  const C = zlib.constants;
  each((shape, n, raw) => {
    for (const level of [-5, 1, 3, 9, 19]) {
      const params = { [C.ZSTD_c_compressionLevel]: level, [C.ZSTD_c_checksumFlag]: level & 1 };
      const z = new Uint8Array(zlib.zstdCompressSync(Buffer.from(raw), { params }));
      const k = codecDecompressKernel("ZSTD", z, n, { verify: true });
      assert.equal(k.status, KERNEL_STATUS.ok, `${shape} n=${n} level ${level}`);
      assert.ok(same(k.out, raw), `${shape} n=${n} level ${level}`);
      assert.ok(same(k.out, zstdDecompress(z, n)), `oracle ${shape} n=${n} level ${level}`);
    }
  });
});

test("zstd: several frames, a skippable frame, a small window, no content size, and the content checksum", () => {
  const C = zlib.constants;
  const a = make.text(200000), b = make.ints(5000);
  const za = zlib.zstdCompressSync(Buffer.from(a), { params: { [C.ZSTD_c_windowLog]: 10, [C.ZSTD_c_checksumFlag]: 1 } });
  const zb = zlib.zstdCompressSync(Buffer.from(b), { params: { [C.ZSTD_c_compressionLevel]: 12, [C.ZSTD_c_contentSizeFlag]: 0 } });
  const skip = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
  const both = new Uint8Array(Buffer.concat([skip, za, zb]));
  const want = new Uint8Array(Buffer.concat([Buffer.from(a), Buffer.from(b)]));
  assert.ok(same(codecDecompressKernel("ZSTD", both, want.length, { verify: true }).out, want));
  assert.ok(same(zstdDecompress(both, want.length), want));
  /* a checksum that does not match: refused when asked to check, decoded otherwise */
  const bad = new Uint8Array(za);
  bad[bad.length - 1] ^= 1;
  assert.equal(codecDecompressKernel("ZSTD", bad, a.length, { verify: true }).status, KERNEL_STATUS.corrupt);
  assert.ok(same(codecDecompressKernel("ZSTD", bad, a.length).out, a));
  /* a frame larger than the page says is refused rather than cut */
  assert.equal(codecDecompressKernel("ZSTD", new Uint8Array(za), a.length - 1).status, KERNEL_STATUS.corrupt);
  /* a dictionary frame is not something parquet writes; JS refuses it by name */
  assert.equal(codecDecompressKernel("ZSTD", Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x21, 7, 0, 1, 0, 0]), 0).status, KERNEL_STATUS.corrupt);
});

/* google/brotli tests/testdata (MIT), the reference implementation's own vectors for RFC 7932: compressed hex, the
   decompressed length and its sha256 */
const BROTLI_VECTORS = [
  ["empty", "06", 0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ["empty.07", "f101", 0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ["empty.16", "81160058", 0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ["x", "0b00805803", 1, "4b68ab3847feda7d6c62c1fbcbeebfa35eab7351ed5e78f4ddadea5df64b8015"],
  ["x.01", "2c00580000085803", 1, "4b68ab3847feda7d6c62c1fbcbeebfa35eab7351ed5e78f4ddadea5df64b8015"],
  ["x.03", "a1000000008115080400", 1, "4b68ab3847feda7d6c62c1fbcbeebfa35eab7351ed5e78f4ddadea5df64b8015"],
  ["10x10y", "1b130000a4b0b2ea8147028a", 20, "41bd4c895e9fb36d74bc97db5092872a24267e3b0455ff6152b0d262faa00d49"],
  ["64x", "1b3f000024b0e2998012", 64, "be4d3ed1fc5f5cfa00735b28605a975f3293fa235d23abb1d9dea380fba0fb87"],
  ["xyzzy", "0b028058797a7a7903", 5, "7609128715518308672067aab169e24944ead24e3d732aab8a8f0b7013a65564"],
  ["quickfox", "0b158054686520717569636b2062726f776e20666f78206a756d7073206f76657220746865206c617a7920646f6703", 43,
    "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592"],
  ["ukkonooa", "1b760000144aac9b7abde1979d7f8ec282360e9ce09003f78b9e38e6b600abc3caa0c2da6636dccd808d2e21d76ee3ea4cb8f0d2b8c7c2704d3af0697ea1b84573abc4571e",
    119, "1fb2529b0c6fbf80a60d2bb4c20efba2fff6cecb0c52d42693d404501064f407"],
  ["backward65536", "5bff0001400a00ab167bac00484e73ed019203", 65792, "a6dbac2165542001c574fe1d5ed6ca646203660c228cac57b47a9fec68c20217"],
  ["zeros", "5bffff036002201e0b28f77e00", 262144, "8a39d2abd3999ab73c34db2476849cddf303ce389b35826850f9a700589b4a90"],
  ["zerosukkanooa", "21fdff07fc1300f15820907b1fa0ffff807f02200e8b0074ef03c20e00842254ba3aa7b2c18f4b1f317869971cf6c0069c8026da0034d80657e292818165a5db90cd857ef0143a928553fb2e748497c2d92a5c46a416beba7f61988e2066464fb7219b84a71091e5d4be0f",
    262263, "3f54e9caa8aa46d5eafde978d92ab5ebff42bac1396327320430c3b02fdcb77a"],
  ["quickfox_repeated", "5bffaf02c022795cfb5a8c423bf42555195a9299b135c8199e9e0a7b4b90b93c98c80940f3e6d94de46d651b2787135fa6e930967b3c15d8531c",
    176128, "254fdc641d1a65d0b1e427e4b0a1e16a96a5242adb98af71833782ba99c3dd82"],
];

test("brotli: the RFC 7932 test vectors of the reference implementation", () => {
  for (const [name, hex, n, digest] of BROTLI_VECTORS) {
    const r = codecDecompressKernel("BROTLI", Uint8Array.from(Buffer.from(hex, "hex")), n);
    assert.equal(r.status, KERNEL_STATUS.ok, name);
    assert.equal(r.produced, n, name);
    assert.equal(sha(r.out), digest, name);
  }
});

test("brotli: Node's libbrotli at every quality, window and mode", () => {
  const C = zlib.constants;
  const text = Buffer.from(Array.from({ length: 4000 }, (_, i) => `Ünïcödé row ${i}: the quick brown fox, ${"ÄÖÜ"[i % 3]} jumps; `).join(""));
  const inputs = { text, ...Object.fromEntries(Object.entries(make).map(([k, g]) => [k, Buffer.from(g(90000))])) };
  for (const [shape, raw] of Object.entries(inputs)) {
    for (let q = 0; q <= 11; q++) {
      for (const lgwin of [10, 16, 22, 24]) {
        const mode = [C.BROTLI_MODE_GENERIC, C.BROTLI_MODE_TEXT, C.BROTLI_MODE_FONT][(q + lgwin) % 3];
        const z = new Uint8Array(zlib.brotliCompressSync(raw, { params: { [C.BROTLI_PARAM_QUALITY]: q, [C.BROTLI_PARAM_LGWIN]: lgwin, [C.BROTLI_PARAM_MODE]: mode } }));
        const r = codecDecompressKernel("BROTLI", z, raw.length);
        assert.equal(r.status, KERNEL_STATUS.ok, `${shape} q${q} w${lgwin}`);
        assert.ok(same(r.out, raw), `${shape} q${q} w${lgwin}`);
      }
    }
  }
  for (const n of SIZES) {
    const raw = Buffer.from(make.text(n));
    assert.ok(same(codecDecompressKernel("BROTLI", new Uint8Array(zlib.brotliCompressSync(raw)), n).out, raw), "text n=" + n);
  }
});

test("snappy and LZ4 encoders: the kernel writes the JS encoders' bytes exactly", () => {
  each((shape, n, raw) => {
    assert.ok(same(codecCompressKernel("SNAPPY", raw).out, encSnappy(raw)), "snappy " + shape + " n=" + n);
    assert.ok(same(codecCompressKernel("LZ4_RAW", raw).out, encLz4Raw(raw)), "lz4 " + shape + " n=" + n);
  });
});

test("zstd encoder: deterministic, and read back by Node's libzstd, by the JS decoder and by the kernel", () => {
  const big = new Uint8Array(400000);
  big.set(make.text(150000), 0);
  big.set(make.random(50000), 200000);
  const cases = [];
  each((shape, n, raw) => cases.push([shape + " n=" + n, raw]));
  cases.push(["text, random and zeros across blocks", big]);
  for (const [what, raw] of cases) {
    const z = codecCompressKernel("ZSTD", raw).out;
    assert.ok(same(codecCompressKernel("ZSTD", raw).out, z), "deterministic " + what);
    assert.ok(same(new Uint8Array(zlib.zstdDecompressSync(Buffer.from(z))), raw), "libzstd " + what);
    assert.ok(same(zstdDecompress(z, raw.length), raw), "JS " + what);
    assert.ok(same(codecDecompressKernel("ZSTD", z, raw.length).out, raw), "kernel " + what);
  }
  /* it compresses: text to well under half, a run to a few bytes, noise to its own size plus headers */
  assert.ok(codecCompressKernel("ZSTD", make.text(100000)).out.length < 40000);
  assert.ok(codecCompressKernel("ZSTD", new Uint8Array(300000)).out.length < 30);
  assert.ok(codecCompressKernel("ZSTD", make.random(100000)).out.length <= 100000 + 20);
});

test("damaged streams: a status every time, nothing read or written out of bounds, and accepted bytes equal the reference", () => {
  for (const codec of ["SNAPPY", "LZ4_RAW", "LZ4", "ZSTD", "BROTLI"]) {
    const { failures, counts } = fuzzCodec(codec, 1500, 11);
    assert.deepEqual(failures, [], codec);
    assert.equal(counts.other, 0, codec + ": only ok or corrupt");
    assert.ok(counts.corrupt > 100, codec + ": the damage was noticed");
  }
});

test("kernelDecompress: small pages stay in JS, damaged ones fall back to it, and the off switch works", async () => {
  const c = KERNELS.counts, before = { ...c };
  const raw = make.text(50000), s = encSnappy(raw);
  assert.ok(same(kernelDecompress("SNAPPY", s, raw.length), raw));
  assert.equal(c.codecKernel, before.codecKernel + 1);
  const small = make.text(CODEC_KERNEL_MIN_BYTES.SNAPPY - 1);
  assert.equal(kernelDecompress("SNAPPY", encSnappy(small), small.length), null);
  assert.equal(c.codecJs, before.codecJs + 1);
  const cut = s.subarray(0, s.length - 9);
  assert.equal(kernelDecompress("SNAPPY", cut, raw.length), null);
  assert.equal(c.codecFallback, before.codecFallback + 1);
  /* the page reads a damaged page as the JS decoder always has */
  assert.ok(same(await decompress("SNAPPY", cut, raw.length), snappyDecompress(cut, raw.length)));
  KERNELS.off = true;
  try {
    assert.equal(kernelDecompress("SNAPPY", s, raw.length), null);
  } finally {
    KERNELS.off = false;
  }
  /* brotli: the kernel is the page's decoder */
  const br = new Uint8Array(zlib.brotliCompressSync(Buffer.from(raw)));
  assert.ok(same(await decompress("BROTLI", br, raw.length), raw));
});
