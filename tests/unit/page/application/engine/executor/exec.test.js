// The query executor (src/page/application/engine/executor/exec.js) end to end on in-memory relations and on the parquet files in data/: filters,
// aggregates, ordering, joins, CTEs (recursive ones too), subqueries, set operations, windows, refusals, the memory
// budget and the streaming read paths. Expected values are PostgreSQL 18.6's, metchurial-pg18 (database paris_probe5,
// C collation, TimeZone UTC), with the three tables below created there as TEMP tables with the same rows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { evalQuery, runStatement } from "../../../../../../src/page/application/engine/executor/exec.js";
import { bindStatement, engineCapabilities } from "../../../../../../src/page/application/engine/executor/plan.js";
import { decimalType, newCol, relationOf, SqlError, SqlRefusal, T_BOOL, T_DATE, T_DOUBLE, T_INT, T_STRING, valueText } from "../../../../../../src/page/application/engine/expressions/core.js";
import { installOrderRanker } from "../../../../../../src/page/application/ports/index.js";
import { PROFILE_POSTGRES } from "../../../../../../src/page/domain/sql/profile.js";
import { KERNELS, openKernelOrder } from "../../../../../../src/page/infrastructure/kernels/index.js";
import { readDataset } from "../../../../../../src/page/infrastructure/sources/dataset.js";
import { loadMetchurial } from "../../../../../conformance/lib.mjs";

/* the front-end as the SQL edition carries it, with its facts handed to the engine */
const M = loadMetchurial();
const parse = (sql) => M.buildModel(sql, { dialect: "postgres" });
const PG = PROFILE_POSTGRES;

const D = (y, m, d) => Date.UTC(y, m - 1, d);
/* in PostgreSQL: customers(id int, name text, region text), orders(oid int, cust int, amount numeric(10,2), qty int,
   day date, paid boolean), products(pid int, price double precision, cust int) */
function tables() {
  const customers = relationOf([
    newCol("id", T_INT, [1, 2, 3, 4]),
    newCol("name", T_STRING, ["Ann", "Bob", "Cy", null]),
    newCol("region", T_STRING, ["north", "south", "north", "east"]),
  ]);
  const orders = relationOf([
    newCol("oid", T_INT, [10, 11, 12, 13, 14, 15]),
    newCol("cust", T_INT, [1, 1, 2, 3, null, 9]),
    newCol("amount", decimalType(10, 2), ["10.50", "20.00", "5.25", null, "7.00", "1.00"]),
    newCol("qty", T_INT, [1, 2, 3, null, 5, 6]),
    newCol("day", T_DATE, [D(2024, 1, 31), D(2024, 2, 1), D(2024, 2, 1), D(2024, 3, 5), null, D(2024, 3, 6)]),
    newCol("paid", T_BOOL, [true, false, true, null, true, false]),
  ]);
  const products = relationOf([
    newCol("pid", T_INT, [1, 2, 3]),
    newCol("price", T_DOUBLE, [1.5, 2.5, null]),
    newCol("cust", T_INT, [1, 2, 2]),
  ]);
  return { customers, orders, products };
}
function catalogOf(rels) {
  return { resolve(parts) { const last = parts[parts.length - 1]; const name = (typeof last === "string" ? last : last.name).toLowerCase(); const rel = rels[name]; return rel ? { kind: "source", name, relation: rel, columns: rel.cols.map((c) => ({ name: c.name, type: c.type })) } : null; } };
}
const ENV = { now: { timestamp: Date.UTC(2026, 0, 2, 3, 4, 5), date: Date.UTC(2026, 0, 2) }, parse };
const num = (v) => (typeof v === "bigint" ? Number(v) : v);

/* rows as JS values (bigints as numbers), and as the text PostgreSQL prints for each value (null for NULL) */
async function run(sql, rels, env) {
  const b = parse(sql);
  assert.ok(b.model, "no model for " + sql);
  const { result, report } = await runStatement(b.model, catalogOf(rels || tables()), PG, { ...ENV, ...(env || {}) });
  const rows = [], text = [];
  for (let r = 0; r < result.n; r++) {
    rows.push(result.cols.map((c) => num(c.rows[r])));
    text.push(result.cols.map((c) => (c.rows[r] === null || c.rows[r] === undefined ? null : valueText(c.rows[r], c.type))));
  }
  return { rows, text, names: result.cols.map((c) => c.name), types: result.cols.map((c) => c.type.t), report, result };
}
async function errorOf(sql, rels, env) {
  try { await run(sql, rels, env); } catch (e) { return e; }
  return null;
}
const firsts = (r) => r.rows.map((x) => x[0]);

test("WHERE with AND / OR / NOT keeps only the rows that are true, not the NULL ones", async () => {
  assert.deepEqual((await run("SELECT oid FROM orders WHERE (qty > 2 OR paid) AND NOT cust IS NULL")).rows, [[10], [12], [15]]);
  assert.deepEqual((await run("SELECT oid FROM orders WHERE amount > 6 AND qty <> 5")).rows, [[10], [11]]);
});
test("NOT IN with a NULL in the list gives no rows; IN gives the matches", async () => {
  assert.deepEqual((await run("SELECT oid FROM orders WHERE qty NOT IN (1, NULL)")).rows, []);
  assert.deepEqual((await run("SELECT oid FROM orders WHERE qty IN (1, 3)")).rows, [[10], [12]]);
});
test("SELECT without FROM evaluates once", async () => {
  const r = await run("SELECT 1 + 1 AS two, 'a' || 'b' AS ab");
  assert.deepEqual(r.rows, [[2, "ab"]]);
  assert.deepEqual(r.names, ["two", "ab"]);
});

test("GROUP BY with HAVING: COUNT is bigint, SUM of numeric(10,2) keeps the scale, the NULL group sorts last", async () => {
  const r = await run("SELECT cust, COUNT(*) AS n, SUM(amount) AS total, COUNT(DISTINCT paid) AS dp FROM orders GROUP BY cust HAVING COUNT(*) >= 1 ORDER BY cust");
  assert.deepEqual(r.text, [["1", "2", "30.50", "2"], ["2", "1", "5.25", "1"], ["3", "1", null, "0"], ["9", "1", "1.00", "1"], [null, "1", "7.00", "1"]]);
  assert.deepEqual(r.names, ["cust", "n", "total", "dp"]);
  assert.deepEqual(r.types, ["int", "bigint", "decimal", "bigint"]);
});
test("an aggregate without GROUP BY gives one row, even over no input; unaliased items take the function's name", async () => {
  const r = await run("SELECT COUNT(*), SUM(qty), MIN(day), MAX(name) FROM orders LEFT JOIN customers ON cust = id WHERE qty > 100");
  assert.deepEqual(r.rows, [[0, null, null, null]]);
  assert.deepEqual(r.names, ["count", "sum", "min", "max"]);
});
test("AVG of integers and of numeric is numeric with at least 16 significant digits; SUM of int is bigint", async () => {
  const r = await run("SELECT AVG(qty), AVG(amount), SUM(qty), SUM(amount) FROM orders");
  assert.deepEqual(r.text, [["3.4000000000000000", "8.7500000000000000", "17", "43.75"]]);
  assert.deepEqual(r.types, ["decimal", "decimal", "bigint", "decimal"]);
});
test("DISTINCT aggregates: COUNT, SUM and AVG over the distinct non-NULL values", async () => {
  const r = await run("SELECT COUNT(DISTINCT cust) AS c, SUM(DISTINCT cust) AS s, AVG(DISTINCT cust) AS a, COUNT(cust) AS all_c FROM orders");
  assert.deepEqual(r.text, [["4", "15", "3.7500000000000000", "5"]]);
  assert.deepEqual((await run("SELECT string_agg(DISTINCT region, ',' ORDER BY region) FROM customers")).text, [["east,north,south"]]);
});
test("FILTER (WHERE ...) feeds an aggregate only the rows its condition is true for", async () => {
  const r = await run("SELECT COUNT(*) FILTER (WHERE paid) AS p, COUNT(*) FILTER (WHERE NOT paid) AS np, SUM(amount) FILTER (WHERE qty > 2) AS big FROM orders");
  assert.deepEqual(r.text, [["3", "2", "13.25"]]);
  const g = await run("SELECT cust, COUNT(*) FILTER (WHERE paid) AS p FROM orders GROUP BY cust ORDER BY cust");
  assert.deepEqual(g.text, [["1", "1"], ["2", "1"], ["3", "0"], ["9", "0"], [null, "1"]]);
  assert.deepEqual((await run("SELECT string_agg(name, ',') FILTER (WHERE id > 1) FROM customers")).text, [["Bob,Cy"]]);
});
test("an aggregate's own ORDER BY orders string_agg and array_agg; string_agg skips NULLs, array_agg keeps them", async () => {
  const r = await run("SELECT string_agg(name, ',' ORDER BY name DESC) AS s, array_agg(id ORDER BY id DESC) AS a FROM customers");
  assert.deepEqual(r.text, [["Cy,Bob,Ann", "{4,3,2,1}"]]);
  const g = await run("SELECT region, string_agg(name, ';' ORDER BY id) AS s FROM customers GROUP BY region ORDER BY region");
  assert.deepEqual(g.text, [["east", null], ["north", "Ann;Cy"], ["south", "Bob"]]);
  assert.deepEqual((await run("SELECT array_agg(name ORDER BY id) AS a FROM customers")).text, [["{Ann,Bob,Cy,NULL}"]]);
  assert.deepEqual((await run("SELECT array_agg(qty ORDER BY oid) AS a, array_agg(amount ORDER BY oid) AS b FROM orders")).text, [["{1,2,3,NULL,5,6}", "{10.50,20.00,5.25,NULL,7.00,1.00}"]]);
});
test("HAVING without GROUP BY makes the whole input one group: one row or none", async () => {
  assert.deepEqual((await run("SELECT COUNT(*) AS n FROM orders HAVING COUNT(*) > 3")).rows, [[6]]);
  assert.deepEqual((await run("SELECT COUNT(*) AS n FROM orders HAVING COUNT(*) > 10")).rows, []);
  assert.deepEqual((await run("SELECT COUNT(*) AS n FROM orders WHERE qty > 100 HAVING COUNT(*) = 0")).rows, [[0]]);
  assert.deepEqual((await run("SELECT 1 AS one FROM orders HAVING MIN(qty) > 0")).rows, [[1]]);
});

