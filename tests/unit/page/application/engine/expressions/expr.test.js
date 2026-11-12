// Expressions as PostgreSQL types and computes them (src/page/application/engine/expressions/expr.js): operators, unknown literals, casts, comparison,
// the common type of CASE and COALESCE, overflow, intervals, LIKE, and constant folding. Expected values are PostgreSQL
// 18.6's (metchurial-pg18, database paris_probe5: builtin C.UTF-8, TimeZone UTC, DateStyle ISO, extra_float_digits 1),
// read from a view over the same table: `CREATE TEMP VIEW v AS SELECT <expr> AS x FROM t` for the type (format_type, where
// typeText's "timestamp" is PostgreSQL's "timestamp without time zone") and `x::text` per row for the values (a char(n)
// value as its output function writes it, blanks kept).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decimalType, interval, newCol, relationOf, T_BIGINT, T_BINARY, T_BOOL, T_DATE, T_DOUBLE, T_INT, T_INTERVAL, T_NULL, T_NUMERIC,
  T_STRING, T_TIMESTAMP, typeText, valueText,
} from "../../../../../../src/page/application/engine/expressions/core.js";
import { bindExpr, castFn, commonType, comparator, likeMatcher, newScope, T_UNKNOWN } from "../../../../../../src/page/application/engine/expressions/expr.js";
import { runScript } from "../../../../../../src/page/application/engine/scripts/script.js";
import { PROFILE_POSTGRES } from "../../../../../../src/page/domain/sql/profile.js";
import { loadMetchurial } from "../../../../../conformance/lib.mjs";

const lib = loadMetchurial();
const P = PROFILE_POSTGRES;
const UTC = (y, m, d, h = 0, mi = 0, s = 0, micros = 0) => (Date.UTC(y, m - 1, d, h, mi, s) * 1000 + micros) / 1000;
const T_REAL = { t: "float" }, T_TZ = { t: "timestamp", utc: true }, CHAR3 = { t: "string", n: 3, fixed: true }, VARCHAR5 = { t: "string", n: 5 };
/*
 * PostgreSQL's side:
 *   CREATE TEMP TABLE t (a int, b int, s text, d numeric(10,2), f float8, dt date, ts timestamp, tz timestamptz, iv interval,
 *     c char(3), v varchar(5), bg bigint, byt bytea, bo boolean);
 *   INSERT INTO t VALUES (7, 2, 'hello', 1.50, 2.5, '2024-01-31', '2024-03-05 14:07:09.123456', '2024-03-05 14:07:09.123456+00',
 *       '1 day 02:00:00', 'ab', 'ab ', 9007199254740993, '\x4142', true),
 *     (NULL, 2, 'World', 2.25, -2.5, '2024-02-29', '2024-03-05 00:07:09', '2024-03-05 00:07:09+00', '-3 mons', 'x', 'x', -1, '\x', false),
 *     (3, 0, NULL, -0.10, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
 */
const rel = relationOf([
  newCol("a", T_INT, [7, null, 3]),
  newCol("b", T_INT, [2, 2, 0]),
  newCol("s", T_STRING, ["hello", "World", null]),
  newCol("d", decimalType(10, 2), ["1.50", "2.25", "-0.10"]),
  newCol("f", T_DOUBLE, [2.5, -2.5, null]),
  newCol("dt", T_DATE, [UTC(2024, 1, 31), UTC(2024, 2, 29), null]),
  newCol("ts", T_TIMESTAMP, [UTC(2024, 3, 5, 14, 7, 9, 123456), UTC(2024, 3, 5, 0, 7, 9), null]),
  newCol("tz", T_TZ, [UTC(2024, 3, 5, 14, 7, 9, 123456), UTC(2024, 3, 5, 0, 7, 9), null]),
  newCol("iv", T_INTERVAL, [interval(0, 1, 7200000), interval(-3, 0, 0), null]),
  newCol("c", CHAR3, ["ab ", "x  ", null]),
  newCol("v", VARCHAR5, ["ab ", "x", null]),
  newCol("bg", T_BIGINT, [9007199254740993n, -1, null]),
  newCol("byt", T_BINARY, [new Uint8Array([0x41, 0x42]), new Uint8Array([]), null]),
  newCol("bo", T_BOOL, [true, false, null]),
]);
const NOW = { timestamp: UTC(2026, 1, 2, 3, 4, 5), date: UTC(2026, 1, 2), time: 3 * 3600000 + 4 * 60000 + 5000 };

function bind(expr, relation = rel, env = { now: NOW, timeZone: "UTC", seed: 7, mode: "scalar" }) {
  const item = lib.buildModel("SELECT " + expr + " FROM t", { dialect: "postgres" }).model.body.items[0];
  assert.ok(item && item.expr && item.expr.kind !== "unrepresentable", "the front-end models " + expr);
  return bindExpr(item.expr, newScope(relation, P), env);
}
/** A row's answer as PostgreSQL writes it: the value's text, null, "!message" for an error, "refused" for a refusal. */
function rowText(b, r) {
  try {
    const v = b.fn(r);
    return v === null || v === undefined ? null : valueText(v, b.type);
  } catch (e) {
    if (e.name === "SqlRefusal") return "refused";
    if (e.name !== "SqlError") throw e;
    return "!" + e.message;
  }
}
/**
 * One case: [expr, type, value or [value per row]], or [expr, "!message"] where PostgreSQL raises for the statement
 * whatever the rows (we must raise at binding or on every row), or [expr, "refused"] for a form this engine does not run.
 */
function check([expr, type, want]) {
  if (type.startsWith("!") || type === "refused") {
    let b;
    try { b = bind(expr); } catch (e) {
      if (type === "refused") return assert.equal(e.name, "SqlRefusal", expr + ": " + e.message);
      assert.equal(e.name, "SqlError", expr + ": " + e.message);
      return assert.equal(e.message, type.slice(1), expr);
    }
    for (let r = 0; r < rel.n; r++) assert.equal(rowText(b, r), type, expr + ", row " + (r + 1));
    return;
  }
  const b = bind(expr);
  assert.equal(typeText(b.type), type, "the type of " + expr);
  assert.deepEqual(Array.from({ length: rel.n }, (_, r) => rowText(b, r)), Array.isArray(want) ? want : [want, want, want], expr);
}
const checkAll = (cases) => { for (const c of cases) check(c); };

