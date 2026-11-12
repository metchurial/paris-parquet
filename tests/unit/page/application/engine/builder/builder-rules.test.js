import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregate, buildComparator, compileFilter, likeRegex } from "../../../../../../src/page/application/engine/builder/query.js";

/* The builder answers as PostgreSQL does (P6; src/page/application/engine/builder/query.js, builderRules): the same rules a script's SELECT
   is run by. Expected values are PostgreSQL 18.6's, metchurial-pg18 (database paris_probe5, builtin C.UTF-8), each from
   the query named beside it. */
const dec = (p, s) => ({ kind: "number", label: "decimal(" + p + "," + s + ")", decimal: true, physical: "FIXED_LEN_BYTE_ARRAY", convert: (v) => v });
const int16 = { kind: "number", label: "int16", physical: "INT32", convert: (v) => v };
const int32 = { kind: "number", label: "int32", physical: "INT32", convert: (v) => v };
const int64 = { kind: "number", label: "int64", physical: "INT64", convert: (v) => v };
const str = { kind: "string", label: "string", physical: "BYTE_ARRAY", convert: (v) => v };
const col = (name, spec, rows) => ({ name, spec, leaf: { path: [name], rep: "OPTIONAL" }, rows });
const agg = (metrics, cols, groupBy = []) => aggregate({ groupBy, groupMode: "", metrics: metrics.map(([ci, kind], i) => ({ id: "m" + i, ci, agg: kind, alias: "" })) }, cols, null, cols[0].rows.length);

test("SUM of a decimal is a numeric at the column's scale; AVG a numeric with PostgreSQL's division scale", () => {
  /* SELECT sum(x), avg(x), avg(t) FROM (VALUES (1.10::numeric(7,2), 2.00::numeric(7,2)), (2.25, 0.00), (NULL, 0.00), (-0.05, NULL)) v(x, t)
     -> 3.30 | 1.10000000000000000000 | 0.66666666666666666667 (select_div_scale: 3.30 / 3 starts with equal digits, so
     PostgreSQL assumes a quotient below 1 and keeps 20 places, not 16) */
  const cols = [col("x", dec(7, 2), ["1.10", "2.25", null, "-0.05"]), col("t", dec(7, 2), ["2.00", "0.00", "0.00", null])];
  const out = agg([[0, "SUM"], [0, "AVG"], [1, "AVG"]], cols);
  assert.deepEqual(out.map((c) => c.spec.label), ["numeric", "numeric", "numeric"]);
  assert.deepEqual(out.map((c) => c.rows[0]), ["3.30", "1.10000000000000000000", "0.66666666666666666667"]);
});

test("a long decimal sum is exact where a double drifts", () => {
  /* SELECT sum(x) FROM (SELECT 0.01::numeric(7,2) x FROM generate_series(1, 100000)) s -> 1000.00 */
  const rows = Array.from({ length: 100000 }, () => "0.01");
  let dbl = 0;
  for (let i = 0; i < rows.length; i++) dbl += 0.01;
  assert.notEqual(dbl, 1000);
  assert.equal(agg([[0, "SUM"]], [col("x", dec(7, 2), rows)])[0].rows[0], "1000.00");
});

test("AVG of an integer is a numeric of at least 16 significant digits, not cut to an integer", () => {
  /* SELECT avg(a), avg(b) FROM (VALUES (1::int, -1::int), (2, -2), (NULL, NULL)) v(a, b) -> 1.5000000000000000 | -1.5000000000000000 */
  const cols = [col("a", int64, [1, 2, null]), col("b", int64, [-1, -2, null])];
  const out = agg([[0, "AVG"], [1, "AVG"]], cols);
  assert.deepEqual(out.map((c) => c.rows[0]), ["1.5000000000000000", "-1.5000000000000000"]);
  assert.deepEqual(out.map((c) => c.spec.label), ["numeric", "numeric"]);
});

