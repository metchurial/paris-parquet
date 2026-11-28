// Roaring bitmaps in their portable serialization (the RoaringFormatSpec that CRoaring, Java's RoaringBitmap and
// pyroaring all write), and the 64-bit layout Iceberg's deletion vectors use on top of it: a count of 32-bit bitmaps,
// each after the high 32 bits it covers.
//
// Reading, the bitmap is never built in memory. Each container is walked once and handed over as ranges [lo, hi) of
// set values (an array container's values one by one, a bitmap container's runs of set bits, a run container's runs),
// which is what clearing positions out of a survivor bitmap wants.
//
// Writing (a v3 table's deletion vectors) takes sorted positions and writes the plainest form the format has: no
// run containers, so each container is an array of up to 4,096 values or a bitmap of 65,536 bits, chosen by its count
// as every Roaring library chooses on reading, and the bytes read back the same everywhere.
import { IcebergError } from "./json.js";

const ICE_ROARING_SERIAL_COOKIE_NO_RUN = 12346;
const ICE_ROARING_SERIAL_COOKIE = 12347;
const ICE_ROARING_NO_OFFSET_THRESHOLD = 4;
const ICE_ROARING_MAX_ARRAY = 4096;

/**
 * Walks one 32-bit portable bitmap starting at `pos`, calling `onRange(lo, hi)` for each run of set values, in
 * ascending order, with `high` (the bucket's upper 32 bits, as a multiple of 2^32) added to both ends.
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {(lo: number, hi: number) => void} onRange
 * @param {number} [high]
 * @returns {number} the offset just past the bitmap
 */
export function iceRoaring32Ranges(bytes, pos, onRange, high = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (n) => {
    if (pos + n > bytes.length) throw new IcebergError(`roaring: truncated at offset ${pos}`);
  };
  need(4);
  const cookie = view.getUint32(pos, true);
  pos += 4;
  let size, runs = null;
  if ((cookie & 0xffff) === ICE_ROARING_SERIAL_COOKIE) {
    size = (cookie >>> 16) + 1;
    const n = (size + 7) >>> 3;
    need(n);
    runs = bytes.subarray(pos, pos + n);
    pos += n;
  } else if (cookie === ICE_ROARING_SERIAL_COOKIE_NO_RUN) {
    need(4);
    size = view.getUint32(pos, true);
    pos += 4;
  } else {
    throw new IcebergError(`roaring: unknown cookie ${cookie}`);
  }
  if (size > 65536) throw new IcebergError(`roaring: ${size} containers is more than 2^16`);
  need(size * 4);
  const keys = new Uint32Array(size), cards = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    keys[i] = view.getUint16(pos, true);
    cards[i] = view.getUint16(pos + 2, true) + 1;
    pos += 4;
    if (i && keys[i] <= keys[i - 1]) throw new IcebergError("roaring: container keys out of order");
  }
  /* the offset header only says where each container starts; reading them in order needs none of it */
  if (!runs || size >= ICE_ROARING_NO_OFFSET_THRESHOLD) {
    need(size * 4);
    pos += size * 4;
  }
  for (let i = 0; i < size; i++) {
    const base = high + keys[i] * 65536;
    if (runs && runs[i >>> 3] & (1 << (i & 7))) {
      need(2);
      const n = view.getUint16(pos, true);
      pos += 2;
      need(n * 4);
      for (let r = 0; r < n; r++) {
        const start = view.getUint16(pos, true), len = view.getUint16(pos + 2, true);
        pos += 4;
        if (start + len > 65535) throw new IcebergError("roaring: a run past the end of its container");
        onRange(base + start, base + start + len + 1);
      }
    } else if (cards[i] <= ICE_ROARING_MAX_ARRAY) {
      need(cards[i] * 2);
      let lo = -1, hi = -1;
      for (let k = 0; k < cards[i]; k++) {
        const v = view.getUint16(pos, true);
        pos += 2;
        if (v === hi) hi++;
        else {
          if (lo >= 0) onRange(base + lo, base + hi);
          lo = v;
          hi = v + 1;
        }
      }
      if (lo >= 0) onRange(base + lo, base + hi);
    } else {
      need(8192);
      let lo = -1;
      for (let w = 0; w < 2048; w++) {
        const word = view.getUint32(pos + w * 4, true);
        if (word === 0) {
          if (lo >= 0) {
            onRange(base + lo, base + w * 32);
            lo = -1;
          }
          continue;
        }
        if (word === 0xffffffff) {
          if (lo < 0) lo = w * 32;
          continue;
        }
        for (let b = 0; b < 32; b++) {
          const set = (word >>> b) & 1;
          if (set && lo < 0) lo = w * 32 + b;
          else if (!set && lo >= 0) {
            onRange(base + lo, base + w * 32 + b);
            lo = -1;
          }
        }
      }
      if (lo >= 0) onRange(base + lo, base + 65536);
      pos += 8192;
    }
  }
  return pos;
}