test("arithmetic: integer division truncates, numeric is exact at its own scale, a float makes double precision", () => {
  checkAll([
    ["a / b", "integer", ["3", null, "!division by zero"]],
    ["a % b", "integer", ["1", null, "!division by zero"]],
    ["7 / 2", "integer", "3"],
    ["-7 / 2", "integer", "-3"],
    ["-7 % 3", "integer", "-1"],
    ["a + d", "numeric", ["8.50", null, "2.90"]],
    ["d * d", "numeric", ["2.2500", "5.0625", "0.0100"]],
    ["d / 3", "numeric", ["0.50000000000000000000", "0.75000000000000000000", "-0.03333333333333333333"]],
    ["1 / 3.0", "numeric", "0.33333333333333333333"],
    ["10 / 4.0", "numeric", "2.5000000000000000"],
    ["7.0 / 2", "numeric", "3.5000000000000000"],
    ["7.5 % 2", "numeric", "1.5"],
    ["-7.5 % 2", "numeric", "-1.5"],
    ["10 % 3.5", "numeric", "3.0"],
    ["1.10 + 2.205", "numeric", "3.305"],
    ["2.5 * 2", "numeric", "5.0"],
    ["0.1 + 0.2", "numeric", "0.3"],
    ["a::numeric / 3", "numeric", ["2.3333333333333333", null, "1.00000000000000000000"]],
    ["1::numeric / 0.000000001", "numeric", "1000000000.000000000"],
    ["1e-30 * 1e-30", "numeric", "0.000000000000000000000000000000000000000000000000000000000001"],
    ["99999999999999999999 * 99999999999999999999", "numeric", "9999999999999999999800000000000000000001"],
    ["a + 1.5", "numeric", ["8.5", null, "4.5"]],
    ["a + f", "double precision", ["9.5", null, null]],
    ["d + f", "double precision", ["4", "-0.25", null]],
    ["bg + 0.5", "numeric", ["9007199254740993.5", "-0.5", null]],
    ["bg * 2", "bigint", ["18014398509481986", "-2", null]],
    ["-a", "integer", ["-7", null, "-3"]],
    ["-f", "double precision", ["-2.5", "2.5", null]],
    ["1::smallint + 1", "integer", "2"],
    ["1::real + 1::real", "real", "2"],
    ["0.1::real + 0.2::real", "real", "0.3"],
    ["1::real + 1", "double precision", "2"],
  ]);
});

test("unary minus on a numeric(p,s) is a plain numeric", () => {
  check(["-d", "numeric", ["-1.50", "-2.25", "0.10"]]);
});

test("overflow, division by zero and float range are errors, as PostgreSQL raises them", () => {
  checkAll([
    ["2147483647 + 1", "!integer out of range"],
    ["-2147483647 - 2", "!integer out of range"],
    ["2147483647 * 2", "!integer out of range"],
    ["(-2147483647 - 1) / -1", "!integer out of range"],
    ["(-2147483647 - 1) % -1", "integer", "0"],
    ["9223372036854775807 + 1", "!bigint out of range"],
    ["(-9223372036854775807 - 1) / -1", "!bigint out of range"],
    ["32767::smallint + 1::smallint", "!smallint out of range"],
    ["d / 0", "!division by zero"],
    ["d % 0", "!division by zero"],
    ["a / 0.0", "numeric", ["!division by zero", null, "!division by zero"]],
    ["f / 0", "double precision", ["!division by zero", "!division by zero", null]],
    ["f * 1e308::float8", "double precision", ["!value out of range: overflow", "!value out of range: overflow", null]],
    ["1e-308::float8 * 1e-308::float8", "!value out of range: underflow"],
    ["f % 2", "!operator does not exist: double precision % integer"],
    ["'Infinity'::float8 + 1", "double precision", "Infinity"],
    ["'Infinity'::float8 * 0", "double precision", "NaN"],
  ]);
});

test("literals: a whole number is integer, then bigint, then numeric; a point or exponent makes a numeric; strings are text", () => {
  checkAll([
    ["2147483647", "integer", "2147483647"],
    ["2147483648", "bigint", "2147483648"],
    ["9223372036854775807", "bigint", "9223372036854775807"],
    ["9223372036854775808", "numeric", "9223372036854775808"],
    ["1.5e3", "numeric", "1500"],
    ["1e-3", "numeric", "0.001"],
    ["-0.0", "numeric", "0.0"],
    ["1.50", "numeric", "1.50"],
    ["'abc'", "text", "abc"],
    ["'it''s'", "text", "it's"],
    /* a standard string keeps its backslash; E'' reads escapes; U&'' and dollar quoting */
    ["'a\\tb'", "text", "a\\tb"],
    ["E'a\\tb'", "text", "a\tb"],
    ["E'\\x41\\101B'", "text", "AAB"],
    ["U&'\\0041'", "text", "A"],
    ["$$x'y$$", "text", "x'y"],
  ]);
});

test("a minus written before a whole number is part of the literal: -2147483648 is an integer", () => {
  checkAll([
    ["-2147483648", "integer", "-2147483648"],
    ["-9223372036854775808", "bigint", "-9223372036854775808"],
    ["2 - -2147483648", "!integer out of range"],
  ]);
});

test("a CASE of NULLs alone is text (a bare NULL becomes a text column: see sql-exec)", () => {
  checkAll([["CASE WHEN true THEN NULL ELSE NULL END", "text", null]]);
});

test("an unknown literal is read as the other side's type: '2' + 1 is 3, '1.5' + 1 and 2 > '1.0' are errors", () => {
  checkAll([
    ["'2' + 1", "integer", "3"],
    ["'1.5' + 1", "!invalid input syntax for type integer: \"1.5\""],
    ["'1.5' + d", "numeric", ["3.00", "3.75", "1.40"]],
    ["'2' * f", "double precision", ["5", "-5", null]],
    ["'x' + 1", "!invalid input syntax for type integer: \"x\""],
    ["'a' + 'b'", "!operator is not unique: unknown + unknown"],
    ["s + 1", "!operator does not exist: text + integer"],
    ["a = '7'", "boolean", ["true", null, "false"]],
    ["'7' = a", "boolean", ["true", null, "false"]],
    ["d = '1.5'", "boolean", ["true", "false", "false"]],
    ["dt = '2024-01-31'", "boolean", ["true", "false", null]],
    ["ts > '2024-03-05'", "boolean", ["true", "true", null]],
    ["bo = 't'", "boolean", ["true", "false", null]],
    ["iv + '1 day'", "interval", ["2 days 02:00:00", "-3 mons +1 day", null]],
    ["dt + '1 day'", "!operator is not unique: date + unknown"],
    ["ts + '1 hour'", "timestamp", ["2024-03-05 15:07:09.123456", "2024-03-05 01:07:09", null]],
    ["dt - '2024-01-01'", "integer", ["30", "59", null]],
    ["'2024-01-01' - dt", "integer", ["-30", "-59", null]],
    ["'1' IN (1, 2)", "boolean", "true"],
    ["a IN ('1', '7')", "boolean", ["true", null, "false"]],
    ["2 > '1.0'", "!invalid input syntax for type integer: \"1.0\""],
  ]);
});

test("an unknown literal that is not the other side's type is an error over every row, NULL ones too", () => {
  checkAll([
    ["'x' = a", "!invalid input syntax for type integer: \"x\""],
    ["a + '1.5'", "!invalid input syntax for type integer: \"1.5\""],
    ["CASE WHEN a > 5 THEN 1 ELSE 'x' END", "!invalid input syntax for type integer: \"x\""],
  ]);
});

