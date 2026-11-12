// The codec kernels (paris-kernels src/codecs) as the page calls them: copy the compressed bytes in, decode into the arena,
// copy the result out. Where the kernel cannot be used, or would not be faster, the answer is null and the caller
// takes its JavaScript path, so a page reads the same either way.

import { KERNEL_STATUS, KERNELS, kernelArena, kernelSays, kernelsDisable } from "./loader.js";

/* each codec's decoder export; "exact" ones must fill the size the page header gives, the others may stop short of it
   (the JS decoders return what the stream holds) */
const CODEC_DECODE = {
  SNAPPY: { fn: "snappy_decompress", exact: true },
  LZ4_RAW: { fn: "lz4_raw_decompress", exact: true },
  LZ4: { fn: "lz4_hadoop_decompress", exact: true },
  ZSTD: { fn: "zstd_decompress", exact: false },
  BROTLI: { fn: "brotli_decompress", exact: false },
};
const CODEC_ENCODE = {
  SNAPPY: { fn: "snappy_compress", bound: "snappy_bound" },
  LZ4_RAW: { fn: "lz4_raw_compress", bound: "lz4_bound" },
  ZSTD: { fn: "zstd_compress", bound: "zstd_bound" },
};

/* Measured in tests/bench/kernels (codecs.md, the small-page table): entering wasm and copying the page in and out cost a
   fixed fraction of a microsecond, and below 128 bytes the JS snappy and LZ4_RAW decoders were as fast or faster; from
   128 bytes up every decoder kernel was. The encoder kernels were faster at every size measured (64 bytes up): the JS
   encoders clear a 64 KB hash table per call. BROTLI has no JS decoder in Chromium and the ZSTD encoder none at all. */
export const CODEC_KERNEL_MIN_BYTES = Object.freeze({ SNAPPY: 128, LZ4_RAW: 128, LZ4: 128, ZSTD: 0, BROTLI: 0 });
export const CODEC_ENCODE_MIN_BYTES = Object.freeze({ SNAPPY: 0, LZ4_RAW: 0, ZSTD: 0 });

/**
 * Is there a decoder kernel for this codec, and would it beat JS on a page that expands to `size` bytes?
 * @param {string} codec a parquet codec name
 * @param {number} size the page's uncompressed size
 * @returns {boolean}
 */
export function codecKernelPays(codec, size) {
  const min = CODEC_KERNEL_MIN_BYTES[codec];
  return min !== undefined && size >= min;
}

/**
 * Decompresses bytes already in the arena into room already there, for kernels that go on to decode them in place (the
 * page decoder). Answers the status and how many bytes came out; a codec with no decoder kernel is a bad argument.
 * @param {import("./arena.js").KernelArena} arena
 * @param {string} codec
 * @param {number} at where the compressed bytes are
 * @param {number} len how many
 * @param {number} out where the bytes go
 * @param {number} size the uncompressed size from the page header: the most that may be written
 * @returns {{status: number, produced: number}}
 */
export function codecDecompressInto(arena, codec, at, len, out, size) {
  const spec = CODEC_DECODE[codec];
  if (!spec) return { status: KERNEL_STATUS.badArgument, produced: 0 };
  const res = arena.alloc(16, 8);
  if (!res) return { status: KERNEL_STATUS.noMemory, produced: 0 };
  const ex = arena.exports;
  const status = codec === "ZSTD" ? ex.zstd_decompress(at, len, out, size, 1, res) : ex[spec.fn](at, len, out, size, res);
  const produced = arena.u32()[res >> 2];
  if (status === KERNEL_STATUS.ok && spec.exact && produced !== size) return { status: KERNEL_STATUS.corrupt, produced };
  return { status, produced };
}

/**
 * Decompresses with the kernel and reports how it went, for tests and the benchmark; the page uses kernelDecompress.
 * @param {string} codec SNAPPY, LZ4_RAW, LZ4, ZSTD or BROTLI
 * @param {Uint8Array} src the compressed bytes
 * @param {number} size the uncompressed size the page header gives: the most the kernel may write
 * @param {{verify?: boolean}} [opts] verify: check a zstd frame's content checksum where it has one
 * @returns {{status: number, out: Uint8Array | null, produced: number}} out is null unless the status is ok
 */
