// Values as the planner holds them, and Iceberg's single-value binary serialization (specification, appendix D),
// which is how manifests store column bounds and how partition summaries store theirs.
//
// One JavaScript type per Iceberg type, so two values of a field always compare the same way:
//   boolean → boolean; int, date → number; long, time, timestamp(tz), timestamp(tz)_ns → bigint;
//   float, double → number; decimal → its unscaled bigint; string → string; uuid, fixed, binary → Uint8Array.
// Strings compare by code point, which is the order of their UTF-8 bytes, as Iceberg orders them; JavaScript's own <
// compares UTF-16 units and would put U+FFFD before an emoji.
import { IcebergError } from "./json.js";

/** @typedef {import("./types.js").IceType} IceType */

const iceUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const iceUtf8Encoder = new TextEncoder();
const ICE_MICROS_PER_DAY = 86400000000n;

/** @param {Uint8Array} b */
function iceView(b) {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/**
 * A big-endian two's-complement integer of any length.
 *
 * @param {Uint8Array} bytes
 * @returns {bigint}
 */
export function iceBigEndianInt(bytes) {
  let v = 0n;
  for (let i = 0; i < bytes.length; i++) v = (v << 8n) | BigInt(bytes[i]);
  if (bytes.length && bytes[0] & 0x80) v -= 1n << BigInt(bytes.length * 8);
  return v;
}

/**
 * The fewest big-endian two's-complement bytes that hold `v` (what Java's BigInteger.toByteArray gives, and what
 * decimal bounds and bucket hashes are made of), or exactly `size` bytes when given.
 *
 * @param {bigint} v
 * @param {number} [size]
 * @returns {Uint8Array}
 */
export function iceBigEndianBytes(v, size) {
  let n = size ?? 1;
  if (size == null) {
    while (v < -(1n << BigInt(n * 8 - 1)) || v >= 1n << BigInt(n * 8 - 1)) n++;
  }
  const out = new Uint8Array(n);
  let x = BigInt.asUintN(n * 8, v);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/**
 * A value from its single-value binary form. A long read from four bytes is an int bound written before the column
 * was widened, a double from four bytes a float, and a timestamp from four bytes a date (format v3's promotion).
 *
 * @param {IceType} type
 * @param {Uint8Array} bytes
 * @returns {unknown}
 */
export function iceDecodeValue(type, bytes) {
  if (type.kind !== "primitive") throw new IcebergError(`bounds: a ${type.kind} has no single-value form`, "unsupported");
  const v = iceView(bytes);
  const need = (n) => {
    if (bytes.length !== n) throw new IcebergError(`bounds: a ${type.name} takes ${n} bytes, not ${bytes.length}`);
  };
  switch (type.name) {
    case "boolean":
      need(1);
      return bytes[0] !== 0;
    case "int":
    case "date":
      need(4);
      return v.getInt32(0, true);
    case "long":
    case "time":
      if (bytes.length === 4) return BigInt(v.getInt32(0, true));
      need(8);
      return v.getBigInt64(0, true);
    case "timestamp":
    case "timestamptz":
    case "timestamp_ns":
    case "timestamptz_ns":
      if (bytes.length === 4) {
        const days = BigInt(v.getInt32(0, true));
        return type.name.endsWith("_ns") ? days * ICE_MICROS_PER_DAY * 1000n : days * ICE_MICROS_PER_DAY;
      }
      need(8);
      return v.getBigInt64(0, true);
    case "float":
      need(4);
      return v.getFloat32(0, true);
    case "double":
      if (bytes.length === 4) return v.getFloat32(0, true);
      need(8);
      return v.getFloat64(0, true);
    case "decimal":
      if (!bytes.length) throw new IcebergError("bounds: an empty decimal");
      return iceBigEndianInt(bytes);
    case "string":
      return iceUtf8Decoder.decode(bytes);
    case "uuid":
      need(16);
      return bytes.slice();
    case "fixed":
    case "binary":
      return bytes.slice();
    default:
      throw new IcebergError(`bounds: cannot read a value of type ${type.name}`, "unsupported");
  }
}

/**
 * A value's single-value binary form (the inverse of {@link iceDecodeValue}).
 *
 * @param {IceType} type
 * @param {unknown} value
 * @returns {Uint8Array}
 */
export function iceEncodeValue(type, value) {
  if (type.kind !== "primitive") throw new IcebergError(`bounds: a ${type.kind} has no single-value form`, "unsupported");
  const fixed = (n, put) => {
    const out = new Uint8Array(n);
    put(iceView(out));
    return out;
  };
  switch (type.name) {
    case "boolean":
      return Uint8Array.of(value ? 1 : 0);
    case "int":
    case "date":
      return fixed(4, (d) => d.setInt32(0, Number(value), true));
    case "long":
    case "time":
    case "timestamp":
    case "timestamptz":
    case "timestamp_ns":
    case "timestamptz_ns":
      return fixed(8, (d) => d.setBigInt64(0, BigInt(/** @type {any} */ (value)), true));
    case "float":
      return fixed(4, (d) => d.setFloat32(0, Number(value), true));
    case "double":
      return fixed(8, (d) => d.setFloat64(0, Number(value), true));
    case "decimal":
      return iceBigEndianBytes(BigInt(/** @type {any} */ (value)));
    case "string":
      return iceUtf8Encoder.encode(String(value));
    case "uuid":
    case "fixed":
    case "binary":
      if (!(value instanceof Uint8Array)) throw new IcebergError(`bounds: a ${type.name} value must be bytes`, "invalid");
      return value.slice();
    default:
      throw new IcebergError(`bounds: cannot write a value of type ${type.name}`, "unsupported");
  }
}

/**
 * Orders two values of one type: negative, zero or positive. Strings by code point, bytes unsigned.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {number}
 */
export function iceCompare(a, b) {
  if (typeof a === "string" && typeof b === "string") {
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      const x = /** @type {number} */ (a.codePointAt(i)), y = /** @type {number} */ (b.codePointAt(j));
      if (x !== y) return x < y ? -1 : 1;
      i += x > 0xffff ? 2 : 1;
      j += y > 0xffff ? 2 : 1;
    }
    return i < a.length ? 1 : j < b.length ? -1 : 0;
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return a.length - b.length;
  }
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  /* a number against a bigint happens only for a widened column; both compare as numbers then */
  const x = /** @type {any} */ (a), y = /** @type {any} */ (b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * A literal as a value of `type`, rounded both ways: `floor` and `ceil` are the nearest values of the type at or
 * below and at or above it, equal when the literal is exact. A literal of the wrong shape gives null, which the
 * evaluator reads as "might match": a filter the planner cannot interpret must never skip a file.
 *
 * Accepted: numbers, bigints and numeric text for the numbers; "YYYY-MM-DD" or a day count for dates;
 * ISO-8601 text ("2024-01-02T03:04:05.123456", an offset or Z optional, read as UTC without one) or a bigint of the
 * type's unit for timestamps; "HH:MM:SS[.ffffff]" for times; text for strings and uuids; bytes for binary.
 *
 * @param {IceType} type
 * @param {unknown} lit
 * @returns {{ floor: unknown, ceil: unknown } | null}
 */
export function iceLiteral(type, lit) {
  if (type.kind !== "primitive" || lit === null || lit === undefined) return null;
  const exact = (v) => (v === null ? null : { floor: v, ceil: v });
  switch (type.name) {
    case "boolean":
      if (typeof lit === "boolean") return exact(lit);
      if (lit === "true" || lit === "false") return exact(lit === "true");
      return null;
    case "int":
    case "long": {
      const r = iceRational(lit);
      if (!r) return null;
      const floor = iceFloorDiv(r.num, r.den), ceil = -iceFloorDiv(-r.num, r.den);
      if (type.name === "int") {
        if (floor < -2147483648n || ceil > 2147483647n) return null;
        return { floor: Number(floor), ceil: Number(ceil) };
      }
      return { floor, ceil };
    }
    case "float":
    case "double": {
      const n = typeof lit === "number" ? lit : typeof lit === "bigint" ? Number(lit) : typeof lit === "string" && lit.trim() !== "" ? Number(lit) : NaN;
      if (Number.isNaN(n)) return null;
      if (type.name === "float") {
        const f = Math.fround(n);
        if (f === n) return exact(f);
        /* the float nearest below and above */
        const below = f < n ? f : iceNextFloat(f, -1), above = f > n ? f : iceNextFloat(f, 1);
        return { floor: below, ceil: above };
      }
      return exact(n);
    }
    case "decimal": {
      const r = iceRational(lit);
      if (!r) return null;
      const scaled = r.num * 10n ** BigInt(/** @type {number} */ (type.scale));
      return { floor: iceFloorDiv(scaled, r.den), ceil: -iceFloorDiv(-scaled, r.den) };
    }
    case "date": {
      if (typeof lit === "number" && Number.isInteger(lit)) return exact(lit);
      const m = typeof lit === "string" ? /^(-?\d{4,})-(\d{2})-(\d{2})$/.exec(lit.trim()) : null;
      if (!m) return null;
      return exact(iceDaysFromCivil(Number(m[1]), Number(m[2]), Number(m[3])));
    }
    case "time": {
      if (typeof lit === "bigint") return exact(lit);
      const m = typeof lit === "string" ? /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/.exec(lit.trim()) : null;
      if (!m) return null;
      const frac = (m[4] || "").padEnd(9, "0");
      const nanos = ((BigInt(m[1]) * 60n + BigInt(m[2])) * 60n + BigInt(m[3] || 0)) * 1000000000n + BigInt(frac);
      return { floor: iceFloorDiv(nanos, 1000n), ceil: -iceFloorDiv(-nanos, 1000n) };
    }
    case "timestamp":
    case "timestamptz":
    case "timestamp_ns":
    case "timestamptz_ns": {
      const perUnit = type.name.endsWith("_ns") ? 1n : 1000n;
      if (typeof lit === "bigint") return exact(lit);
      const nanos = typeof lit === "string" ? iceTimestampNanos(lit) : null;
      if (nanos === null) return null;
      return { floor: iceFloorDiv(nanos, perUnit), ceil: -iceFloorDiv(-nanos, perUnit) };
    }
    case "string":
      return typeof lit === "string" ? exact(lit) : null;
    case "uuid": {
      if (lit instanceof Uint8Array && lit.length === 16) return exact(lit);
      const hex = typeof lit === "string" ? lit.replace(/-/g, "") : "";
      if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
      const out = new Uint8Array(16);
      for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return exact(out);
    }
    case "fixed":
    case "binary":
      return lit instanceof Uint8Array ? exact(lit) : null;
    default:
      return null;
  }
}

/** @param {bigint} a @param {bigint} b */
function iceFloorDiv(a, b) {
  const q = a / b;
  return (a % b !== 0n && (a < 0n) !== (b < 0n)) ? q - 1n : q;
}

/**
 * An exact rational from a number, bigint or decimal text: `num / den` with `den` a power of ten.
 *
 * @param {unknown} lit
 * @returns {{ num: bigint, den: bigint } | null}
 */
function iceRational(lit) {
  if (typeof lit === "bigint") return { num: lit, den: 1n };
  let text;
  if (typeof lit === "number") {
    if (!Number.isFinite(lit)) return null;
    if (Number.isInteger(lit)) return { num: BigInt(lit), den: 1n };
    text = String(lit);
  } else if (typeof lit === "string") {
    text = lit.trim();
  } else {
    return null;
  }
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m || (m[2] === "" && !m[3])) return null;
  const digits = (m[2] || "") + (m[3] || "");
  let exp = -(m[3] || "").length + Number(m[4] || 0);
  let num = BigInt(digits || "0");
  if (m[1] === "-") num = -num;
  if (exp >= 0) return { num: num * 10n ** BigInt(exp), den: 1n };
  exp = -exp;
  return { num, den: 10n ** BigInt(exp) };
}

/** @param {number} f @param {number} dir */
function iceNextFloat(f, dir) {
  const buf = new DataView(new ArrayBuffer(4));
  buf.setFloat32(0, f);
  let bits = buf.getInt32(0);
  if (f === 0) bits = dir > 0 ? 1 : -2147483647;
  else bits += (f > 0) === (dir > 0) ? 1 : -1;
  buf.setInt32(0, bits);
  return buf.getFloat32(0);
}

/**
 * Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's days_from_civil).
 *
 * @param {number} y
 * @param {number} m
 * @param {number} d
 * @returns {number}
 */
export function iceDaysFromCivil(y, m, d) {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/**
 * Nanoseconds since the epoch of ISO-8601 text, an offset applied when present.
 *
 * @param {string} text
 * @returns {bigint | null}
 */
function iceTimestampNanos(text) {
  const m = /^(-?\d{4,})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(text.trim());
  if (!m) return null;
  const days = BigInt(iceDaysFromCivil(Number(m[1]), Number(m[2]), Number(m[3])));
  let seconds = days * 86400n + BigInt(m[4] || 0) * 3600n + BigInt(m[5] || 0) * 60n + BigInt(m[6] || 0);
  if (m[8] && m[8].toUpperCase() !== "Z") {
    const sign = m[8][0] === "-" ? -1n : 1n;
    const hm = m[8].slice(1).replace(":", "");
    seconds -= sign * (BigInt(hm.slice(0, 2)) * 3600n + BigInt(hm.slice(2, 4)) * 60n);
  }
  return seconds * 1000000000n + BigInt((m[7] || "").padEnd(9, "0"));
}

/**
 * A value from Iceberg's JSON single-value form (specification, appendix D: how defaults and partition values in
 * metadata are written).
 *
 * @param {IceType} type
 * @param {unknown} json
 * @returns {unknown}
 */
export function iceValueFromJson(type, json) {
  if (json === null || json === undefined) return null;
  if (type.kind !== "primitive") throw new IcebergError(`a default for a ${type.kind} is not supported`, "unsupported");
  switch (type.name) {
    case "binary":
    case "fixed": {
      const hex = String(json);
      if (!/^([0-9a-fA-F]{2})*$/.test(hex)) throw new IcebergError("a binary default is not hexadecimal");
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return out;
    }
    case "long":
      return BigInt(/** @type {any} */ (json));
    default: {
      const v = iceLiteral(type, json);
      if (!v || iceCompare(v.floor, v.ceil) !== 0) throw new IcebergError(`${JSON.stringify(String(json))} is not a ${type.name}`, "invalid");
      return v.floor;
    }
  }
}