test("NULL + NULL has no operator to resolve to", () => {
  check(["NULL + NULL", "!operator is not unique: unknown + unknown"]);
});

test("comparison: three-valued, exact across numeric types, char(n) without its blanks, text by code point", () => {
  checkAll([
    ["a > 4", "boolean", ["true", null, "false"]],
    ["a = 7.0", "boolean", ["true", null, "false"]],
    ["a = 7.5", "boolean", ["false", null, "false"]],
    ["f = 2.5", "boolean", ["true", "false", null]],
    ["a < f", "boolean", ["false", null, null]],
    ["d = 1.5", "boolean", ["true", "false", "false"]],
    ["d = 1.50", "boolean", ["true", "false", "false"]],
    ["bg = 9007199254740993", "boolean", ["true", "false", null]],
    ["s <> NULL", "boolean", null],
    ["NULL = NULL", "boolean", null],
    ["'abc' < 'abd'", "boolean", "true"],
    ["s < 'a'", "boolean", ["false", "true", null]],
    ["'B' < 'a'", "boolean", "true"],
    ["'é' > 'z'", "boolean", "true"],
    ["'a' < 'ab'", "boolean", "true"],
    ["c = 'ab'", "boolean", ["true", "false", null]],
    ["c = 'ab  '", "boolean", ["true", "false", null]],
    ["c < 'ab!'", "boolean", ["true", "false", null]],
    ["c > 'ab'", "boolean", ["false", "true", null]],
    /* char(n) against text compares as text, the char(n) without its blanks; varchar keeps them */
    ["c = s", "boolean", ["false", "false", null]],
    ["v = 'ab'", "boolean", ["false", "false", null]],
    ["c = 'ab'::varchar", "boolean", ["true", "false", null]],
    /* char(n) against varchar(n) compares as char(n): 'ab ' = 'ab ' */
    ["c = v", "boolean", ["true", "true", null]],
    ["dt = ts", "boolean", ["false", "false", null]],
    ["dt < tz", "boolean", ["true", "true", null]],
    ["ts < tz", "boolean", ["false", "false", null]],
    ["bo > false", "boolean", ["true", "false", null]],
    ["iv > interval '1 day'", "boolean", ["true", "false", null]],
    ["interval '1 day' > interval '23 hours'", "boolean", "true"],
    ["interval '30 days' = interval '1 month'", "boolean", "true"],
  ]);
  /* SELECT chr(128512) > chr(57344): t (code point order; UTF-16 order says otherwise) */
  check(["'\u{1F600}' > ''", "boolean", "true"]);
  check(["'\u{1F600}' > '￿'", "boolean", "true"]);
});


test("comparing text with a number is an error", () => {
  assert.throws(() => bind("a > s"), (e) => e.name === "SqlError" && /^operator does not exist: integer . text$/.test(e.message));
  assert.throws(() => bind("s IN (1, 2)"), (e) => e.name === "SqlError");
});

test("the error names the operator written", () => {
  checkAll([["a > s", "!operator does not exist: integer > text"], ["s IN (1, 2)", "!operator does not exist: text = integer"]]);
});

test("CASE, COALESCE, NULLIF, IN, BETWEEN and IS: their types and their NULLs", () => {
  checkAll([
    ["CASE WHEN a > 5 THEN 'big' ELSE 'small' END", "text", ["big", "small", "small"]],
    ["CASE WHEN a > 5 THEN 1 ELSE 2.5 END", "numeric", ["1", "2.5", "2.5"]],
    ["CASE WHEN a > 5 THEN 1 END", "integer", ["1", null, null]],
    ["CASE a WHEN 7 THEN 'seven' WHEN 3 THEN 'three' END", "text", ["seven", null, "three"]],
    ["CASE WHEN a > 5 THEN dt ELSE ts END", "timestamp", ["2024-01-31 00:00:00", "2024-03-05 00:07:09", null]],
    ["CASE WHEN true THEN dt ELSE tz END", "timestamp with time zone", ["2024-01-31 00:00:00+00", "2024-02-29 00:00:00+00", null]],
    ["CASE WHEN true THEN 1 ELSE 1::bigint END", "bigint", "1"],
    ["CASE WHEN true THEN 1::smallint ELSE 1 END", "integer", "1"],
    ["CASE WHEN true THEN d ELSE d END", "numeric(10,2)", ["1.50", "2.25", "-0.10"]],
    ["CASE WHEN true THEN d ELSE 1.5 END", "numeric", ["1.50", "2.25", "-0.10"]],
    ["CASE WHEN true THEN 1.5::numeric(3,1) ELSE 2.5::numeric(4,2) END", "numeric", "1.5"],
    ["CASE WHEN true THEN f ELSE d END", "double precision", ["2.5", "-2.5", null]],
    ["CASE WHEN true THEN c ELSE s END", "text", ["ab", "x", null]],
    ["CASE WHEN true THEN v ELSE v END", "character varying(5)", ["ab ", "x", null]],
    ["CASE WHEN true THEN bo ELSE 'yes' END", "boolean", ["true", "false", null]],
    ["CASE WHEN true THEN NULL ELSE 'a' END", "text", null],
    ["CASE WHEN true THEN iv ELSE '1 day' END", "interval", ["1 day 02:00:00", "-3 mons", null]],
    ["coalesce(a, 0)", "integer", ["7", "0", "3"]],
    ["coalesce(s, 'x')", "text", ["hello", "World", "x"]],
    ["coalesce(a, d)", "numeric", ["7", "2.25", "3"]],
    ["nullif(b, 0)", "integer", ["2", "2", null]],
    ["a IN (3, 7)", "boolean", ["true", null, "true"]],
    ["a IN (3, NULL)", "boolean", [null, null, "true"]],
    ["a NOT IN (3, NULL)", "boolean", [null, null, "false"]],
    ["a IN (1, 2.5)", "boolean", ["false", null, "false"]],
    ["s IN ('hello', 'x')", "boolean", ["true", "false", null]],
    ["a BETWEEN 1 AND 5", "boolean", ["false", null, "true"]],
    ["a NOT BETWEEN 1 AND 5", "boolean", ["true", null, "false"]],
    ["a BETWEEN SYMMETRIC 5 AND 1", "boolean", ["false", null, "true"]],
    ["a IS NULL", "boolean", ["false", "true", "false"]],
    ["a IS NOT NULL", "boolean", ["true", "false", "true"]],
    ["a IS DISTINCT FROM 7", "boolean", ["false", "true", "true"]],
    ["a IS NOT DISTINCT FROM NULL", "boolean", ["false", "true", "false"]],
    ["bo IS TRUE", "boolean", ["true", "false", "false"]],
    ["bo IS NOT FALSE", "boolean", ["true", "false", "true"]],
    ["bo IS UNKNOWN", "boolean", ["false", "false", "true"]],
  ]);
  assert.throws(() => bind("CASE WHEN true THEN s ELSE a END"), (e) => e.name === "SqlError" && /^CASE types .* cannot be matched$/.test(e.message));
});