export function codecDecompressKernel(codec, src, size, opts = {}) {
  const arena = kernelArena();
  if (!arena) throw new Error("the kernels are not available: " + KERNELS.reason);
  const spec = CODEC_DECODE[codec];
  if (!spec) throw new Error("no decoder kernel for " + codec);
  const mark = arena.mark();
  try {
    const at = arena.alloc(src.length, 16), out = arena.alloc(size, 16), res = arena.alloc(16, 8);
    if (!at || !out || !res) return { status: KERNEL_STATUS.noMemory, out: null, produced: 0 };
    arena.u8().set(src, at);
    const ex = arena.exports;
    const status = codec === "ZSTD" ? ex.zstd_decompress(at, src.length, out, size, opts.verify ? 1 : 0, res)
      : ex[spec.fn](at, src.length, out, size, res);
    const produced = arena.u32()[res >> 2];
    if (status !== KERNEL_STATUS.ok) return { status, out: null, produced };
    return { status, out: arena.u8().slice(out, out + produced), produced };
  } finally {
    arena.release(mark);
  }
}

/**
 * Compresses with the kernel and reports how it went, for tests and the benchmark; the writer uses kernelCompress.
 * @param {string} codec SNAPPY, LZ4_RAW or ZSTD
 * @param {Uint8Array} src
 * @returns {{status: number, out: Uint8Array | null}}
 */
export function codecCompressKernel(codec, src) {
  const arena = kernelArena();
  if (!arena) throw new Error("the kernels are not available: " + KERNELS.reason);
  const spec = CODEC_ENCODE[codec];
  if (!spec) throw new Error("no encoder kernel for " + codec);
  const mark = arena.mark();
  try {
    const ex = arena.exports;
    const cap = ex[spec.bound](src.length) >>> 0;
    const at = arena.alloc(src.length, 16), out = arena.alloc(cap, 16), res = arena.alloc(16, 8);
    if (!at || !out || !res) return { status: KERNEL_STATUS.noMemory, out: null };
    arena.u8().set(src, at);
    const status = ex[spec.fn](at, src.length, out, cap, res);
    if (status !== KERNEL_STATUS.ok) return { status, out: null };
    const n = arena.u32()[res >> 2];
    return { status, out: arena.u8().slice(out, out + n) };
  } finally {
    arena.release(mark);
  }
}

/**
 * A page's decompressed bytes as the JS decoder would return them, or null where JavaScript should decode it: no
 * kernels in this realm, a page too small to pay, input the kernel calls corrupt (the JS decoder's reading of a
 * damaged page is what the page has always shown), or no room in the arena.
 * @param {string} codec a parquet codec name
 * @param {Uint8Array} src
 * @param {number} size the uncompressed size from the page header
 * @returns {Uint8Array | null}
 */
export function kernelDecompress(codec, src, size) {
  const counts = KERNELS.counts;
  if (KERNELS.off || !(size >= 0 && size <= 0x7fffffff) || !codecKernelPays(codec, size)) {
    counts.codecJs++;
    return null;
  }
  const arena = kernelArena();
  if (!arena) { counts.codecJs++; return null; }
  let r;
  try {
    r = codecDecompressKernel(codec, src, size, { verify: true });
  } catch (e) {
    /* a trap is a kernel bug, not a property of the file: this realm stops using the kernels and the page goes on */
    kernelsDisable("the " + codec + " kernel trapped: " + ((e && e.message) || e));
    counts.codecFallback++;
    return null;
  }
  if (!r.out || (CODEC_DECODE[codec].exact && r.produced !== size)) {
    counts.codecFallback++;
    kernelSays("codec", r.out ? KERNEL_STATUS.corrupt : r.status, codec + ", " + src.length + " bytes in, " + size + " expected, " + r.produced + " out", "JavaScript decompresses this page");
    return null;
  }
  counts.codecKernel++;
  return r.out;
}

/**
 * The writer's compressed page, or null where JavaScript should compress it (no kernels, a page too small to pay, or
 * no room in the arena). SNAPPY and LZ4_RAW give the JS encoders' bytes exactly, so a file is the same either way.
 * @param {string} codec SNAPPY, LZ4_RAW or ZSTD
 * @param {Uint8Array} src
 * @returns {Uint8Array | null}
 */
export function kernelCompress(codec, src) {
  const counts = KERNELS.counts;
  const min = CODEC_ENCODE_MIN_BYTES[codec];
  if (KERNELS.off || min === undefined || src.length < min) { counts.encJs++; return null; }
  const arena = kernelArena();
  if (!arena) { counts.encJs++; return null; }
  let r;
  try {
    r = codecCompressKernel(codec, src);
  } catch (e) {
    kernelsDisable("the " + codec + " encoder kernel trapped: " + ((e && e.message) || e));
    counts.encJs++;
    return null;
  }
  if (!r.out) {
    counts.encJs++;
    kernelSays("codec", r.status, codec + " encoder, " + src.length + " bytes in", "JavaScript compresses this page");
    return null;
  }
  counts.encKernel++;
  return r.out;
}
