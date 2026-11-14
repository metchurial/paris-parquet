// A SQL's plan on the left (src/page/domain/sql/plan.js): whether a SQL has one (it ran on this page, or it has a
// committed version) and which text it is of, marked stale when the SQL was edited since; the plan's rows as the Derive
// tree lists a derived table's parts (no table, a part read twice once); a part's lineage; and where the part picked,
// its upstream and its downstream are in the text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SqlPlanFrom, sqlPlanOf, sqlPlanPartLineage, sqlPlanParts, sqlPlanSource, sqlPlanSpans, sqlPlanTree } from "../../../../../src/page/domain/sql/index.js";
import { loadMetchurial } from "../../../../conformance/lib.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const SCORECARD = readFileSync(path.join(root, "data", "customer-scorecard.sql"), "utf8");
const M = loadMetchurial();
const planOf = (sql) => sqlPlanOf(M.buildModels(sql, { dialect: "postgres", diagnostics: false }).statements, sql);

describe("sqlPlanSource", () => {
  const A = "SELECT 1 FROM orders", B = "SELECT 2 FROM orders", C = "SELECT 3 FROM orders";
  it("gives a SQL never run here and never committed no plan", () => {
    assert.equal(sqlPlanSource({ now: A }), null);
    assert.equal(sqlPlanSource({ now: A, ran: null, committed: null }), null);
    assert.equal(sqlPlanSource({ now: A, committed: { version: 0, text: "" } }), null);
  });
  it("plans a SQL that ran from the text it ran, stale once the SQL is edited", () => {
    assert.deepEqual(sqlPlanSource({ now: A, ran: A }), { text: A, from: SqlPlanFrom.RUN, version: 0, stale: false });
    assert.deepEqual(sqlPlanSource({ now: B, ran: A }), { text: A, from: SqlPlanFrom.RUN, version: 0, stale: true });
  });
  it("plans a committed SQL from its latest version, stale once the SQL is edited", () => {
    assert.deepEqual(sqlPlanSource({ now: A, committed: { version: 3, text: A } }), { text: A, from: SqlPlanFrom.COMMIT, version: 3, stale: false });
    assert.deepEqual(sqlPlanSource({ now: B, committed: { version: 3, text: A } }), { text: A, from: SqlPlanFrom.COMMIT, version: 3, stale: true });
  });
  it("takes the text equal to the SQL's text now, else the one last run", () => {
    assert.deepEqual(sqlPlanSource({ now: B, ran: A, committed: { version: 2, text: B } }), { text: B, from: SqlPlanFrom.COMMIT, version: 2, stale: false });
    assert.deepEqual(sqlPlanSource({ now: A, ran: A, committed: { version: 2, text: B } }), { text: A, from: SqlPlanFrom.RUN, version: 0, stale: false });
    assert.deepEqual(sqlPlanSource({ now: C, ran: A, committed: { version: 2, text: B } }), { text: A, from: SqlPlanFrom.RUN, version: 0, stale: true });
  });
  it("is not stale while a version is read, nor where the page does not have the SQL's text", () => {
    assert.deepEqual(sqlPlanSource({ now: A, committed: { version: 1, text: null } }), { text: null, from: SqlPlanFrom.COMMIT, version: 1, stale: false });
    assert.deepEqual(sqlPlanSource({ now: null, committed: { version: 4, text: A } }), { text: A, from: SqlPlanFrom.COMMIT, version: 4, stale: false });
  });
});

describe("sqlPlanParts", () => {
  const plan = planOf(SCORECARD);
  const parts = sqlPlanParts(plan);
  it("lists the scorecard's result, 51 CTEs, 6 derived tables and 9 subqueries, each once and no table", () => {
    const count = (k) => parts.filter((r) => r.kind === k).length;
    assert.deepEqual([parts.length, count("result"), count("cte"), count("derived"), count("subquery"), count("table")], [67, 1, 51, 6, 9, 0]);
    assert.equal(new Set(parts.map((r) => r.id)).size, parts.length);
    assert.deepEqual([parts[0].kind, parts[0].depth, parts[0].parent], ["result", 0, null]);
  });
  it("keeps the plan tree's order and depths, and counts the rows under each", () => {
    const tree = sqlPlanTree(plan).filter((r) => !r.dup && plan.nodes.find((n) => n.id === r.id).kind !== "table");
    assert.deepEqual(parts.map((r) => r.id + "@" + r.depth), tree.map((r) => r.id + "@" + r.depth));
    for (const r of parts) assert.equal(r.kids, parts.filter((k) => k.parent === r.id).length, r.name);
  });
  it("lists one SQL's statements each with its result on top, a table one writes under the statement that reads it", () => {
    const sql = "CREATE TEMP TABLE big AS WITH t AS (SELECT * FROM orders) SELECT * FROM t;\nSELECT count(*) FROM big;";
    const got = sqlPlanParts(planOf(sql)).map((r) => "  ".repeat(r.depth) + r.kind + " " + r.name);
    assert.deepEqual(got, ["result result", "  result big", "    cte t"]);
  });
});

describe("sqlPlanPartLineage and sqlPlanSpans", () => {
  const sql = "WITH a AS (SELECT * FROM orders),\n  b AS (SELECT * FROM a WHERE amount > (SELECT avg(amount) FROM a)),\n  c AS (SELECT * FROM b)\nSELECT * FROM c JOIN a USING (id);";
  const plan = planOf(sql);
  const id = (name) => plan.nodes.find((n) => n.name === name).id;
  const names = (set) => [...set].map((x) => plan.nodes.find((n) => n.id === x).name).sort();
  it("marks nothing for a result or nothing picked, and a part's upstream and downstream among the parts", () => {
    assert.equal(sqlPlanPartLineage(plan, null), null);
    assert.equal(sqlPlanPartLineage(plan, id("result")), null);
    const b = sqlPlanPartLineage(plan, id("b"));
    assert.deepEqual(names(b.up), ["a", "b · subquery"]);
    assert.deepEqual(names(b.down), ["c", "result"]);
  });
  it("places the part picked, its upstream and its downstream in the text", () => {
    const s = sqlPlanSpans(plan, id("b"));
    const text = (spans) => spans.map(([x, y]) => sql.slice(x, y));
    assert.deepEqual(text(s.focus), ["SELECT * FROM a WHERE amount > (SELECT avg(amount) FROM a)"]);
    assert.deepEqual(text(s.up).sort(), ["(SELECT avg(amount) FROM a)", "SELECT * FROM orders"]);
    assert.deepEqual(text(s.down).sort(), ["SELECT * FROM b", "SELECT * FROM c JOIN a USING (id)"]);
    assert.deepEqual(sqlPlanSpans(plan, null), { focus: [], up: [], down: [] });
    assert.deepEqual(text(sqlPlanSpans(plan, id("result")).focus), ["SELECT * FROM c JOIN a USING (id)"]);
  });
});