test("a real with an integer or a numeric stays a real in CASE and COALESCE", () => {
  checkAll([["CASE WHEN true THEN 1::real ELSE 1 END", "real", "1"], ["coalesce(1::real, 2)", "real", "1"]]);
  assert.deepEqual(commonType(T_REAL, T_INT, P), T_REAL);
  assert.deepEqual(commonType(T_REAL, T_NUMERIC, P), T_REAL);
});

test("commonType: an unknown takes the other's type, numbers widen, a date meets a timestamp, text never meets a number", () => {
  /* each as CASE WHEN true THEN <x> ELSE <y> END in PostgreSQL */
  assert.deepEqual(commonType(T_INT, T_NUMERIC, P), T_NUMERIC);
  assert.deepEqual(commonType(T_INT, T_BIGINT, P), T_BIGINT);
  assert.deepEqual(commonType({ t: "smallint" }, T_INT, P), T_INT);
  assert.deepEqual(commonType(decimalType(10, 2), decimalType(10, 2), P), decimalType(10, 2));
  assert.deepEqual(commonType(decimalType(3, 1), decimalType(4, 2), P), T_NUMERIC);
  assert.deepEqual(commonType(T_DOUBLE, decimalType(10, 2), P), T_DOUBLE);
  assert.deepEqual(commonType(T_REAL, T_DOUBLE, P), T_DOUBLE);
  assert.deepEqual(commonType(T_REAL, T_REAL, P), T_REAL);
  assert.deepEqual(commonType(T_DATE, T_TIMESTAMP, P), T_TIMESTAMP);
  assert.deepEqual(commonType(T_DATE, T_TZ, P), T_TZ);
  assert.deepEqual(commonType(T_TIMESTAMP, T_TZ, P), T_TZ);
  assert.deepEqual(commonType(T_UNKNOWN, T_INT, P), T_INT);
  assert.deepEqual(commonType(T_BOOL, T_UNKNOWN, P), T_BOOL);
  assert.deepEqual(commonType(T_UNKNOWN, T_UNKNOWN, P), T_STRING);
  assert.deepEqual(commonType(T_NULL, T_UNKNOWN, P), T_STRING);
  assert.deepEqual(commonType(T_NULL, T_INT, P), T_INT);
  assert.deepEqual(commonType(CHAR3, T_STRING, P), T_STRING);
  assert.deepEqual(commonType(VARCHAR5, VARCHAR5, P), VARCHAR5);
  assert.deepEqual(commonType(VARCHAR5, T_STRING, P), T_STRING);
  assert.equal(commonType(T_STRING, T_INT, P), null);
  assert.equal(commonType(T_BOOL, T_INT, P), null);
  assert.equal(commonType(T_DATE, T_INTERVAL, P), null);
});

test("|| writes each value as its output function does and is NULL with a NULL; AND, OR and NOT are three-valued", () => {
  checkAll([
    ["'a' || NULL", "text", null],
    ["NULL || 'a'", "text", null],
    ["s || '!'", "text", ["hello!", "World!", null]],
    ["'a' || 1", "text", "a1"],
    ["s || a", "text", ["hello7", null, null]],
    ["s || d", "text", ["hello1.50", "World2.25", null]],
    ["s || f", "text", ["hello2.5", "World-2.5", null]],
    ["s || bo", "text", ["hellotrue", "Worldfalse", null]],
    ["s || dt", "text", ["hello2024-01-31", "World2024-02-29", null]],
    ["s || ts", "text", ["hello2024-03-05 14:07:09.123456", "World2024-03-05 00:07:09", null]],
    ["c || '|'", "text", ["ab|", "x|", null]],
    ["v || '|'", "text", ["ab |", "x|", null]],
    ["1 || 2", "!operator does not exist: integer || integer"],
    ["NOT (a > 4)", "boolean", ["false", null, "true"]],
    ["a > 1 AND s IS NULL", "boolean", ["false", "false", "true"]],
    ["a > 1 OR s IS NULL", "boolean", ["true", null, "true"]],
    ["true AND NULL", "boolean", null],
    ["false AND NULL", "boolean", "false"],
    ["true OR NULL", "boolean", "true"],
    ["NOT NULL", "boolean", null],
  ]);
});

test("LIKE and ILIKE: % and _ over characters, a backslash escapes, ESCAPE names another or none", () => {
  checkAll([
    ["s LIKE 'h%'", "boolean", ["true", "false", null]],
    ["s LIKE '_orl%'", "boolean", ["false", "true", null]],
    ["s ILIKE 'H%'", "boolean", ["true", "false", null]],
    ["s NOT LIKE 'h%'", "boolean", ["false", "true", null]],
    ["s NOT ILIKE 'w%'", "boolean", ["true", "false", null]],
    ["'100%' LIKE '100\\%'", "boolean", "true"],
    ["'1000' LIKE '100\\%'", "boolean", "false"],
    ["'a_c' LIKE 'a\\_c'", "boolean", "true"],
    ["'abc' LIKE 'a\\_c'", "boolean", "false"],
    ["'a\\b' LIKE 'a\\\\b'", "boolean", "true"],
    ["'100%' LIKE '100#%' ESCAPE '#'", "boolean", "true"],
    ["'a%c' LIKE 'a%c' ESCAPE ''", "boolean", "true"],
    ["'ABC' LIKE 'abc'", "boolean", "false"],
    ["'ABC' ILIKE 'abc'", "boolean", "true"],
    ["'ÉCOLE' ILIKE 'école'", "boolean", "true"],
    ["'a.c' LIKE 'a.c'", "boolean", "true"],
    ["'abc' LIKE 'a.c'", "boolean", "false"],
    ["'a(b' LIKE 'a(%'", "boolean", "true"],
    ["'a' || chr(10) || 'b' LIKE 'a_b'", "boolean", "true"],
    ["'\u{1F600}' LIKE '_'", "boolean", "true"],
  ]);
  assert.throws(() => bind("a LIKE '7'"), (e) => e.name === "SqlError" && /^operator does not exist: integer ~~ /.test(e.message));
  /* PostgreSQL 18 names each as ERROR 42883 does: the operator LIKE, ILIKE and their NOT forms stand for, the type
     without its modifier, the zone said, and a quoted literal as unknown:
     SELECT 1.5::numeric(10,2) NOT ILIKE '1%' -> operator does not exist: numeric !~~* unknown */
  for (const [expr, msg] of [
    ["d LIKE '1%'", "numeric ~~ unknown"],
    ["d NOT ILIKE '1%'", "numeric !~~* unknown"],
    ["a NOT LIKE '7'", "integer !~~ unknown"],
    ["f ILIKE '2%'", "double precision ~~* unknown"],
    ["ts LIKE '2024%'", "timestamp without time zone ~~ unknown"],
    ["tz LIKE '2024%'", "timestamp with time zone ~~ unknown"],
    ["dt LIKE NULL", "date ~~ unknown"],
    ["s LIKE 5", "text ~~ integer"],
  ]) assert.throws(() => bind(expr), (e) => e.name === "SqlError" && e.message === "operator does not exist: " + msg, expr);
});

