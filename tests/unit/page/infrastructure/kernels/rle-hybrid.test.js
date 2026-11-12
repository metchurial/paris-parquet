// The RLE / bit-packed hybrid kernel against its oracle, rleHybridJs (P7, decision 7): every bit width from 0 to
// 32 on both the SIMD and the scalar path, mixed runs, the edges of a damaged page, and a fuzz that proves the kernel
// neither traps nor reads a byte past its input.

import assert from "node:assert/strict";
import { test } from "node:test";
import { KERNEL_STATUS, KERNELS, kernelArena, RLE_KERNEL_ANY_VALUES, RLE_KERNEL_MIN_VALUES, rleHybridKernel, rleKernelPays } from "../../../../../src/page/infrastructure/kernels/index.js";
import { rleHybrid, rleHybridJs } from "../../../../../src/page/infrastructure/parquet/encoding.js";

let seed = 12345;
const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
const randInt = (n) => Math.floor(rnd() * n);
const randValue = (w) => (w === 0 ? 0 : w <= 30 ? randInt(2 ** w) : randInt(2 ** 16) * 2 ** (w - 16) + randInt(2 ** (w - 16)));

/** Encodes runs: {rle: [value, length]} or {packed: values} (padded to whole groups). */
function encode(runs, w) {
  const out = [];
  const uvarint = (v) => { while (v >= 128) { out.push((v % 128) | 128); v = Math.floor(v / 128); } out.push(v); };
  for (const r of runs) {
    if (r.rle) {
      uvarint(r.rle[1] * 2);
      let x = r.rle[0];
      for (let k = 0; k < (w + 7) >> 3; k++) { out.push(x % 256); x = Math.floor(x / 256); }
    } else {
      const groups = Math.ceil(r.packed.length / 8);
      uvarint(groups * 2 + 1);
      let acc = 0, bits = 0;
      for (let q = 0; q < groups * 8; q++) {
        acc += (q < r.packed.length ? r.packed[q] : 0) * 2 ** bits; bits += w;
        while (bits >= 8) { out.push(acc % 256); acc = Math.floor(acc / 256); bits -= 8; }
      }
      if (bits > 0) out.push(acc % 256);
    }
  }
  return Uint8Array.from(out);
}

/** A random mix of runs; `packedShare` of them bit-packed. */
function randomRuns(w, total, packedShare) {
  const runs = [];
  const values = [];
  while (values.length < total) {
    if (rnd() < packedShare) {
      const n = 8 * (1 + randInt(rnd() < 0.2 ? 200 : 6));
      const vs = Array.from({ length: n }, () => randValue(w));
      runs.push({ packed: vs });
      values.push(...vs);
    } else {
      const v = randValue(w), n = 1 + randInt(rnd() < 0.2 ? 5000 : 40);
      runs.push({ rle: [v, n] });
      for (let i = 0; i < n; i++) values.push(v);
    }
  }
  return { runs, values };
}

const asI32 = (vs) => Int32Array.from(vs, (v) => v | 0);

function kernelBoth(b, pos, end, w, count) {
  const simd = rleHybridKernel(b, pos, end, w, count);
  const scalar = rleHybridKernel(b, pos, end, w, count, { scalar: true });
  assert.equal(simd.status, scalar.status);
  if (simd.values) assert.deepEqual(simd.values, scalar.values, `SIMD and scalar paths differ at width ${w}`);
  return simd;
}

test("every bit width 0..32, run-heavy and packed-heavy, equals the JS decoder value for value", () => {
  assert.ok(kernelArena(), KERNELS.reason);
  for (let w = 0; w <= 32; w++) {
    for (const share of [0.1, 0.5, 0.95, 1]) {
      const { runs, values } = randomRuns(w, 3000, share);
      const b = encode(runs, w);
      const r = kernelBoth(b, 0, b.length, w, values.length);
      assert.equal(r.status, KERNEL_STATUS.ok, `width ${w}`);
      assert.equal(r.decoded, values.length);
      assert.deepEqual(r.values, asI32(values), `width ${w} share ${share}`);
      assert.deepEqual(r.values, rleHybridJs(b, 0, b.length, w, values.length), `oracle, width ${w}`);
    }
  }
});