test("GROUP BY and ORDER BY by ordinal and by output alias; HAVING cannot name an output alias", async () => {
  assert.deepEqual((await run("SELECT region AS reg, COUNT(*) AS n FROM customers GROUP BY 1 ORDER BY n DESC, reg")).rows, [["north", 2], ["east", 1], ["south", 1]]);
  assert.deepEqual((await run("SELECT region AS reg, COUNT(*) AS n FROM customers GROUP BY reg ORDER BY reg")).rows, [["east", 1], ["north", 2], ["south", 1]]);
  assert.deepEqual((await run("SELECT upper(region), COUNT(*) FROM customers GROUP BY 1 ORDER BY 1")).text, [["EAST", "1"], ["NORTH", "2"], ["SOUTH", "1"]]);
  /* PostgreSQL: column "n" does not exist */
  const e = await errorOf("SELECT region AS reg, COUNT(*) AS n FROM customers GROUP BY reg HAVING n > 1");
  assert.ok(e instanceof SqlError && /no column named n/.test(e.message), String(e));
});
test("a name that is both an input column and an output alias: GROUP BY takes the input column, ORDER BY the output", async () => {
  /* GROUP BY name groups by customers.name (four groups), not by the alias over MAX(region) */
  const g = await run("SELECT COUNT(*) AS n, MAX(region) AS name FROM customers GROUP BY name ORDER BY name");
  assert.deepEqual(g.text, [["1", "east"], ["1", "north"], ["1", "north"], ["1", "south"]]);
  /* PostgreSQL: column "orders.cust" must appear in the GROUP BY clause or be used in an aggregate function */
  const e = await errorOf("SELECT cust AS qty, COUNT(*) AS n FROM orders GROUP BY qty ORDER BY qty");
  assert.ok(e instanceof SqlError && /must appear in the GROUP BY clause/.test(e.message), String(e));
  /* ORDER BY cust is the output column (oid), not orders.cust, which would put 15 before 14 */
  assert.deepEqual(firsts(await run("SELECT oid AS cust FROM orders ORDER BY cust")), [10, 11, 12, 13, 14, 15]);
  /* GROUP BY a name two output columns share and no input column has: PostgreSQL's GROUP BY "a" is ambiguous */
  for (const sql of ["SELECT 1 AS a, 2 AS a FROM orders GROUP BY a", "SELECT oid AS a, cust AS a FROM orders GROUP BY cust, a ORDER BY 1"]) {
    const amb = await errorOf(sql);
    assert.ok(amb instanceof SqlError && /GROUP BY "a" is ambiguous/.test(amb.message), sql + ": " + String(amb));
  }
});
test("GROUP BY and ORDER BY may name an output column by the name PostgreSQL generates for it", async () => {
  assert.deepEqual((await run("SELECT upper(region), COUNT(*) FROM customers GROUP BY upper ORDER BY upper")).text, [["EAST", "1"], ["NORTH", "2"], ["SOUTH", "1"]]);
  assert.deepEqual((await run("SELECT upper(region), COUNT(*) FROM customers GROUP BY 1 ORDER BY count DESC, upper")).text, [["NORTH", "2"], ["EAST", "1"], ["SOUTH", "1"]]);
  assert.deepEqual((await run("SELECT region AS reg, COUNT(*) FROM customers GROUP BY reg ORDER BY count DESC, reg")).text, [["north", "2"], ["east", "1"], ["south", "1"]]);
});
test("ORDER BY a name two output columns share is ambiguous", async () => {
  for (const sql of ["SELECT 1 AS a, 2 AS a FROM orders ORDER BY a", "SELECT oid, qty AS oid FROM orders ORDER BY oid"]) {
    const e = await errorOf(sql);
    assert.ok(e instanceof SqlError && /ORDER BY "\w+" is ambiguous/.test(e.message), sql + ": " + String(e));
  }
});
test("DISTINCT", async () => {
  assert.deepEqual((await run("SELECT DISTINCT region FROM customers ORDER BY region")).rows, [["east"], ["north"], ["south"]]);
});

test("ORDER BY puts NULL last ascending and first descending, honours NULLS FIRST / LAST, ordinals and aliases", async () => {
  assert.deepEqual(firsts(await run("SELECT oid, qty FROM orders ORDER BY qty")), [10, 11, 12, 14, 15, 13]);
  assert.deepEqual(firsts(await run("SELECT oid, qty FROM orders ORDER BY qty DESC")), [13, 15, 14, 12, 11, 10]);
  assert.deepEqual((await run("SELECT oid, qty AS q FROM orders ORDER BY q DESC NULLS LAST LIMIT 2 OFFSET 1")).rows, [[14, 5], [12, 3]]);
  assert.deepEqual((await run("SELECT oid FROM orders ORDER BY 1 DESC LIMIT 3")).rows, [[15], [14], [13]]);
  assert.deepEqual(firsts(await run("SELECT oid FROM orders ORDER BY amount DESC NULLS FIRST")), [13, 11, 10, 14, 12, 15]);
  assert.deepEqual(firsts(await run("SELECT name FROM customers ORDER BY name NULLS FIRST")), [null, "Ann", "Bob", "Cy"]);
  assert.deepEqual(firsts(await run("SELECT name FROM customers ORDER BY name DESC NULLS LAST")), ["Cy", "Bob", "Ann", null]);
});
test("text sorts by code point (the C collation)", async () => {
  const r = await run("SELECT x FROM (VALUES ('b'), ('B'), ('a'), ('_'), ('é'), (NULL)) v(x) ORDER BY x");
  assert.deepEqual(firsts(r), ["B", "_", "a", "b", "é", null]);
});
test("ORDER BY over thousands of rows sorts in the order kernels, in the order the JS comparator gives; a short top-N stays JS's", async () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) >>> 0; return Math.floor((seed / 4294967296) * n); };
  const n = 12000, words = ["", "a", "B", "é", "😀", "\uffff", "longer than twelve bytes"];
  const t = relationOf([
    newCol("id", T_INT, Array.from({ length: n }, (_v, i) => i)),
    newCol("g", T_INT, Array.from({ length: n }, () => (rnd(10) ? rnd(30) : null))),
    newCol("x", T_DOUBLE, Array.from({ length: n }, () => { const v = rnd(40); return v < 5 ? [NaN, -0, 0, Infinity, null][v] : rnd(1000) / 7; })),
    newCol("s", T_STRING, Array.from({ length: n }, () => (rnd(12) ? words[rnd(words.length)] + rnd(50) : null))),
  ]);
  const statements = [
    "SELECT id FROM t ORDER BY x DESC, id",
    "SELECT id FROM t ORDER BY g NULLS FIRST, s DESC, x",
    "SELECT id, s FROM t ORDER BY s, x DESC NULLS LAST LIMIT 4000 OFFSET 3",
    "SELECT id, s FROM t ORDER BY s DESC, id LIMIT 40",
    "SELECT g, COUNT(*) AS c, SUM(x) AS sx FROM t GROUP BY g HAVING COUNT(*) > 0 ORDER BY sx DESC",
    "SELECT id FROM t WHERE g > 3 ORDER BY x FETCH FIRST 10 ROWS WITH TIES",
    "SELECT DISTINCT ON (g) g, id FROM t ORDER BY g, x DESC, id",
  ];
  for (const sql of statements) {
    const js = await run(sql, { t });
    installOrderRanker(openKernelOrder);
    const before = KERNELS.counts.orderKernel;
    try {
      const kernel = await run(sql, { t });
      assert.deepEqual(kernel.text, js.text, sql);
      if (!/GROUP BY|LIMIT 40$/.test(sql)) assert.ok(KERNELS.counts.orderKernel > before, "the kernels ranked: " + sql);
    } finally {
      installOrderRanker(null);
    }
  }
});
test("OFFSET ... ROWS FETCH NEXT ... ROWS ONLY", async () => {
  assert.deepEqual((await run("SELECT oid FROM orders ORDER BY oid OFFSET 2 ROWS FETCH NEXT 2 ROWS ONLY")).rows, [[12], [13]]);
});

