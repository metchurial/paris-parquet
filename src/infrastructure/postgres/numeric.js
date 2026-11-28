/**
 * PostgreSQL's binary numeric as its exact decimal text, written as ASCII bytes. The binary form is base-10000 digits
 * with a weight (the power of 10000 of the first digit), a sign and a display scale; this follows the server's own
 * get_str_from_var, so the bytes equal what `numeric_out` prints, with no detour through a JS number.
 */

const PG_NUMERIC_NEG = 0x4000;
const PG_NUMERIC_NAN = 0xc000;
const PG_NUMERIC_PINF = 0xd000;
const PG_NUMERIC_NINF = 0xf000;
const PG_NUMERIC_WORDS = { nan: [78, 97, 78], pinf: [73, 110, 102, 105, 110, 105, 116, 121] };

/** The most bytes the text of the binary numeric at `bytes[at..]` can take, to size the output before writing. */
export function pgNumericTextBound(bytes, at) {
  const weight = ((bytes[at + 2] << 24) | (bytes[at + 3] << 16)) >> 16;
  const dscale = ((bytes[at + 6] << 8) | bytes[at + 7]) & 0x3fff;
  /* a sign, the integer digits, a point and the scale; "-Infinity" fits in the slack */
  return 10 + Math.max(weight + 1, 1) * 4 + dscale;
}

/**
 * Writes the decimal text of the binary numeric at `bytes[at..]` into `out` from `pos`, which must have room for
 * `pgNumericTextBound` bytes, and returns the position after the last byte written.
 *
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {Uint8Array} out
 * @param {number} pos
 * @returns {number}
 */
export function pgNumericText(bytes, at, out, pos) {
  const ndigits = (bytes[at] << 8) | bytes[at + 1];
  const weight = ((bytes[at + 2] << 24) | (bytes[at + 3] << 16)) >> 16;
  const sign = (bytes[at + 4] << 8) | bytes[at + 5];
  const dscale = ((bytes[at + 6] << 8) | bytes[at + 7]) & 0x3fff;
  if (sign === PG_NUMERIC_NAN || sign === PG_NUMERIC_PINF || sign === PG_NUMERIC_NINF) {
    if (sign === PG_NUMERIC_NINF) out[pos++] = 45;
    for (const c of sign === PG_NUMERIC_NAN ? PG_NUMERIC_WORDS.nan : PG_NUMERIC_WORDS.pinf) out[pos++] = c;
    return pos;
  }
  const digit = (d) => (d >= 0 && d < ndigits ? (bytes[at + 8 + d * 2] << 8) | bytes[at + 9 + d * 2] : 0);
  if (sign === PG_NUMERIC_NEG) out[pos++] = 45;
  let d;
  if (weight < 0) {
    d = weight + 1;
    out[pos++] = 48;
  } else {
    for (d = 0; d <= weight; d++) {
      const dig = digit(d);
      /* the first base-10000 digit drops its leading decimal zeros; every later one is printed with all four */
      const d1 = (dig / 1000) | 0, d2 = ((dig / 100) | 0) % 10, d3 = ((dig / 10) | 0) % 10;
      let put = d > 0 || d1 > 0;
      if (put) out[pos++] = 48 + d1;
      put = put || d2 > 0;
      if (put) out[pos++] = 48 + d2;
      put = put || d3 > 0;
      if (put) out[pos++] = 48 + d3;
      out[pos++] = 48 + (dig % 10);
    }
  }
  if (dscale > 0) {
    out[pos++] = 46;
    const end = pos + dscale;
    for (let i = 0; i < dscale; d++, i += 4) {
      const dig = digit(d);
      /* the last group may run past the scale; the server writes it whole and then cuts at the scale, as this does */
      out[pos] = 48 + ((dig / 1000) | 0);
      out[pos + 1] = 48 + (((dig / 100) | 0) % 10);
      out[pos + 2] = 48 + (((dig / 10) | 0) % 10);
      out[pos + 3] = 48 + (dig % 10);
      pos += 4;
    }
    pos = end;
  }
  return pos;
}