test("likeMatcher: the backslash escape, ESCAPE '' and case", () => {
  assert.equal(likeMatcher("a%", "\\", true)("abc"), true);
  assert.equal(likeMatcher("a_c", "\\", true)("abc"), true);
  assert.equal(likeMatcher("a_c", "\\", true)("abbc"), false);
  assert.equal(likeMatcher("100\\%", "\\", true)("100%"), true);
  assert.equal(likeMatcher("100\\%", "\\", true)("1000"), false);
  assert.equal(likeMatcher("100\\%", null, true)("100\\anything"), true);
  assert.equal(likeMatcher("ABC", "\\", false)("abc"), true);
  assert.equal(likeMatcher("a.c", "\\", true)("abc"), false);
  assert.equal(likeMatcher("_", "\\", true)("\u{1F600}"), true);
  assert.throws(() => likeMatcher("abc\\", "\\", true)("abcd"), /LIKE pattern must not end with escape character/);
  /* a hyphen (and every other character a u-flag RegExp may not escape) is matched as written: '%-x' does not raise */
  assert.equal(likeMatcher("%-x", "\\", true)("str-1-x"), true);
  assert.equal(likeMatcher("a-%", "\\", false)("A-b"), true);
  assert.equal(likeMatcher("[a-z]", "\\", true)("[a-z]"), true);
});

test("a pattern ending in the escape raises only when matching reaches it", () => {
  /* SELECT 'abc' LIKE 'abc\': f; SELECT 'abcd' LIKE 'abc\': LIKE pattern must not end with escape character */
  checkAll([["'abc' LIKE 'abc\\'", "boolean", "false"], ["'abcd' LIKE 'abc\\'", "!LIKE pattern must not end with escape character"]]);
  check(["s LIKE 'h\\'", "boolean", ["!LIKE pattern must not end with escape character", "false", null]]);
});

test("LIKE over char(n) keeps its blanks", () => {
  checkAll([["c LIKE 'ab'", "boolean", ["false", "false", null]], ["c LIKE 'ab_'", "boolean", ["true", "false", null]]]);
});

test("casts: numeric rounds half away from zero, a float half to even, text reads PostgreSQL's input syntax", () => {
  checkAll([
    ["CAST(d AS INTEGER)", "integer", ["2", "2", "0"]],
    ["CAST(d AS NUMERIC(5,1))", "numeric(5,1)", ["1.5", "2.3", "-0.1"]],
    ["CAST(d AS NUMERIC(3,2))", "numeric(3,2)", ["1.50", "2.25", "-0.10"]],
    ["CAST(123.456 AS NUMERIC(4,1))", "numeric(4,1)", "123.5"],
    ["CAST(2.5 AS INTEGER)", "integer", "3"],
    ["CAST(-2.5 AS INTEGER)", "integer", "-3"],
    ["CAST(2.5::float8 AS INTEGER)", "integer", "2"],
    ["CAST(3.5::float8 AS INTEGER)", "integer", "4"],
    ["CAST(-2.5::float8 AS INTEGER)", "integer", "-2"],
    ["CAST(f AS INTEGER)", "integer", ["2", "-2", null]],
    ["CAST(f AS NUMERIC)", "numeric", ["2.5", "-2.5", null]],
    ["CAST(0.1::float8 AS NUMERIC)", "numeric", "0.1"],
    ["CAST(1e20::float8 AS NUMERIC)", "numeric", "100000000000000000000"],
    ["CAST(1.0/3 AS float8)", "double precision", "0.3333333333333333"],
    ["CAST(0.1 AS real)", "real", "0.1"],
    ["CAST('12' AS INTEGER)", "integer", "12"],
    ["CAST(' 12 ' AS INTEGER)", "integer", "12"],
    ["CAST('1_000' AS INTEGER)", "integer", "1000"],
    ["CAST('0x1F' AS INTEGER)", "integer", "31"],
    ["CAST('1.5' AS INTEGER)", "!invalid input syntax for type integer: \"1.5\""],
    ["CAST('abc' AS INTEGER)", "!invalid input syntax for type integer: \"abc\""],
    ["CAST('3000000000' AS BIGINT)", "bigint", "3000000000"],
    ["CAST('1.5e3' AS NUMERIC)", "numeric", "1500"],
    ["CAST('Infinity' AS float8)", "double precision", "Infinity"],
    ["CAST('-inf' AS float8)", "double precision", "-Infinity"],
    ["CAST('1e400' AS float8)", "!\"1e400\" is out of range for type double precision"],
    ["CAST('1e40' AS real)", "!\"1e40\" is out of range for type real"],
    ["CAST('yes' AS BOOLEAN)", "boolean", "true"],
    ["CAST('of' AS BOOLEAN)", "boolean", "false"],
    ["CAST('maybe' AS BOOLEAN)", "!invalid input syntax for type boolean: \"maybe\""],
    ["CAST(1 AS BOOLEAN)", "boolean", "true"],
    ["CAST(0 AS BOOLEAN)", "boolean", "false"],
    ["CAST(bo AS INTEGER)", "integer", ["1", "0", null]],
    ["CAST(bo AS TEXT)", "text", ["true", "false", null]],
    ["CAST(a AS TEXT)", "text", ["7", null, "3"]],
    ["CAST(d AS TEXT)", "text", ["1.50", "2.25", "-0.10"]],
    ["CAST(f AS TEXT)", "text", ["2.5", "-2.5", null]],
    ["CAST(1e15::float8 AS TEXT)", "text", "1e+15"],
    ["CAST(dt AS TEXT)", "text", ["2024-01-31", "2024-02-29", null]],
    ["CAST(ts AS TEXT)", "text", ["2024-03-05 14:07:09.123456", "2024-03-05 00:07:09", null]],
    ["CAST(tz AS TEXT)", "text", ["2024-03-05 14:07:09.123456+00", "2024-03-05 00:07:09+00", null]],
    ["CAST(iv AS TEXT)", "text", ["1 day 02:00:00", "-3 mons", null]],
    ["CAST(byt AS TEXT)", "text", ["\\x4142", "\\x", null]],
    ["CAST(c AS TEXT)", "text", ["ab", "x", null]],
    ["CAST(s AS VARCHAR(3))", "character varying(3)", ["hel", "Wor", null]],
    ["CAST(s AS CHAR(7))", "character(7)", ["hello  ", "World  ", null]],
    ["CAST('ab' AS CHAR(4)) || '|'", "text", "ab|"],
    ["CAST('2024-01-05' AS DATE)", "date", "2024-01-05"],
    ["CAST('2024-01-05 10:20:30.5' AS TIMESTAMP)", "timestamp", "2024-01-05 10:20:30.5"],
    ["CAST(ts AS DATE)", "date", ["2024-03-05", "2024-03-05", null]],
    ["CAST(dt AS TIMESTAMP)", "timestamp", ["2024-01-31 00:00:00", "2024-02-29 00:00:00", null]],
    ["CAST(ts AS TIME)", "time", ["14:07:09.123456", "00:07:09", null]],
    ["CAST('10:20' AS TIME)", "time", "10:20:00"],
    ["CAST('1 day 2 hours' AS INTERVAL)", "interval", "1 day 02:00:00"],
    ["CAST('\\x4142' AS BYTEA)", "bytea", "\\x4142"],
    ["CAST(s AS BYTEA)", "bytea", ["\\x68656c6c6f", "\\x576f726c64", null]],
    ["CAST(a AS DATE)", "!cannot cast type integer to date"],
    ["CAST(dt AS INTEGER)", "!cannot cast type date to integer"],
    ["a::text", "text", ["7", null, "3"]],
    ["'5'::int + 1", "integer", "6"],
    /* numeric holds NaN and the infinities, which a cast to an integer cannot take */
    ["CAST('NaN' AS NUMERIC)", "numeric", "NaN"],
    ["CAST(' -inf ' AS NUMERIC)", "numeric", "-Infinity"],
    ["CAST('-NaN' AS NUMERIC)", "!invalid input syntax for type numeric: \"-NaN\""],
    ["CAST(CAST('NaN' AS NUMERIC) AS INTEGER)", "!cannot convert NaN to integer"],
    ["CAST(CAST('Infinity' AS NUMERIC) AS BIGINT)", "!cannot convert infinity to bigint"],
    ["CAST(CAST('Infinity' AS FLOAT8) AS NUMERIC)", "numeric", "Infinity"],
    ["CAST('Infinity' AS NUMERIC(5, 2))", "!numeric field overflow"],
  ]);
  /* the messages differ (PostgreSQL: value "3000000000" is out of range for type integer; date/time field value out of range: "2024-02-30") but both raise */
  assert.throws(() => bind("CAST('3000000000' AS INTEGER)").fn(0), (e) => e.name === "SqlError");
  assert.throws(() => bind("CAST('2024-02-30' AS DATE)").fn(0), (e) => e.name === "SqlError");
});