test("INNER, LEFT, RIGHT, FULL, CROSS joins and USING", async () => {
  assert.deepEqual((await run("SELECT o.oid, c.name FROM orders o JOIN customers c ON o.cust = c.id ORDER BY o.oid")).rows, [[10, "Ann"], [11, "Ann"], [12, "Bob"], [13, "Cy"]]);
  assert.deepEqual((await run("SELECT o.oid, c.name FROM orders o LEFT JOIN customers c ON o.cust = c.id ORDER BY o.oid")).rows, [[10, "Ann"], [11, "Ann"], [12, "Bob"], [13, "Cy"], [14, null], [15, null]]);
  assert.deepEqual((await run("SELECT o.oid, c.id FROM orders o RIGHT JOIN customers c ON o.cust = c.id ORDER BY c.id, o.oid")).rows, [[10, 1], [11, 1], [12, 2], [13, 3], [null, 4]]);
  assert.deepEqual((await run("SELECT o.oid, c.id FROM orders o FULL OUTER JOIN customers c ON o.cust = c.id ORDER BY o.oid, c.id")).rows, [[10, 1], [11, 1], [12, 2], [13, 3], [14, null], [15, null], [null, 4]]);
  assert.deepEqual((await run("SELECT COUNT(*) FROM customers CROSS JOIN products")).rows, [[12]]);
  const using = await run("SELECT cust, oid, pid FROM orders JOIN products USING (cust) ORDER BY oid, pid");
  assert.deepEqual(using.rows, [[1, 10, 1], [1, 11, 1], [2, 12, 2], [2, 12, 3]]);
  assert.deepEqual(using.names, ["cust", "oid", "pid"]);
  const star = await run("SELECT * FROM orders JOIN products USING (cust) WHERE oid = 12 ORDER BY pid");
  assert.deepEqual(star.names, ["cust", "oid", "amount", "qty", "day", "paid", "pid", "price"]);
  assert.deepEqual(star.text.map((r) => r[7]), ["2.5", null]);
});
test("comma join with the key in the WHERE, a non-equi join and a three-way join", async () => {
  assert.deepEqual((await run("SELECT o.oid, c.name FROM orders o, customers c WHERE o.cust = c.id AND c.region = 'north' ORDER BY o.oid")).rows, [[10, "Ann"], [11, "Ann"], [13, "Cy"]]);
  assert.deepEqual((await run("SELECT o.oid, p.pid FROM orders o JOIN products p ON o.qty > p.pid + 3 ORDER BY o.oid, p.pid")).rows, [[14, 1], [15, 1], [15, 2]]);
  assert.deepEqual((await run("SELECT o.oid, c.name, p.price FROM orders o JOIN customers c ON o.cust = c.id JOIN products p ON p.cust = c.id ORDER BY o.oid, p.pid")).rows, [[10, "Ann", 1.5], [11, "Ann", 1.5], [12, "Bob", 2.5], [12, "Bob", null]]);
  assert.deepEqual((await run("SELECT o.oid FROM orders o JOIN customers c ON o.cust = c.id AND c.region <> 'south' ORDER BY o.oid")).rows, [[10], [11], [13]]);
});
test("self join; an unqualified column both sides have is ambiguous", async () => {
  assert.deepEqual((await run("SELECT a.oid, b.oid FROM orders a JOIN orders b ON a.cust = b.cust AND a.oid < b.oid")).rows, [[10, 11]]);
  /* PostgreSQL: column reference "oid" is ambiguous */
  const e = await errorOf("SELECT oid FROM orders a JOIN orders b ON a.cust = b.cust");
  assert.ok(e instanceof SqlError && /ambiguous/.test(e.message), String(e));
});

test("a CTE used twice runs once; a derived table with a column list", async () => {
  const r = await run("WITH t AS (SELECT cust, SUM(qty) AS q FROM orders WHERE cust IS NOT NULL GROUP BY cust) SELECT a.cust, a.q, b.q FROM t a JOIN t b ON a.cust = b.cust ORDER BY a.cust");
  assert.deepEqual(r.rows, [[1, 3, 3], [2, 3, 3], [3, null, null], [9, 6, 6]]);
  assert.equal(r.report.steps.filter((s) => s.op === "aggregate").length, 1, "the CTE ran once");
  assert.deepEqual((await run("SELECT x.a, x.b FROM (SELECT oid, qty FROM orders WHERE qty > 4) AS x(a, b) ORDER BY a")).rows, [[14, 5], [15, 6]]);
});
test("IN, EXISTS and scalar subqueries, uncorrelated", async () => {
  assert.deepEqual((await run("SELECT oid FROM orders WHERE cust IN (SELECT id FROM customers WHERE region = 'north') ORDER BY oid")).rows, [[10], [11], [13]]);
  assert.deepEqual((await run("SELECT oid FROM orders WHERE cust NOT IN (SELECT cust FROM products) ORDER BY oid")).rows, [[13], [15]]);
  assert.deepEqual((await run("SELECT oid FROM orders WHERE EXISTS (SELECT 1 FROM customers WHERE region = 'west')")).rows, []);
  assert.deepEqual((await run("SELECT oid, (SELECT MAX(id) FROM customers) AS m FROM orders WHERE oid = 10")).rows, [[10, 4]]);
  assert.deepEqual((await run("SELECT oid FROM orders WHERE oid IN (SELECT oid FROM orders ORDER BY oid LIMIT 2) ORDER BY 1")).rows, [[10], [11]]);
});
test("a correlated subquery runs as its uncorrelated form does; one with no equality to the outer row is refused by name", async () => {
  const corr = await run("SELECT oid FROM orders o WHERE EXISTS (SELECT 1 FROM customers c WHERE c.id = o.cust) ORDER BY oid");
  const flat = await run("SELECT oid FROM orders WHERE cust IN (SELECT id FROM customers) ORDER BY oid");
  assert.deepEqual(corr.rows, flat.rows);
  assert.deepEqual(corr.rows, [[10], [11], [12], [13]]);
  /* PostgreSQL answers 12, 13, 15; the engine refuses rather than approximate */
  const e = await errorOf("SELECT oid FROM orders o WHERE EXISTS (SELECT 1 FROM customers c WHERE c.id < o.cust)");
  assert.ok(e instanceof SqlRefusal, String(e));
  assert.equal(e.construct, "correlated subquery");
  assert.ok(Array.isArray(e.range) && e.range.length === 2);
});

test("UNION, UNION ALL, INTERSECT, EXCEPT; NULL sorts last", async () => {
  assert.deepEqual(firsts(await run("SELECT cust FROM orders UNION SELECT id FROM customers ORDER BY 1")), [1, 2, 3, 4, 9, null]);
  assert.equal((await run("SELECT cust FROM products UNION ALL SELECT cust FROM products")).rows.length, 6);
  assert.deepEqual(firsts(await run("SELECT cust FROM orders INTERSECT SELECT id FROM customers ORDER BY 1")), [1, 2, 3]);
  assert.deepEqual(firsts(await run("SELECT id FROM customers EXCEPT SELECT cust FROM orders ORDER BY 1")), [4]);
});

