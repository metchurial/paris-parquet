import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pgNumericText } from "../../../../../src/page/infrastructure/postgres/index.js";

const NEG = 0x4000, NAN = 0xc000, PINF = 0xd000, NINF = 0xf000;

/** The binary numeric PostgreSQL sends: digit count, weight, sign, display scale, then base-10000 digits. */
function numeric(weight, sign, dscale, digits) {
  const out = new Uint8Array(8 + digits.length * 2);
  const view = new DataView(out.buffer);
  view.setInt16(0, digits.length);
  view.setInt16(2, weight);
  view.setUint16(4, sign);
  view.setInt16(6, dscale);
  for (const [i, d] of digits.entries()) view.setInt16(8 + i * 2, d);
  return out;
}

function text(bytes) {
  const out = new Uint8Array(200);
  return new TextDecoder().decode(out.subarray(0, pgNumericText(bytes, 0, out, 0)));
}

describe("postgres numeric text", () => {
  it("spells NaN and the infinities (PostgreSQL 14 and later) as numeric_out does", () => {
    assert.equal(text(numeric(0, NAN, 0, [])), "NaN");
    assert.equal(text(numeric(0, PINF, 0, [])), "Infinity");
    assert.equal(text(numeric(0, NINF, 0, [])), "-Infinity");
  });

  it("writes zero with and without a scale", () => {
    assert.equal(text(numeric(0, 0, 0, [])), "0");
    assert.equal(text(numeric(0, 0, 4, [])), "0.0000");
  });

  it("writes negative numbers and keeps the display scale's trailing zeros", () => {
    assert.equal(text(numeric(0, NEG, 1, [1, 5000])), "-1.5");
    assert.equal(text(numeric(0, 0, 2, [1, 1000])), "1.10");
    assert.equal(text(numeric(2, 0, 2, [1])), "100000000.00");
    assert.equal(text(numeric(-1, NEG, 5, [1, 2000])), "-0.00012");
  });

  it("drops leading zeros only in the first base-10000 digit", () => {
    assert.equal(text(numeric(2, 0, 9, [1, 2345, 6789, 1234, 5678, 9000])), "123456789.123456789");
    assert.equal(text(numeric(1, 0, 0, [9999])), "99990000");
    assert.equal(text(numeric(1, 0, 0, [1])), "10000");
    assert.equal(text(numeric(1, 0, 0, [1, 1])), "10001");
  });

  it("writes tiny fractions whose first digit lies several base-10000 places after the point", () => {
    assert.equal(text(numeric(-2, 0, 6, [100])), "0.000001");
    assert.equal(text(numeric(-5, 0, 20, [1])), "0.00000000000000000001");
  });

  it("cuts the last fractional group at the display scale", () => {
    assert.equal(text(numeric(0, 0, 3, [3, 1415])), "3.141");
    assert.equal(text(numeric(0, 0, 5, [3, 1415, 9000])), "3.14159");
  });
});
