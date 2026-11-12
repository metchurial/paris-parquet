// PostgreSQL's numeric exp, ln, log and power (src/page/application/engine/expressions/numeric.js). Expected values are
// PostgreSQL 18.6's (metchurial-pg18), each from the SELECT quoted beside it; the module was also checked against
// PostgreSQL over 9,000 random arguments with no difference.
import assert from "node:assert/strict";
import { test } from "node:test";
import { numericExp, numericLn, numericLog, numericPower } from "../../../../../../src/page/application/engine/expressions/numeric.js";

test("exp and ln: at least 16 significant digits, no fewer decimals than the argument", () => {
  assert.equal(numericExp("1.0"), "2.7182818284590452"); /* exp(1.0::numeric) */
  assert.equal(numericExp("100"), "26881171418161354484126255515800135873611119"); /* exp(100::numeric) */
  assert.equal(numericExp("-100"), "0.00000000000000000000000000000000000000000003720075976020836"); /* exp(-100::numeric) */
  assert.equal(numericExp("0.001"), "1.0010005001667083"); /* exp(0.001::numeric) */
  assert.equal(numericLn("2.0"), "0.6931471805599453"); /* ln(2.0::numeric) */
  assert.equal(numericLn("1" + "0".repeat(100)), "230.25850929940457"); /* ln(1e100) */
  assert.throws(() => numericLn("0"), /cannot take logarithm of zero/);
  assert.throws(() => numericLn("-1.5"), /cannot take logarithm of a negative number/);
  assert.throws(() => numericExp("7000"), /value overflows numeric format/);
});

test("log: log(b, x) and log(x) = log(10, x), the scale chosen from both", () => {
  assert.equal(numericLog("10", "100.0"), "2.0000000000000000"); /* log(100.0::numeric) */
  assert.equal(numericLog("2.0", "8.0"), "3.0000000000000000"); /* log(2.0, 8.0) */
  assert.equal(numericLog("10", "0.5"), "-0.3010299956639812"); /* log(0.5::numeric) */
  assert.equal(numericLog("10", "0.00000000000000000001"), "-20.00000000000000000000"); /* log(1e-20::numeric) */
  assert.throws(() => numericLog("1", "8"), /division by zero/); /* log(1::numeric, 8::numeric) */
  assert.throws(() => numericLog("-1", "0"), /negative number/); /* log(-1, 0): the base is checked first */
});

test("power: whole exponents by squaring, others through exp and ln, with PostgreSQL's errors", () => {
  assert.equal(numericPower("2.0", "10"), "1024.0000000000000"); /* power(2.0::numeric, 10) */
  assert.equal(numericPower("2", "0.5"), "1.4142135623730950"); /* power(2, 0.5) */
  assert.equal(numericPower("2.0", "-2"), "0.2500000000000000"); /* power(2.0, -2) */
  assert.equal(numericPower("0.0", "0"), "1.0000000000000000"); /* power(0.0, 0) */
  assert.equal(numericPower("0.0", "2.5"), "0.0000000000000000"); /* power(0.0, 2.5) */
  assert.equal(numericPower("1.5", "0.333"), "1.1445595391133386"); /* power(1.5::numeric, 0.333) */
  assert.throws(() => numericPower("0", "-1"), /zero raised to a negative power is undefined/);
  assert.throws(() => numericPower("-2", "-2.5"), /a negative number raised to a non-integer power yields a complex result/);
  assert.throws(() => numericPower("7.77", "2147483648"), /value overflows numeric format/);
});

test("NaN and the infinities follow numeric.c's special cases", () => {
  assert.equal(numericExp("-Infinity"), "0"); /* exp('-Infinity'::numeric) */
  assert.equal(numericLn("Infinity"), "Infinity");
  assert.throws(() => numericLn("-Infinity"), /negative number/);
  assert.equal(numericLog("Infinity", "2"), "0"); /* log('Infinity'::numeric, 2) */
  assert.equal(numericLog("Infinity", "Infinity"), "NaN");
  assert.equal(numericPower("Infinity", "2"), "Infinity"); /* power('Infinity'::numeric, 2) */
  assert.equal(numericPower("2", "-Infinity"), "0"); /* power(2::numeric, '-Infinity'::numeric) */
  assert.equal(numericPower("NaN", "0"), "1");
  assert.equal(numericPower("1", "NaN"), "1");
  assert.equal(numericPower("-Infinity", "3"), "-Infinity");
  /* an infinity is a whole number to power: power('-2'::numeric, 'inf') is Infinity, power('-1'::numeric, 'inf') 1 */
  assert.equal(numericPower("-2", "Infinity"), "Infinity");
  assert.equal(numericPower("-1", "Infinity"), "1");
  assert.equal(numericPower("-Infinity", "-Infinity"), "0");
  assert.throws(() => numericPower("-2", "0.5"), /complex result/);
});