test("SUM of an integer is a bigint, past the integer range too; SUM of a bigint is a numeric, past the bigint range too", () => {
  /* SELECT sum(a), pg_typeof(sum(a)) FROM (VALUES (2147483647::int), (1)) v(a) -> 2147483648 | bigint */
  const ints = agg([[0, "SUM"]], [col("a", int32, [2147483647, 1])]);
  assert.equal(ints[0].rows[0], 2147483648);
  assert.equal(ints[0].spec.label, "int64");
  /* SELECT sum(a), pg_typeof(sum(a)) FROM (VALUES (9223372036854775807::bigint), (1)) v(a) -> 9223372036854775808 | numeric */
  const bigs = agg([[0, "SUM"]], [col("a", int64, [9223372036854775807n, 1n])]);
  assert.equal(bigs[0].rows[0], "9223372036854775808");
  assert.equal(bigs[0].spec.label, "numeric");
});

test("MAX - MIN keeps the column's type, and a difference past it is PostgreSQL's out-of-range error", () => {
  /* SELECT max(x) - min(x) FROM (VALUES (0.10::numeric(7,2)), (NULL), (0.30)) v(x) -> 0.20 (numeric) */
  const d = agg([[0, "RANGE"]], [col("x", dec(7, 2), ["0.10", null, "0.30"])]);
  assert.equal(d[0].rows[0], "0.20");
  assert.equal(d[0].spec.label, "numeric");
  /* SELECT max(a) - min(a), pg_typeof(max(a) - min(a)) FROM (VALUES (1::smallint), (300::smallint)) v(a) -> 299 | smallint */
  const s = agg([[0, "RANGE"]], [col("a", int16, [1, 300])]);
  assert.equal(s[0].rows[0], 299);
  assert.equal(s[0].spec.label, "int16");
  /* SELECT max(a) - min(a) FROM (VALUES (32767::smallint), (-1::smallint)) v(a) -> ERROR: smallint out of range */
  assert.throws(() => agg([[0, "RANGE"]], [col("a", int16, [32767, -1])]), /smallint out of range/);
  /* SELECT max(a) - min(a) FROM (VALUES (2147483647::int), (-1)) v(a) -> ERROR: integer out of range */
  assert.throws(() => agg([[0, "RANGE"]], [col("a", int32, [2147483647, -1])]), /integer out of range/);
});

test("NULL is the largest value: last ascending, first descending", () => {
  /* SELECT string_agg(coalesce(v::text, 'NULL'), ',' ORDER BY v ASC), ... ORDER BY v DESC FROM (VALUES (2), (NULL), (1)) t(v)
     -> 1,2,NULL | NULL,2,1 */
  const cols = [col("v", int64, [2, null, 1])];
  const order = (dir) => [0, 1, 2].sort(buildComparator([{ ci: 0, dir }], cols)).map((r) => cols[0].rows[r]);
  assert.deepEqual(order("ASC"), [1, 2, null]);
  assert.deepEqual(order("DESC"), [null, 2, 1]);
});

test("text sorts and compares by code point, as the C collation: capitals first, astral characters after U+FFFD", () => {
  /* SELECT string_agg(coalesce(v, 'NULL'), ',' ORDER BY v) FROM (VALUES ('b'), ('B'), ('a'), (NULL), ('é'), ('Z'),
     (U&'\FFFD'), (U&'\+01F600')) t(v) -> B,Z,a,b,é,�,😀,NULL (descending: the reverse, NULL first) */
  const vals = ["b", "B", "a", null, "é", "Z", "�", "\u{1F600}"];
  const cols = [col("v", str, vals)];
  const order = (dir) => vals.map((_, i) => i).sort(buildComparator([{ ci: 0, dir }], cols)).map((r) => vals[r]);
  assert.deepEqual(order("ASC"), ["B", "Z", "a", "b", "é", "�", "\u{1F600}", null]);
  assert.deepEqual(order("DESC"), [null, "\u{1F600}", "�", "é", "b", "a", "Z", "B"]);
  /* SELECT string_agg(v, ',' ORDER BY v) FROM (VALUES ('b'), ('B'), ('a'), ('é'), ('Z')) t(v) WHERE v < 'a' -> B,Z */
  const five = [col("v", str, ["b", "B", "a", "é", "Z"])];
  assert.deepEqual([0, 1, 2, 3, 4].filter(compileFilter({ ci: 0, pred: "lt", value: "a" }, five)).map((r) => five[0].rows[r]), ["B", "Z"]);
});