test("ROW_NUMBER, RANK, DENSE_RANK, LAG, LEAD and SUM OVER with frames; NULL ranks last", async () => {
  const r = await run("SELECT oid, ROW_NUMBER() OVER (PARTITION BY cust ORDER BY oid) AS rn, RANK() OVER (ORDER BY qty) AS rk, DENSE_RANK() OVER (ORDER BY qty) AS dr, LAG(oid) OVER (ORDER BY oid) AS prev, LEAD(oid, 2, -1) OVER (ORDER BY oid) AS nxt FROM orders ORDER BY oid");
  assert.deepEqual(r.rows, [[10, 1, 1, 1, null, 12], [11, 2, 2, 2, 10, 13], [12, 1, 3, 3, 11, 14], [13, 1, 6, 6, 12, 15], [14, 1, 4, 4, 13, -1], [15, 1, 5, 5, 14, -1]]);
  assert.deepEqual(r.types.slice(1, 4), ["bigint", "bigint", "bigint"]);
  const s = await run("SELECT oid, SUM(qty) OVER (ORDER BY oid) AS running, SUM(qty) OVER (ORDER BY oid ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS pair, SUM(qty) OVER () AS total FROM orders ORDER BY oid");
  assert.deepEqual(s.rows, [[10, 1, 1, 17], [11, 3, 3, 17], [12, 6, 5, 17], [13, 6, 3, 17], [14, 11, 5, 17], [15, 17, 11, 17]]);
  const peers = await run("SELECT oid, SUM(qty) OVER (ORDER BY day) AS s FROM orders WHERE day IS NOT NULL ORDER BY oid");
  assert.deepEqual(peers.rows, [[10, 1], [11, 6], [12, 6], [13, 6], [15, 12]]);
  const agg = await run("SELECT cust, SUM(qty) AS q, RANK() OVER (ORDER BY SUM(qty) DESC NULLS LAST) AS rk FROM orders WHERE cust IS NOT NULL GROUP BY cust ORDER BY cust");
  assert.deepEqual(agg.rows, [[1, 3, 2], [2, 3, 2], [3, null, 4], [9, 6, 1]]);
});

test("GROUPS frames count peer groups (NULLs one group of their own); EXCLUDE takes the row, its group or its ties out", async () => {
  const r = await run("SELECT o, sum(v) OVER (ORDER BY o GROUPS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE GROUP) AS a, sum(v) OVER (ORDER BY o ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING EXCLUDE TIES) AS b, nth_value(v, 2) OVER (ORDER BY o ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING EXCLUDE CURRENT ROW) AS c FROM (VALUES (1, 1), (2, 2), (2, 3), (NULL, 4)) t(o, v) ORDER BY o, v");
  assert.deepEqual(r.rows, [[1, 5, 10, 3], [2, 5, 7, 3], [2, 5, 8, 2], [null, 5, 10, 2]]);
  /* PostgreSQL's errors, at bind time */
  assert.match((await errorOf("SELECT sum(v) OVER (GROUPS 1 PRECEDING) FROM (VALUES (1)) t(v)")).message, /GROUPS mode requires an ORDER BY clause/);
  assert.match((await errorOf("SELECT sum(v) OVER (ORDER BY v GROUPS BETWEEN CURRENT ROW AND -1 FOLLOWING) FROM (VALUES (1)) t(v)")).message, /frame ending offset must not be negative/);
});

test("LATERAL runs once per distinct row it reads, joined back to those rows; LEFT keeps a row with no run rows", async () => {
  const r = await run("SELECT t.a, s.b FROM (VALUES (1), (2), (2), (3)) t(a) LEFT JOIN LATERAL (SELECT k AS b FROM (VALUES (1), (2), (3)) u(k) WHERE k < t.a ORDER BY k DESC LIMIT 1) s ON true ORDER BY 1");
  assert.deepEqual(r.rows, [[1, null], [2, 1], [2, 1], [3, 2]]);
  assert.equal(r.report.steps.find((s) => s.op === "lateral").where, "3 runs");
  /* a function in FROM reads the items before it as LATERAL does */
  assert.deepEqual((await run("SELECT t.a, g.n FROM (VALUES (2), (0)) t(a), generate_series(1, t.a) g(n) ORDER BY 1, 2")).rows, [[2, 1], [2, 2]]);
  /* PostgreSQL refuses a reference from the right side of a RIGHT or FULL join */
  assert.match((await errorOf("SELECT * FROM (VALUES (1)) t(a) RIGHT JOIN LATERAL (SELECT t.a AS b) s ON true")).message, /invalid reference to FROM-clause entry for table "t"/);
});

test("a set-returning function in the select list is a function item after the FROM; in FROM its one column is named after the alias (#2)", async () => {
  const r = await run("SELECT a, generate_series(1, a) * 10 AS n FROM (VALUES (1), (3), (0)) t(a) ORDER BY a, n");
  assert.deepEqual(r.rows, [[1, 10], [3, 10], [3, 20], [3, 30]]);
  assert.deepEqual((await run("SELECT g FROM generate_series(1, 3) g")).names, ["g"]);
  assert.deepEqual((await run("SELECT * FROM generate_series(1, 2) WITH ORDINALITY g")).names, ["g", "ordinality"]);
  /* * does not show the function's own item */
  assert.deepEqual((await run("SELECT *, unnest(ARRAY['x', 'y']) AS u FROM (VALUES (1)) t(a)")).rows, [[1, "x"], [1, "y"]]);
  assert.deepEqual((await run("SELECT regexp_matches('abcabc', '(b)(c)', 'g') AS m")).text, [["{b,c}"], ["{b,c}"]]);
  /* a NULL argument makes no rows; any other function in FROM is one row */
  assert.deepEqual((await run("SELECT * FROM generate_series(1, NULL) x")).rows, []);
  assert.deepEqual((await run("SELECT l FROM lower('ABC') l")).rows, [["abc"]]);
  /* two side by side, the shorter one NULL past its end; one after the grouping, over each group's row */
  assert.deepEqual((await run("SELECT generate_series(1, 2) AS a, generate_series(1, 3) AS b")).rows, [[1, 1], [2, 2], [null, 3]]);
  assert.deepEqual((await run("SELECT count(*) AS n, generate_series(1, 2) AS g FROM (VALUES (1)) t(a)")).rows, [[1, 1], [1, 2]]);
  assert.ok((await errorOf("SELECT sum(generate_series(1, 2))")) instanceof SqlError);
  assert.ok((await errorOf("SELECT 1 FROM (VALUES (1)) t(a) WHERE generate_series(1, 2) > 1")) instanceof SqlRefusal);
});

test("a row is a value of its own: a record printed as record_out writes it, ordered and hashed field by field (#2)", async () => {
  assert.deepEqual((await run("SELECT ROW(1, NULL, 'x y', true, '', 'q\"t') AS r")).text, [['(1,,"x y",t,"","q""t")']]);
  assert.deepEqual((await run("SELECT t FROM (SELECT 1 AS a, 'x' AS b) t")).text, [["(1,x)"]]);
  assert.deepEqual((await run("SELECT count(DISTINCT (a, b)) FROM (VALUES (1, 2), (1, 2), (1, 3)) t(a, b)")).rows, [[2]]);
  assert.deepEqual((await run("SELECT max(ROW(a, b)) AS m FROM (VALUES (1, 2), (2, 1), (2, 0)) t(a, b)")).text, [["(2,1)"]]);
  assert.deepEqual((await run("SELECT t IS NULL, t IS NOT NULL FROM (VALUES (NULL, NULL), (1, NULL)) t(a, b)")).rows, [[true, false], [false, false]]);
});

test("arrays: || at either end, @> <@ &&, text read as array_in reads it, ANY over an array value (#2)", async () => {
  const r = await run("SELECT ARRAY[1, 2] || ARRAY[3], 0 || ARRAY[1], ARRAY[1] || NULL::int, ARRAY[1, NULL] @> ARRAY[1], ARRAY[1, NULL] @> ARRAY[NULL::int], ARRAY[1, 2] && ARRAY[2], '{1, 2 ,NULL}'::int[], '{\"a b\",NULL,\"NULL\"}'::text[]");
  assert.deepEqual(r.text, [["{1,2,3}", "{0,1}", "{1,NULL}", "true", "false", "true", "{1,2,NULL}", '{"a b",NULL,"NULL"}']]);
  assert.deepEqual((await run("SELECT 1 = ANY (array_agg(a)), 1 = ANY ('{2,NULL}'::int[]) FROM (VALUES (1), (2)) t(a)")).rows, [[true, null]]);
  assert.match((await errorOf("SELECT '{1'::int[]")).message, /malformed array literal/);
  /* more dimensions, and bounds of its own (#2) */
  assert.deepEqual((await run("SELECT '{{1, 2}, {3, NULL}}'::int[], '[0:1]={a,b}'::text[], '{{},{}}'::int[]")).text, [["{{1,2},{3,NULL}}", "[0:1]={a,b}", "{}"]]);
  assert.match((await errorOf("SELECT '{{1},{}}'::int[]")).message, /malformed array literal/);
  assert.match((await errorOf("SELECT '[1:2]={1}'::int[]")).message, /malformed array literal/);
});

test("a parenthesized join holding a LATERAL item may read the items before it; a name both have is ambiguous (#2)", async () => {
  const r = await run("SELECT x, y, s FROM (VALUES (1), (2)) a(x) CROSS JOIN (generate_series(10, 10) b(y) CROSS JOIN LATERAL (SELECT a.x + b.y AS s) ss) ORDER BY x");
  assert.deepEqual(r.rows, [[1, 10, 11], [2, 10, 12]]);
  assert.match((await errorOf("SELECT * FROM (VALUES (1)) x(a) CROSS JOIN (generate_series(2, 2) x(b) CROSS JOIN LATERAL (SELECT x.b) ss)")).message, /table reference "x" is ambiguous/);
});

