// The planner's side of the engine (src/page/application/engine/executor/plan.js): the capability manifest, the model walkers, the zone filters
// pushed into a scan, LIMIT constants and bindStatement's dry run, over PostgreSQL text read by the vendored
// front-end. Output names and types are PostgreSQL 18.6's, metchurial-pg18.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bindStatement, columnNamesOf, constantInt, countTableUses, engineCapabilities, PLAN_REFUSED, subqueriesOf, zoneFilters } from "../../../../../../src/page/application/engine/executor/plan.js";
import { newCol, relationOf, T_INT, T_STRING } from "../../../../../../src/page/application/engine/expressions/core.js";
import { PROFILE_POSTGRES } from "../../../../../../src/page/domain/sql/profile.js";
import { loadMetchurial } from "../../../../../conformance/lib.mjs";

const M = loadMetchurial();
const parse = (sql) => M.buildModel(sql, { dialect: "postgres" });
const PG = PROFILE_POSTGRES;

test("engineCapabilities: every refused construct has a reason, recursive CTEs run, and an assist exclusion list exists", () => {
  const caps = engineCapabilities(PG);
  for (const k of Object.keys(PLAN_REFUSED)) {
    assert.equal(caps.constructs[k], "refused", k);
    assert.ok(PLAN_REFUSED[k].length > 0, k);
  }
  assert.equal(caps.constructs.cte, "implemented");
  assert.equal(caps.constructs["cte-recursive"], "implemented");
  assert.ok(caps.exclude.includes("QUALIFY")); assert.ok(!caps.exclude.includes("ROLLUP"));
  assert.equal(caps.profile, "postgres");
});

test("walkers: column names, subqueries and table uses, where a CTE of the same name hides the table", () => {
  const q = parse("WITH t AS (SELECT a FROM x) SELECT a, b FROM t JOIN t u ON t.a = u.a WHERE c IN (SELECT d FROM t) AND EXISTS (SELECT 1 FROM y)").model;
  /* the statement's own WITH t is what its three reads of t name: none of them is the table t */
  assert.equal(countTableUses(q, "t", PG), 0);
  assert.equal(countTableUses(q, "x", PG), 1);
  assert.equal(countTableUses(q, "y", PG), 1);
  /* the same body without the WITH reads the table t three times; an unquoted name folds to lower case */
  assert.equal(countTableUses({ kind: "query", body: q.body, ctes: [] }, "t", PG), 3);
  assert.equal(countTableUses({ kind: "query", body: q.body, ctes: [] }, "T", PG), 3);
  const names = columnNamesOf(q.body.where);
  assert.ok(names.has("c") && !names.has("d"), "subqueries are not entered");
  assert.deepEqual(subqueriesOf(q.body.where).map((s) => s.kind), ["in", "exists"]);
});

test("zoneFilters keeps only column-versus-literal AND conjuncts", () => {
  const cols = [{ name: "a", spec: { kind: "number", label: "int32" } }, { name: "s", spec: { kind: "string" } }, { name: "d", spec: { kind: "number", decimal: true } }];
  const where = parse("SELECT * FROM t WHERE a > 3 AND 10 >= a AND s = 'x' AND d > 1 AND (a = 1 OR s = 'y') AND a IS NOT NULL AND a BETWEEN 1 AND 5 AND UPPER(s) = 'X'").model.body.where;
  assert.deepEqual(zoneFilters(where, cols, PG).map((x) => [x.ci, x.pred, x.value, x.valueTo]), [[0, "gt", "3", null], [0, "le", "10", null], [1, "eq", "x", null], [0, "notnull", "", null], [0, "between", "1", "5"]]);
  assert.deepEqual(zoneFilters(parse("SELECT * FROM t WHERE a = 1 OR s = 'y'").model.body.where, cols, PG), []);
});

test("the front-end hands VALUES over as rows, with an alias and a column list", () => {
  const rel = parse("SELECT * FROM (VALUES (1, 'a, b'), (2, NULL)) AS t(id, name)").model.body.from[0];
  assert.equal(rel.kind, "values");
  assert.equal(rel.rows.length, 2);
  assert.equal(rel.alias, "t");
  assert.deepEqual([...rel.columns], ["id", "name"]);
  assert.equal(rel.rows[0][1].value, "a, b");
  assert.equal(parse("VALUES (1), (2)").model.body.kind, "values");
});

test("constantInt accepts literals and constant expressions, refuses the rest", () => {
  assert.equal(constantInt({ kind: "literal", type: "number", value: "5" }, PG, "LIMIT"), 5);
  assert.equal(constantInt(parse("SELECT 2 + 3").model.body.items[0].expr, PG, "LIMIT"), 5);
  assert.throws(() => constantInt({ kind: "literal", type: "number", value: "-1" }, PG, "LIMIT"));
  assert.throws(() => constantInt(parse("SELECT NULL").model.body.items[0].expr, PG, "LIMIT"), /not NULL/);
});

test("bindStatement: PostgreSQL's output names and types without reading a row; refusals by name; a write is not a query", () => {
  const rel = relationOf([newCol("a", T_INT, [1, 2]), newCol("s", T_STRING, ["x", "y"])]);
  const catalog = { resolve() { return { kind: "source", name: "t", relation: rel }; } };
  const bind = (sql) => bindStatement(parse(sql).model, catalog, PG, { parse });
  const ok = bind("SELECT a * 2 AS twice, UPPER(s), a / 2, COUNT(*) OVER () FROM t WHERE a > 1 ORDER BY 1");
  assert.deepEqual(ok.unsupported, []);
  /* PostgreSQL: twice integer, upper text, ?column? integer, count bigint */
  assert.deepEqual(ok.outputs.map((o) => [o.name, o.type.t]), [["twice", "int"], ["upper", "string"], ["?column?", "int"], ["count", "bigint"]]);
  assert.ok(ok.plan.steps.some((s) => s.op === "sort"));
  assert.equal(rel.cols[0].rows.length, 2, "nothing was read or changed");
  /* text the front-end does not read (QUALIFY is not PostgreSQL) and constructs the engine does not run */
  assert.equal(bind("SELECT a FROM t QUALIFY a > 1").unsupported[0].construct, "unread input");
  /* LATERAL is typed from a run that reads no row: the item's columns follow the left side's */
  const lateral = bind("SELECT t.a, s.b FROM t, LATERAL (SELECT t.a * 2 AS b, t.s) s");
  assert.deepEqual(lateral.unsupported, []);
  assert.deepEqual(lateral.outputs.map((o) => [o.name, o.type.t]), [["a", "int"], ["b", "int"]]);
  assert.equal(engineCapabilities(PG).constructs["join-lateral"], "implemented");
  for (const [sql, construct] of [["SELECT s ~ '[[:punct:]]' FROM t", "regular expression [[:punct:]]"]]) {
    const bad = bind(sql);
    assert.equal(bad.plan, null, sql);
    assert.equal(bad.unsupported[0].construct, construct, sql);
  }
  assert.equal(bind("INSERT INTO t VALUES (1, 'a')").unsupported[0].construct, "insert");
  assert.throws(() => bind("SELECT nope FROM t"), /no column named nope/);
});