/**
 * Walks a 64-bit portable bitmap (a little-endian count of buckets, then each bucket's high 32 bits and its 32-bit
 * bitmap). Positions above 2^53 cannot be row positions of any file and are refused.
 *
 * @param {Uint8Array} bytes
 * @param {(lo: number, hi: number) => void} onRange
 * @returns {number} the offset just past the bitmap
 */
export function iceRoaring64Ranges(bytes, onRange) {
  if (bytes.length < 8) throw new IcebergError("roaring: a 64-bit bitmap shorter than its count");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getBigUint64(0, true);
  let pos = 8, last = -1;
  for (let i = 0n; i < count; i++) {
    if (pos + 4 > bytes.length) throw new IcebergError("roaring: truncated bucket key");
    const key = view.getUint32(pos, true);
    pos += 4;
    if (key <= last) throw new IcebergError("roaring: bucket keys out of order");
    if (key >= 0x200000) throw new IcebergError("roaring: a position beyond 2^53");
    last = key;
    pos = iceRoaring32Ranges(bytes, pos, onRange, key * 4294967296);
  }
  return pos;
}

/**
 * A 32-bit portable bitmap (no run containers) of sorted, distinct values below 2^32.
 *
 * @param {number[]} values
 * @returns {Uint8Array}
 */
export function iceRoaring32Bytes(values) {
  /** @type {{ key: number, lows: number[] }[]} */
  const containers = [];
  for (const v of values) {
    const key = Math.floor(v / 65536), low = v % 65536;
    const last = containers[containers.length - 1];
    if (last && last.key === key) last.lows.push(low);
    else containers.push({ key, lows: [low] });
  }
  const sizeOf = (/** @type {{ lows: number[] }} */ c) => (c.lows.length <= ICE_ROARING_MAX_ARRAY ? 2 * c.lows.length : 8192);
  const header = 8 + 8 * containers.length;
  const out = new Uint8Array(header + containers.reduce((n, c) => n + sizeOf(c), 0));
  const view = new DataView(out.buffer);
  view.setUint32(0, ICE_ROARING_SERIAL_COOKIE_NO_RUN, true);
  view.setUint32(4, containers.length, true);
  let at = header;
  containers.forEach((c, i) => {
    view.setUint16(8 + 4 * i, c.key, true);
    view.setUint16(10 + 4 * i, c.lows.length - 1, true);
    view.setUint32(8 + 4 * containers.length + 4 * i, at, true);
    if (c.lows.length <= ICE_ROARING_MAX_ARRAY) {
      for (const low of c.lows) {
        view.setUint16(at, low, true);
        at += 2;
      }
    } else {
      for (const low of c.lows) out[at + (low >>> 3)] |= 1 << (low & 7);
      at += 8192;
    }
  });
  return out;
}

/**
 * A 64-bit portable bitmap, the vector of a deletion vector: the count of 32-bit bitmaps, then each one's high 32 bits
 * and the bitmap of its low 32 bits.
 *
 * @param {number[]} positions sorted, distinct, from 0
 * @returns {Uint8Array}
 */
export function iceRoaring64Bytes(positions) {
  /** @type {{ key: number, lows: number[] }[]} */
  const buckets = [];
  let last = -1;
  for (const p of positions) {
    if (!Number.isSafeInteger(p) || p <= last) throw new IcebergError(`roaring: positions must be sorted, distinct integers from 0 (${p} after ${last})`);
    last = p;
    const key = Math.floor(p / 4294967296);
    const b = buckets[buckets.length - 1];
    if (b && b.key === key) b.lows.push(p % 4294967296);
    else buckets.push({ key, lows: [p % 4294967296] });
  }
  const parts = buckets.map((b) => iceRoaring32Bytes(b.lows));
  const out = new Uint8Array(8 + parts.reduce((n, x) => n + 4 + x.length, 0));
  const view = new DataView(out.buffer);
  view.setBigUint64(0, BigInt(buckets.length), true);
  let at = 8;
  buckets.forEach((b, i) => {
    view.setUint32(at, b.key, true);
    out.set(parts[i], at + 4);
    at += 4 + parts[i].length;
  });
  return out;
}