test("a count that stops inside a run, a page that starts mid-buffer, and input that ends before count", () => {
  for (let w = 0; w <= 32; w++) {
    const { runs, values } = randomRuns(w, 700, 0.6);
    const body = encode(runs, w);
    const b = new Uint8Array(body.length + 37);
    b.set(body, 17);
    for (let i = 0; i < 17; i++) b[i] = randInt(256);
    for (let i = 17 + body.length; i < b.length; i++) b[i] = randInt(256);
    for (const count of [0, 1, 7, 8, 9, 63, 64, 65, 333, values.length]) {
      const r = kernelBoth(b, 17, 17 + body.length, w, count);
      assert.equal(r.status, KERNEL_STATUS.ok);
      assert.deepEqual(r.values, rleHybridJs(b, 17, 17 + body.length, w, count), `width ${w} count ${count}`);
    }
    /* more values asked for than the runs hold: the kernel stops at the last run, and the rest stay 0 as in JS */
    const over = values.length + 50;
    const r = kernelBoth(b, 17, 17 + body.length, w, over);
    assert.equal(r.status, KERNEL_STATUS.ok);
    assert.equal(r.decoded, values.length);
    assert.deepEqual(r.values, rleHybridJs(b, 17, 17 + body.length, w, over));
  }
});

test("width 32 and RLE values with bits above the width read as the JS decoder reads them", () => {
  const w32 = encode([{ packed: [0, 1, 2 ** 31, 2 ** 32 - 1, 2 ** 31 - 1, 7, 8, 9] }, { rle: [2 ** 32 - 2, 70] }], 32);
  assert.deepEqual(kernelBoth(w32, 0, w32.length, 32, 78).values, rleHybridJs(w32, 0, w32.length, 32, 78));
  /* width 3 but the run's byte says 0xff: both keep the byte */
  const wide = Uint8Array.from([0xc8, 0x01, 0xff]);
  assert.deepEqual(kernelBoth(wide, 0, 3, 3, 100).values, rleHybridJs(wide, 0, 3, 3, 100));
  assert.equal(kernelBoth(wide, 0, 3, 3, 100).values[99], 255);
});

test("a damaged page is an error status, never a trap and never a guess", () => {
  const corrupt = (b, w, count, why) => {
    const r = kernelBoth(b, 0, b.length, w, count);
    assert.equal(r.status, KERNEL_STATUS.corrupt, why);
    assert.equal(r.values, null);
  };
  const good = encode([{ packed: Array.from({ length: 64 }, (_, i) => i % 32) }], 5);
  for (let cut = 1; cut < good.length; cut++) corrupt(good.subarray(0, cut), 5, 64, "truncated after " + cut + " bytes");
  /* a header claiming 100 groups of width 12 over 30 bytes */
  corrupt(Uint8Array.from([0xc9, 0x01, ...new Array(30).fill(0xaa)]), 12, 800, "more groups than bytes");
  corrupt(Uint8Array.from([0x80, 0x80, 0x80]), 4, 100, "a header whose varint never ends");
  corrupt(Uint8Array.from([0x81, 0x80, 0x80, 0x80, 0x10, 1, 2, 3]), 4, 100, "a header past 31 bits");
  corrupt(Uint8Array.from([0xc8, 0x01, 0x34]), 16, 100, "a run value cut short");
  const bad = kernelBoth(good, 0, good.length, 33, 64);
  assert.equal(bad.status, KERNEL_STATUS.badArgument, "width above 32");
  /* the values a damaged run does not need are not checked: a short page asking for fewer values is fine */
  const r = kernelBoth(good.subarray(0, 12), 0, 12, 5, 16);
  assert.equal(r.status, KERNEL_STATUS.ok);
  assert.deepEqual(r.values, rleHybridJs(good, 0, 12, 5, 16));
});

test("rleHybrid takes the kernel for big calls and JS for small ones, and falls back on a damaged page", () => {
  const c = KERNELS.counts;
  const { runs, values } = randomRuns(7, 5000, 0.5);
  const b = encode(runs, 7);
  const before = { ...c };
  assert.deepEqual(rleHybrid(b, 0, b.length, 7, values.length), asI32(values));
  assert.equal(c.rleKernel, before.rleKernel + 1);
  assert.deepEqual(rleHybrid(b, 0, b.length, 7, RLE_KERNEL_MIN_VALUES - 1), asI32(values.slice(0, RLE_KERNEL_MIN_VALUES - 1)));
  assert.equal(c.rleJs, before.rleJs + 1);
  /* a bit-packed run cut short: the kernel says corrupt, and the page gets what the JS decoder makes of it */
  const cut = encode([{ packed: Array.from({ length: 2000 }, (_, i) => i % 100) }], 7).subarray(0, 300);
  assert.deepEqual(rleHybrid(cut, 0, cut.length, 7, 2000), rleHybridJs(cut, 0, cut.length, 7, 2000));
  assert.equal(c.rleFallback, before.rleFallback + 1);
});

