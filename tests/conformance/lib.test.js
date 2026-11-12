import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canonDecimal, classOfColumn, classOfTypeName, compareCell, compareResult, hasTopLevelOrderBy, normalizeSql, orderMode, parseGolden,
  parseStructSchema, parseTimestampText, renderTimestamp, selectAliases, splitSqlRanges, statementFeatures, wilson,
} from "./lib.mjs";

const GOLDEN = `-- Recorded by hand
-- command: none

-- !query
create temporary view t as select 1
-- !query schema
struct<>
-- !query output



-- !query
SELECT k, sum(v) FROM t GROUP BY k HAVING sum(v) > 2
-- !query schema
struct<k:string,sum(v):bigint,f(x, y):decimal(10,2)>
-- !query output
one\t6\t1.50
three\tNULL\t-0.10


-- !query
SELECT 1 / 0
-- !query schema
struct<>
-- !query output
org.apache.spark.SparkArithmeticException
{
  "errorClass" : "DIVIDE_BY_ZERO"
}


-- !query
SELECT ''
-- !query schema
struct<'':string>
-- !query output



`;

test("parseGolden: provenance, cases, schema fields, NULL cells, errors, and an empty-string row", () => {
  const g = parseGolden(GOLDEN);
  assert.deepEqual(g.provenance, ["-- Recorded by hand", "-- command: none"]);
  assert.equal(g.cases.length, 4);
  assert.equal(g.cases[0].sql, "create temporary view t as select 1");
  assert.deepEqual(g.cases[0].columns, []);
  assert.deepEqual(g.cases[0].rows, []);
  const c = g.cases[1];
  assert.deepEqual(c.columns, [{ name: "k", type: "string" }, { name: "sum(v)", type: "bigint" }, { name: "f(x, y)", type: "decimal(10,2)" }]);
  assert.deepEqual(c.rows, [["one", "6", "1.50"], ["three", null, "-0.10"]]);
  assert.equal(c.error, null);
  assert.equal(g.cases[2].error, "org.apache.spark.SparkArithmeticException");
  assert.deepEqual(g.cases[2].rows, []);
  /* one column and nothing printed: no rows, or one row with an empty cell; the format cannot tell, so the case says so */
  assert.deepEqual(g.cases[3].rows, []);
  assert.equal(g.cases[3].ambiguousEmpty, true);
  assert.equal(g.cases[0].ambiguousEmpty, false);
  assert.equal(compareResult({ cols: [col("x", "string", [])], n: 0 }, g.cases[3], "multiset", null).ok, true);
  assert.equal(compareResult({ cols: [col("x", "string", [""])], n: 1 }, g.cases[3], "multiset", null).ok, true);
  assert.equal(compareResult({ cols: [col("x", "string", ["a"])], n: 1 }, g.cases[3], "multiset", null).ok, false);
});

test("parseStructSchema: nested angle brackets, parentheses and quoted names stay in one field", () => {
  assert.deepEqual(parseStructSchema("struct<a:int,b:array<struct<x:int,y:string>>,map(1, 'a:b'):map<int,string>>"),
    [{ name: "a", type: "int" }, { name: "b", type: "array<struct<x:int,y:string>>" }, { name: "map(1, 'a:b')", type: "map<int,string>" }]);
  assert.deepEqual(parseStructSchema("struct<>"), []);
  /* names that are unbalanced quotes or contain a closing bracket, as `select '\''` and `select 'World :)'` produce */
  assert.deepEqual(parseStructSchema("struct<':string,\":string,Z:string>"), [{ name: "'", type: "string" }, { name: '"', type: "string" }, { name: "Z", type: "string" }]);
  assert.deepEqual(parseStructSchema("struct<World :):string>"), [{ name: "World :)", type: "string" }]);
});

test("type classes: golden type names and engine columns map to the same coarse classes", () => {
  assert.equal(classOfTypeName("bigint"), "integer");
  assert.equal(classOfTypeName("decimal(10,2)"), "decimal");
  assert.equal(classOfTypeName("double"), "float");
  assert.equal(classOfTypeName("timestamp_ntz"), "timestamp");
  assert.equal(classOfTypeName("varchar(10)"), "string");
  assert.equal(classOfColumn({ type: { t: "bigint" } }), "integer");
  assert.equal(classOfColumn({ spec: { kind: "number", label: "int32" } }), "integer");
  assert.equal(classOfColumn({ spec: { kind: "number", label: "double" } }), "float");
  assert.equal(classOfColumn({ spec: { kind: "number", label: "decimal(10,2)", decimal: true } }), "decimal");
  assert.equal(classOfColumn({ spec: { kind: "temporal", sub: "date" } }), "date");
  assert.equal(classOfTypeName("void"), "null");
  /* an all-null column matches any class, and a void golden column matches any engine type */
  assert.equal(compareResult({ cols: [col("b", "string", [null, null])], n: 2 }, golden("struct<b:void>", [[null], [null]]), "multiset", ["b"]).ok, true);
  assert.equal(compareResult({ cols: [col("b", "string", [null])], n: 1 }, golden("struct<b:int>", [[null]]), "multiset", ["b"]).ok, true);
});

