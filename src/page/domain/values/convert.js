// Value conversions that depend on nothing but the value: a decimal's text from its unscaled integer, big-endian
// bytes as a signed integer, IEEE half precision. infrastructure/parquet/types.js builds its per-column conversions from these, and
// a column batch uses them where a kernel already did the decoding.

/** The Julian day of 1970-01-01, which INT96 timestamps count from. */
export const JULIAN_EPOCH = 2440588;

/**
 * Big-endian two's complement bytes as a signed BigInt (an empty array is 0).
 * @param {Uint8Array} bytes
 * @returns {bigint}
 */
export function beBigInt(bytes) {
  let v = 0n;
  for (let i = 0; i < bytes.length; i++) v = (v << 8n) | BigInt(bytes[i]);
  if (bytes.length && (bytes[0] & 0x80)) v -= 1n << BigInt(bytes.length * 8);
  return v;
}

/**
 * A decimal's text from its unscaled value: 12345n with scale 2 is "123.45".
 * @param {bigint} v
 * @param {number} scale
 * @returns {string}
 */
export function decimalString(v, scale) {
  const neg = v < 0n;
  let s = (neg ? -v : v).toString();
  if (scale > 0) {
    while (s.length <= scale) s = "0" + s;
    s = s.slice(0, s.length - scale) + "." + s.slice(s.length - scale);
  }
  return (neg ? "-" : "") + s;
}

/**
 * An IEEE half-precision float from its two little-endian bytes.
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function float16(b) {
  const h = b[0] | (b[1] << 8);
  const sign = h >> 15 ? -1 : 1, exp = (h >> 10) & 31, man = h & 1023;
  if (exp === 0) return sign * Math.pow(2, -14) * (man / 1024);
  if (exp === 31) return man ? NaN : sign * Infinity;
  return sign * Math.pow(2, exp - 15) * (1 + man / 1024);
}

/*
 * A PostgreSQL array has any number of dimensions (up to 6), each with a lower bound. Its value is a JS array of its
 * elements in storage order (the last subscript varying fastest). One of one dimension counted from 1 is just that; any
 * other carries its shape as `dims` (each dimension's length) and `lbs` (each lower bound), not enumerable, so an
 * operation that does not know shapes cannot pass one on as a plain list unnoticed (withShape keeps it). An empty array
 * has no dimensions.
 */
export const ARRAY_MAXDIM = 6;
/** The shape of an array value: { dims, lbs }. */
export function arrayShape(v) {
  if (v.dims) return { dims: v.dims, lbs: v.lbs };
  return v.length ? { dims: [v.length], lbs: [1] } : { dims: [], lbs: [] };
}
/** `items` as an array of that shape (a plain list when it is one dimension from 1, or empty). */
export function shapedArray(items, dims, lbs) {
  if (!items.length || (dims.length === 1 && lbs[0] === 1)) return items;
  Object.defineProperty(items, "dims", { value: dims });
  Object.defineProperty(items, "lbs", { value: lbs });
  return items;
}
/** Other elements in the same shape as `from` (a cast's, element by element). */
export const withShape = (from, items) => (from && from.dims ? shapedArray(items, from.dims, from.lbs) : items);
/** The array as nested lists, one level per dimension (its bounds left out): what a JSON view of it shows. */
export function arrayNested(v) {
  if (!v.dims) return v;
  let at = 0;
  const level = (d) => Array.from({ length: v.dims[d] }, () => (d === v.dims.length - 1 ? v[at++] : level(d + 1)));
  return level(0);
}