test("a comma join inside a subquery binds its own names, even where the outer query has one by that name", async () => {
  /* `cust = id` read against customers alone is not customers' own, and the outer orders has a cust: it is products' */
  assert.deepEqual((await run("SELECT oid FROM orders WHERE cust IN (SELECT pid FROM products, customers WHERE cust = id) ORDER BY oid")).rows, [[10], [11], [12], [13]]);
});
test("a condition every branch of an OR has is a join key and a correlated equality of its own", async () => {
  const j = await run("SELECT COUNT(*) FROM orders o, customers c WHERE (o.cust = c.id AND c.region = 'north') OR (o.cust = c.id AND o.qty > 2)");
  assert.deepEqual(j.rows, [[4]]);
  const join = j.report.steps.find((s) => s.op === "join");
  assert.ok(join && /on /.test(join.where), JSON.stringify(j.report.steps));
  assert.deepEqual((await run("SELECT oid FROM orders o WHERE EXISTS (SELECT 1 FROM customers c WHERE (c.id = o.cust AND c.region = 'north') OR (c.id = o.cust AND c.name = 'Bob')) ORDER BY oid")).rows, [[10], [11], [12], [13]]);
  /* a branch that is only the shared part leaves nothing else to check: (a AND b) OR a is a */
  assert.deepEqual((await run("SELECT COUNT(*) FROM orders o, customers c WHERE (o.cust = c.id AND c.region = 'south') OR o.cust = c.id")).rows, [[4]]);
  /* NULL in the other part: (x AND NULL) OR (x AND y) is x AND (NULL OR y) */
  assert.deepEqual((await run("SELECT COUNT(*) FROM orders o, customers c WHERE (o.cust = c.id AND c.name IS NULL) OR (o.cust = c.id AND c.name = 'Ann')")).rows, [[2]]);
});

test("ROLLUP, CUBE and GROUPING SETS; GROUPING(a, b) is a bitmask with the first argument as the high bit", async () => {
  assert.deepEqual((await run("SELECT region, COUNT(*) AS n FROM customers GROUP BY ROLLUP(region) ORDER BY region")).text, [["east", "1"], ["north", "2"], ["south", "1"], [null, "4"]]);
  const r = await run("SELECT region, name, GROUPING(region, name) AS g, COUNT(*) AS n FROM customers GROUP BY ROLLUP(region, name) ORDER BY region, g, name");
  assert.deepEqual(r.text, [["east", null, "0", "1"], ["east", null, "1", "1"], ["north", "Ann", "0", "1"], ["north", "Cy", "0", "1"], ["north", null, "1", "2"], ["south", "Bob", "0", "1"], ["south", null, "1", "1"], [null, null, "3", "4"]]);
  assert.equal(r.types[2], "int");
  assert.deepEqual((await run("SELECT region, GROUPING(region) AS g, COUNT(*) AS n FROM customers GROUP BY CUBE(region) ORDER BY g, region")).text, [["east", "0", "1"], ["north", "0", "2"], ["south", "0", "1"], [null, "1", "4"]]);
  assert.deepEqual((await run("SELECT region, COUNT(*) FROM customers GROUP BY GROUPING SETS ((region), ()) ORDER BY region NULLS FIRST")).text, [[null, "4"], ["east", "1"], ["north", "2"], ["south", "1"]]);
  /* PostgreSQL: arguments to GROUPING must be grouping expressions of the associated query level */
  const e = await errorOf("SELECT region, GROUPING(name) FROM customers GROUP BY region");
  assert.ok(e instanceof SqlError && /GROUPING must be grouping expressions/.test(e.message), String(e));
});
test("a grouping set () over no rows still makes its one row; a plain GROUP BY makes none", async () => {
  assert.deepEqual((await run("SELECT cust, COUNT(*) AS n FROM orders WHERE oid > 100 GROUP BY GROUPING SETS ((cust), ())")).rows, [[null, 0]]);
  assert.deepEqual((await run("SELECT SUM(qty) AS s FROM orders WHERE qty > 100 GROUP BY GROUPING SETS (())")).rows, [[null]]);
  assert.deepEqual((await run("SELECT cust, COUNT(*) FROM orders WHERE oid > 100 GROUP BY cust")).rows, []);
});
test("GROUP BY () over no rows gives one row", { todo: "front-end: metchurial-postgres.js models GROUP BY () as unrepresentable, so it is refused (GROUPING SETS (()) runs)" }, async () => {
  assert.deepEqual((await run("SELECT COUNT(*) AS n FROM orders WHERE oid > 100 GROUP BY ()")).rows, [[0]]);
});

test("WITH RECURSIVE: UNION ALL iterates until the recursive term makes no rows", async () => {
  const r = await run("WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r");
  assert.deepEqual(firsts(r), [1, 2, 3, 4, 5]);
  assert.deepEqual((await run("WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT SUM(n) AS s, COUNT(*) AS c FROM r")).rows, [[15, 5]]);
  const path = await run("WITH RECURSIVE r(id, path) AS (SELECT id, name FROM customers WHERE id = 1 UNION ALL SELECT c.id, r.path || '>' || c.name FROM r JOIN customers c ON c.id = r.id + 1 WHERE c.name IS NOT NULL) SELECT id, path FROM r ORDER BY id");
  assert.deepEqual(path.rows, [[1, "Ann"], [2, "Ann>Bob"], [3, "Ann>Bob>Cy"]]);
  /* a column whose type the recursive term keeps: numeric from the start */
  assert.deepEqual((await run("WITH RECURSIVE r(n) AS (SELECT 1::numeric UNION ALL SELECT n + 0.5 FROM r WHERE n < 3) SELECT n FROM r")).text, [["1"], ["1.5"], ["2.0"], ["2.5"], ["3.0"]]);
});
test("WITH RECURSIVE with UNION drops rows already made, so a cycle ends", async () => {
  assert.deepEqual(firsts(await run("WITH RECURSIVE r(n) AS (SELECT 1 UNION SELECT (n % 3) + 1 FROM r) SELECT n FROM r ORDER BY n")), [1, 2, 3]);
});
test("a CTE reads itself only under WITH RECURSIVE", async () => {
  /* PostgreSQL: relation "r" does not exist */
  const e = await errorOf("WITH r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r");
  assert.ok(e instanceof SqlError && /no table named r/.test(e.message), String(e));
});
test("WITH RECURSIVE raises PostgreSQL's errors for a recursive term that reads itself twice, inside an outer join, or widens a type", async () => {
  const cases = [
    ["WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT a.n + b.n FROM r a, r b WHERE a.n < 5) SELECT n FROM r", /recursive reference to query "r" must not appear more than once/],
    ["WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT r.n + 1 FROM customers c LEFT JOIN r ON r.n = c.id WHERE r.n < 3) SELECT n FROM r", /recursive reference to query "r" must not appear within an outer join/],
    ["WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 0.5 FROM r WHERE n < 3) SELECT n FROM r", /recursive query "r" column 1 has type integer in non-recursive term but type numeric overall/],
    /* PostgreSQL says "but type character varying overall"; the engine names the widened type text */
    ["WITH RECURSIVE r(n, s) AS (SELECT 1, 'a'::varchar(3) UNION ALL SELECT n + 1, s || 'b' FROM r WHERE n < 3) SELECT n, s FROM r", /recursive query "r" column 2 has type character varying\(3\) in non-recursive term but type/],
  ];
  for (const [sql, re] of cases) {
    const e = await errorOf(sql);
    assert.ok(e instanceof SqlError && re.test(e.message), sql + ": " + String(e));
  }
  /* an untyped literal in the non-recursive term is text, which the recursive term's text keeps */
  assert.deepEqual((await run("WITH RECURSIVE r(n, s) AS (SELECT 1, 'a' UNION ALL SELECT n + 1, s || 'b' FROM r WHERE n < 3) SELECT n, s FROM r")).rows, [[1, "a"], [2, "ab"], [3, "abb"]]);
});
test("WITH RECURSIVE whose non-recursive term reads itself is an error", async () => {
  const e = await errorOf("WITH RECURSIVE r(n) AS (SELECT n + 1 FROM r UNION ALL SELECT 1) SELECT n FROM r");
  assert.ok(e instanceof SqlError && /recursive reference to query "r" must not appear within its non-recursive term/.test(e.message), String(e));
});

