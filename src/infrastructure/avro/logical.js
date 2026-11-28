// The two logical types whose value differs from the underlying one: a decimal is its unscaled integer (a bigint;
// the scale is the schema's), a uuid on fixed(16) is its canonical text. The others (date, time-*, timestamp-*,
// duration) keep the underlying int, long or fixed value, since their unit is in the schema and converting them would
// lose precision (micros and nanos do not fit a Date).
import { AvroError } from "./binary.js";

const AVRO_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * A big-endian two's-complement integer.
 * @param {Uint8Array} bytes
 * @returns {bigint}
 */
export function avroDecimalFromBytes(bytes) {
  if (bytes.length === 0) return 0n;
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  if (bytes[0] & 0x80) v -= 1n << BigInt(bytes.length * 8);
  return v;
}

/**
 * The shortest big-endian two's-complement bytes of an integer, or exactly `size` bytes, sign-extended.
 * @param {bigint | number} value
 * @param {number} [size]
 * @returns {Uint8Array}
 */
export function avroDecimalToBytes(value, size) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new AvroError(`avro: decimal unscaled value ${value} is not a safe integer; pass a bigint`);
    value = BigInt(value);
  }
  if (typeof value !== "bigint") throw new AvroError(`avro: decimal value ${String(value)} is not an unscaled integer`);
  let n = 1;
  while (value < -(1n << BigInt(8 * n - 1)) || value >= 1n << BigInt(8 * n - 1)) n++;
  const len = size ?? n;
  if (n > len) throw new AvroError(`avro: decimal unscaled value ${value} does not fit in ${len} bytes`);
  const out = new Uint8Array(len);
  let v = value < 0n ? (1n << BigInt(8 * len)) + value : value;
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/**
 * @param {Uint8Array} bytes sixteen bytes
 * @returns {string}
 */
export function avroUuidFromBytes(bytes) {
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * @param {string} text
 * @returns {Uint8Array}
 */
export function avroUuidToBytes(text) {
  if (!AVRO_UUID_RE.test(text)) throw new AvroError(`avro: "${text}" is not a UUID`);
  const hex = text.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** @param {unknown} v */
export function avroIsUuidText(v) {
  return typeof v === "string" && AVRO_UUID_RE.test(v);
}