test("castFn reads and writes as PostgreSQL's casts do", () => {
  assert.equal(castFn(T_STRING, T_INT, P)(" 12 "), 12);
  assert.equal(castFn(T_NUMERIC, T_INT, P)("2.5"), 3);
  assert.equal(castFn(T_NUMERIC, T_INT, P)("-2.5"), -3);
  assert.equal(castFn(T_DOUBLE, T_INT, P)(2.5), 2);
  assert.equal(castFn(T_DOUBLE, T_INT, P)(3.5), 4);
  assert.equal(castFn(T_DOUBLE, T_NUMERIC, P)(0.1), "0.1");
  assert.equal(castFn(T_NUMERIC, decimalType(5, 1), P)("2.25"), "2.3");
  /* SELECT 12.5::numeric(3,2): numeric field overflow */
  assert.throws(() => castFn(T_NUMERIC, decimalType(3, 2), P)("12.5"), /numeric field overflow/);
  assert.throws(() => castFn(T_INT, { t: "smallint" }, P)(40000), /smallint out of range/);
  assert.equal(castFn(T_STRING, T_BOOL, P)("of"), false);
  assert.equal(castFn(T_INT, T_BOOL, P)(0), false);
  assert.equal(castFn(T_BOOL, T_STRING, P)(true), "true");
  assert.equal(castFn(CHAR3, T_STRING, P)("ab "), "ab");
  assert.equal(castFn(T_STRING, { t: "string", n: 3 }, P)("hello"), "hel");
  assert.equal(castFn(T_STRING, { t: "string", n: 4, fixed: true }, P)("ab"), "ab  ");
  assert.deepEqual(castFn(T_STRING, T_BINARY, P)("\\x4142"), new Uint8Array([0x41, 0x42]));
  assert.deepEqual(castFn(T_STRING, T_INTERVAL, P)("1 day 2 hours"), interval(0, 1, 7200000));
  assert.throws(() => castFn(T_DATE, T_INT, P), /cannot cast type date to integer/);
});

test("CAST('2024-01-02-03.04.05' AS TIMESTAMP) is invalid input", () => {
  check(["CAST('2024-01-02-03.04.05' AS TIMESTAMP)", "!invalid input syntax for type timestamp: \"2024-01-02-03.04.05\""]);
});

test("comparator: text by code point, char(n) without its blanks, an unknown read strictly as the other side's type", () => {
  assert.equal(comparator(T_STRING, T_STRING, P).fn("\u{1F600}", ""), 1);
  assert.equal(comparator(T_STRING, T_STRING, P).fn("B", "a"), -1);
  assert.equal(comparator(CHAR3, T_UNKNOWN, P).fn("ab ", "ab"), 0);
  assert.equal(comparator(CHAR3, T_STRING, P).fn("ab ", "ab "), -1);
  assert.equal(comparator(T_INT, T_NUMERIC, P).fn(7, "7.0"), 0);
  assert.equal(comparator(T_BIGINT, T_INT, P).fn(9007199254740993n, 9007199254740992), 1);
  /* SELECT 'NaN'::float8 > 'Infinity'::float8: t */
  assert.equal(comparator(T_DOUBLE, T_DOUBLE, P).fn(NaN, Infinity), 1);
  assert.equal(comparator(T_INTERVAL, T_INTERVAL, P).fn(interval(0, 30, 0), interval(1, 0, 0)), 0);
  assert.equal(comparator(T_DATE, T_TIMESTAMP, P).fn(UTC(2024, 1, 31), UTC(2024, 1, 31, 0, 0, 1)), -1);
  assert.throws(() => comparator(T_UNKNOWN, T_INT, P).fn("1.0", 2), /invalid input syntax for type integer: "1.0"/);
  assert.throws(() => comparator(T_INT, T_STRING, P), /operator does not exist: integer = text/);
});

