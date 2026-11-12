// PostgreSQL's function library as the engine runs it (src/page/application/engine/expressions/funcs.js): every scalar function of EX_FUNCS checked
// expression by expression through the binder over a small table, and the aggregates (EX_AGGS) and window functions
// (EX_WINDOWS) through statements over VALUES. Expected values are PostgreSQL 18.6's (metchurial-pg18, database
// paris_probe5: builtin C.UTF-8, TimeZone UTC, DateStyle ISO, extra_float_digits 1). A scalar case was read from a view,
// `CREATE TEMP VIEW v AS SELECT <expr> AS x FROM t`: its type is format_type of x (typeText's "timestamp" being
// PostgreSQL's "timestamp without time zone") and its values `x::text` row by row (a char(n) value as its output function
// writes it); a statement case is the statement itself, run as written.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decimalType, interval, newCol, relationOf, T_BIGINT, T_BINARY, T_BOOL, T_DATE, T_DOUBLE, T_INT, T_INTERVAL, T_STRING, T_TIMESTAMP, typeText, valueText } from "../../../../../../src/page/application/engine/expressions/core.js";
import { bindExpr, newScope } from "../../../../../../src/page/application/engine/expressions/expr.js";
import { EX_AGGS, EX_FUNCS, EX_WINDOWS, fxMd5 } from "../../../../../../src/page/application/engine/expressions/funcs.js";
import { runScript } from "../../../../../../src/page/application/engine/scripts/script.js";
import { installOrderRanker } from "../../../../../../src/page/application/ports/index.js";
import { PROFILE_POSTGRES } from "../../../../../../src/page/domain/sql/profile.js";
import { openKernelOrder } from "../../../../../../src/page/infrastructure/kernels/index.js";
import { loadMetchurial } from "../../../../../conformance/lib.mjs";

const lib = loadMetchurial();
const P = PROFILE_POSTGRES;
const UTC = (y, m, d, h = 0, mi = 0, s = 0, micros = 0) => (Date.UTC(y, m - 1, d, h, mi, s) * 1000 + micros) / 1000;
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
  newCol("tz", { t: "timestamp", utc: true }, [UTC(2024, 3, 5, 14, 7, 9, 123456), UTC(2024, 3, 5, 0, 7, 9), null]),
  newCol("iv", T_INTERVAL, [interval(0, 1, 7200000), interval(-3, 0, 0), null]),
  newCol("c", { t: "string", n: 3, fixed: true }, ["ab ", "x  ", null]),
  newCol("v", { t: "string", n: 5 }, ["ab ", "x", null]),
  newCol("bg", T_BIGINT, [9007199254740993n, -1, null]),
  newCol("byt", T_BINARY, [new Uint8Array([0x41, 0x42]), new Uint8Array([]), null]),
  newCol("bo", T_BOOL, [true, false, null]),
]);
const NOW = { timestamp: UTC(2026, 1, 2, 3, 4, 5), date: UTC(2026, 1, 2), time: 3 * 3600000 + 4 * 60000 + 5000 };