test("the kernel is chosen where it measured faster: any call from 1024 values, mostly bit-packed ones from 64", () => {
  assert.equal(rleKernelPays(1, 3, RLE_KERNEL_ANY_VALUES), true, "a long RLE run");
  assert.equal(rleKernelPays(2, 3, 500), false, "500 values in one RLE run");
  assert.equal(rleKernelPays(25, 3, 64), true, "64 bit-packed values of 3 bits: 24 bytes and a header");
  assert.equal(rleKernelPays(25, 3, RLE_KERNEL_MIN_VALUES - 1), false);
  assert.equal(rleKernelPays(0, 0, 500), false, "width 0 is all RLE");
  KERNELS.off = true;
  const before = KERNELS.counts.rleJs;
  const b = encode([{ packed: Array.from({ length: 4000 }, (_, i) => i % 8) }], 3);
  assert.deepEqual(rleHybrid(b, 0, b.length, 3, 4000), rleHybridJs(b, 0, b.length, 3, 4000));
  assert.equal(KERNELS.counts.rleJs, before + 1, "KERNELS.off sends everything to JS");
  KERNELS.off = false;
});

/**
 * Runs the kernel on `bytes` placed in the arena with `tail` bytes after them, and checks that nothing past the output
 * was written. Two runs that differ only in the tail must agree, or the kernel read past its input.
 */
function decodeWithTail(bytes, w, count, tail) {
  const arena = kernelArena();
  const mark = arena.mark();
  try {
    const at = arena.alloc(bytes.length + 64, 16), out = arena.alloc(count * 4 + 64, 16), res = arena.alloc(8, 8);
    const u8 = arena.u8();
    u8.set(bytes, at);
    u8.fill(tail, at + bytes.length, at + bytes.length + 64);
    u8.fill(0x5a, out, out + count * 4 + 64);
    const status = arena.exports.rle_hybrid_decode(at, bytes.length, w, count, out, rnd() < 0.5 ? 1 : 0, res);
    const after = arena.u8();
    for (let i = out + count * 4; i < out + count * 4 + 64; i++) assert.equal(after[i], 0x5a, "wrote past the output");
    const decoded = arena.u32()[res >> 2];
    assert.ok(decoded <= count);
    return { status, values: status === 0 ? arena.i32().slice(out >> 2, (out >> 2) + decoded) : null, decoded };
  } finally {
    arena.release(mark);
  }
}

test("fuzz: random and damaged pages never trap, never read past the input, and agree with JS when accepted", () => {
  let accepted = 0, refused = 0;
  for (let iter = 0; iter < 4000; iter++) {
    const w = rnd() < 0.05 ? 33 + randInt(10) : randInt(33);
    let bytes;
    if (rnd() < 0.3) {
      bytes = Uint8Array.from({ length: randInt(300) }, () => randInt(256));
    } else {
      const { runs } = randomRuns(Math.min(w, 32), 50 + randInt(2000), rnd());
      bytes = encode(runs, Math.min(w, 32));
      const flips = randInt(4);
      for (let f = 0; f < flips && bytes.length; f++) bytes[randInt(bytes.length)] = randInt(256);
      if (rnd() < 0.4) bytes = bytes.subarray(0, randInt(bytes.length + 1));
    }
    const count = randInt(3000);
    const a = decodeWithTail(bytes, w, count, 0x00);
    const b = decodeWithTail(bytes, w, count, 0xff);
    assert.equal(a.status, b.status, "the bytes after the input changed the answer");
    assert.equal(a.decoded, b.decoded);
    if (a.status === KERNEL_STATUS.ok) {
      assert.deepEqual(a.values, b.values, "the bytes after the input changed the values");
      /* only accepted input goes to the oracle: on some damaged headers the JS decoder walks backwards for ever */
      const js = rleHybridJs(bytes, 0, bytes.length, w, count);
      assert.deepEqual(a.values, js.subarray(0, a.decoded));
      for (let i = a.decoded; i < count; i++) assert.equal(js[i], 0);
      accepted++;
    } else {
      assert.ok([KERNEL_STATUS.corrupt, KERNEL_STATUS.badArgument].includes(a.status), "status " + a.status);
      refused++;
    }
  }
  assert.ok(accepted > 1000 && refused > 500, `a fuzz that exercises both answers (${accepted} accepted, ${refused} refused)`);
});