test("an inner WITH's name is read where it is in scope; a later sibling is not visible in an earlier CTE; a name twice in one WITH is an error", async () => {
  assert.deepEqual((await run("WITH t AS (SELECT 1 AS x), t2 AS (WITH t AS (SELECT 2 AS x) SELECT * FROM t) SELECT * FROM t2")).rows, [[2]]);
  assert.deepEqual((await run("WITH abc AS (SELECT 1 AS x) SELECT (WITH aBc AS (SELECT 2 AS x) SELECT x FROM aBC) AS v")).rows, [[2]]);
  assert.deepEqual((await run("WITH t AS (SELECT 1 AS x) SELECT (WITH u AS (SELECT 2 AS y) SELECT y FROM u) AS v FROM t")).rows, [[2]]);
  assert.deepEqual((await run("WITH t AS (WITH t2 AS (SELECT 1 AS x) SELECT * FROM t2), t2 AS (SELECT 2 AS x) SELECT * FROM t")).rows, [[1]]);
  /* PostgreSQL: WITH query name "t" specified more than once */
  const e = await errorOf("WITH t AS (SELECT 1 AS x), t AS (SELECT 2 AS x) SELECT * FROM t");
  assert.ok(e instanceof SqlError && /t is defined twice/.test(e.message), String(e));
});
test("count() needs an argument, as PostgreSQL says", async () => {
  const e = await errorOf("SELECT count() FROM orders");
  assert.ok(e instanceof SqlError && /count\(\*\) must be used to call a parameterless aggregate function/.test(e.message), String(e));
});

test("VALUES as a derived table: with a column list, and without one its columns are column1, column2, ...", async () => {
  const r = await run("SELECT * FROM (VALUES (1, 'a'), (2, 'b')) AS t(id, name) ORDER BY id");
  assert.deepEqual(r.rows, [[1, "a"], [2, "b"]]);
  assert.deepEqual(r.names, ["id", "name"]);
  const bare = await run("SELECT * FROM (VALUES (1, 'a'), (2, 'b')) AS t ORDER BY 1");
  assert.deepEqual(bare.names, ["column1", "column2"]);
  assert.deepEqual(bare.types, ["int", "string"]);
  assert.deepEqual((await run("SELECT column2 FROM (VALUES (1, 'a'), (2, 'b')) v WHERE column1 > 1")).rows, [["b"]]);
  const top = await run("VALUES (1, 'a'), (2, 'b')");
  assert.deepEqual(top.names, ["column1", "column2"]);
  assert.deepEqual(top.rows, [[1, "a"], [2, "b"]]);
});

test("SIMILAR TO and the regular expression matches run as PostgreSQL reads them; a construct they read differently is refused by name", async () => {
  /* PostgreSQL 18.6's answers */
  assert.deepEqual((await run("SELECT name FROM customers WHERE name SIMILAR TO 'A%' ORDER BY name")).rows, [["Ann"]]);
  assert.deepEqual((await run("SELECT name FROM customers WHERE name ~ '^A' ORDER BY name")).rows, [["Ann"]]);
  assert.deepEqual((await run("SELECT name FROM customers WHERE name ~* '^a' ORDER BY name")).rows, [["Ann"]]);
  assert.deepEqual((await run("SELECT name FROM customers WHERE name !~ '^A' ORDER BY name")).rows, [["Bob"], ["Cy"]]);
  assert.deepEqual((await run("SELECT name FROM customers WHERE name NOT SIMILAR TO '(A|B)%' ORDER BY name")).rows, [["Cy"]]);
  const e = await errorOf("SELECT name FROM customers WHERE name ~ '[[:punct:]]'");
  assert.ok(e instanceof SqlRefusal && e.construct === "regular expression [[:punct:]]", String(e));
  /* ERROR: 2201B: invalid regular expression: parentheses () not balanced; 42883: operator does not exist: integer ~ unknown */
  assert.match(String((await errorOf("SELECT name FROM customers WHERE name ~ '(a'")).message), /^invalid regular expression/);
  assert.equal((await errorOf("SELECT id FROM customers WHERE id ~ '1'")).message, "operator does not exist: integer ~ unknown");
});

test("DISTINCT ON keeps the first row of each key in ORDER BY's order; WITH TIES keeps the rows level with the last", async () => {
  /* PostgreSQL 18.6's answers */
  assert.deepEqual((await run("SELECT DISTINCT ON (region) region, name FROM customers ORDER BY region, id")).rows, [["east", null], ["north", "Ann"], ["south", "Bob"]]);
  assert.deepEqual((await run("SELECT oid FROM orders ORDER BY qty FETCH FIRST 2 ROWS WITH TIES")).rows.map((r) => r[0]).sort(), [10, 11]);
  assert.equal((await errorOf("SELECT DISTINCT ON (name) region, name FROM customers ORDER BY region")).message, "SELECT DISTINCT ON expressions must match initial ORDER BY expressions");
  assert.equal((await errorOf("SELECT oid FROM orders FETCH FIRST 2 ROWS WITH TIES")).message, "WITH TIES cannot be specified without ORDER BY clause");
});

test("what the engine does not run is refused by name, not approximated: bytea functions, numeric NaN where it is not run", async () => {
  /* PostgreSQL runs each of these; the answer it gives is in the comment */
  const cases = [
    ["SELECT decode('4142', 'hex')", "function decode"], /* \x4142 */
    ["SELECT encode('AB'::bytea, 'hex')", "function encode"], /* 4142 */
    ["SELECT to_char(12.5, 'L99.9')", "function to_char"], /* $ 12.5 where lc_monetary is en_US */
  ];
  for (const [sql, construct] of cases) {
    const e = await errorOf(sql);
    assert.ok(e instanceof SqlRefusal, sql + ": " + String(e));
    assert.equal(e.construct, construct, sql);
  }
  /* a double precision NaN is not numeric: it runs; so do numeric's NaN and infinities in arithmetic and comparison */
  assert.deepEqual((await run("SELECT 'NaN'::float8")).text, [["NaN"]]);
  assert.deepEqual((await run("SELECT 'NaN'::numeric, CAST('Infinity' AS numeric) + 1, 1 / '-inf'::numeric, 'NaN'::numeric > 'Infinity'::numeric")).text, [["NaN", "Infinity", "0", "true"]]);
  assert.deepEqual((await run("SELECT gcd('NaN'::numeric, 2), div('inf'::numeric, 2), mod(5::numeric, '-inf')")).text, [["NaN", "Infinity", "5"]]);
});
test("FOR UPDATE / SHARE: nothing to lock, so the answer is the same; refused where PostgreSQL refuses it", async () => {
  assert.deepEqual((await run("SELECT oid FROM orders WHERE qty > 4 ORDER BY oid FOR UPDATE")).rows, [[14], [15]]);
  assert.deepEqual((await run("SELECT oid FROM orders o LIMIT 1 FOR NO KEY UPDATE OF o NOWAIT FOR KEY SHARE SKIP LOCKED")).rows, [[10]]);
  assert.deepEqual((await run("SELECT * FROM (VALUES (1)) v, (SELECT 2) s FOR SHARE")).rows, [[1, 2]]);
  /* each as PostgreSQL 18 words it: CheckSelectLocking (0A000), transformLockingClause (42P01, 42601, 0A000),
     transformValuesClause (0A000) */
  const cases = [
    ["SELECT COUNT(*) FROM orders FOR UPDATE", "FOR UPDATE is not allowed with aggregate functions"],
    ["SELECT cust FROM orders GROUP BY cust FOR SHARE", "FOR SHARE is not allowed with GROUP BY clause"],
    ["SELECT DISTINCT cust FROM orders FOR KEY SHARE", "FOR KEY SHARE is not allowed with DISTINCT clause"],
    ["SELECT oid FROM orders HAVING TRUE FOR UPDATE", "FOR UPDATE is not allowed with HAVING clause"],
    ["SELECT oid, ROW_NUMBER() OVER () FROM orders FOR NO KEY UPDATE", "FOR NO KEY UPDATE is not allowed with window functions"],
    ["SELECT oid FROM orders UNION SELECT id FROM customers FOR UPDATE", "FOR UPDATE is not allowed with UNION/INTERSECT/EXCEPT"],
    ["SELECT * FROM (SELECT COUNT(*) FROM orders) s FOR UPDATE", "FOR UPDATE is not allowed with aggregate functions"],
    ["SELECT oid FROM orders FOR UPDATE OF customers", 'relation "customers" in FOR UPDATE clause not found in FROM clause'],
    ["SELECT oid FROM orders FOR UPDATE OF public.orders", "FOR UPDATE must specify unqualified relation names"],
    ["SELECT * FROM generate_series(1, 2) g FOR SHARE OF g", "FOR SHARE cannot be applied to a function"],
    ["WITH w AS (SELECT 1 AS x) SELECT x FROM w FOR UPDATE OF w", "FOR UPDATE cannot be applied to a WITH query"],
    ["VALUES (1) FOR UPDATE", "FOR UPDATE cannot be applied to VALUES"],
  ];
  for (const [sql, msg] of cases) {
    const e = await errorOf(sql);
    assert.ok(e instanceof SqlError && e.message === msg, sql + ": " + String(e));
  }
  /* named by OF, an aggregated subquery is checked; left out of OF, it is not */
  assert.deepEqual((await run("SELECT n, oid FROM (SELECT COUNT(*) AS n FROM orders) s, orders o WHERE oid = 10 FOR UPDATE OF o")).rows, [[6, 10]]);
});