test("compareCell: float tolerance, exact integers, numerics with their scale, NULL versus empty string, timestamps to the microsecond", () => {
  assert.equal(compareCell(0.1 + 0.2, "0.3", "float"), null);
  assert.notEqual(compareCell(0.3001, "0.3", "float"), null);
  assert.equal(compareCell(Number.NaN, "NaN", "float"), null);
  assert.equal(compareCell(7n, "7", "integer"), null);
  assert.notEqual(compareCell(7, "8", "integer"), null);
  /* PostgreSQL's numeric carries its scale: 1.50 is written 1.50, and 1.5 is a different answer */
  assert.equal(compareCell("1.50", "1.50", "decimal"), null);
  assert.notEqual(compareCell("1.50", "1.5", "decimal"), null);
  assert.notEqual(compareCell("0.3333", "0.33333333333333333333", "decimal"), null);
  assert.equal(compareCell(7, "7", "decimal"), null);
  assert.notEqual(compareCell(null, "", "string"), null);
  assert.notEqual(compareCell("", null, "string"), null);
  assert.equal(compareCell("", "", "string"), null);
  const ms = Date.UTC(2024, 0, 31, 10, 20, 30) + 0.123456 * 1000;
  assert.equal(compareCell(ms, "2024-01-31 10:20:30.123456", "timestamp"), null);
  assert.notEqual(compareCell(ms, "2024-01-31 10:20:30.123457", "timestamp"), null);
  assert.equal(compareCell(Date.UTC(2024, 1, 29), "2024-02-29", "date"), null);
  assert.equal(compareCell(true, "true", "bool"), null);
  /* PostgreSQL's spellings: a timestamptz in the session's UTC, an interval, an array, a bytea */
  assert.equal(compareCell(Date.UTC(2024, 1, 29, 13, 45), "2024-02-29 13:45:00+00", "timestamp"), null);
  assert.equal(compareCell({ months: 14, days: 3, ms: 7200000 }, "1 year 2 mons 3 days 02:00:00", "interval"), null);
  assert.equal(compareCell(["a", null, "b c"], '{a,NULL,"b c"}', "array:string"), null);
  assert.equal(compareCell([1, 2], "{1,2}", "array:integer"), null);
  assert.equal(compareCell(Uint8Array.of(0x41, 0xff), "\\x41ff", "binary"), null);
});

test("type classes read PostgreSQL's type names", () => {
  assert.equal(classOfTypeName("text[]"), "array:string");
  assert.equal(classOfTypeName("integer[]"), "array:integer");
  assert.equal(classOfTypeName("timestamp with time zone"), "timestamp");
  assert.equal(classOfTypeName("time without time zone"), "time");
  assert.equal(classOfTypeName("double precision"), "float");
  assert.equal(classOfTypeName("character varying"), "string");
  assert.equal(classOfTypeName("numeric"), "decimal");
  assert.equal(classOfTypeName("bytea"), "binary");
});

test("renderTimestamp and parseTimestampText agree, a timestamptz's +00 included", () => {
  const ms = Date.UTC(2023, 11, 31, 23, 59, 59) + 500;
  assert.equal(renderTimestamp(ms), "2023-12-31 23:59:59.5");
  assert.equal(parseTimestampText("2023-12-31 23:59:59.5+00"), Math.round(ms) * 1000);
  assert.equal(canonDecimal("+00007.50"), "7.5");
  assert.equal(canonDecimal("14506."), "14506");
});

const col = (name, type, rows) => ({ name, type: { t: type }, rows });
const golden = (schema, rows) => ({ sql: "", columns: parseStructSchema(schema), rows, error: null });

test("compareResult: multiset by default, ordered with ORDER BY; names only where aliased; class mismatch is a mismatch", () => {
  const res = { cols: [col("region", "string", ["b", "a"]), col("n", "bigint", [2, 1])], n: 2 };
  const g = golden("struct<region:string,n:bigint>", [["a", "1"], ["b", "2"]]);
  assert.equal(compareResult(res, g, false, ["region", "n"]).ok, true);
  assert.equal(compareResult(res, g, true, ["region", "n"]).ok, false);
  /* an auto-generated name differs but is not compared; an alias that differs is */
  const res2 = { cols: [col("region", "string", ["a"]), col("SUM(v)", "bigint", [1])], n: 1 };
  assert.equal(compareResult(res2, golden("struct<region:string,sum(v):bigint>", [["a", "1"]]), true, ["region", null]).ok, true);
  assert.equal(compareResult(res2, golden("struct<region:string,total:bigint>", [["a", "1"]]), true, ["region", "total"]).ok, false);
  /* a double where an integer is expected */
  const res3 = { cols: [col("n", "double", [1])], n: 1 };
  const r3 = compareResult(res3, golden("struct<n:bigint>", [["1"]]), true, ["n"]);
  assert.equal(r3.ok, false);
  assert.match(r3.reasons[0], /is float, expected integer/);
  /* row count */
  assert.equal(compareResult({ cols: [col("n", "int", [1, 2])], n: 2 }, golden("struct<n:int>", [["1"]]), false, null).ok, false);
});

