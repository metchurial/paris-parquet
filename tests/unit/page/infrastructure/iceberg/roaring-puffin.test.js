// Roaring bitmaps (portable format) and Puffin deletion vectors: bitmaps built here byte by byte for each container
// kind and header variant, bitmaps pyroaring serialized (tests/unit/page/infrastructure/iceberg/fixtures/pyroaring.json), and a
// Puffin file of deletion vectors whose positions PyIceberg itself read (deletion-vectors.puffin.json).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { avroCrc32 } from "../../../../../src/page/infrastructure/avro/index.js";
import { IcebergError, iceDeletionVectorRanges, iceReadPuffinFooter, iceRoaring32Ranges, iceRoaring64Ranges } from "../../../../../src/page/infrastructure/iceberg/index.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

/** Every value of a walk, expanded. @param {(cb: (lo: number, hi: number) => void) => unknown} walk */
function valuesOf(walk) {
  const out = [];
  walk((lo, hi) => {
    assert.ok(hi > lo, "ranges are not empty");
    for (let v = lo; v < hi; v++) out.push(v);
  });
  return out;
}

/** What the fixtures keep of a set of positions (tests/support/iceberg-interop.py, position_summary). @param {number[]} v */
function summary(v) {
  return {
    count: v.length, sum: String(v.reduce((a, x) => a + BigInt(x), 0n)), squares: String(v.reduce((a, x) => a + BigInt(x) * BigInt(x), 0n)),
    first: v.slice(0, 6), last: v.slice(-6),
  };
}

/**
 * A 32-bit portable bitmap, built the way the format specification lays it out: `kinds` picks each container's
 * encoding ("array", "bitmap" or "run"), and a run container anywhere switches on the run cookie.
 *
 * @param {number[]} values
 * @param {(key: number) => "array" | "bitmap" | "run"} kind
 */
function roaring32(values, kind) {
  const byKey = new Map();
  for (const v of [...new Set(values)].sort((a, b) => a - b)) {
    const k = v >>> 16;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(v & 0xffff);
  }
  const keys = [...byKey.keys()];
  /* a container's cardinality says whether it is an array or a bitmap: a bitmap of 4096 values or fewer is an array */
  const kinds = keys.map((k) => (kind(k) === "bitmap" && byKey.get(k).length <= 4096 ? "array" : kind(k)));
  const hasRun = kinds.includes("run");
  const parts = [];
  const u16 = (n) => [n & 0xff, (n >>> 8) & 0xff];
  const u32 = (n) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
  if (hasRun) {
    parts.push(...u32(12347 | ((keys.length - 1) << 16)));
    const bits = new Array((keys.length + 7) >> 3).fill(0);
    kinds.forEach((k, i) => {
      if (k === "run") bits[i >> 3] |= 1 << (i & 7);
    });
    parts.push(...bits);
  } else {
    parts.push(...u32(12346), ...u32(keys.length));
  }
  for (const k of keys) parts.push(...u16(k), ...u16(byKey.get(k).length - 1));
  const bodies = keys.map((k, i) => {
    const vs = byKey.get(k);
    if (kinds[i] === "array") return vs.flatMap(u16);
    if (kinds[i] === "bitmap") {
      const words = new Uint8Array(8192);
      for (const v of vs) words[v >>> 3] |= 1 << (v & 7);
      return [...words];
    }
    const runs = [];
    for (const v of vs) {
      const last = runs[runs.length - 1];
      if (last && last[0] + last[1] + 1 === v) last[1]++;
      else runs.push([v, 0]);
    }
    return [...u16(runs.length), ...runs.flatMap(([s, l]) => [...u16(s), ...u16(l)])];
  });
  if (!hasRun || keys.length >= 4) {
    let at = parts.length + keys.length * 4;
    for (const b of bodies) {
      parts.push(...u32(at));
      at += b.length;
    }
  }
  for (const b of bodies) parts.push(...b);
  return Uint8Array.from(parts);
}

/** @param {Array<[number, Uint8Array]>} buckets */
function roaring64(buckets) {
  const head = new Uint8Array(8);
  new DataView(head.buffer).setBigUint64(0, BigInt(buckets.length), true);
  const parts = [head];
  for (const [key, bm] of buckets) {
    const k = new Uint8Array(4);
    new DataView(k.buffer).setUint32(0, key, true);
    parts.push(k, bm);
  }
  return concat(parts);
}

/** @param {Uint8Array[]} parts */
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A deletion-vector-v1 blob around a 64-bit bitmap. @param {Uint8Array} bitmap */
function dvBlob(bitmap) {
  const body = concat([Uint8Array.of(0xd1, 0xd3, 0x39, 0x64), bitmap]);
  const out = new Uint8Array(body.length + 8);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length, false);
  out.set(body, 4);
  view.setUint32(4 + body.length, avroCrc32(body), false);
  return out;
}