function bind(expr) {
  const item = lib.buildModel("SELECT " + expr + " FROM t", { dialect: "postgres" }).model.body.items[0];
  assert.ok(item && item.expr && item.expr.kind !== "unrepresentable", "the front-end models " + expr);
  return bindExpr(item.expr, newScope(rel, P), { now: NOW, timeZone: "UTC", seed: 7, mode: "scalar" });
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
 * `loose` holds an error to being an error, whatever its words.
 */
function check([expr, type, want], loose) {
  const msg = (t) => (loose && typeof t === "string" && t.startsWith("!") ? "!" : t);
  if (type.startsWith("!") || type === "refused") {
    let b;
    try { b = bind(expr); } catch (e) {
      if (type === "refused") return assert.equal(e.name, "SqlRefusal", expr + ": " + e.message);
      assert.equal(e.name, "SqlError", expr + ": " + e.message);
      return assert.equal(msg("!" + e.message), msg(type), expr);
    }
    for (let r = 0; r < rel.n; r++) assert.equal(msg(rowText(b, r)), msg(type), expr + ", row " + (r + 1));
    return;
  }
  const b = bind(expr);
  assert.equal(typeText(b.type), type, "the type of " + expr);
  const rows = Array.isArray(want) ? want : [want, want, want];
  assert.deepEqual(Array.from({ length: rel.n }, (_, r) => msg(rowText(b, r))), rows.map(msg), expr);
}
const checkAll = (cases, loose) => { for (const c of cases) check(c, loose); };

/** A statement's answer: its columns as `name:type` and its rows as PostgreSQL's text (null for NULL), or "!message". */
async function run(sql) {
  const st = (await runScript(sql, { lib })).statements[0];
  if (st.status === "refused") return "refused";
  if (st.status !== "done") return "!" + st.error.message;
  const cols = st.result.cols;
  const rows = Array.from({ length: st.result.n }, (_, i) => cols.map((c) => { const v = c.rows[i]; return v === null || v === undefined ? null : valueText(v, c.type); }));
  return { cols: cols.map((c) => c.name + ":" + typeText(c.type)), rows };
}

/* the facts of P6, decision 2, each as PostgreSQL 18.6 answers it */
test("the semantic profile's facts (P6, decision 2): the answers where SQL engines differ, as PostgreSQL gives them", async () => {
  checkAll([
    ["7 / 2", "integer", "3"],
    ["-7 / 2", "integer", "-3"],
    ["1 / 0", "!division by zero"],
    ["2147483647 + 1", "!integer out of range"],
    ["CAST('x' AS INTEGER)", "!invalid input syntax for type integer: \"x\""],
    ["1::numeric / 3", "numeric", "0.33333333333333333333"],
    ["10::numeric / 4", "numeric", "2.5000000000000000"],
    ["round(2.5)", "numeric", "3"],
    ["round(-2.5)", "numeric", "-3"],
    ["round(2.5::float8)", "double precision", "2"],
    ["round(-2.5::float8)", "double precision", "-2"],
    ["length('héllo')", "integer", "5"],
    ["octet_length('héllo')", "integer", "6"],
    ["'ab'::char(3) = 'ab  '::char(3)", "boolean", "true"],
    ["'ab'::varchar = 'ab '::varchar", "boolean", "false"],
    ["'a' || NULL", "text", null],
    ["concat('a', NULL)", "text", "a"],
    ["substr('abc', 0, 2)", "text", "a"],
    ["to_date('2024-03-05', 'YYYY-MM-DD')", "date", "2024-03-05"],
    ["translate('abcabc', 'ab', 'xy')", "text", "xycxyc"],
    ["'ABC' LIKE 'abc'", "boolean", "false"],
    ["'ABC' ILIKE 'abc'", "boolean", "true"],
    ["'' IS NULL", "boolean", "false"],
    /* unquoted names fold to lower case */
    ["A", "integer", ["7", null, "3"]],
    ["tz", "timestamp with time zone", ["2024-03-05 14:07:09.123456+00", "2024-03-05 00:07:09+00", null]],
  ]);
  assert.deepEqual(await run("SELECT x FROM (VALUES (1), (NULL), (2)) v(x) ORDER BY x"), { cols: ["x:integer"], rows: [["1"], ["2"], [null]] });
  assert.deepEqual(await run("SELECT x FROM (VALUES (1), (NULL), (2)) v(x) ORDER BY x DESC"), { cols: ["x:integer"], rows: [[null], ["2"], ["1"]] });
  assert.deepEqual(await run("SELECT count(*) AS c, sum(x) AS s, sum(y) AS sb, avg(x) AS a FROM (VALUES (1, 1::bigint), (2, 2::bigint)) v(x, y)"),
    { cols: ["c:bigint", "s:bigint", "sb:numeric", "a:numeric"], rows: [["2", "3", "3", "1.5000000000000000"]] });
  assert.deepEqual(await run("SELECT stddev(x) AS sd, variance(x) AS var FROM (VALUES (1), (2), (2), (5)) v(x)"),
    { cols: ["sd:numeric", "var:numeric"], rows: [["1.7320508075688773", "3.0000000000000000"]] });
  /* a grouping set () over no rows still makes its row */
  assert.deepEqual(await run("SELECT count(*) AS n, sum(x) AS s FROM (VALUES (1), (2)) v(x) WHERE x > 5 GROUP BY GROUPING SETS (())"),
    { cols: ["n:bigint", "s:bigint"], rows: [["0", null]] });
  assert.deepEqual(await run("SELECT x, count(*) AS n FROM (VALUES (1), (2)) v(x) WHERE x > 5 GROUP BY ROLLUP (x)"), { cols: ["x:integer", "n:bigint"], rows: [[null, "0"]] });
});

test("COALESCE, NULLIF, GREATEST and LEAST read their arguments at a common type", () => {
  checkAll([
    ["coalesce(a, 0)", "integer", ["7", "0", "3"]],
    ["coalesce(a, d)", "numeric", ["7", "2.25", "3"]],
    ["coalesce(s, 'x')", "text", ["hello", "World", "x"]],
    ["coalesce('1', 2)", "integer", "1"],
    ["coalesce(a, f)", "double precision", ["7", "-2.5", "3"]],
    ["coalesce(dt, ts)", "timestamp", ["2024-01-31 00:00:00", "2024-02-29 00:00:00", null]],
    ["nullif(b, 0)", "integer", ["2", "2", null]],
    ["nullif(s, 'hello')", "text", [null, "World", null]],
    ["nullif(1, 1.0)", "numeric", null],
    ["nullif('a', 'a')", "text", null],
    ["nullif(NULL, 1)", "integer", null],
    ["nullif(a, f)", "double precision", ["7", null, "3"]],
    ["greatest(a, b, 5)", "integer", ["7", "5", "5"]],
    ["greatest(d, a)", "numeric", ["7", "2.25", "3"]],
    ["least(s, 'b')", "text", ["b", "World", "b"]],
    ["least(a, NULL)", "integer", ["7", null, "3"]],
    ["greatest(1, 'x')", "!invalid input syntax for type integer: \"x\""],
    ["greatest(dt, ts)", "timestamp", ["2024-03-05 14:07:09.123456", "2024-03-05 00:07:09", null]],
    ["least(1, 2.5)", "numeric", "1"],
    ["least(f, d)", "double precision", ["1.5", "-2.5", "-0.1"]],
  ]);
});

test("NULLIF keeps its first argument's type, numeric(10,2) included", () => {
  check(["nullif(d, 1.5)", "numeric(10,2)", [null, "2.25", "-0.10"]]);
});

test("COALESCE and GREATEST of NULLs alone are text", () => {
  checkAll([["coalesce(NULL, NULL)", "text", null], ["greatest(NULL, NULL)", "text", null]]);
});

test("COALESCE with an unknown literal that is not the type raises over every row", () => {
  check(["coalesce(a, 'x')", "!invalid input syntax for type integer: \"x\""]);
});

test("abs, mod, gcd, lcm, div and sign keep an integer's type, numeric stays numeric, a float is double precision", () => {
  checkAll([
    ["abs(-5)", "integer", "5"],
    ["abs(d)", "numeric", ["1.50", "2.25", "0.10"]],
    ["abs(f)", "double precision", ["2.5", "2.5", null]],
    ["abs(-2147483647 - 1)", "!integer out of range"],
    ["abs(bg)", "bigint", ["9007199254740993", "1", null]],
    ["abs(s)", "!function abs(text) does not exist"],
    ["abs(-1.50)", "numeric", "1.50"],
    ["mod(7, 2)", "integer", "1"],
    ["mod(-7, 3)", "integer", "-1"],
    ["mod(7, 0)", "!division by zero"],
    ["mod(7.5, 2)", "numeric", "1.5"],
    ["mod(d, 1)", "numeric", ["0.50", "0.25", "-0.10"]],
    ["mod(bg, 10)", "bigint", ["3", "-1", null]],
    ["mod(f, 2)", "!function mod(double precision, integer) does not exist"],
    ["mod(a, b)", "integer", ["1", null, "!division by zero"]],
    ["gcd(12, 18)", "integer", "6"],
    ["gcd(-12, 18)", "integer", "6"],
    ["gcd(0, 0)", "integer", "0"],
    ["gcd(12.5, 5)", "numeric", "2.5"],
    ["gcd(bg, 3)", "bigint", ["3", "1", null]],
    ["gcd(-2147483647 - 1, 0)", "!integer out of range"],
    ["lcm(4, 6)", "integer", "12"],
    ["lcm(0, 5)", "integer", "0"],
    ["lcm(2147483647, 2)", "!integer out of range"],
    ["lcm(1.5, 2.5)", "numeric", "7.5"],
    ["div(7, 2)", "numeric", "3"],
    ["div(-7, 2)", "numeric", "-3"],
    ["div(7.5, 2)", "numeric", "3"],
    ["div(7, 0)", "!division by zero"],
    ["div(d, 0.5)", "numeric", ["3", "4", "0"]],
    ["div(a, b)", "numeric", ["3", null, "!division by zero"]],
    ["sign(-2)", "double precision", "-1"],
    ["sign(d)", "numeric", ["1", "1", "-1"]],
    ["sign(f)", "double precision", ["1", "-1", null]],
    ["sign(0)", "double precision", "0"],
    ["sign(2.5)", "numeric", "1"],
  ]);
});

test("abs of an unknown literal is double precision, the preferred numeric type", () => {
  check(["abs('-3')", "double precision", "3"]);
});

test("floor, ceil, round and trunc: numeric exact (round half away from zero), double precision rounding half to even", () => {
  checkAll([
    ["floor(-1.5)", "numeric", "-2"],
    ["floor(d)", "numeric", ["1", "2", "-1"]],
    ["floor(f)", "double precision", ["2", "-3", null]],
    ["floor(7)", "double precision", "7"],
    ["ceil(1.2)", "numeric", "2"],
    ["ceiling(-1.2)", "numeric", "-1"],
    ["ceil(f)", "double precision", ["3", "-2", null]],
    ["ceil(d)", "numeric", ["2", "3", "0"]],
    ["round(2.5)", "numeric", "3"],
    ["round(-2.5)", "numeric", "-3"],
    ["round(2.5::float8)", "double precision", "2"],
    ["round(-2.5::float8)", "double precision", "-2"],
    ["round(3.5::float8)", "double precision", "4"],
    ["round(2.567, 2)", "numeric", "2.57"],
    ["round(-2.567, 2)", "numeric", "-2.57"],
    ["round(123.456, -1)", "numeric", "120"],
    ["round(15, -1)", "numeric", "20"],
    ["round(d, 1)", "numeric", ["1.5", "2.3", "-0.1"]],
    ["round(f)", "double precision", ["2", "-2", null]],
    ["round(f, 1)", "!function round(double precision, integer) does not exist"],
    ["round(0.5)", "numeric", "1"],
    ["round(99.5, -2)", "numeric", "100"],
    ["round(d, 5)", "numeric", ["1.50000", "2.25000", "-0.10000"]],
    ["round(1e300::float8)", "double precision", "1e+300"],
    ["round(a)", "double precision", ["7", null, "3"]],
    ["trunc(2.567, 2)", "numeric", "2.56"],
    ["trunc(-2.567, 2)", "numeric", "-2.56"],
    ["trunc(155, -1)", "numeric", "150"],
    ["trunc(2.5)", "numeric", "2"],
    ["trunc(f)", "double precision", ["2", "-2", null]],
    ["trunc(-1.7::float8)", "double precision", "-1"],
    ["trunc(d, 1)", "numeric", ["1.5", "2.2", "-0.1"]],
    ["trunc(a)", "double precision", ["7", null, "3"]],
  ]);
});

test("sqrt, cbrt, exp, ln, log, log10 and power: double precision, and numeric sqrt at numeric's scale", () => {
  checkAll([
    ["sqrt(16)", "double precision", "4"],
    ["sqrt(2)", "double precision", "1.4142135623730951"],
    ["sqrt(2.0)", "numeric", "1.414213562373095"],
    ["sqrt(d)", "numeric", ["1.224744871391589", "1.500000000000000", "!cannot take square root of a negative number"]],
    ["sqrt(-1)", "!cannot take square root of a negative number"],
    ["sqrt(-1.0)", "!cannot take square root of a negative number"],
    ["sqrt(0.0001)", "numeric", "0.01000000000000000"],
    ["sqrt(100.00)", "numeric", "10.000000000000000"],
    ["sqrt(f)", "double precision", ["1.5811388300841898", "!cannot take square root of a negative number", null]],
    ["cbrt(-8)", "double precision", "-2"],
    ["cbrt(1.5)", "double precision", "1.1447142425533319"],
    ["exp(1)", "double precision", "2.718281828459045"],
    ["exp(0)", "double precision", "1"],
    ["exp(1000)", "!value out of range: overflow"],
    ["exp(-1000)", "!value out of range: underflow"],
    ["ln(1)", "double precision", "0"],
    ["log(100)", "double precision", "2"],
    ["log10(1000)", "double precision", "3"],
    ["power(2, 10)", "double precision", "1024"],
    ["power(2, -1)", "double precision", "0.5"],
    ["power(0, -1)", "!zero raised to a negative power is undefined"],
    ["power(-8::float8, 0.5::float8)", "!a negative number raised to a non-integer power yields a complex result"],
    ["power(f, 2)", "double precision", ["6.25", "6.25", null]],
    ["power(10, 400)", "!value out of range: overflow"],
    ["power(a, b)", "double precision", ["49", null, "1"]],
  ]);
  /* the logarithm of zero or of a negative number raises (the words are below) */
  checkAll([
    ["ln(0)", "!cannot take logarithm of zero"],
    ["ln(-1)", "!cannot take logarithm of a negative number"],
    ["ln(f)", "double precision", ["0.9162907318741551", "!cannot take logarithm of a negative number", null]],
    ["log(0)", "!cannot take logarithm of zero"],
    ["log10(f)", "double precision", ["0.3979400086720376", "!cannot take logarithm of a negative number", null]],
  ], true);
});

test("the numeric forms of exp, ln, log and power run with numeric's digits; log(b, x) has no double precision form", () => {
  checkAll([
    ["exp(1.0)", "numeric", "2.7182818284590452"], ["ln(2.0)", "numeric", "0.6931471805599453"], ["log(100.0)", "numeric", "2.0000000000000000"],
    ["log10(100.0)", "numeric", "2.0000000000000000"], ["log(2, 8)", "numeric", "3.0000000000000000"], ["log('2', '8')", "numeric", "3.0000000000000000"],
    ["power(2.5, 2)", "numeric", "6.2500000000000000"], ["power(2, 0.5)", "numeric", "1.4142135623730950"], ["power(2.0, 2.0::float8)", "double precision", "4"],
    ["log(2.0::float8, 8)", "!function log(double precision, integer) does not exist"],
  ]);
});

test("the logarithm's errors say zero or negative as PostgreSQL does", () => {
  checkAll([["ln(0)", "!cannot take logarithm of zero"], ["ln(-1)", "!cannot take logarithm of a negative number"], ["log(0)", "!cannot take logarithm of zero"]]);
});

test("cbrt(27) is libm's answer within a double's last bit (PostgreSQL 18.6 on aarch64 gives 3.0000000000000004)", () => {
  const b = bind("cbrt(27)");
  assert.ok(Math.abs(b.fn(0) - 3.0000000000000004) <= 1e-15);
});

test("trigonometry, hyperbolic functions, degrees and radians are double precision", () => {
  checkAll([
    ["pi()", "double precision", "3.141592653589793"],
    ["sin(0)", "double precision", "0"],
    ["cos(0)", "double precision", "1"],
    ["tan(0)", "double precision", "0"],
    ["cot(1)", "double precision", "0.6420926159343306"],
    ["asin(1)", "double precision", "1.5707963267948966"],
    ["acos(1)", "double precision", "0"],
    ["atan(1)", "double precision", "0.7853981633974483"],
    ["atan2(1, 1)", "double precision", "0.7853981633974483"],
    ["atan2(f, 2)", "double precision", ["0.8960553845713439", "-0.8960553845713439", null]],
    ["sinh(1)", "double precision", "1.1752011936438014"],
    ["cosh(0)", "double precision", "1"],
    ["tanh(1)", "double precision", "0.7615941559557649"],
    ["asinh(1)", "double precision", "0.881373587019543"],
    ["acosh(1)", "double precision", "0"],
    ["atanh(0.5::float8)", "double precision", "0.5493061443340548"],
    ["atanh(0.5)", "double precision", "0.5493061443340548"],
    ["asin(2)", "!input is out of range"],
    ["acosh(0.5::float8)", "!input is out of range"],
    ["degrees(pi())", "double precision", "180"],
    ["radians(180)", "double precision", "3.141592653589793"],
    ["degrees(f)", "double precision", ["143.2394487827058", "-143.2394487827058", null]],
  ]);
});

test("atanh(1) is Infinity", () => {
  check(["atanh(1::float8)", "double precision", "Infinity"]);
});

test("random() is a double precision in [0, 1), repeatable for a run's seed", () => {
  const b = bind("random()");
  assert.equal(typeText(b.type), "double precision");
  const x = b.fn(0);
  assert.ok(x >= 0 && x < 1);
  assert.equal(bind("random()").fn(0), x);
});

test("scale, min_scale, trim_scale and width_bucket", () => {
  checkAll([
    ["scale(1.50)", "integer", "2"],
    ["scale(d)", "integer", "2"],
    ["scale(7)", "integer", "0"],
    ["scale(f)", "!function scale(double precision) does not exist"],
    ["min_scale(1.500)", "integer", "1"],
    ["min_scale(d)", "integer", ["1", "2", "1"]],
    ["trim_scale(1.500)", "numeric", "1.5"],
    ["trim_scale(d)", "numeric", ["1.5", "2.25", "-0.1"]],
    ["trim_scale(10.0)", "numeric", "10"],
    ["width_bucket(5.3, 0, 10, 5)", "integer", "3"],
    ["width_bucket(10, 0, 10, 5)", "integer", "6"],
    ["width_bucket(-1, 0, 10, 5)", "integer", "0"],
    ["width_bucket(5, 10, 0, 5)", "integer", "3"],
    ["width_bucket(5.35, 0.024, 10.06, 5)", "integer", "3"],
    ["width_bucket(f, 0, 10, 5)", "integer", ["2", "0", null]],
    ["width_bucket(d, 0, 3, 3)", "integer", ["2", "3", "0"]],
    ["width_bucket(1, 0, 0, 5)", "!lower bound cannot equal upper bound"],
    ["width_bucket(1, 0, 10, 0)", "!count must be greater than zero"],
  ]);
});

test("upper, lower and initcap map case one character at a time; length counts characters, octet_length bytes", () => {
  checkAll([
    ["upper('héllo')", "text", "HÉLLO"],
    ["lower('ÀB')", "text", "àb"],
    ["upper(s)", "text", ["HELLO", "WORLD", null]],
    ["upper('ß')", "text", "ß"],
    ["upper(c)", "text", ["AB", "X", null]],
    ["upper(1)", "!function upper(integer) does not exist"],
    ["lower(v)", "text", ["ab ", "x", null]],
    ["initcap('hello wORLD-foo bar_baz')", "text", "Hello World-Foo Bar_Baz"],
    ["initcap(s)", "text", ["Hello", "World", null]],
    ["length('héllo')", "integer", "5"],
    ["char_length('héllo')", "integer", "5"],
    ["character_length(s)", "integer", ["5", "5", null]],
    ["length('')", "integer", "0"],
    ["length(c)", "integer", ["2", "1", null]],
    ["length(v)", "integer", ["3", "1", null]],
    ["length(byt)", "integer", ["2", "0", null]],
    ["length(1)", "!function length(integer) does not exist"],
    ["octet_length('héllo')", "integer", "6"],
    ["octet_length(c)", "integer", ["3", "3", null]],
    ["octet_length(byt)", "integer", ["2", "0", null]],
    ["bit_length('héllo')", "integer", "48"],
    ["bit_length(byt)", "integer", ["16", "0", null]],
  ]);
});

test("btrim, trim, ltrim and rtrim take a set of characters off the ends", () => {
  checkAll([
    ["btrim('  x  ')", "text", "x"],
    ["btrim('xyxaxy', 'xy')", "text", "a"],
    ["ltrim('xxaab', 'xa')", "text", "b"],
    ["rtrim('abb', 'b')", "text", "a"],
    ["ltrim('  a  ')", "text", "a  "],
    ["rtrim('  a  ')", "text", "  a"],
    ["trim(both 'x' from 'xxaxx')", "text", "a"],
    ["trim(leading 'x' from 'xxaxx')", "text", "axx"],
    ["trim(trailing from '  a  ')", "text", "  a"],
    ["trim('  a  ')", "text", "a"],
    ["btrim(c)", "text", ["ab", "x", null]],
    ["trim(s)", "text", ["hello", "World", null]],
  ]);
});

test("substr and substring count characters from 1; positions before 1 count against the length", () => {
  checkAll([
    ["substr('abc', 0, 2)", "text", "a"],
    ["substr('abc', -2)", "text", "abc"],
    ["substr('abc', -2, 4)", "text", "a"],
    ["substr('abc', 2)", "text", "bc"],
    ["substr('abc', 2, 5)", "text", "bc"],
    ["substr('abc', 1, 0)", "text", ""],
    ["substr('abc', 5)", "text", ""],
    ["substr('abc', 1, -1)", "!negative substring length not allowed"],
    ["substring('abcdef' from 2 for 3)", "text", "bcd"],
    ["substring('abcdef' from 3)", "text", "cdef"],
    ["substring('abcdef', 2)", "text", "bcdef"],
    ["substr(s, 2, 3)", "text", ["ell", "orl", null]],
    ["substr('héllo', 2, 2)", "text", "él"],
    /* the regular expression form: the match, or its first parenthesized subexpression */
    ["substring('abc' from 'b.')", "text", "bc"],
    ["substring('foobar' from 'o(.)')", "text", "o"],
  ]);
});

test("the regexp_ functions: PostgreSQL's preferred match, its subexpressions, the g and i flags, start and n", () => {
  checkAll([
    ["regexp_replace(s, 'l+', 'L')", "text", ["heLo", "WorLd", null]],
    ["regexp_replace(s, '[aeiou]', '_', 'g')", "text", ["h_ll_", "W_rld", null]],
    ["regexp_replace(s, 'O', '0', 'gi')", "text", ["hell0", "W0rld", null]],
    ["regexp_replace('abcabc', '(b)(c)', '[\\2\\1\\&]', 'g')", "text", "a[cbbc]a[cbbc]"],
    ["regexp_replace('abcabcabc', 'b', 'X', 2, 2)", "text", "abcaXcabc"],
    ["regexp_replace('abc', 'b', 'X', 0)", "!invalid value for parameter \"start\": 0"],
    ["regexp_replace('abc', 'b', 'X', 'z')", "!invalid regular expression option: \"z\""],
    ["regexp_match(s, '(.)l(.)')", "text[]", ["{e,l}", "{r,d}", null]],
    ["regexp_match('abcd', '(a|ab)(c|bcd)(d*)')", "text[]", "{ab,c,d}"],
    ["regexp_match('abc', 'b', 'g')", "!regexp_match() does not support the \"global\" option"],
    ["regexp_like(s, '^w', 'i')", "boolean", ["false", "true", null]],
    ["regexp_count(s, 'l')", "integer", ["2", "1", null]],
    ["regexp_instr(s, 'l', 1, 2)", "integer", ["4", "0", null]],
    ["regexp_substr(s, '[a-z]+')", "text", ["hello", "orld", null]],
    ["regexp_split_to_array('a,b,,c', ',')", "text[]", '{a,b,"",c}'],
    ["regexp_match('aa', '(a)\\1')", "refused"],
    ["regexp_like('aa', '(a)\\1')", "boolean", "true"],
  ]);
});

test("left, right, replace, repeat, lpad and rpad", () => {
  checkAll([
    ["left('abc', 2)", "text", "ab"],
    ["left('abc', -1)", "text", "ab"],
    ["left('abc', 5)", "text", "abc"],
    ["left(s, 3)", "text", ["hel", "Wor", null]],
    ["right('abc', 2)", "text", "bc"],
    ["right('abc', -1)", "text", "bc"],
    ["right('héllo', 3)", "text", "llo"],
    ["replace('aaa', 'a', 'b')", "text", "bbb"],
    ["replace('abc', '', 'x')", "text", "abc"],
    ["replace(s, 'l', 'L')", "text", ["heLLo", "WorLd", null]],
    ["replace('abcabc', 'bc', '')", "text", "aa"],
    ["repeat('ab', 3)", "text", "ababab"],
    ["repeat('ab', 0)", "text", ""],
    ["repeat('ab', -1)", "text", ""],
    ["repeat(s, 2)", "text", ["hellohello", "WorldWorld", null]],
    ["lpad('ab', 5, 'xy')", "text", "xyxab"],
    ["lpad('ab', 5)", "text", "   ab"],
    ["lpad('ab', 5, '')", "text", "ab"],
    ["lpad('héllo', 7, 'é')", "text", "ééhéllo"],
    ["rpad('ab', 1, 'x')", "text", "a"],
    ["rpad('ab', -1)", "text", ""],
    ["rpad(s, 7, '*')", "text", ["hello**", "World**", null]],
  ]);
});

test("concat and concat_ws skip NULLs and write each value as its output function does (a boolean is t or f)", () => {
  checkAll([
    ["concat('a', NULL, 'b')", "text", "ab"],
    ["concat(1, true, 2.50, NULL)", "text", "1t2.50"],
    ["concat(NULL)", "text", ""],
    ["concat(dt, ' ', ts)", "text", ["2024-01-31 2024-03-05 14:07:09.123456", "2024-02-29 2024-03-05 00:07:09", " "]],
    ["concat(f)", "text", ["2.5", "-2.5", ""]],
    ["concat(iv)", "text", ["1 day 02:00:00", "-3 mons", ""]],
    ["concat(byt)", "text", ["\\x4142", "\\x", ""]],
    ["concat(bo)", "text", ["t", "f", ""]],
    ["concat(tz)", "text", ["2024-03-05 14:07:09.123456+00", "2024-03-05 00:07:09+00", ""]],
    ["concat_ws('-', 'a', NULL, 'b')", "text", "a-b"],
    ["concat_ws(NULL, 'a')", "text", null],
    ["concat_ws(',', a, s, d)", "text", ["7,hello,1.50", "World,2.25", "3,-0.10"]],
  ]);
  /* with no argument there is no such function (the words are below) */
  checkAll([["concat()", "!function concat() does not exist"], ["concat_ws('-')", "!function concat_ws(unknown) does not exist"]], true);
});

test("concat writes a char(n) with its blanks, as bpchar's output function does", () => {
  check(["concat(c, '|')", "text", ["ab |", "x  |", "|"]]);
});

test("concat with too few arguments says the function does not exist", () => {
  checkAll([["concat()", "!function concat() does not exist"], ["concat_ws('-')", "!function concat_ws(unknown) does not exist"]]);
});

test("strpos, position, translate, ascii, chr and reverse work in characters", () => {
  checkAll([
    ["strpos('abcb', 'b')", "integer", "2"],
    ["strpos('abc', '')", "integer", "1"],
    ["strpos('abc', 'x')", "integer", "0"],
    ["strpos('héllo', 'l')", "integer", "3"],
    ["strpos(s, 'o')", "integer", ["5", "2", null]],
    ["position('b' in 'abcb')", "integer", "2"],
    ["position('' in 'abc')", "integer", "1"],
    ["translate('abcabc', 'ab', 'xy')", "text", "xycxyc"],
    ["translate('abc', 'abc', 'x')", "text", "x"],
    ["translate('abc', 'x', 'abc')", "text", "abc"],
    ["translate(s, 'lo', '01')", "text", ["he001", "W1r0d", null]],
    ["translate('aab', 'aa', 'xy')", "text", "xxb"],
    ["ascii('A')", "integer", "65"],
    ["ascii('')", "integer", "0"],
    ["ascii('é')", "integer", "233"],
    ["ascii(s)", "integer", ["104", "87", null]],
    ["chr(65)", "text", "A"],
    ["chr(233)", "text", "é"],
    ["chr(128512)", "text", "\u{1F600}"],
    ["chr(0)", "!null character not permitted"],
    ["chr(1114112)", "!requested character too large for encoding: 1114112"],
    ["reverse('abc')", "text", "cba"],
    ["reverse('héllo')", "text", "olléh"],
    ["reverse(s)", "text", ["olleh", "dlroW", null]],
  ]);
  checkAll([["chr(-1)", "!character number must be positive"], ["chr(55296)", "!requested character not valid for encoding: 55296"]], true);
});

test("chr's errors for a negative number and a surrogate", () => {
  checkAll([["chr(-1)", "!character number must be positive"], ["chr(55296)", "!requested character not valid for encoding: 55296"]]);
});

test("split_part, starts_with, md5 and to_hex", () => {
  checkAll([
    ["split_part('a,b,c', ',', 2)", "text", "b"],
    ["split_part('a,b,c', ',', -1)", "text", "c"],
    ["split_part('a,b,c', ',', 4)", "text", ""],
    ["split_part('a,b,c', ',', -4)", "text", ""],
    ["split_part('a,b,c', ',', 0)", "!field position must not be zero"],
    ["split_part('abc', '', 1)", "text", "abc"],
    ["split_part('', ',', 1)", "text", ""],
    ["split_part('a,b', '', -1)", "text", "a,b"],
    ["split_part(s, 'l', 2)", "text", ["", "d", null]],
    ["starts_with('abc', 'ab')", "boolean", "true"],
    ["starts_with('abc', '')", "boolean", "true"],
    ["starts_with(s, 'h')", "boolean", ["true", "false", null]],
    ["md5('abc')", "text", "900150983cd24fb0d6963f7d28e17f72"],
    ["md5('')", "text", "d41d8cd98f00b204e9800998ecf8427e"],
    ["md5(s)", "text", ["5d41402abc4b2a76b9719d911017c592", "f5a7924e621e84c9280a9a27e1bcb7f6", null]],
    ["md5(byt)", "text", ["b86fc6b051f63d73de262d4c34e3a0a9", "d41d8cd98f00b204e9800998ecf8427e", null]],
    ["to_hex(255)", "text", "ff"],
    ["to_hex(-1)", "text", "ffffffff"],
    ["to_hex(-1::bigint)", "text", "ffffffffffffffff"],
    ["to_hex(2147483647)", "text", "7fffffff"],
    ["to_hex(a)", "text", ["7", null, "3"]],
    ["to_hex(bg)", "text", ["20000000000001", "ffffffffffffffff", null]],
    ["to_hex(1.5)", "!function to_hex(numeric) does not exist"],
  ]);
  /* fxMd5 over bytes, as md5(bytea) */
  assert.deepEqual(Array.from(fxMd5(new TextEncoder().encode("abc")), (x) => x.toString(16).padStart(2, "0")).join(""), "900150983cd24fb0d6963f7d28e17f72");
});

test("now() is the run's timestamp with time zone", () => {
  const b = bind("now()");
  assert.equal(typeText(b.type), "timestamp with time zone");
  assert.equal(b.fn(0), NOW.timestamp);
});

test("EXTRACT is numeric, date_part double precision; both read a date, a timestamp, a time or an interval", () => {
  checkAll([
    ["extract(year from dt)", "numeric", ["2024", "2024", null]],
    ["extract(month from ts)", "numeric", ["3", "3", null]],
    ["extract(epoch from ts)", "numeric", ["1709647629.123456", "1709597229.000000", null]],
    ["extract(epoch from dt)", "numeric", ["1706659200", "1709164800", null]],
    ["extract(epoch from tz)", "numeric", ["1709647629.123456", "1709597229.000000", null]],
    ["extract(dow from dt)", "numeric", ["3", "4", null]],
    ["extract(isodow from dt)", "numeric", ["3", "4", null]],
    ["extract(week from dt)", "numeric", ["5", "9", null]],
    ["extract(week from date '2021-01-01')", "numeric", "53"],
    ["extract(isoyear from date '2024-12-30')", "numeric", "2025"],
    ["extract(doy from dt)", "numeric", ["31", "60", null]],
    ["extract(quarter from dt)", "numeric", ["1", "1", null]],
    ["extract(century from dt)", "numeric", ["21", "21", null]],
    ["extract(millennium from dt)", "numeric", ["3", "3", null]],
    ["extract(decade from dt)", "numeric", ["202", "202", null]],
    ["extract(julian from dt)", "numeric", ["2460341", "2460370", null]],
    ["extract(second from ts)", "numeric", ["9.123456", "9.000000", null]],
    ["extract(milliseconds from ts)", "numeric", ["9123.456", "9000.000", null]],
    ["extract(microseconds from ts)", "numeric", ["9123456", "9000000", null]],
    ["extract(hour from tz)", "numeric", ["14", "0", null]],
    ["extract(timezone from tz)", "numeric", ["0", "0", null]],
    ["extract(minute from time '10:20:30')", "numeric", "20"],
    ["extract(day from iv)", "numeric", ["1", "0", null]],
    ["extract(month from iv)", "numeric", ["0", "-3", null]],
    ["extract(epoch from iv)", "numeric", ["93600.000000", "-7776000.000000", null]],
    ["date_part('year', dt)", "double precision", ["2024", "2024", null]],
    ["date_part('epoch', ts)", "double precision", ["1709647629.123456", "1709597229", null]],
    ["date_part('dow', ts)", "double precision", ["2", "2", null]],
    ["date_part('second', ts)", "double precision", ["9.123456", "9", null]],
    ["date_part('month', iv)", "double precision", ["0", "-3", null]],
  ]);
  /* EXTRACT(JULIAN FROM a timestamp) (PostgreSQL: 2460375.58830004000000000000) and a field PostgreSQL reads per row are refused */
  checkAll([["extract(julian from ts)", "refused"], ["date_part(s, ts)", "refused"], ["date_trunc(s, ts)", "refused"]]);
});

test("an EXTRACT unit a type has no answer for raises for each non-NULL row, not over no rows", () => {
  checkAll([
    ["extract(hour from dt)", "numeric", ["!unit \"hour\" not supported for type date", "!unit \"hour\" not supported for type date", null]],
    ["extract(foo from ts)", "numeric", ["!unit \"foo\" not recognized for type timestamp without time zone", "!unit \"foo\" not recognized for type timestamp without time zone", null]],
    ["date_trunc('fortnight', ts)", "timestamp", ["!unit \"fortnight\" not recognized for type timestamp without time zone", "!unit \"fortnight\" not recognized for type timestamp without time zone", null]],
  ]);
});

test("EXTRACT, date_part and date_trunc of an unknown literal are ambiguous", () => {
  checkAll([
    ["extract(year from '2024-05-06')", "!function pg_catalog.extract(unknown, unknown) is not unique"],
    ["date_part('day', '2024-05-06')", "!function date_part(unknown, unknown) is not unique"],
    ["date_trunc('minute', '2024-03-05 14:07:09')", "!function date_trunc(unknown, unknown) is not unique"],
  ]);
});

test("date_trunc keeps a timestamp's type, reads a date as timestamp with time zone, and truncates an interval", () => {
  checkAll([
    ["date_trunc('month', ts)", "timestamp", ["2024-03-01 00:00:00", "2024-03-01 00:00:00", null]],
    ["date_trunc('week', ts)", "timestamp", ["2024-03-04 00:00:00", "2024-03-04 00:00:00", null]],
    ["date_trunc('millisecond', ts)", "timestamp", ["2024-03-05 14:07:09.123", "2024-03-05 00:07:09", null]],
    ["date_trunc('microseconds', ts)", "timestamp", ["2024-03-05 14:07:09.123456", "2024-03-05 00:07:09", null]],
    ["date_trunc('decade', ts)", "timestamp", ["2020-01-01 00:00:00", "2020-01-01 00:00:00", null]],
    ["date_trunc('century', ts)", "timestamp", ["2001-01-01 00:00:00", "2001-01-01 00:00:00", null]],
    ["date_trunc('millennium', ts)", "timestamp", ["2001-01-01 00:00:00", "2001-01-01 00:00:00", null]],
    ["date_trunc('quarter', dt)", "timestamp with time zone", ["2024-01-01 00:00:00+00", "2024-01-01 00:00:00+00", null]],
    ["date_trunc('hour', tz)", "timestamp with time zone", ["2024-03-05 14:00:00+00", "2024-03-05 00:00:00+00", null]],
    ["date_trunc('day', iv)", "interval", ["1 day", "-3 mons", null]],
    ["date_trunc('year', iv)", "interval", ["00:00:00", "00:00:00", null]],
    ["date_trunc('week', iv)", "interval", ["!unit \"week\" not supported for type interval", "!unit \"week\" not supported for type interval", null]],
  ]);
});

test("make_date, make_timestamp, justify_days and justify_hours", () => {
  checkAll([
    ["make_date(2024, 2, 29)", "date", "2024-02-29"],
    ["make_date(2023, 2, 29)", "!date field value out of range: 2023-02-29"],
    ["make_date(0, 1, 1)", "!date field value out of range: 0-01-01"],
    ["make_date(a, b, 1)", "date", ["0007-02-01", null, "!date field value out of range: 3-00-01"]],
    ["make_timestamp(2024, 3, 5, 14, 7, 9.5)", "timestamp", "2024-03-05 14:07:09.5"],
    ["make_timestamp(2024, 1, 1, 0, 0, 60)", "timestamp", "2024-01-01 00:01:00"],
    ["justify_days(interval '35 days')", "interval", "1 mon 5 days"],
    ["justify_days(interval '-35 days')", "interval", "-1 mons -5 days"],
    ["justify_days(iv)", "interval", ["1 day 02:00:00", "-3 mons", null]],
    ["justify_days(a)", "!function justify_days(integer) does not exist"],
    ["justify_hours(interval '27 hours')", "interval", "1 day 03:00:00"],
    ["justify_hours(interval '1 day -1 hour')", "interval", "23:00:00"],
    ["justify_hours(interval '-27 hours')", "interval", "-1 days -03:00:00"],
    ["justify_hours(iv)", "interval", ["1 day 02:00:00", "-3 mons", null]],
  ]);
  checkAll([
    ["make_timestamp(2024, 3, 5, 25, 0, 0)", "!time field value out of range: 25:00:00"],
    ["make_timestamp(2024, 3, 5, 14, 7, f)", "timestamp", ["2024-03-05 14:07:02.5", "!time field value out of range: 14:07:-2.5", null]],
  ], true);
});

test("make_date before year 1 is a BC date", () => {
  check(["make_date(-44, 3, 15)", "date", "0044-03-15 BC"]);
});

test("make_timestamp's time errors name the time", () => {
  checkAll([
    ["make_timestamp(2024, 3, 5, 25, 0, 0)", "!time field value out of range: 25:00:00"],
    ["make_timestamp(2024, 3, 5, 14, 7, f)", "timestamp", ["2024-03-05 14:07:02.5", "!time field value out of range: 14:07:-2.5", null]],
  ]);
});

test("to_char of a timestamp or a date: PostgreSQL's template patterns", () => {
  checkAll([
    ["to_char(ts, 'YYYY-MM-DD HH24:MI:SS')", "text", ["2024-03-05 14:07:09", "2024-03-05 00:07:09", null]],
    ["to_char(ts, 'Mon DD, YYYY')", "text", ["Mar 05, 2024", "Mar 05, 2024", null]],
    ["to_char(dt, 'FMDD FMMonth YYYY')", "text", ["31 January 2024", "29 February 2024", null]],
    ["to_char(ts, 'HH12:MI:SS AM')", "text", ["02:07:09 PM", "12:07:09 AM", null]],
    ["to_char(ts, 'HH:MI:SS pm')", "text", ["02:07:09 pm", "12:07:09 am", null]],
    ["to_char(ts, 'US')", "text", ["123456", "000000", null]],
    ["to_char(ts, 'MS')", "text", ["123", "000", null]],
    ["to_char(ts, 'Day Dy D')", "text", ["Tuesday   Tue 3", "Tuesday   Tue 3", null]],
    ["to_char(dt, 'IYYY-IW-ID')", "text", ["2024-05-3", "2024-09-4", null]],
    ["to_char(ts, 'Q WW W J')", "text", ["1 10 1 2460375", "1 10 1 2460375", null]],
    ["to_char(tz, 'YYYY-MM-DD HH24:MI:SS TZ OF')", "text", ["2024-03-05 14:07:09 UTC +00", "2024-03-05 00:07:09 UTC +00", null]],
    ["to_char(ts, '\"quoted\" YYYY')", "text", ["quoted 2024", "quoted 2024", null]],
    ["to_char(dt, 'DDD')", "text", ["031", "060", null]],
    ["to_char(ts, 'MONTH')", "text", ["MARCH    ", "MARCH    ", null]],
    ["to_char(ts, 'month')", "text", ["march    ", "march    ", null]],
    ["to_char(ts, 'DAY day')", "text", ["TUESDAY   tuesday  ", "TUESDAY   tuesday  ", null]],
    ["to_char(ts, 'YYYYth DDth')", "text", ["2024th 05th", "2024th 05th", null]],
    ["to_char(ts, 'FMDDTH')", "text", ["5TH", "5TH", null]],
    ["to_char(ts, 'SSSS')", "text", ["50829", "429", null]],
    ["to_char(ts, 'SSSSS')", "text", ["50829", "429", null]],
    ["to_char(ts, 'FF1 FF3 FF6')", "text", ["1 123 123456", "0 000 000000", null]],
    ["to_char(ts, 'Y,YYY YYY YY Y')", "text", ["2,024 024 24 4", "2,024 024 24 4", null]],
    ["to_char(ts, 'CC')", "text", ["21", "21", null]],
    ["to_char(ts, 'BC AD b.c. a.d.')", "text", ["AD AD a.d. a.d.", "AD AD a.d. a.d.", null]],
    ["to_char(ts, 'RM rm')", "text", ["III  iii ", "III  iii ", null]],
    ["to_char(dt, 'YYYY-MM-DD HH24')", "text", ["2024-01-31 00", "2024-02-29 00", null]],
    ["to_char(ts, 'X YYYY \\\\ q')", "text", ["X 2024 \\\\ 1", "X 2024 \\\\ 1", null]],
    ["to_char(ts, 'FMHH12 FMMI')", "text", ["2 7", "12 7", null]],
    ["to_char(s, 'YYYY')", "!function to_char(text, unknown) does not exist"],
    /* a number's to_char writes its template's number patterns (number-template.test.js has the rest) */
    ["to_char(1.5, '9.9')", "text", " 1.5"],
    ["to_char(a, '999')", "text", ["   7", null, "   3"]],
    ["to_char(a, 'L999')", "refused"],
  ]);
});

test("to_char's TZH:TZM of a timestamp is the session zone's offset", () => {
  check(["to_char(ts, 'TZH:TZM')", "text", ["+00:00", "+00:00", null]]);
});

test("to_char with an empty template is NULL", () => {
  check(["to_char(ts, '')", "text", null]);
});

test("to_char of an interval is PostgreSQL's (or refused), never 'does not exist'", () => {
  /* SELECT to_char(iv, 'HH24'): 02, 00 */
  const b = (() => { try { return bind("to_char(iv, 'HH24')"); } catch (e) { assert.equal(e.name, "SqlRefusal", e.message); return null; } })();
  if (b) assert.deepEqual([0, 1, 2].map((r) => rowText(b, r)), ["02", "00", null]);
});

test("the SP suffix writes the plain number, as PostgreSQL (which has no spell mode) does", () => {
  const b = bind("to_char(ts, 'DDSP')");
  assert.equal(rowText(b, 0), "05");
});

test("to_date reads PostgreSQL's template patterns and returns a date", () => {
  checkAll([
    ["to_date('2024-03-05', 'YYYY-MM-DD')", "date", "2024-03-05"],
    ["to_date('05 Mar 2024', 'DD Mon YYYY')", "date", "2024-03-05"],
    ["to_date('5 march 2024', 'DD month YYYY')", "date", "2024-03-05"],
    ["to_date('20240305', 'YYYYMMDD')", "date", "2024-03-05"],
    ["to_date('24-03-05', 'YY-MM-DD')", "date", "2024-03-05"],
    ["to_date('2024-03-05 junk', 'YYYY-MM-DD')", "date", "2024-03-05"],
    ["to_date('2024-02-30', 'YYYY-MM-DD')", "!date/time field value out of range: \"2024-02-30\""],
    ["to_date('2024-13-01', 'YYYY-MM-DD')", "!date/time field value out of range: \"2024-13-01\""],
    ["to_date('x', 'YYYY')", "!invalid value \"x\" for \"YYYY\""],
    /* forms not run: DDD (PostgreSQL: to_date('2024 065', 'YYYY DDD') 2024-03-05) and no year (to_date('03/05', 'MM/DD') 0001-03-05 BC) */
    ["to_date('2024 065', 'YYYY DDD')", "refused"],
    ["to_date('03/05', 'MM/DD')", "refused"],
  ]);
  check(["to_date(s, 'YYYY')", "date", ["!invalid value \"hell\" for \"YYYY\"", "!invalid value \"Worl\" for \"YYYY\"", null]], true);
});

test("to_date's error quotes the four characters YYYY read", () => {
  check(["to_date(s, 'YYYY')", "date", ["!invalid value \"hell\" for \"YYYY\"", "!invalid value \"Worl\" for \"YYYY\"", null]]);
});

test("to_timestamp reads a template or seconds since the epoch, and returns a timestamp with time zone", () => {
  checkAll([
    ["to_timestamp(0)", "timestamp with time zone", "1970-01-01 00:00:00+00"],
    ["to_timestamp(1700000000.5)", "timestamp with time zone", "2023-11-14 22:13:20.5+00"],
    ["to_timestamp('1700000000')", "timestamp with time zone", "2023-11-14 22:13:20+00"],
    ["to_timestamp(f)", "timestamp with time zone", ["1970-01-01 00:00:02.5+00", "1969-12-31 23:59:57.5+00", null]],
    ["to_timestamp(a)", "timestamp with time zone", ["1970-01-01 00:00:07+00", null, "1970-01-01 00:00:03+00"]],
    ["to_timestamp(s)", "!function to_timestamp(text) does not exist"],
    ["to_timestamp('2024-03-05 14:07:09', 'YYYY-MM-DD HH24:MI:SS')", "timestamp with time zone", "2024-03-05 14:07:09+00"],
    ["to_timestamp('2024-03-05 02:07:09 PM', 'YYYY-MM-DD HH:MI:SS AM')", "timestamp with time zone", "2024-03-05 14:07:09+00"],
    ["to_timestamp('05/03/2024', 'DD/MM/YYYY')", "timestamp with time zone", "2024-03-05 00:00:00+00"],
    ["to_timestamp('2024-03-05 14:07:09.123', 'YYYY-MM-DD HH24:MI:SS.MS')", "timestamp with time zone", "2024-03-05 14:07:09.123+00"],
    ["to_timestamp('2024-03-05 14:07:09.123456', 'YYYY-MM-DD HH24:MI:SS.US')", "timestamp with time zone", "2024-03-05 14:07:09.123456+00"],
    ["to_timestamp('2024-03-05 25:00', 'YYYY-MM-DD HH24:MI')", "!date/time field value out of range: \"2024-03-05 25:00\""],
    /* an infinite timestamp (PostgreSQL: to_timestamp('Infinity') infinity) is not run */
    ["to_timestamp('Infinity')", "refused"],
  ]);
});

const V = "WITH v(i, n, f, s, bo, bg, iv) AS (VALUES (1, 1.50, 2.5::float8, 'b', true, 9007199254740993::bigint, interval '1 day'), "
  + "(2, 2.25, -1.0::float8, 'a', false, 1::bigint, interval '2 hours'), (2, NULL::numeric, NULL::float8, NULL, NULL, NULL::bigint, NULL::interval), "
  + "(5, -0.10, 4::float8, 'c', true, 3::bigint, interval '1 mon')) ";

test("count, sum, avg, min and max: bigint counts and int sums, numeric sums of bigint and avg of integers", async () => {
  assert.deepEqual(await run(V + "SELECT count(*) AS c_star, count(n) AS c_n, sum(i) AS sum_i, sum(n) AS sum_n, sum(f) AS sum_f, sum(bg) AS sum_bg, sum(iv) AS sum_iv FROM v"), {
    cols: ["c_star:bigint", "c_n:bigint", "sum_i:bigint", "sum_n:numeric", "sum_f:double precision", "sum_bg:numeric", "sum_iv:interval"],
    rows: [["4", "3", "10", "3.65", "5.5", "9007199254740997", "1 mon 1 day 02:00:00"]],
  });
  assert.deepEqual(await run(V + "SELECT avg(i) AS avg_i, avg(n) AS avg_n, avg(f) AS avg_f, avg(bg) AS avg_bg, avg(iv) AS avg_iv, min(s) AS min_s, max(s) AS max_s, min(n) AS min_n, max(f) AS max_f, min(iv) AS min_iv FROM v"), {
    cols: ["avg_i:numeric", "avg_n:numeric", "avg_f:double precision", "avg_bg:numeric", "avg_iv:interval", "min_s:text", "max_s:text", "min_n:numeric", "max_f:double precision", "min_iv:interval"],
    rows: [["2.5000000000000000", "1.21666666666666666667", "1.8333333333333333", "3002399751580332.3333", "10 days 08:40:00", "a", "c", "-0.10", "4", "02:00:00"]],
  });
  assert.deepEqual(await run("SELECT sum(x) AS a1 FROM (VALUES (9223372036854775807::bigint), (1::bigint)) w(x)"), { cols: ["a1:numeric"], rows: [["9223372036854775808"]] });
  assert.deepEqual(await run("SELECT sum(x) AS a1, avg(x) AS a2 FROM (VALUES (2147483647), (2147483647)) w(x)"), { cols: ["a1:bigint", "a2:numeric"], rows: [["4294967294", "2147483647.00000000"]] });
  assert.deepEqual(await run("SELECT sum(x) AS a1, avg(x) AS a2, max(x) AS a3, var_samp(x) AS a4 FROM (VALUES (1.5::real), (2.25::real)) v(x)"),
    { cols: ["a1:real", "a2:double precision", "a3:real", "a4:double precision"], rows: [["3.75", "1.875", "2.25", "0.28125"]] });
  assert.deepEqual(await run("SELECT min(x) AS a1, max(x) AS a2 FROM (VALUES (date '2024-01-31'), (date '2023-12-01')) v(x)"), { cols: ["a1:date", "a2:date"], rows: [["2023-12-01", "2024-01-31"]] });
  assert.deepEqual(await run(V + "SELECT any_value(s) AS a1, count(DISTINCT i) AS a2, sum(DISTINCT i) AS a3, string_agg(DISTINCT s, '-') AS a4 FROM v"),
    { cols: ["a1:text", "a2:bigint", "a3:bigint", "a4:text"], rows: [["b", "3", "8", "a-b-c"]] });
});

test("stddev and variance are the sample ones, exact over integers and numeric, double precision over floats", async () => {
  assert.deepEqual(await run(V + "SELECT stddev(i) AS a1, stddev_samp(i) AS a2, stddev_pop(i) AS a3, variance(i) AS a4, var_samp(i) AS a5, var_pop(i) AS a6, stddev(n) AS a7, variance(f) AS a8, var_pop(f) AS a9, stddev_pop(n) AS a10 FROM v"), {
    cols: ["a1:numeric", "a2:numeric", "a3:numeric", "a4:numeric", "a5:numeric", "a6:numeric", "a7:numeric", "a8:double precision", "a9:double precision", "a10:numeric"],
    rows: [["1.7320508075688773", "1.7320508075688773", "1.5000000000000000", "3.0000000000000000", "3.0000000000000000", "2.2500000000000000", "1.2003471720020560", "6.583333333333334", "4.388888888888889", "0.98007936186594377014"]],
  });
  assert.deepEqual(await run("SELECT stddev(x) AS a1, variance(x) AS a2, stddev_pop(x) AS a3, var_pop(x) AS a4 FROM (VALUES (1), (2), (2), (5)) w(x)"),
    { cols: ["a1:numeric", "a2:numeric", "a3:numeric", "a4:numeric"], rows: [["1.7320508075688773", "3.0000000000000000", "1.5000000000000000", "2.2500000000000000"]] });
  /* one row: the sample statistics are NULL, the population ones 0 */
  assert.deepEqual(await run(V + "SELECT stddev(i) AS a1, var_pop(i) AS a2, stddev_samp(f) AS a3, covar_samp(f, i) AS a4, covar_pop(f, i) AS a5 FROM v WHERE i = 1"),
    { cols: ["a1:numeric", "a2:numeric", "a3:double precision", "a4:double precision", "a5:double precision"], rows: [[null, "0", null, null, "0"]] });
});

test("corr, covar_* and regr_* over (y, x) pairs, in double precision", async () => {
  assert.deepEqual(await run(V + "SELECT corr(f, i) AS a1, covar_samp(f, i) AS a2, covar_pop(f, i) AS a3, regr_slope(f, i) AS a4, regr_intercept(f, i) AS a5, regr_r2(f, i) AS a6, regr_count(f, i) AS a7, regr_avgx(f, i) AS a8, regr_avgy(f, i) AS a9, regr_sxx(f, i) AS a10, regr_syy(f, i) AS a11, regr_sxy(f, i) AS a12 FROM v"), {
    cols: ["a1:double precision", "a2:double precision", "a3:double precision", "a4:double precision", "a5:double precision", "a6:double precision", "a7:bigint", "a8:double precision", "a9:double precision", "a10:double precision", "a11:double precision", "a12:double precision"],
    rows: [["0.5460756694875095", "2.9166666666666665", "1.9444444444444444", "0.6730769230769231", "0.038461538461538325", "0.2981986368062317", "3", "2.6666666666666665", "1.8333333333333333", "8.666666666666666", "13.166666666666666", "5.833333333333333"]],
  });
});

test("bool_and, bool_or, every, bit_and, bit_or, bit_xor, string_agg and array_agg", async () => {
  assert.deepEqual(await run(V + "SELECT bool_and(bo) AS a1, bool_or(bo) AS a2, every(bo) AS a3, bit_and(i) AS a4, bit_or(i) AS a5, bit_xor(i) AS a6, string_agg(s, ',' ORDER BY s) AS a7, array_agg(s ORDER BY i, s) AS a8, array_agg(n ORDER BY n DESC) AS a9 FROM v"), {
    cols: ["a1:boolean", "a2:boolean", "a3:boolean", "a4:integer", "a5:integer", "a6:integer", "a7:text", "a8:text[]", "a9:numeric[]"],
    rows: [["false", "true", "false", "0", "7", "4", "a,b,c", "{b,a,NULL,c}", "{NULL,2.25,1.50,-0.10}"]],
  });
  assert.deepEqual(await run("SELECT string_agg(s, ', ') AS a1, string_agg(s, NULL) AS a2 FROM (VALUES ('a'), (NULL), ('b')) v(s)"), { cols: ["a1:text", "a2:text"], rows: [["a, b", "ab"]] });
  assert.deepEqual(await run("SELECT bool_and(x) AS a1, bool_or(x) AS a2 FROM (VALUES (NULL::boolean), (NULL)) v(x)"), { cols: ["a1:boolean", "a2:boolean"], rows: [[null, null]] });
});

test("percentile_cont, percentile_disc and mode, WITHIN GROUP (ORDER BY ...)", async () => {
  assert.deepEqual(await run(V + "SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY i) AS a1, percentile_disc(0.5) WITHIN GROUP (ORDER BY i) AS a2, mode() WITHIN GROUP (ORDER BY i) AS a3, percentile_cont(0.25) WITHIN GROUP (ORDER BY f DESC) AS a4, percentile_disc(0.75) WITHIN GROUP (ORDER BY s) AS a5, percentile_cont(0.4) WITHIN GROUP (ORDER BY n) AS a6 FROM v"), {
    cols: ["a1:double precision", "a2:integer", "a3:integer", "a4:double precision", "a5:text", "a6:double precision"],
    rows: [["2", "2", "2", "3.25", "c", "1.1800000000000002"]],
  });
  assert.deepEqual(await run("SELECT mode() WITHIN GROUP (ORDER BY s DESC) AS a1, percentile_disc(0) WITHIN GROUP (ORDER BY s) AS a2, percentile_cont(1) WITHIN GROUP (ORDER BY x) AS a3 FROM (VALUES (1, 'a'), (2, 'b'), (3, 'b'), (4, 'a')) v(x, s)"),
    { cols: ["a1:text", "a2:text", "a3:double precision"], rows: [["b", "a", "4"]] });
  assert.equal(await run(V + "SELECT percentile_cont(1.5) WITHIN GROUP (ORDER BY i) AS a1 FROM v"), "!percentile value 1.5 is not between 0 and 1");
});

test("percentiles of many values come from the order kernels' selection, equal to a sort's", async () => {
  /* past SELECT_KERNEL_MIN values a percentile is selected in the kernels: the same answers as with JS sorting */
  const sql = "SELECT g % 3 AS k, percentile_cont(ARRAY[0, 0.25, 0.5, 0.9, 1]) WITHIN GROUP (ORDER BY (g * 7919) % 10007 / 4.0) AS c, " +
    "percentile_cont(0.3) WITHIN GROUP (ORDER BY (g * 31) % 1009 DESC) AS cd, percentile_disc(0.5) WITHIN GROUP (ORDER BY (g * 13) % 9973) AS d, " +
    "percentile_disc(ARRAY[0.1, 0.9]) WITHIN GROUP (ORDER BY 'v' || ((g * 17) % 5003)::text DESC) AS dt, " +
    "percentile_cont(0.5) WITHIN GROUP (ORDER BY CASE WHEN g % 10 = 0 THEN 'NaN'::float8 ELSE g END) AS nan " +
    "FROM generate_series(1, 60000) g GROUP BY 1 ORDER BY 1";
  const js = await run(sql);
  let selected = 0;
  installOrderRanker((bytes) => {
    const ranker = openKernelOrder(bytes);
    const select = ranker.select.bind(ranker);
    ranker.select = (...a) => { const got = select(...a); if (got) selected++; return got; };
    return ranker;
  });
  try {
    assert.deepEqual(await run(sql), js);
  } finally {
    installOrderRanker(null);
  }
  assert.equal(js.rows.length, 3);
  assert.ok(selected >= 12, "every group's percentiles were selected in the kernels: " + selected);
});

test("over no rows: count is 0, regr_count 0, everything else NULL", async () => {
  assert.deepEqual(await run(V + "SELECT count(*) AS a1, sum(i) AS a2, avg(i) AS a3, max(s) AS a4, string_agg(s, ',') AS a5, array_agg(i) AS a6, bool_and(bo) AS a7, stddev(i) AS a8, bit_or(i) AS a9, corr(f, i) AS a10, regr_count(f, i) AS a11 FROM v WHERE false"), {
    cols: ["a1:bigint", "a2:bigint", "a3:numeric", "a4:text", "a5:text", "a6:integer[]", "a7:boolean", "a8:numeric", "a9:integer", "a10:double precision", "a11:bigint"],
    rows: [["0", null, null, null, null, null, null, null, null, null, "0"]],
  });
});

test("an aggregate over a type it has no form for does not exist", async () => {
  const cases = [["sum(s)", "function sum(text) does not exist"], ["avg(s)", "function avg(text) does not exist"], ["min(bo)", "function min(boolean) does not exist"],
    ["bit_and(n)", "function bit_and(numeric) does not exist"], ["bool_and(i)", "function bool_and(integer) does not exist"], ["corr(s, i)", "function corr(text, integer) does not exist"]];
  for (const [call, msg] of cases) assert.equal(await run(V + "SELECT " + call + " AS a1 FROM v"), "!" + msg, call);
  /* PostgreSQL: function string_agg(integer, unknown) does not exist */
  assert.match(await run(V + "SELECT string_agg(i, ',') AS a1 FROM v"), /^!function string_agg\(integer, .*\) does not exist$/);
});

test("ranking and offset window functions", async () => {
  assert.deepEqual(await run(V + "SELECT i, s, row_number() OVER (ORDER BY i, s) AS rn, rank() OVER (ORDER BY i) AS rk, dense_rank() OVER (ORDER BY i) AS dr, percent_rank() OVER (ORDER BY i) AS pr, cume_dist() OVER (ORDER BY i) AS cd, ntile(3) OVER (ORDER BY i, s) AS nt FROM v ORDER BY i, s"), {
    cols: ["i:integer", "s:text", "rn:bigint", "rk:bigint", "dr:bigint", "pr:double precision", "cd:double precision", "nt:integer"],
    rows: [["1", "b", "1", "1", "1", "0", "0.25", "1"], ["2", "a", "2", "2", "2", "0.3333333333333333", "0.75", "1"], ["2", null, "3", "2", "2", "0.3333333333333333", "0.75", "2"], ["5", "c", "4", "4", "3", "1", "1", "3"]],
  });
  assert.deepEqual(await run(V + "SELECT i, s, lag(s) OVER (ORDER BY i, s) AS lg, lead(s, 2, 'z') OVER (ORDER BY i, s) AS ld, lag(i, 1, 0.5) OVER (ORDER BY i, s) AS lg2, nth_value(s, 2) OVER (ORDER BY i, s) AS nv, first_value(s) OVER (ORDER BY i, s) AS fv, last_value(s) OVER (ORDER BY i, s) AS lv, last_value(s) OVER (ORDER BY i, s ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS lv2 FROM v ORDER BY i, s"), {
    cols: ["i:integer", "s:text", "lg:text", "ld:text", "lg2:numeric", "nv:text", "fv:text", "lv:text", "lv2:text"],
    rows: [["1", "b", null, null, "0.5", null, "b", "b", "c"], ["2", "a", "b", "c", "1", "a", "b", "a", "c"], ["2", null, "a", "z", "2", "a", "b", null, "c"], ["5", "c", null, "z", "2", "a", "b", "c", "c"]],
  });
  assert.deepEqual(await run(V + "SELECT lag(s, -1) OVER (ORDER BY i, s) AS a1 FROM v ORDER BY i, s"), { cols: ["a1:text"], rows: [["a"], [null], ["c"], [null]] });
  assert.equal(await run(V + "SELECT ntile(0) OVER (ORDER BY i) AS a1 FROM v"), "!argument of ntile must be greater than zero");
  assert.equal(await run(V + "SELECT nth_value(s, 0) OVER (ORDER BY i) AS a1 FROM v"), "!argument of nth_value must be greater than zero");
});

test("aggregates over a window: partitions, the default frame and ROWS frames", async () => {
  assert.deepEqual(await run(V + "SELECT i, sum(i) OVER (PARTITION BY bo ORDER BY i) AS a1, avg(n) OVER (PARTITION BY bo) AS a2, count(*) OVER () AS a3, ntile(2) OVER (PARTITION BY bo ORDER BY i) AS a4 FROM v ORDER BY i, s"), {
    cols: ["i:integer", "a1:bigint", "a2:numeric", "a3:bigint", "a4:integer"],
    rows: [["1", "1", "0.70000000000000000000", "4", "1"], ["2", "2", "2.2500000000000000", "4", "1"], ["2", "2", null, "4", "1"], ["5", "6", "0.70000000000000000000", "4", "2"]],
  });
  assert.deepEqual(await run("SELECT x, s, sum(x) OVER (ORDER BY x) AS a1, max(s) OVER (ORDER BY x) AS a2, count(s) OVER (ORDER BY x) AS a3, avg(x) OVER (ORDER BY x ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS a4 FROM (VALUES (1, 'b'), (2, 'a'), (4, NULL)) v(x, s) ORDER BY x"), {
    cols: ["x:integer", "s:text", "a1:bigint", "a2:text", "a3:bigint", "a4:numeric"],
    rows: [["1", "b", "1", "b", "1", "1.5000000000000000"], ["2", "a", "3", "b", "2", "2.3333333333333333"], ["4", null, "7", "b", "2", "3.0000000000000000"]],
  });
});

/* PostgreSQL 18.6: special values have no scale, and a square root's start does not depend on a double holding its argument */
test("scale, min_scale and trim_scale of NaN and the infinities; sqrt of a numeric past double precision's range", () => {
  checkAll([
    ["scale(numeric 'NaN')", "integer", null],
    ["min_scale(numeric 'Infinity')", "integer", null],
    ["trim_scale(numeric '-Infinity')", "numeric", "-Infinity"],
    ["sqrt(1e400::numeric) = 1e200::numeric", "boolean", "true"],
  ]);
});

test("array_length, array_lower, array_upper, array_ndims, array_dims and cardinality, over any dimensions (#2)", () => {
  checkAll([
    ["array_length(ARRAY[1, 2, 3], 1)", "integer", "3"],
    ["array_length(ARRAY[]::int[], 1)", "integer", null],
    ["array_length(ARRAY[1], 2)", "integer", null],
    ["array_length(ARRAY[[1, 2, 3], [4, 5, 6]], 2)", "integer", "3"],
    ["array_lower('[0:1]={1,2}'::int[], 1)", "integer", "0"],
    ["array_upper('[0:1]={1,2}'::int[], 1)", "integer", "1"],
    ["array_upper(ARRAY[1], 2)", "integer", null],
    ["array_ndims(ARRAY[[1], [2]])", "integer", "2"],
    ["array_ndims(ARRAY[]::int[])", "integer", null],
    ["array_dims('[0:1][2:3]={{1,2},{3,4}}'::int[])", "text", "[0:1][2:3]"],
    ["cardinality(ARRAY['a', 'b'])", "integer", "2"],
    ["cardinality(ARRAY[[1, 2, 3], [4, 5, 6]])", "integer", "6"],
    ["cardinality(ARRAY[]::int[])", "integer", "0"],
    ["cardinality(1)", "!function cardinality(integer) does not exist"],
  ]);
});

/* the set-returning functions, as PostgreSQL 18.6 answers each statement (#2) */
test("set-returning functions: a row per value, in FROM and in the select list", async () => {
  assert.deepEqual(await run("SELECT generate_series(1, 7, 3) AS g"), { cols: ["g:integer"], rows: [["1"], ["4"], ["7"]] });
  assert.deepEqual(await run("SELECT g FROM generate_series(1.5, 2.5, 0.5) g"), { cols: ["g:numeric"], rows: [["1.5"], ["2.0"], ["2.5"]] });
  assert.deepEqual(await run("SELECT generate_series(1, 2, 0)"), "!step size cannot equal zero");
  assert.deepEqual(await run("SELECT unnest(ARRAY['a', NULL])"), { cols: ["unnest:text"], rows: [["a"], [null]] });
  assert.deepEqual(await run("SELECT regexp_matches('a1 b22', '([a-z])(\\d+)', 'g')"), { cols: ["regexp_matches:text[]"], rows: [["{a,1}"], ["{b,22}"]] });
  assert.deepEqual(await run("SELECT regexp_matches('abc', 'b', 'z')"), '!invalid regular expression option: "z"');
  assert.deepEqual(await run("SELECT regexp_split_to_table('a,,b', ',')"), { cols: ["regexp_split_to_table:text"], rows: [["a"], [""], ["b"]] });
});

test("every scalar, aggregate and window function of the library has a case in this file", () => {
  const src = readFileSync(new URL(import.meta.url), "utf-8").toLowerCase();
  const names = [...Object.keys(EX_FUNCS), ...Object.keys(EX_AGGS), ...Object.keys(EX_WINDOWS)];
  const missing = names.filter((n) => !new RegExp("\\b" + n.toLowerCase() + "\\s*\\(").test(src));
  assert.deepEqual(missing, [], "no case calls " + missing.join(", "));
});