test("integer arithmetic truncates and overflows, division by zero is an error, as in PostgreSQL", async () => {
  const r = await run("SELECT 7 / 2, -7 / 2, 7 % 3, 1 / 3::numeric, 10 / 4.0");
  assert.deepEqual(r.text, [["3", "-3", "1", "0.33333333333333333333", "2.5000000000000000"]]);
  assert.deepEqual(r.names, ["?column?", "?column?", "?column?", "?column?", "?column?"]);
  assert.match(String(await errorOf("SELECT 2147483647 + 1")), /integer out of range/);
  assert.match(String(await errorOf("SELECT 1 / 0")), /division by zero/);
});

test("bindStatement types the outputs without running; a refusal comes back without running", async () => {
  const b = parse("SELECT oid FROM orders o WHERE EXISTS (SELECT 1 FROM customers c WHERE c.id < o.cust)");
  const bound = bindStatement(b.model, catalogOf(tables()), PG, ENV);
  assert.equal(bound.plan, null);
  assert.equal(bound.unsupported[0].construct, "correlated subquery");
  assert.ok(bound.unsupported[0].range);
  const ok = bindStatement(parse("SELECT oid, amount * 2 AS twice FROM orders").model, catalogOf(tables()), PG, ENV);
  assert.deepEqual(ok.unsupported, []);
  assert.deepEqual(ok.outputs.map((o) => o.name), ["oid", "twice"]);
  assert.equal(ok.outputs[1].type.t, "decimal");
});
test("a tiny budget refuses with the numbers, before and during a run", async () => {
  const e = await errorOf("SELECT * FROM orders CROSS JOIN customers CROSS JOIN products", null, { budget: () => 1024 });
  assert.ok(e instanceof SqlRefusal && e.construct === "memory" && /budget/.test(e.why), String(e));
});
test("cancellation through an AbortSignal stops the run", async () => {
  const ac = new AbortController();
  ac.abort();
  const big = { t: relationOf([newCol("a", T_INT, Array.from({ length: 200000 }, (_, i) => i))]) };
  const e = await errorOf("SELECT a, COUNT(*) FROM t GROUP BY a", big, { signal: ac.signal });
  assert.ok(e instanceof SqlError && e.code === "cancelled", String(e));
});
test("an unknown column names the nearest one", async () => {
  const e = await errorOf("SELECT qtyy FROM orders");
  assert.ok(e instanceof SqlError && /did you mean qty/.test(e.message), String(e));
});
test("engineCapabilities lists constructs, operators, functions and the assist exclusions", () => {
  const caps = engineCapabilities(PG);
  assert.equal(caps.profile, "postgres");
  assert.equal(caps.constructs["join-left"], "implemented");
  assert.equal(caps.constructs.rollup, "implemented");
  assert.equal(caps.constructs["subquery-correlated"], "implemented");
  assert.equal(caps.constructs["cte-recursive"], "implemented");
  assert.equal(caps.constructs["aggregate-filter"], "implemented");
  assert.equal(caps.constructs.qualify, "refused");
  for (const f of ["COALESCE", "COUNT", "ROW_NUMBER"]) assert.equal(caps.functions[f], "implemented", f);
  assert.ok(caps.operators.includes("IN") && caps.exclude.includes("QUALIFY"));
});
test("evalQuery runs a nested query model to a relation", async () => {
  const rel = await evalQuery(parse("SELECT id FROM customers WHERE id > 2").model, catalogOf(tables()), PG, ENV);
  assert.equal(rel.n, 2);
  assert.deepEqual(rel.cols[0].rows, [3, 4]);
});

function fileSourceOf(file) {
  const buf = readFileSync(file);
  return { size: buf.length, name: path.basename(file), async read(start, end) { return new Uint8Array(buf.subarray(start, end)); } };
}
async function ordersCatalog() {
  const src = fileSourceOf(new URL("../../../../../../data/orders.parquet", import.meta.url).pathname);
  const dataset = await readDataset([{ src, path: src.name }]);
  const catalog = { resolve(parts) { const last = parts[parts.length - 1]; const name = (typeof last === "string" ? last : last.name).toLowerCase(); return name === "orders" ? { kind: "source", name, dataset, columns: dataset.columns.map((c) => ({ name: c.name })) } : null; } };
  return { dataset, catalog };
}
test("a scan over data/orders.parquet reads row groups with the WHERE fused and skips by statistics", async () => {
  const { dataset, catalog } = await ordersCatalog();
  const model = parse("SELECT COUNT(*) AS n, MIN(order_id) AS lo FROM orders WHERE order_id < 500100").model;
  assert.deepEqual(bindStatement(model, catalog, PG, ENV).unsupported, []);
  const { result, report } = await runStatement(model, catalog, PG, ENV);
  const scan = report.steps.find((s) => s.op === "scan");
  assert.ok(scan && /orders/.test(scan.where), JSON.stringify(report.steps));
  assert.ok(/skipped by statistics/.test(scan.where), scan.where);
  assert.equal(result.n, 1);
  assert.equal(Number(result.cols[0].rows[0]), 100);
  assert.equal(Number(result.cols[1].rows[0]), 500000);
  const all = await runStatement(parse("SELECT COUNT(*) FROM orders").model, catalog, PG, ENV);
  assert.equal(Number(all.result.cols[0].rows[0]), dataset.numRows);
});

async function fileCatalog(names) {
  const entries = new Map();
  for (const n of names) {
    const src = fileSourceOf(new URL("../../../../../../data/" + n + ".parquet", import.meta.url).pathname);
    const dataset = await readDataset([{ src, path: src.name }]);
    entries.set(n, { kind: "source", name: n, dataset, columns: [] });
  }
  return { resolve(parts) { const last = parts[parts.length - 1]; return entries.get((typeof last === "string" ? last : last.name).toLowerCase()) || null; }, list: () => [...entries.values()] };
}
const runFile = async (sql, catalog, env) => {
  const { result, report } = await runStatement(parse(sql).model, catalog, PG, env || ENV);
  const rows = [];
  for (let r = 0; r < result.n; r++) rows.push(result.cols.map((c) => num(c.rows[r])));
  return { rows, scans: report.steps.filter((s) => s.op === "scan").map((s) => s.where), steps: report.steps };
};
/* a budget every row of orders (600 rows, 8 columns, 6 row groups) does not fit in */
const TIGHT = { ...ENV, budget: 60000 };
const refused = async (sql, catalog, env) => { try { await runFile(sql, catalog, env); } catch (e) { return String(e.why || e.message); } return "ran"; };