test("intervals: PostgreSQL's input, arithmetic that cascades months and days, and date/time arithmetic", () => {
  checkAll([
    ["'1 year 2 mons 3 days 04:05:06.5'::interval", "interval", "1 year 2 mons 3 days 04:05:06.5"],
    ["interval '1 day' + interval '2 hours'", "interval", "1 day 02:00:00"],
    ["interval '1 month' * 2", "interval", "2 mons"],
    ["interval '1 month' / 3", "interval", "10 days"],
    ["interval '1 day' * 1.5", "interval", "1 day 12:00:00"],
    ["interval '-1 day 2 hours'", "interval", "-1 days +02:00:00"],
    ["interval '25 hours'", "interval", "25:00:00"],
    ["interval '1.5 years'", "interval", "1 year 6 mons"],
    ["interval '1 week'", "interval", "7 days"],
    ["interval '10:30'", "interval", "10:30:00"],
    ["-interval '1 day'", "interval", "-1 days"],
    ["iv * 2", "interval", ["2 days 04:00:00", "-6 mons", null]],
    ["iv / 0", "interval", ["!division by zero", "!division by zero", null]],
    ["dt + 1", "date", ["2024-02-01", "2024-03-01", null]],
    ["dt - 1", "date", ["2024-01-30", "2024-02-28", null]],
    ["1 + dt", "date", ["2024-02-01", "2024-03-01", null]],
    ["dt - date '2024-01-01'", "integer", ["30", "59", null]],
    ["dt + interval '1 month'", "timestamp", ["2024-02-29 00:00:00", "2024-03-29 00:00:00", null]],
    ["ts + interval '1 month'", "timestamp", ["2024-04-05 14:07:09.123456", "2024-04-05 00:07:09", null]],
    ["dt + time '10:20'", "timestamp", ["2024-01-31 10:20:00", "2024-02-29 10:20:00", null]],
    ["ts - ts", "interval", ["00:00:00", "00:00:00", null]],
    ["ts - dt", "interval", ["34 days 14:07:09.123456", "5 days 00:07:09", null]],
    ["date '2024-01-31' + interval '1 month'", "timestamp", "2024-02-29 00:00:00"],
    ["date '2024-03-31' - interval '1 month'", "timestamp", "2024-02-29 00:00:00"],
    ["timestamp '2024-01-31 10:00' + interval '1 month 1 day'", "timestamp", "2024-03-01 10:00:00"],
    ["time '10:00' + interval '15 hours'", "time", "01:00:00"],
    ["time '10:00' - time '11:30'", "interval", "-01:30:00"],
    ["dt + 1.5", "!operator does not exist: date + numeric"],
  ]);
  assert.throws(() => bind("date '2024-02-30'"), (e) => e.name === "SqlError");
});

/* PostgreSQL folds constants before it reads a row, so an error in one is the statement's over any rows, except where its
   folding stops first. Each statement runs over an empty table e(a int) in both. */
test("constant folding: CASE WHEN a > 0 THEN 1/0 raises over no rows; CASE WHEN true THEN 1 ELSE 1/0 END does not", async () => {
  const e = relationOf([newCol("a", T_INT, [])], 0);
  const cases = [
    ["SELECT CASE WHEN a > 0 THEN 1/0 ELSE 0 END FROM e", "!division by zero"],
    ["SELECT CASE WHEN a > 0 THEN 1 ELSE 1/0 END FROM e", "!division by zero"],
    ["SELECT coalesce(a, 1/0) FROM e", "!division by zero"],
    ["SELECT a + 1/0 FROM e", "!division by zero"],
    ["SELECT 2147483647 + 1 FROM e", "!integer out of range"],
    ["SELECT a > 1 OR 1/0 = 1 FROM e", "!division by zero"],
    ["SELECT CASE WHEN a > 0 THEN 'x'::int END FROM e", "!invalid input syntax for type integer: \"x\""],
    ["SELECT CASE WHEN a > 0 THEN (SELECT 1/0) ELSE 0 END FROM e", "!division by zero"],
    ["SELECT nullif(1, 1/0)", "!division by zero"],
    ["SELECT CASE WHEN true THEN 1 ELSE 1/0 END FROM e", []],
    ["SELECT CASE WHEN true THEN 1 ELSE 1/0 END", ["1"]],
    ["SELECT CASE WHEN false THEN 1/0 ELSE 2 END", ["2"]],
    ["SELECT CASE 1 WHEN 1 THEN 2 ELSE 1/0 END", ["2"]],
    ["SELECT coalesce(1, 1/0)", ["1"]],
    ["SELECT false AND 1/0 = 1", ["false"]],
    ["SELECT true OR 1/0 = 1", ["true"]],
  ];
  for (const [sql, want] of cases) {
    const st = (await runScript(sql, { lib, tables: { e } })).statements[0];
    if (typeof want === "string") {
      assert.equal(st.status, "failed", sql);
      assert.equal(st.error.message, want.slice(1), sql);
    } else {
      assert.equal(st.status, "done", sql + ": " + (st.error && st.error.message));
      const col = st.result.cols[0];
      assert.deepEqual(col.rows.map((v) => valueText(v, col.type)), want, sql);
    }
  }
});

test("an unknown literal that is not the column's type is an error over no rows too", async () => {
  const e = relationOf([newCol("a", T_INT, [])], 0);
  for (const sql of ["SELECT a FROM e WHERE a = 'x'", "SELECT coalesce(a, 'x') FROM e"]) {
    const st = (await runScript(sql, { lib, tables: { e } })).statements[0];
    assert.equal(st.status, "failed", sql);
    assert.equal(st.error.message, 'invalid input syntax for type integer: "x"', sql);
  }
});

test("an unknown column is a positioned error with a suggestion, an unknown function a positioned refusal", () => {
  const scope = newScope(rel, P);
  const col = lib.buildModel("SELECT dtt FROM t", { dialect: "postgres" }).model.body.items[0].expr;
  assert.throws(() => bindExpr(col, scope, { mode: "scalar" }), (e) => e.name === "SqlError" && /did you mean dt\?/.test(e.message) && Array.isArray(e.range));
  /* a quoted name is not folded: "A" is not a */
  const quoted = lib.buildModel('SELECT "A" FROM t', { dialect: "postgres" }).model.body.items[0].expr;
  assert.throws(() => bindExpr(quoted, scope, { mode: "scalar" }), (e) => e.name === "SqlError" && /no column named A/.test(e.message));
  assert.equal(bind("A").fn(0), 7);
  const fn = lib.buildModel("SELECT no_such_fn(a) FROM t", { dialect: "postgres" }).model.body.items[0].expr;
  assert.throws(() => bindExpr(fn, scope, { mode: "scalar" }), (e) => e.name === "SqlRefusal" && /^function no_such_fn$/i.test(e.construct) && Array.isArray(e.range));
});

test("aggregates are collected in collect mode and read back from slots in post mode; SUM(int) is a bigint", () => {
  const node = lib.buildModel("SELECT sum(a) + 1 FROM t", { dialect: "postgres" }).model.body.items[0].expr;
  const env = { mode: "collect", aggs: [], windows: [] };
  const bound = bindExpr(node, newScope(rel, P), env);
  assert.equal(env.aggs.length, 1);
  assert.equal(env.aggs[0].name, "SUM");
  assert.equal(typeText(bound.type), "bigint");
  const groupRel = relationOf([newCol("sum", T_BIGINT, [10])]);
  const post = bindExpr(node, newScope(groupRel, P), { mode: "post", aggSlots: new Map([[env.aggs[0].sig, 0]]), groupKeys: [] });
  assert.equal(post.fn(0), 11);
});