test("orderMode: total ORDER BY is ordered, ties are sorted, no ORDER BY is a multiset; sorted mode ignores tie order", () => {
  const model = { kind: "query", orderBy: [{ expr: { kind: "column", name: "region" } }], body: { kind: "select", items: [{ expr: { kind: "column", name: "region" } }, { expr: { kind: "column", name: "n" }, alias: "n" }] } };
  const unique = golden("struct<region:string,n:bigint>", [["a", "1"], ["b", "2"]]);
  const ties = golden("struct<region:string,n:bigint>", [["a", "2"], ["a", "1"], ["b", "3"]]);
  assert.equal(orderMode("SELECT region, n FROM t ORDER BY region", model, unique), "ordered");
  assert.equal(orderMode("SELECT region, n FROM t ORDER BY region", model, ties), "sorted");
  assert.equal(orderMode("SELECT region, n FROM t", model, ties), "multiset");
  assert.equal(orderMode("SELECT region, n FROM t ORDER BY x", { ...model, orderBy: [{ expr: { kind: "column", name: "x" } }] }, unique), "sorted");
  const ours = { cols: [col("region", "string", ["a", "a", "b"]), col("n", "bigint", [1, 2, 3])], n: 3 };
  assert.equal(compareResult(ours, ties, "sorted", [null, "n"]).ok, true);
  assert.equal(compareResult(ours, ties, "ordered", [null, "n"]).ok, false);
});

test("wilson: the interval shrinks with n and covers the proportion", () => {
  const [lo, hi] = wilson(199, 200);
  assert.ok(lo < 0.995 && hi > 0.995 && hi <= 1);
  assert.ok(lo > 0.96);
  const [lo2] = wilson(1990, 2000);
  assert.ok(lo2 > lo);
  assert.deepEqual(wilson(0, 0), [0, 1]);
});

test("splitSqlRanges and normalizeSql: comments, quotes with escapes, parentheses, ranges", () => {
  const text = "-- a comment\nSELECT ';' AS s, '\\'' AS q FROM t; -- trailing\nWITH a AS (SELECT 1; ) SELECT * FROM a;\n\n";
  const parts = splitSqlRanges(text);
  assert.equal(parts.length, 2);
  /* PostgreSQL's text: dollar quotes, E-strings and nested block comments hold their semicolons */
  const pg = splitSqlRanges("SELECT $$a;b$$; SELECT E'x\\';y'; /* a /* b; */ c; */ SELECT 3;", "postgres");
  assert.deepEqual(pg.map((x) => x.text.replace(/\/\*[\s\S]*\*\/\s*/, "")), ["SELECT $$a;b$$", "SELECT E'x\\';y'", "SELECT 3"]);
  assert.equal(parts[0].text, "SELECT ';' AS s, '\\'' AS q FROM t");
  assert.equal(text.slice(...parts[1].range).trim().startsWith("-- trailing"), true);
  assert.equal(normalizeSql("SELECT  a -- x\n  FROM t;"), "SELECT a FROM t");
  assert.equal(hasTopLevelOrderBy("SELECT * FROM (SELECT a FROM t ORDER BY a) x"), false);
  assert.equal(hasTopLevelOrderBy("SELECT a FROM t WHERE b IN (SELECT 1) ORDER BY a"), true);
});

test("statementFeatures and selectAliases read a front-end model", () => {
  const model = { kind: "query", ctes: [{ name: "t", query: {} }], orderBy: [{}], limit: { count: {}, offset: {} },
    body: { kind: "select", distinct: true, having: {}, groupBy: [{}], items: [
      { expr: { kind: "column", name: "a" } }, { expr: { kind: "call", name: "sum", args: [] }, alias: "s" },
      { expr: { kind: "case", whens: [] } }, { expr: { kind: "cast", expr: {}, type: {} } }],
      from: [{ kind: "join", joinType: "left", using: ["a"], left: {}, right: { kind: "subquery", query: {} } }],
      where: { kind: "in", query: {} } } };
  assert.deepEqual(statementFeatures(model), ["case", "cast", "cte", "distinct", "fn:SUM", "groupBy", "having", "in-subquery", "join:left:using", "limit", "offset", "orderBy", "subquery"]);
  assert.deepEqual(selectAliases(model), [null, "s", null, null]);
  assert.equal(selectAliases({ kind: "query", body: { kind: "select", items: [{ expr: { kind: "star" } }] } }), null);
});