test("a LIMIT with nothing above it that needs every row stops the read: one row group of six, under a budget the file does not fit", async () => {
  const catalog = await fileCatalog(["orders"]);
  assert.match(await refused("SELECT * FROM orders", catalog, TIGHT), /\(reading orders\), over this page's 59 kB memory budget/);
  const first = await runFile("SELECT * FROM orders LIMIT 5", catalog, TIGHT);
  assert.match(first.scans[0], /1 of 6 row groups read, stopped at the LIMIT/);
  assert.deepEqual(first.rows, (await runFile("SELECT * FROM orders", catalog)).rows.slice(0, 5));
  const where = await runFile("SELECT order_id FROM orders WHERE quantity > 1 LIMIT 3 OFFSET 2", catalog);
  assert.match(where.scans[0], /stopped at the LIMIT/);
  assert.deepEqual(where.rows, (await runFile("SELECT order_id FROM orders WHERE quantity > 1", catalog)).rows.slice(2, 5));
  /* a DISTINCT or a window needs every row: the read does not stop */
  for (const sql of ["SELECT DISTINCT status FROM orders LIMIT 2", "SELECT order_id, ROW_NUMBER() OVER (ORDER BY amount) AS rn FROM orders LIMIT 3", "SELECT order_id, ROW_NUMBER() OVER (ORDER BY amount) AS rn FROM orders ORDER BY order_id LIMIT 3"]) {
    assert.match((await runFile(sql, catalog)).scans[0], /^orders, 6 row groups read$/, sql);
  }
  assert.deepEqual((await runFile("SELECT order_id FROM orders LIMIT 0", catalog)).rows, []);
});

test("ORDER BY with a LIMIT over a file keeps the best rows as it reads: the rows one sort of every row gives, ties included, under a budget the file does not fit", async () => {
  const catalog = await fileCatalog(["orders"]);
  /* quantity is 1 to 4 over 600 rows: every cut falls inside a run of ties, which the order the rows came in settles */
  for (const [sql, from, to] of [
    ["SELECT * FROM orders ORDER BY quantity DESC, status", 0, 7],
    ["SELECT order_id, amount * 2 AS twice FROM orders WHERE quantity > 1 ORDER BY 2 DESC", 5, 25],
    ["SELECT order_id, note FROM orders ORDER BY note NULLS LAST, quantity", 0, 40],
  ]) {
    const whole = await runFile(sql, catalog);
    const cut = await runFile(sql + " LIMIT " + (to - from) + (from ? " OFFSET " + from : ""), catalog, TIGHT);
    assert.match(cut.scans[0], new RegExp("the best " + to + " kept as they were read$"), sql);
    assert.deepEqual(cut.rows, whole.rows.slice(from, to), sql);
  }
});

test("a GROUP BY over a file folds its rows as they are read and holds none: the same groups, under a budget the rows do not fit", async () => {
  const catalog = await fileCatalog(["orders"]);
  const sql = "SELECT status, COUNT(*) AS n, SUM(amount) AS amount, COUNT(DISTINCT customer_id) AS customers, MIN(ordered_at) AS first FROM orders WHERE quantity > 1 GROUP BY status ORDER BY status";
  const folded = await runFile(sql, catalog, TIGHT);
  assert.match(folded.scans[0], /rows kept by the WHERE, folded as they were read/);
  /* the same statement over a derived table holds the rows first */
  const held = await runFile(sql.replace("FROM orders", "FROM (SELECT * FROM orders) o"), catalog);
  assert.deepEqual(folded.rows, held.rows);
  assert.ok(folded.rows.length > 1);
  const all = await runFile("SELECT COUNT(*) AS n, MAX(amount) AS hi FROM orders", catalog, TIGHT);
  assert.equal(Number(all.rows[0][0]), 600);
  /* ROLLUP groups the same rows several ways: it holds them */
  assert.deepEqual((await runFile("SELECT status, COUNT(*) FROM orders GROUP BY ROLLUP(status)", catalog)).scans, ["orders, 6 row groups read"]);
  /* nothing is estimated past groups whose number is not known before the read; the run refuses on the groups it has */
  assert.match(await refused("SELECT order_id, note, COUNT(*) FROM orders GROUP BY order_id, note", catalog, { ...ENV, budget: 3000 }), /GROUP BY produced [\d,]+ rows of 3 columns, about \d+ kB, over this page's 3 kB memory budget/);
});

test("a join reads a file through the other side's keys: rows no key matches are dropped as they are read, row groups out of the keys' range are not read", async () => {
  const catalog = await fileCatalog(["orders", "customers"]);
  const held = (sql) => runFile(sql.replace(/\borders (\w+)\b/, "(SELECT * FROM orders) $1"), catalog);
  const inner = "SELECT c.name, COUNT(*) AS n, SUM(o.amount) AS amount FROM orders o JOIN customers c ON o.customer_id = c.customer_id WHERE c.customer_id < 1004 GROUP BY c.name ORDER BY c.name";
  const a = await runFile(inner, catalog);
  assert.match(a.scans.find((w) => /^orders/.test(w)), /rows kept by the join's keys/);
  assert.ok(/^customers/.test(a.scans[0]), "the side its WHERE narrows is made first: " + a.scans.join(" | "));
  assert.deepEqual(a.rows, (await held(inner)).rows);
  /* the keys' range against the statistics: the orders the join needs are in one row group of six */
  const ranged = await runFile("SELECT COUNT(*) AS n, SUM(a.amount) AS amount FROM orders a JOIN orders b ON a.order_id = b.order_id WHERE b.order_id < 500010", catalog);
  assert.match(ranged.scans[1], /5 skipped by statistics, .* rows kept by the join's keys/);
  assert.equal(Number(ranged.rows[0][0]), 10);
  /* the side an outer join keeps whole is never read through keys; the other side is */
  const left = "SELECT c.customer_id, COUNT(o.order_id) AS n FROM customers c LEFT JOIN orders o ON o.customer_id = c.customer_id AND o.quantity > 3 GROUP BY c.customer_id ORDER BY c.customer_id";
  const l = await runFile(left, catalog);
  assert.equal(l.rows.length, 40);
  assert.deepEqual(l.rows, (await held(left)).rows);
  const right = "SELECT c.customer_id, COUNT(o.order_id) AS n FROM orders o RIGHT JOIN customers c ON o.customer_id = c.customer_id AND o.quantity > 3 GROUP BY c.customer_id ORDER BY c.customer_id";
  assert.deepEqual((await runFile(right, catalog)).rows, l.rows);
  /* an anti join, written as PostgreSQL writes one */
  const anti = "SELECT COUNT(*) AS n FROM customers c WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id AND o.quantity > 3)";
  assert.deepEqual((await runFile(anti, catalog)).rows, (await held(anti)).rows);
  /* no key on the other side: nothing of the file is read */
  const none = await runFile("SELECT COUNT(*) AS n FROM orders o JOIN customers c ON o.customer_id = c.customer_id WHERE c.customer_id < 0", catalog);
  assert.match(none.scans[1], /orders, not read: the other side of the join has no key to match/);
  assert.equal(Number(none.rows[0][0]), 0);
});

test("a GROUP BY on an integer column is estimated at no more groups than its statistics allow", async () => {
  const { dataset, catalog } = await ordersCatalog();
  const bound = bindStatement(parse("SELECT product_id, COUNT(*) FROM orders GROUP BY product_id").model, catalog, PG, ENV);
  const agg = bound.plan.steps.find((s) => s.op === "aggregate");
  /* product_id runs 1 to 12 in the file (600 rows): 12 values, and NULL where the statistics do not rule it out */
  assert.ok(agg.rows <= 13, JSON.stringify(agg));
  /* the cross join of two such groupings is priced by the groups, not by the rows under them */
  const q = "SELECT COUNT(*) FROM (SELECT product_id FROM orders GROUP BY product_id) a, (SELECT quantity FROM orders GROUP BY quantity) b";
  const { result } = await runStatement(parse(q).model, catalog, PG, { ...ENV, budget: () => 64 * 1024 });
  assert.equal(Number(result.cols[0].rows[0]), 48);
  /* a key that is not a plain column keeps the rows as its bound */
  const e = bindStatement(parse("SELECT product_id + 1, COUNT(*) FROM orders GROUP BY product_id + 1").model, catalog, PG, ENV);
  assert.equal(e.plan.steps.find((s) => s.op === "aggregate").rows, dataset.numRows);
});

test("filter + aggregate over a million rows and a hash join of 1e5 x 1e5 stay fast", async () => {
  const N = 1000000;
  const a = new Array(N), g = new Array(N);
  for (let i = 0; i < N; i++) { a[i] = i % 1000; g[i] = i % 10; }
  const big = { t: relationOf([newCol("a", T_INT, a), newCol("g", T_INT, g)]) };
  let t0 = performance.now();
  const r = await run("SELECT g, COUNT(*) AS n, SUM(a) AS s FROM t WHERE a > 10 GROUP BY g ORDER BY g", big);
  const ms1 = performance.now() - t0;
  assert.equal(r.rows.length, 10);
  assert.ok(ms1 < 4000, "filter+aggregate took " + ms1 + " ms");
  const K = 100000;
  const ids = Array.from({ length: K }, (_, i) => i), ids2 = Array.from({ length: K }, (_, i) => K - 1 - i);
  const two = { l: relationOf([newCol("id", T_INT, ids), newCol("x", T_INT, ids)]), r: relationOf([newCol("id", T_INT, ids2), newCol("y", T_INT, ids2)]) };
  t0 = performance.now();
  const j = await run("SELECT COUNT(*) FROM l JOIN r ON l.id = r.id", two);
  const ms2 = performance.now() - t0;
  assert.deepEqual(j.rows, [[K]]);
  assert.ok(ms2 < 4000, "join took " + ms2 + " ms");
});

test("LATERAL over parquet files: each customer's two largest orders, as ROW_NUMBER picks them", async () => {
  const catalog = await fileCatalog(["customers", "orders"]);
  const lateral = await runFile("SELECT c.customer_id, o.order_id FROM customers c, LATERAL (SELECT order_id FROM orders WHERE orders.customer_id = c.customer_id ORDER BY amount DESC, order_id LIMIT 2) o ORDER BY 1, 2", catalog);
  const ranked = await runFile("SELECT customer_id, order_id FROM (SELECT customer_id, order_id, ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY amount DESC, order_id) AS rn FROM orders) x WHERE rn <= 2 AND customer_id IN (SELECT customer_id FROM customers) ORDER BY 1, 2", catalog);
  assert.ok(lateral.rows.length > 40, String(lateral.rows.length));
  assert.deepEqual(lateral.rows, ranked.rows);
  assert.equal(lateral.steps.find((s) => s.op === "lateral").where, "40 runs");
});
