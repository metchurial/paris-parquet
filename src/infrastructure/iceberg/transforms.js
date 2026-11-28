// Partition transforms (specification, "Partition Transforms" and appendix B): what a partition value is, given the
// source value, and which partition values a filter on the source column can still match.
//
// A filter is carried over to a partition field only one way, inclusively: the carried filter may keep a file that
// holds no match, never drop one that does. Every transform but bucket and void is monotonic (x ≤ y gives
// T(x) ≤ T(y)), so x < v becomes T(x) ≤ T(v); bucket scatters its input, so only = and IN carry over; void keeps
// nothing. Bucket hashes follow appendix B's Murmur3 (x86, 32-bit, seed 0) over each type's byte form.
import { IcebergError } from "./json.js";
import { iceBigEndianBytes } from "./values.js";

/**
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {{ name: string, param: number | null, known: boolean, text: string }} IceTransform
 */

const iceBucketTextEncoder = new TextEncoder();

/**
 * A transform from its name in a partition spec.
 *
 * @param {string} text
 * @returns {IceTransform}
 */
export function iceParseTransform(text) {
  const s = String(text).trim();
  const m = /^(bucket|truncate)\[\s*(\d+)\s*\]$/.exec(s);
  if (m) {
    const param = Number(m[2]);
    if (!(param > 0)) throw new IcebergError(`partition spec: ${s} needs a positive width`);
    return { name: m[1], param, known: true, text: s };
  }
  const known = ["identity", "year", "month", "day", "hour", "void"].includes(s);
  return { name: s, param: null, known, text: s };
}

/**
 * The type of a partition value: the source's for identity, truncate and void, int for the rest (a day is stored
 * as an int even where the specification names it a date).
 *
 * @param {IceTransform} t
 * @param {IceType} source
 * @returns {IceType}
 */
export function iceTransformResultType(t, source) {
  if (t.name === "identity" || t.name === "truncate" || t.name === "void") return source;
  return { kind: "primitive", name: "int", readable: true };
}

/**
 * Murmur3 x86 32-bit, seed 0.
 *
 * @param {Uint8Array} data
 * @returns {number} a signed 32-bit hash
 */
export function iceMurmur3(data) {
  const c1 = 0xcc9e2d51, c2 = 0x1b873593;
  let h = 0;
  const n = data.length, blocks = n & ~3;
  for (let i = 0; i < blocks; i += 4) {
    let k = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  const tail = n & 3;
  if (tail) {
    let k = 0;
    if (tail === 3) k ^= data[blocks + 2] << 16;
    if (tail >= 2) k ^= data[blocks + 1] << 8;
    k ^= data[blocks];
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    h ^= k;
  }
  h ^= n;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h | 0;
}

/**
 * The bytes a bucket hashes for a value, or null for a type bucket does not take (floats) or that this page does
 * not hash (the nanosecond timestamps, whose rule no writer it is tested against produces).
 *
 * @param {IceType} type
 * @param {unknown} v
 * @returns {Uint8Array | null}
 */
function iceBucketBytes(type, v) {
  if (type.kind !== "primitive") return null;
  switch (type.name) {
    case "int":
    case "date":
    case "long":
    case "time":
    case "timestamp":
    case "timestamptz": {
      const out = new Uint8Array(8);
      new DataView(out.buffer).setBigInt64(0, BigInt(/** @type {any} */ (v)), true);
      return out;
    }
    case "string":
      return iceBucketTextEncoder.encode(String(v));
    case "decimal":
      return iceBigEndianBytes(/** @type {bigint} */ (v));
    case "uuid":
    case "fixed":
    case "binary":
      return /** @type {Uint8Array} */ (v);
    default:
      return null;
  }
}

/** @param {bigint} a @param {bigint} b */
function iceFloorDivBig(a, b) {
  const q = a / b;
  return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q;
}

/**
 * Year, month and day of a day count (Howard Hinnant's civil_from_days).
 *
 * @param {number} z days since 1970-01-01
 * @returns {[number, number, number]}
 */
export function iceCivilFromDays(z) {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

/**
 * Days since the epoch of a date or timestamp value; null for other types.
 *
 * @param {IceType} type
 * @param {unknown} v
 * @returns {number | null}
 */
function iceDaysOf(type, v) {
  if (type.kind !== "primitive") return null;
  if (type.name === "date") return Number(v);
  const per = type.name === "timestamp" || type.name === "timestamptz" ? 86400000000n : type.name === "timestamp_ns" || type.name === "timestamptz_ns" ? 86400000000000n : 0n;
  if (!per) return null;
  return Number(iceFloorDivBig(BigInt(/** @type {any} */ (v)), per));
}

/**
 * The partition value of a source value. Null stays null; a transform the page does not know, or a type a transform
 * does not take, throws.
 *
 * @param {IceTransform} t
 * @param {IceType} type the source field's type
 * @param {unknown} v
 * @returns {unknown}
 */
export function iceApplyTransform(t, type, v) {
  if (v === null || v === undefined) return null;
  const refuse = () => {
    throw new IcebergError(`transform ${t.text} does not take a ${type.kind === "primitive" ? type.name : type.kind}`, "unsupported");
  };
  switch (t.name) {
    case "identity":
      return v;
    case "void":
      return null;
    case "bucket": {
      const bytes = iceBucketBytes(type, v);
      if (!bytes) refuse();
      return (iceMurmur3(/** @type {Uint8Array} */ (bytes)) & 0x7fffffff) % /** @type {number} */ (t.param);
    }
    case "truncate": {
      const w = /** @type {number} */ (t.param);
      if (type.kind !== "primitive") return refuse();
      if (type.name === "int") return Number(v) - (((Number(v) % w) + w) % w);
      if (type.name === "long" || type.name === "decimal") {
        const big = BigInt(/** @type {any} */ (v)), bw = BigInt(w);
        return big - (((big % bw) + bw) % bw);
      }
      if (type.name === "string") {
        const s = String(v);
        let i = 0;
        for (let n = 0; n < w && i < s.length; n++) i += /** @type {number} */ (s.codePointAt(i)) > 0xffff ? 2 : 1;
        return s.slice(0, i);
      }
      if (type.name === "binary" || type.name === "fixed") return /** @type {Uint8Array} */ (v).slice(0, w);
      return refuse();
    }
    case "year":
    case "month":
    case "day": {
      const days = iceDaysOf(type, v);
      if (days === null) return refuse();
      if (t.name === "day") return days;
      const [y, m] = iceCivilFromDays(days);
      return t.name === "year" ? y - 1970 : (y - 1970) * 12 + (m - 1);
    }
    case "hour": {
      if (type.kind !== "primitive") return refuse();
      const per = type.name === "timestamp" || type.name === "timestamptz" ? 3600000000n : type.name === "timestamp_ns" || type.name === "timestamptz_ns" ? 3600000000000n : 0n;
      if (!per) return refuse();
      return Number(iceFloorDivBig(BigInt(/** @type {any} */ (v)), per));
    }
    default:
      throw new IcebergError(`partition transform ${t.text} is not supported`, "unsupported");
  }
}

/**
 * Whether a transform keeps order, so that a range filter carries over to its values.
 *
 * @param {IceTransform} t
 * @returns {boolean}
 */
export function iceTransformIsMonotonic(t) {
  return ["identity", "truncate", "year", "month", "day", "hour"].includes(t.name);
}
