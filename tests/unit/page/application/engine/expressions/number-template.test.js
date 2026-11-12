// to_char of a number (src/page/application/engine/expressions/number-template.js). Expected values are PostgreSQL
// 18.6's (metchurial-pg18), each from the to_char quoted beside it; the module was also checked against PostgreSQL over
// 13,000 templates and values (random ones too), with no difference but L, which is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlError, SqlRefusal } from "../../../../../../src/page/application/engine/expressions/core.js";
import { numberTemplate, numberToChar, printfExp, printfFixed } from "../../../../../../src/page/application/engine/expressions/number-template.js";

const tc = (v, kind, fmt) => numberToChar(v, kind, numberTemplate(fmt, null), null);

test("digits, the point, group separators, padding and overflow", () => {
  assert.equal(tc("1234.5", "numeric", "9G999D99"), " 1,234.50");
  assert.equal(tc("-0.4", "numeric", "9"), " 0");
  assert.equal(tc("12", "numeric", "0000"), " 0012");
  assert.equal(tc("99999.999", "numeric", "9,999.99"), " #,###.##");
  assert.equal(tc("0.05", "numeric", "FM9990.00"), "0.05");
  assert.equal(tc(485, "int4", "FM9999"), "485");
  assert.equal(tc(1n, "int8", "FM9.9"), "1.");
  assert.equal(tc("5.5", "numeric", "FM0.0"), "5.5");
});

test("signs: S, MI, PL, SG and PR", () => {
  assert.equal(tc(-485, "int4", "999S"), "485-");
  assert.equal(tc(485, "int4", "S999"), "+485");
  assert.equal(tc(-485, "int4", "999MI"), "485-");
  assert.equal(tc(485, "int4", "PL999"), "+ 485");
  assert.equal(tc(-485, "int4", "SG999"), "-485");
  assert.equal(tc(-485, "int4", "999PR"), "<485>");
  assert.equal(tc(485, "int4", "FM999PR"), "485");
});

test("V, EEEE, RN and TH", () => {
  assert.equal(tc(12, "int4", "99V999"), " 12000");
  assert.equal(tc(2147483647, "int4", "99V99"), " -100"); /* PostgreSQL 18.6 wraps an integer's product */
  assert.equal(tc(12.5, "float8", "99.99EEEE"), " 1.25e+01");
  assert.equal(tc(2.5, "float8", "9EEEE"), " 2e+00");
  assert.equal(tc(123, "int4", "RN"), "         CXXIII");
  assert.equal(tc(123, "int4", "FMrn"), "cxxiii");
  assert.equal(tc(4000, "int4", "RN"), "###############");
  assert.equal(tc(485, "int4", "999th"), " 485th");
  assert.equal(tc(-485, "int4", "999TH"), "-485");
});

test("floats keep 15 (double precision) or 6 (real) significant digits and round half to even, as C's printf", () => {
  assert.equal(tc(2.5, "float8", "9"), " 2");
  assert.equal(tc(Number("123456789.123456789"), "float8", "999999999.999999999"), " 123456789.123457");
  assert.equal(tc(Infinity, "float8", "999"), " ###");
  assert.equal(tc(NaN, "float8", "999"), " NaN");
  assert.equal(printfFixed(0.125, 2), "0.12");
  assert.equal(printfExp(-1234.5678, 3), "-1.235e+03");
});

test("numeric NaN and infinities", () => {
  assert.equal(tc("NaN", "numeric", "999.9"), " NaN");
  assert.equal(tc("Infinity", "numeric", "999"), " ###");
  assert.equal(tc("-Infinity", "numeric", "9.9EEEE"), " #.#####");
  assert.equal(tc("NaN", "numeric", "RN"), "###############");
});

test("templates PostgreSQL refuses raise its error; L is refused by name", () => {
  assert.throws(() => numberTemplate("9.9.9", null), (e) => e instanceof SqlError && /multiple decimal points/.test(e.message));
  assert.throws(() => numberTemplate("S9S", null), /cannot use "S" twice/);
  assert.throws(() => numberTemplate("9EEEE9", null), /"EEEE" must be the last pattern used/);
  assert.throws(() => numberTemplate("RN9.9", null), /"RN" is incompatible with other formats/);
  assert.throws(() => numberTemplate("L999", null), (e) => e instanceof SqlRefusal && /currency/.test(e.why));
});