test("the builder's contains is ILIKE '%value%'; a pattern read from the text is a case-sensitive LIKE", () => {
  const rows = ["ableable", "barable", "Able", null, "50%off", "500ff", "a_b", "axb", "xA_By"];
  const cols = [col("s", str, rows)];
  const hits = (f) => rows.map((_, i) => i).filter(compileFilter({ ci: 0, pred: "like", ...f }, cols)).map((r) => rows[r]).sort();
  /* SELECT string_agg(s, ',' ORDER BY s) FILTER (WHERE <condition>) FROM (VALUES ('ableable'), ('barable'), ('Able'),
     (NULL), ('50%off'), ('500ff'), ('a_b'), ('axb'), ('xA_By')) t(s), one condition at a time: */
  assert.deepEqual(hits({ value: "able" }), ["Able", "ableable", "barable"], "s ILIKE '%able%'");
  assert.deepEqual(hits({ value: "50%" }), ["50%off"], "s ILIKE '%50\\%%': the value's % is a percent sign");
  assert.deepEqual(hits({ value: "A_B" }), ["a_b", "xA_By"], "s ILIKE '%A\\_B%'");
  assert.deepEqual(hits({ value: "able%", pattern: true }), ["ableable"], "s LIKE 'able%'");
  assert.deepEqual(hits({ value: "_b%", pattern: true }), ["Able", "ableable"], "s LIKE '_b%'");
  assert.deepEqual(hits({ value: "a\\_b", pattern: true }), ["a_b"], "s LIKE 'a\\_b'");
  assert.ok(likeRegex("a.c").test("a.c") && !likeRegex("a.c").test("abc"), "only % and _ are wildcards");
  assert.ok(likeRegex("%-x").test("a-x") && !likeRegex("%-x").test("ax"), "a hyphen is matched as written");
});

test("text is compared as written: 'TN' and 'TN  ' are two values, two groups, and neither equals 'TN '", () => {
  /* SELECT count(*) FILTER (WHERE s = 'TN '), count(DISTINCT s) FROM (VALUES ('TN'), ('TN  '), ('TX'), ('TX')) t(s) -> 0 | 3 */
  const cols = [col("s", str, ["TN", "TN  ", "TX", "TX"]), col("x", int32, [1, 2, 3, 4])];
  assert.equal([0, 1, 2, 3].filter(compileFilter({ ci: 0, pred: "eq", value: "TN " }, cols)).length, 0);
  assert.equal(agg([[0, "COUNT_DISTINCT"]], cols)[0].rows[0], 3);
  /* SELECT s, sum(x) FROM (VALUES ('TN', 1), ('TN  ', 2), ('TX', 3), ('TX', 4)) t(s, x) GROUP BY s ORDER BY s -> 1, 2, 7 */
  const groups = aggregate({ groupBy: [0], groupMode: "", metrics: [{ id: "m", ci: 1, agg: "SUM", alias: "" }] }, cols, null, 4);
  assert.deepEqual(groups[1].rows, [1, 2, 7]);
});

test("CV is NULL where the mean is 0, as STDDEV_SAMP(x) / NULLIF(ABS(AVG(x)), 0) is", () => {
  /* SELECT stddev_samp(x) / NULLIF(abs(avg(x)), 0) FROM (VALUES (-1), (1)) t(x) -> NULL */
  assert.equal(agg([[0, "CV"]], [col("x", int32, [-1, 1])])[0].rows[0], null);
});

test("MODE of values equally common is the smallest, as PostgreSQL's mode() WITHIN GROUP", () => {
  /* SELECT mode() WITHIN GROUP (ORDER BY s) FROM (VALUES ('b'), ('a'), ('b'), ('a')) t(s) -> a */
  assert.equal(agg([[0, "MODE"]], [col("s", str, ["b", "a", "b", "a"])])[0].rows[0], "a");
});

test("contains folds case as PostgreSQL's ILIKE does: 'i' contains 'İ'", () => {
  /* SELECT 'i' ILIKE '%İ%' -> t */
  const cols = [col("s", str, ["i"])];
  assert.equal([0].filter(compileFilter({ ci: 0, pred: "like", value: "İ" }, cols)).length, 1);
});