describe("roaring, built by hand", () => {
  const sets = {
    arrays: [0, 1, 2, 3, 70, 65535, 65536, 65538, 200000],
    dense: Array.from({ length: 5000 }, (_v, i) => i * 3),
    runs: [...Array.from({ length: 1000 }, (_v, i) => 10 + i), 5000, ...Array.from({ length: 300 }, (_v, i) => 65536 * 2 + 65200 + i)],
    full: Array.from({ length: 65536 }, (_v, i) => i),
  };
  for (const [name, values] of Object.entries(sets)) {
    for (const kind of /** @type {const} */ (["array", "bitmap", "run"])) {
      it(`reads ${name} as ${kind} containers`, () => {
        if (kind === "array" && values.length > 4096 * 3) return;
        const bytes = roaring32(values, () => (kind === "array" && values.length > 4096 ? "bitmap" : kind));
        const got = valuesOf((cb) => {
          const end = iceRoaring32Ranges(bytes, 0, cb);
          assert.equal(end, bytes.length, "the walk ends where the bitmap does");
        });
        assert.deepEqual(got, [...new Set(values)].sort((a, b) => a - b));
      });
    }
  }

  it("reads a run cookie with fewer than four containers (no offsets) and with four or more (offsets)", () => {
    const few = [1, 2, 3, 70000];
    const many = [1, 70000, 140000, 210000, 280000];
    const kind = (/** @type {number} */ k) => (k % 2 ? "run" : "array");
    assert.deepEqual(valuesOf((cb) => iceRoaring32Ranges(roaring32(few, kind), 0, cb)), few);
    assert.deepEqual(valuesOf((cb) => iceRoaring32Ranges(roaring32(many, kind), 0, cb)), many);
  });

  it("reads a 64-bit bitmap's buckets with their high bits", () => {
    const bytes = roaring64([[0, roaring32([5, 6], () => "array")], [3, roaring32([7], () => "run")]]);
    assert.deepEqual(valuesOf((cb) => iceRoaring64Ranges(bytes, cb)), [5, 6, 3 * 2 ** 32 + 7]);
  });

  it("refuses a bad cookie, a truncated bitmap, keys out of order, and positions past 2^53", () => {
    assert.throws(() => iceRoaring32Ranges(Uint8Array.of(1, 2, 3, 4), 0, () => {}), /unknown cookie/);
    const good = roaring32([1, 2, 3], () => "array");
    assert.throws(() => iceRoaring32Ranges(good.subarray(0, good.length - 1), 0, () => {}), /truncated/);
    assert.throws(() => iceRoaring64Ranges(roaring64([[2, good], [1, good]]), () => {}), /out of order/);
    assert.throws(() => iceRoaring64Ranges(roaring64([[0x200000, good]]), () => {}), /beyond 2\^53/);
    /* one run container whose single run starts at 65535 and is two long */
    assert.throws(() => iceRoaring32Ranges(Uint8Array.of(0x3b, 0x30, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0xff, 0xff, 1, 0), 0, () => {}), IcebergError);
  });
});

describe("roaring, as pyroaring serializes it", () => {
  const cases = JSON.parse(readFileSync(path.join(fixtures, "pyroaring.json"), "utf8"));
  for (const c of cases) {
    it(`reads pyroaring's ${c.name} bitmap`, () => {
      const bytes = Uint8Array.from(c.hex.match(/../g) || [], (/** @type {string} */ x) => parseInt(x, 16));
      const values = valuesOf((cb) => assert.equal(iceRoaring32Ranges(bytes, 0, cb), bytes.length));
      assert.deepEqual(summary(values), c.values);
    });
  }
});

describe("puffin and deletion vectors", () => {
  it("reads the footer and every deletion vector of a Puffin file PyIceberg reads, with its positions", async () => {
    const bytes = new Uint8Array(readFileSync(path.join(fixtures, "deletion-vectors.puffin")));
    const want = JSON.parse(readFileSync(path.join(fixtures, "deletion-vectors.puffin.json"), "utf8"));
    const src = { size: bytes.length, read: async (/** @type {number} */ a, /** @type {number} */ b) => bytes.slice(a, b) };
    const footer = await iceReadPuffinFooter(src);
    assert.equal(footer.blobs.length, 2);
    for (const blob of footer.blobs) {
      assert.equal(blob.type, "deletion-vector-v1");
      const positions = valuesOf((cb) => iceDeletionVectorRanges(bytes.subarray(blob.offset, blob.offset + blob.length), cb));
      assert.deepEqual(summary(positions), want.pyiceberg[blob.properties["referenced-data-file"]]);
      assert.equal(String(positions.length), blob.properties.cardinality);
    }
  });

  it("checks a vector's length, magic and CRC", () => {
    const blob = dvBlob(roaring64([[0, roaring32([1, 2], () => "array")]]));
    assert.deepEqual(valuesOf((cb) => iceDeletionVectorRanges(blob, cb)), [1, 2]);
    const crc = blob.slice();
    crc[crc.length - 1] ^= 1;
    assert.throws(() => iceDeletionVectorRanges(crc, () => {}), /CRC mismatch/);
    const magic = blob.slice();
    magic[4] = 0;
    assert.throws(() => iceDeletionVectorRanges(magic, () => {}), /wrong magic/);
    assert.throws(() => iceDeletionVectorRanges(blob.subarray(0, blob.length - 1), () => {}), /says \d+ bytes/);
  });

  it("refuses a compressed footer and a file that is not Puffin", async () => {
    const footer = new TextEncoder().encode('{"blobs":[]}');
    const file = (/** @type {number} */ flags) => {
      const tail = new Uint8Array(12);
      new DataView(tail.buffer).setInt32(0, footer.length, true);
      tail[4] = flags;
      tail.set([0x50, 0x46, 0x41, 0x31], 8);
      return concat([Uint8Array.of(0x50, 0x46, 0x41, 0x31), Uint8Array.of(0x50, 0x46, 0x41, 0x31), footer, tail]);
    };
    const src = (/** @type {Uint8Array} */ b) => ({ size: b.length, read: async (/** @type {number} */ x, /** @type {number} */ y) => b.slice(x, y) });
    assert.deepEqual((await iceReadPuffinFooter(src(file(0)))).blobs, []);
    await assert.rejects(iceReadPuffinFooter(src(file(1))), /LZ4-compressed/);
    const bad = file(0);
    bad[0] = 0;
    await assert.rejects(iceReadPuffinFooter(src(bad)), /PFA1/);
  });
});