/* each answer is PostgreSQL 18.6's (metchurial-pg18); tests/conformance/core-pg/front-end-forms.sql has more */
test("row values compare pair by pair, in IN lists and IS NULL; a row as a value is a record", async () => {
  const cases = [
    ["SELECT (1, NULL) = (2, NULL), (1, NULL) = (1, NULL), (1, NULL) <> (2, NULL), (NULL, 1) < (2, 1), (1, NULL) < (2, 1), (1, 1) <= (1, 1), (1, 1) < (1, 1)", ["false", null, "true", null, "true", "true", "false"]],
    ["SELECT (1, NULL) IS DISTINCT FROM (1, NULL), (1, 2) IS NOT DISTINCT FROM (1, NULL), (1, 'a') < (1, 'b')", ["false", "false", "true"]],
    ["SELECT (1, 2) IN ((1, 2), (3, 4)), (1, NULL) IN ((1, 2)), (1, NULL) IN ((2, 2)), (1, 2) NOT IN ((3, NULL))", ["true", null, "false", "true"]],
    ["SELECT (1, 2) IS NULL, (NULL, NULL) IS NULL, (1, NULL) IS NOT NULL", ["false", "true", "false"]],
    ["SELECT (1, 2) = (1, 2, 3)", "!unequal number of entries in row expressions"],
    ["SELECT (1, 2) = 1", "!operator does not exist: record = integer"],
    ["SELECT ROW(1, 'a'), ROW(NULL, 'b c')", ["(1,a)", '(,"b c")']],
    /* a row against a subquery (#2): a semi-join on both columns, and the subquery's one row */
    ["SELECT (1, 2) IN (SELECT 1, 2), (1, NULL) IN (SELECT 1, 2), (1, 2) NOT IN (SELECT 1, NULL::int), (1, 2) = (SELECT 1, 2), (1, 2) < (SELECT 1, 2 WHERE false)", ["true", null, null, "true", null]],
    ["SELECT (1, 2) IN (SELECT 1)", "!subquery has too few columns"],
  ];
  for (const [sql, want] of cases) {
    const st = (await runScript(sql, { lib, tables: {} })).statements[0];
    if (want === "refused") { assert.equal(st.status, "refused", sql); continue; }
    if (typeof want === "string") { assert.equal(st.status, "failed", sql); assert.equal(st.error.message, want.slice(1), sql); continue; }
    assert.equal(st.status, "done", sql + ": " + (st.error && st.error.message));
    assert.deepEqual(st.result.cols.map((c) => valueText(c.rows[0], c.type)), want, sql);
  }
});

test("arrays of more dimensions: ARRAY[ARRAY[..]], subscripts per dimension, slices, ||, bounds, array_cmp's shape order (#2)", async () => {
  const cases = [
    ["SELECT ARRAY[[1, 2], [3, 4]], ARRAY[ARRAY['a'], ARRAY[NULL]], ARRAY['[0:1]={1,2}'::int[], '[0:1]={3,4}'::int[]], ARRAY[ARRAY[]::int[]]", ["{{1,2},{3,4}}", "{{a},{NULL}}", "[1:2][0:1]={{1,2},{3,4}}", "{}"]],
    ["SELECT (ARRAY[[1, 2], [3, 4]])[2][1], (ARRAY[[1, 2], [3, 4]])[2], (ARRAY[[1, 2], [3, 4]])[1:2][2], (ARRAY[[1, 2], [3, 4]])[2:], ('[0:2]={a,b,c}'::text[])[0], ('[0:2]={a,b,c}'::text[])[:1]", ["3", null, "{{1,2},{3,4}}", "{{3,4}}", "a", "{a,b}"]],
    ["SELECT ARRAY[[1, 2]] || ARRAY[3, 4], ARRAY[5, 6] || ARRAY[[1, 2]], 0 || '[2:3]={1,2}'::int[], '[0:1]={1,2}'::int[] || ARRAY[3]", ["{{1,2},{3,4}}", "{{5,6},{1,2}}", "[2:4]={0,1,2}", "[0:2]={1,2,3}"]],
    ["SELECT ARRAY[1, 2, 3, 4] < ARRAY[[1, 2], [3, 4]], '[0:1]={1,2}'::int[] = ARRAY[1, 2], ARRAY[[1, 2]] = '{{1,2}}'", ["true", "false", "true"]],
    ["SELECT ARRAY[ARRAY[1, 2], ARRAY[3]]", "!multidimensional arrays must have array expressions with matching dimensions"],
    ["SELECT ARRAY[[1, 2]] || ARRAY[[3]]", "!cannot concatenate incompatible arrays"],
    ["SELECT ARRAY[[1, 2]] || 3", "!argument must be empty or one-dimensional array"],
  ];
  for (const [sql, want] of cases) {
    const st = (await runScript(sql, { lib, tables: {} })).statements[0];
    if (typeof want === "string") { assert.equal(st.status, "failed", sql); assert.equal(st.error.message, want.slice(1), sql); continue; }
    assert.equal(st.status, "done", sql + ": " + (st.error && st.error.message));
    assert.deepEqual(st.result.cols.map((c) => valueText(c.rows[0], c.type)), want, sql);
  }
});

test("one-dimensional arrays: ARRAY[..], subscripts and slices, array_length and cardinality, array_cmp order", async () => {
  const cases = [
    ["SELECT ARRAY[1, 2.5], ARRAY['a', NULL], ARRAY[1, '2'], ARRAY[NULL], ARRAY[]::int[], ARRAY[true, NULL]", ["{1,2.5}", "{a,NULL}", "{1,2}", "{NULL}", "{}", "{t,NULL}"]],
    ["SELECT (ARRAY[1, 2, 3])[2], (ARRAY[1, 2, 3])[5], (ARRAY[1, 2])[1.5], (ARRAY[1, 2, 3])[2:3], (ARRAY[1, 2, 3])[:2], (ARRAY[1, 2, 3])[3:2]", ["2", null, "2", "{2,3}", "{1,2}", "{}"]],
    ["SELECT array_length(ARRAY[1, 2, 3], 1), array_length(ARRAY[]::int[], 1), array_length(ARRAY[1], 2), cardinality(ARRAY[]::int[])", ["3", null, null, "0"]],
    ["SELECT ARRAY[1, NULL] = ARRAY[1, NULL], ARRAY[1, 2] < ARRAY[1, 2, 0], ARRAY[NULL]::int[] > ARRAY[5], ARRAY[2] > ARRAY[10]", ["true", "true", "true", "false"]],
    ["SELECT ARRAY[]", "!cannot determine type of empty array"],
    ["SELECT (1)[1]", "!cannot subscript type integer because it does not support subscripting"],
    ["SELECT ARRAY[1] = ARRAY[1.0]", "!operator does not exist: integer[] = numeric[]"],
  ];
  for (const [sql, want] of cases) {
    const st = (await runScript(sql, { lib, tables: {} })).statements[0];
    if (want === "refused") { assert.equal(st.status, "refused", sql); continue; }
    if (typeof want === "string") { assert.equal(st.status, "failed", sql); assert.equal(st.error.message, want.slice(1), sql); continue; }
    assert.equal(st.status, "done", sql + ": " + (st.error && st.error.message));
    assert.deepEqual(st.result.cols.map((c) => valueText(c.rows[0], c.type)), want, sql);
  }
});
