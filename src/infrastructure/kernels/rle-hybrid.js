// The RLE / bit-packed hybrid decoder kernel (paris-kernels src/parquet/rle-hybrid.cpp) as the page calls it: copy the
// page's bytes in, decode, copy the values out. Where the kernel cannot be used, or would not be faster, the answer
// is null and the caller decodes in JavaScript, so the page shows the same values either way.

import { KERNEL_STATUS, KERNELS, kernelArena, kernelSays, kernelsDisable } from "./loader.js";

/* Entering wasm and the two copies cost a fixed 0.13 us or so, and the JS decoder fills a short RLE run faster than that
   pays back, while it unpacks bit-packed values one division at a time. So the kernel takes every call of 1024 values
   or more, and from 64 values those whose bytes are mostly bit-packed: at least half a bit of input per bit of value,
   where a run of RLE repeats spends one or two bytes on a hundred values. Measured in tests/bench/kernels (rle-hybrid.md,
   the small-call table): below these lines JS was faster in some regime, above them the kernel was in all. */
export const RLE_KERNEL_MIN_VALUES = 64;
export const RLE_KERNEL_ANY_VALUES = 1024;

/**
 * Is the kernel faster than JS for this call? Decided from the call's shape alone, before reading a byte.
 * @param {number} bytes length of the encoded runs
 * @param {number} width bits per value
 * @param {number} count values wanted
 * @returns {boolean}
 */
export function rleKernelPays(bytes, width, count) {
  return count >= RLE_KERNEL_ANY_VALUES || (count >= RLE_KERNEL_MIN_VALUES && bytes * 16 >= count * width && width > 0);
}

/**
 * Decodes with the kernel and reports how it went, for tests and the benchmark; the page uses kernelRleHybrid.
 * @param {Uint8Array} b
 * @param {number} pos first byte of the runs
 * @param {number} end one past the last byte the runs may use
 * @param {number} width bits per value
 * @param {number} count values wanted
 * @param {{scalar?: boolean}} [opts] scalar: take the kernel's scalar path, as the benchmark's middle column does
 * @returns {{status: number, values: Int32Array | null, decoded: number, used: number}} values holds `count` entries,
 *   the ones the input did not reach left 0; null when the status is not ok
 */
export function rleHybridKernel(b, pos, end, width, count, opts = {}) {
  const arena = kernelArena();
  if (!arena) throw new Error("the kernels are not available: " + KERNELS.reason);
  const stop = Math.min(end, b.length), len = Math.max(0, stop - pos);
  const mark = arena.mark();
  try {
    const at = arena.alloc(len, 16), out = arena.alloc(count * 4, 16), res = arena.alloc(8, 8);
    if (!at || !out || !res) return { status: KERNEL_STATUS.noMemory, values: null, decoded: 0, used: 0 };
    arena.u8().set(b.subarray(pos, pos + len), at);
    const status = arena.exports.rle_hybrid_decode(at, len, width, count, out, opts.scalar ? 1 : 0, res);
    const u32 = arena.u32(), decoded = u32[res >> 2], used = u32[(res >> 2) + 1];
    if (status !== KERNEL_STATUS.ok) return { status, values: null, decoded, used };
    const values = new Int32Array(count);
    values.set(arena.i32().subarray(out >> 2, (out >> 2) + decoded));
    return { status, values, decoded, used };
  } finally {
    arena.release(mark);
  }
}

/**
 * The hybrid-encoded values from b[pos, end), as the JS decoder rleHybridJs would return them, or null where the
 * JavaScript decoder should do it: no kernels in this realm, a call the kernel would not be faster on, input the kernel calls corrupt
 * (the JS decoder's own reading of a damaged page is what the page has always shown), or no room in the arena.
 * @param {Uint8Array} b
 * @param {number} pos
 * @param {number} end
 * @param {number} width
 * @param {number} count
 * @returns {Int32Array | null}
 */
export function kernelRleHybrid(b, pos, end, width, count) {
  const counts = KERNELS.counts;
  if (KERNELS.off || !(width >= 0 && width <= 32) || !(pos >= 0 && pos <= b.length) ||
      !rleKernelPays(Math.min(end, b.length) - pos, width, count)) {
    counts.rleJs++;
    return null;
  }
  const arena = kernelArena();
  if (!arena) { counts.rleJs++; return null; }
  let r;
  try {
    r = rleHybridKernel(b, pos, end, width, count);
  } catch (e) {
    /* a trap is a kernel bug, not a property of the file: this realm stops using the kernels and the page goes on */
    kernelsDisable("the RLE kernel trapped: " + ((e && e.message) || e));
    counts.rleFallback++;
    return null;
  }
  if (!r.values) {
    counts.rleFallback++;
    kernelSays("rle", r.status, Math.max(0, Math.min(end, b.length) - pos) + " bytes for " + count + " values of " + width + " bits", "JavaScript decodes these values");
    return null;
  }
  counts.rleKernel++;
  return r.values;
}
