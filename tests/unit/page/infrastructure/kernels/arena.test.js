// The kernels' loader, arena and batch layout (src/page/infrastructure/kernels, paris-kernels src/arena).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  batchAlloc, batchGetText, batchGetValidity, batchGetValues, batchPutText, batchPutValidity, batchPutValues,
  KERNEL_ABI, KERNEL_CLANG, KERNELS, kernelArena, kernelsBudget, kernelsDrop,
} from "../../../../../src/page/infrastructure/kernels/index.js";

const MB = 1048576;

function freshArena(budget) {
  kernelsDrop();
  if (budget) kernelsBudget(budget);
  const arena = kernelArena();
  assert.ok(arena, "kernels unavailable under Node: " + KERNELS.reason);
  return arena;
}

test("the module loads under Node with SIMD128 and speaks this loader's ABI", () => {
  freshArena();
  assert.equal(KERNELS.ready, true);
  assert.equal(KERNELS.simd, true);
  assert.equal(KERNELS.abi, KERNEL_ABI);
  assert.match(KERNEL_CLANG, /clang version \d+/);
});

test("the arena's ceiling comes from the budget, within 16 and 256 MB", () => {
  assert.equal(freshArena(1536 * MB).capacity(), 96 * MB);
  assert.equal(freshArena(64 * MB).capacity(), 16 * MB);
  assert.equal(freshArena(16384 * MB).capacity(), 256 * MB);
  freshArena(1536 * MB);
});

test("alloc aligns, answers 0 past the ceiling or for a bad alignment, and never traps", () => {
  const arena = freshArena(1536 * MB);
  const cap = arena.capacity();
  const a = arena.alloc(3, 1), b = arena.alloc(8, 16), c = arena.alloc(4, 4096);
  assert.ok(a > 0);
  assert.equal(b % 16, 0);
  assert.equal(c % 4096, 0);
  assert.equal(arena.alloc(8, 3), 0, "alignment not a power of two");
  assert.equal(arena.alloc(8, 0), 0);
  assert.equal(arena.alloc(0xffffffff, 1), 0, "4 GB");
  assert.equal(arena.alloc(cap, 1), 0, "more than what is left");
  assert.equal(arena.alloc(-1), 0);
  assert.ok(arena.alloc(16, 16) > 0, "a refusal leaves the arena usable");
});

test("mark and release give memory back; reset empties the arena; a stale mark is ignored", () => {
  const arena = freshArena(1536 * MB);
  arena.reset();
  const m0 = arena.mark();
  const p = arena.alloc(1000, 16);
  const m1 = arena.mark();
  arena.alloc(5000, 16);
  arena.release(m1);
  assert.equal(arena.mark(), m1);
  assert.equal(arena.alloc(1000, 16), m1 + ((16 - (m1 % 16)) % 16));
  arena.release(m0);
  assert.equal(arena.alloc(1000, 16), p);
  arena.release(0xfffffff0);
  assert.ok(arena.used() >= 1000, "a mark above the top does not move it");
  arena.reset();
  assert.equal(arena.used(), 0);
});

test("growing memory past the initial size keeps views valid through u8()", () => {
  const arena = freshArena(1536 * MB);
  const before = arena.memory.buffer.byteLength;
  const big = arena.alloc(before + 8 * MB, 16);
  assert.ok(big > 0);
  assert.ok(arena.memory.buffer.byteLength > before, "memory grew");
  arena.u8()[big + before + 8 * MB - 1] = 7;
  assert.equal(arena.u8()[big + before + 8 * MB - 1], 7);
  const src = Int32Array.from([1, -2, 3, 2147483647]);
  const at = arena.copyIn(src, 16);
  assert.deepEqual([...arena.copyOut(Int32Array, at, 4)], [1, -2, 3, 2147483647]);
  arena.reset();
});

test("batches: fixed-width values, the validity bitmap least significant bit first, and 16-byte views", () => {
  const arena = freshArena(1536 * MB);
  const ints = batchAlloc(arena, "i32", 10, { nullable: true });
  batchPutValues(arena, ints, Int32Array.from({ length: 10 }, (_, i) => i * 7 - 20));
  batchPutValidity(arena, ints, [1, 0, 1, 1, 0, 0, 0, 0, 1, 1]);
  assert.deepEqual([...batchGetValues(arena, ints)], Array.from({ length: 10 }, (_, i) => i * 7 - 20));
  assert.deepEqual([...batchGetValidity(arena, ints)], [1, 0, 1, 1, 0, 0, 0, 0, 1, 1]);
  assert.equal(arena.u8()[ints.validity], 0b00001101, "rows 0, 2, 3 in bits 0, 2, 3 of the first byte");

  const big = batchAlloc(arena, "i64", 3);
  batchPutValues(arena, big, BigInt64Array.from([-(2n ** 63n), 0n, 2n ** 63n - 1n]));
  assert.deepEqual([...batchGetValues(arena, big)], [-(2n ** 63n), 0n, 2n ** 63n - 1n]);
  assert.deepEqual([...batchGetValidity(arena, big)], [1, 1, 1]);

  const enc = new TextEncoder();
  const words = ["", "short", "exactly12byt", "thirteen byte", null, "a much longer value, well past twelve bytes"];
  const items = words.map((w) => (w === null ? null : enc.encode(w)));
  const text = batchAlloc(arena, "view", words.length, { nullable: true, textBytes: 64 });
  assert.equal(batchPutText(arena, text, items), true);
  const dec = new TextDecoder();
  assert.deepEqual(words.map((_, i) => { const v = batchGetText(arena, text, i); return v === null ? null : dec.decode(v); }), words);
  const dv = new DataView(arena.u8().buffer);
  assert.equal(dv.getUint32(text.values + 3 * 16, true), 13);
  assert.equal(dec.decode(arena.u8().subarray(text.values + 3 * 16 + 4, text.values + 3 * 16 + 8)), "thir", "a long value's view keeps its first four bytes");
  assert.equal(dv.getUint32(text.values + 5 * 16 + 8, true), 13, "and its offset into the byte area");

  const tight = batchAlloc(arena, "view", 1, { textBytes: 4 });
  assert.equal(batchPutText(arena, tight, [enc.encode("does not fit in four")]), false);
  assert.equal(batchAlloc(arena, "i32", 2 ** 31), null, "a batch the arena cannot hold");
  arena.reset();
});
