// What a SQL reads and how its statements are made (src/page/domain/sql/lineage.js): the tables from the SQL
// front-end's model (FROM and JOIN relations, CTEs resolved, a CTE nothing reads left out), never a qualified column
// after EXTRACT's FROM; the same from the text's tokens where no model is to be had, both over the cases that trip a
// reader up (tests/support/lineage-cases.mjs, which tests/live/postgres/lineage-oracle.test.js holds to PostgreSQL) and
// every TPC-DS query; and the plan outline: a layered graph of parts and tables, each node placed exactly in the text
// (every TPC-DS query's every node: a table where it is read, a part's body its own query), and its tree.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { TPCDS_QUERIES } from "../../../../../src/page/application/examples/tpcds-queries.js";
import { sqlLineageOf, sqlName, sqlNameFolded, sqlNameKey, sqlNamesOf, sqlNamesOfText, sqlPlanOf, sqlPlanTree, sqlTablesOf, sqlTablesOfText } from "../../../../../src/page/domain/sql/index.js";
import { loadMetchurial } from "../../../../conformance/lib.mjs";
import { LINEAGE_CASES } from "../../../../support/lineage-cases.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const SCORECARD = readFileSync(path.join(root, "data", "customer-scorecard.sql"), "utf8");
const M = loadMetchurial();
const built = (sql) => M.buildModels(sql, { dialect: "postgres", diagnostics: false }).statements;

describe("sqlTablesOf (the front-end's model)", () => {
  it("reads data/customer-scorecard.sql's tables as orders, products and customers: its 51 CTEs resolved, EXTRACT(… FROM o.ordered_at) no table", () => {
    const got = sqlTablesOf(built(SCORECARD));
    assert.deepEqual(got.reads, ["orders", "products", "customers"]);
    assert.deepEqual(got.writes, []);
    for (const column of ["o.ordered_at", "c.signup_date"]) assert.ok(!got.reads.includes(column), column + " is a column");
  });
  it("names a schema's table, a quoted one, a join's sides, a FROM list, a derived table's and a subquery's reads; a table function none", () => {
    const got = sqlTablesOf(built(`WITH a AS (SELECT EXTRACT(DOW FROM o.x) d FROM orders o JOIN s.cust c ON c.id = o.cid)
      SELECT * FROM a, (SELECT 1 FROM products) p, z AS q, "Q".w, generate_series(1, 2) g
      WHERE a.d IS DISTINCT FROM 3 AND a.d IN (SELECT substring(y FROM 2)::int FROM zz)`));
    assert.deepEqual(got.reads, ["orders", "s.cust", "products", "z", "Q.w", "zz"]);
  });
  it("keeps what a script makes out of what it reads: a temp table made and read again is a write", () => {
    const got = sqlTablesOf(built("CREATE TEMP TABLE t AS SELECT * FROM a2; INSERT INTO t SELECT * FROM b2; SELECT * FROM t JOIN c2 USING (id); UPDATE d2 SET x = 1 FROM e2 WHERE d2.id = e2.id"));
    assert.deepEqual(got.reads, ["a2", "b2", "c2", "e2"]);
    assert.deepEqual(got.writes, ["t", "d2"]);
  });
  it("reads a recursive CTE as itself, never as a table", () => {
    assert.deepEqual(sqlTablesOf(built("WITH RECURSIVE r AS (SELECT 1 n UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT * FROM r")).reads, []);
  });
});

describe("sqlTablesOfText (the tokens, without a model)", () => {
  it("gives data/customer-scorecard.sql the model's tables", () => {
    assert.deepEqual(sqlTablesOfText(SCORECARD), ["orders", "products", "customers"]);
  });
  it("skips a call's FROM, IS DISTINCT FROM, the script's CTEs and the tables it makes; reads a FROM list's every relation", () => {
    assert.deepEqual(sqlTablesOfText(`WITH a AS (SELECT EXTRACT(DOW FROM o.x) d, TRIM(BOTH ' ' FROM o.n) t FROM orders o JOIN s.cust c ON c.id = o.cid)
      SELECT * FROM a, (SELECT 1 FROM products) p, z AS q, "Q".w WHERE a.d IS NOT DISTINCT FROM 3 AND x IN (SELECT substring(y FROM 2) FROM zz);
      CREATE TEMP TABLE t AS SELECT * FROM a2; SELECT * FROM t JOIN generate_series(1, 2) g ON true -- FROM comment
      /* JOIN block */`), ["orders", "s.cust", "products", "z", "Q.w", "zz", "a2"]);
  });
});

describe("sqlPlanOf", () => {
  it("draws data/customer-scorecard.sql as its tables, its 51 CTEs and its subqueries, layered, the result last", () => {
    const { nodes } = sqlPlanOf(built(SCORECARD));
    const of = (kind) => nodes.filter((n) => n.kind === kind);
    assert.deepEqual(of("table").map((n) => n.name), ["orders", "products", "customers"]);
    assert.equal(of("cte").length, 51);
    assert.equal(of("result").length, 1);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const result = of("result")[0];
    assert.equal(result.layer, Math.max(...nodes.map((n) => n.layer)), "the result is in the last column");
    for (const n of of("table")) assert.equal(n.layer, 0);
    /* every read goes from an earlier column to a later one, and names a node */
    for (const n of nodes) for (const r of n.reads) { assert.ok(byId.has(r.id), r.id); assert.ok(byId.get(r.id).layer < n.layer, n.name + " reads " + byId.get(r.id).name); }
    /* params reads orders; order_lines joins products to orders */
    const cte = (name) => of("cte").find((n) => n.name === name);
    assert.deepEqual(cte("params").reads.map((r) => byId.get(r.id).name), ["orders"]);
    assert.deepEqual(cte("order_lines").reads.map((r) => [byId.get(r.id).name, r.how]), [["orders", "from"], ["products", "left join"]]);
  });
  it("links a statement that reads what an earlier one made, and names a derived table and a subquery", () => {
    const { nodes } = sqlPlanOf(built("CREATE TEMP TABLE t AS SELECT * FROM a; SELECT * FROM t, (SELECT 1 FROM b) p WHERE EXISTS (SELECT 1 FROM c)"));
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const t = nodes.find((n) => n.kind === "result" && n.name === "t");
    const last = nodes.find((n) => n.kind === "result" && n.name === "result");
    assert.deepEqual(last.reads.map((r) => [byId.get(r.id).kind, byId.get(r.id).name, r.how]), [["result", "t", "from"], ["derived", "p", "from"], ["subquery", "result · subquery", "subquery"]]);
    assert.ok(last.layer > t.layer);
  });
});

describe("sqlNamesOf and sqlNamesOfText: the cases that trip a reader up (tests/support/lineage-cases.mjs)", () => {
  const folded = (list) => [...new Set(list.map((n) => sqlNameFolded(n).join(".")))].sort();
  for (const c of LINEAGE_CASES) {
    it(c.about, () => {
      const model = sqlNamesOf(built(c.sql), c.sql), tokens = sqlNamesOfText(c.sql);
      assert.deepEqual([folded(model.reads), folded(model.writes)], [[...c.reads].sort(), [...c.writes].sort()], "by the model: " + c.sql);
      assert.deepEqual([folded(tokens.reads), folded(tokens.writes)], [[...c.reads].sort(), [...c.writes].sort()], "by the tokens: " + c.sql);
    });
  }
  it("reads every TPC-DS query's tables the same way by the model and by the tokens", () => {
    for (const [i, q] of TPCDS_QUERIES.entries()) assert.deepEqual(folded(sqlNamesOf(built(q), q).reads), folded(sqlNamesOfText(q).reads), "query " + (i + 1));
  });
  it("keeps a name as written: its parts, each quoted or not, and its text with the quotes", () => {
    const got = sqlNamesOfText('SELECT * FROM lake.Demo."Big ""One""" b');
    assert.deepEqual(got.reads, [{ parts: [{ name: "lake", quoted: false }, { name: "Demo", quoted: false }, { name: 'Big "One"', quoted: true }], text: 'lake.Demo."Big ""One"""' }]);
    assert.deepEqual(sqlNameFolded(got.reads[0]), ["lake", "demo", 'Big "One"']);
    assert.equal(sqlNameKey(sqlName(["ORDERS"])), sqlNameKey(sqlName([{ name: "orders", quoted: true }])));
    assert.notEqual(sqlNameKey(sqlName([{ name: "Orders", quoted: true }])), sqlNameKey(sqlName(["Orders"])));
  });
});

describe("the plan outline's places (sqlPlanOf with the text): exact, never a name looked for", () => {
  /* a node's spans as text */
  const at = (text, n) => n.spans.map(([a, b]) => text.slice(a, b));
  const print = (m) => M.printModel(m, "postgres", { pretty: false }).text;
  /* a part's body read back is its own query, as the model has it */
  const own = (n) => (n.kind === "cte" ? n.origin.query : n.origin.query);
  const checkAll = (text, label) => {
    const { nodes } = sqlPlanOf(built(text), text);
    for (const n of nodes) {
      assert.ok(n.spans.length, label + ": " + n.kind + " " + n.name + " has a place");
      if (n.kind === "table") {
        for (const s of at(text, n)) assert.equal(sqlNameFolded(sqlNamesOfText("SELECT * FROM " + s).reads[0]).join("."), sqlNameFolded(sqlNamesOfText("SELECT * FROM " + n.name).reads[0]).join("."), label + ": " + n.name + " at " + s);
      } else if (n.kind !== "result") {
        const back = built(text.slice(n.body[0], n.body[1]));
        assert.equal(back.length, 1, label + ": " + n.name + "'s body is one query");
        assert.equal(print(back[0].model), print(own(n)), label + ": " + n.name + "'s body is its query");
      }
    }
    return nodes;
  };
  it("places every node of every TPC-DS query: a table where it is read, a part's body its own query", () => {
    for (const [i, q] of TPCDS_QUERIES.entries()) checkAll(q, "query " + (i + 1));
  });
  it("places every node of the cases that trip a reader up", () => {
    for (const c of LINEAGE_CASES) checkAll(c.sql, c.about);
  });
  it("lights a table everywhere it is read, comma joins and comment lines between included (TPC-DS query 2, as a shared SQL had it)", () => {
    const text = "-- Commented out: the first version\n" + TPCDS_QUERIES[1].replace("(SELECT sold_date_sk,", "(SELECT sold_date_sk, -- the day\n          -- of the sale\n");
    const nodes = checkAll(text, "query 2");
    const lineOf = (pos) => text.slice(0, pos).split("\n").length;
    const dd = nodes.find((n) => n.name === "date_dim");
    assert.deepEqual(dd.spans.map(([a]) => [lineOf(a), text.slice(a, a + 8)]), [[45, "date_dim"], [66, "date_dim"], [78, "date_dim"]]);
    assert.deepEqual(nodes.filter((n) => n.kind !== "table").map((n) => n.kind + " " + n.name).sort(), ["cte wscs", "cte wswscs", "derived sq1", "derived y", "derived z", "result result"]);
  });
  it("tells a quoted table from an unquoted one of the same letters, and a column or a comment from a table", () => {
    const text = '-- orders of the day\nSELECT o.id, orders FROM lake.demo.orders o JOIN "Orders" x ON true\nWHERE id IN (SELECT id FROM orders WHERE n IN (SELECT 1)) AND EXISTS (VALUES (1))';
    const { nodes } = sqlPlanOf(built(text), text);
    const t = (name) => nodes.find((n) => n.kind === "table" && n.name === name);
    assert.deepEqual(at(text, t("lake.demo.orders")), ["lake.demo.orders"]);
    assert.deepEqual(at(text, t('"Orders"')), ['"Orders"']);
    assert.deepEqual(at(text, t("orders")), ["orders"]);
    assert.equal(text.indexOf("orders", text.indexOf("SELECT id FROM")), t("orders").spans[0][0]);
    const subs = nodes.filter((n) => n.kind === "subquery");
    assert.deepEqual(subs.map((n) => at(text, n)[0]), ["(SELECT id FROM orders WHERE n IN (SELECT 1))", "(SELECT 1)", "(VALUES (1))"], "a subquery stands in its parentheses");
    assert.deepEqual(subs.map((n) => text.slice(n.body[0], n.body[1])), ["SELECT id FROM orders WHERE n IN (SELECT 1)", "SELECT 1", "VALUES (1)"], "its body is the query inside them");
    const derived = "SELECT * FROM (SELECT 1 AS x) AS d (y), LATERAL (SELECT 2) e";
    const dn = sqlPlanOf(built(derived), derived).nodes.filter((n) => n.kind === "derived");
    assert.deepEqual(dn.map((n) => [at(derived, n)[0], derived.slice(n.body[0], n.body[1])]), [["(SELECT 1 AS x) AS d (y)", "SELECT 1 AS x"], ["(SELECT 2) e", "SELECT 2"]], "a derived table stands from its parenthesis to its name");
  });
  it("places a CTE's body under its own WITH when a nested one uses its name, and the result after its CTEs", () => {
    const text = "WITH x (a) AS MATERIALIZED (SELECT (1) AS a), y AS (WITH x AS (SELECT 2 AS a) SELECT a FROM x) SELECT * FROM y, x";
    const { nodes } = sqlPlanOf(built(text), text);
    assert.deepEqual(nodes.filter((n) => n.kind === "cte").map((n) => [n.name, at(text, n)[0]]), [["x", "SELECT (1) AS a"], ["y", "WITH x AS (SELECT 2 AS a) SELECT a FROM x"], ["x", "SELECT 2 AS a"]]);
    assert.deepEqual(at(text, nodes.find((n) => n.kind === "result")), ["SELECT * FROM y, x"]);
  });
});

describe("sqlPlanTree", () => {
  it("lists under each node what it reads, a node read twice whole under its first reader", () => {
    const text = TPCDS_QUERIES[1];
    const plan = sqlPlanOf(built(text), text);
    const name = new Map(plan.nodes.map((n) => [n.id, n.name]));
    assert.deepEqual(sqlPlanTree(plan).map((r) => "  ".repeat(r.depth) + name.get(r.id) + (r.dup ? " (above)" : "")), [
      "result", "  y", "    wswscs", "      wscs", "        sq1", "          web_sales", "          catalog_sales", "      date_dim", "    date_dim (above)", "  z", "    wswscs (above)", "    date_dim (above)",
    ]);
  });
});

describe("sqlLineageOf", () => {
  it("takes a part's upstream as all it reads and its downstream as all that reads it, through every read", () => {
    const text = TPCDS_QUERIES[1];
    const plan = sqlPlanOf(built(text), text);
    const id = new Map(plan.nodes.map((n) => [n.name, n.id])), name = new Map(plan.nodes.map((n) => [n.id, n.name]));
    const reads = new Map(plan.nodes.map((n) => [n.id, n.reads.map((r) => r.id)]));
    const names = (set) => [...set].map((x) => name.get(x)).sort();
    const wswscs = sqlLineageOf(reads, id.get("wswscs"));
    assert.deepEqual(names(wswscs.up), ["catalog_sales", "date_dim", "sq1", "web_sales", "wscs"]);
    assert.deepEqual(names(wswscs.down), ["result", "y", "z"]);
    const result = sqlLineageOf(reads, id.get("result"));
    assert.equal(result.down.size, 0);
    assert.ok(!result.up.has(id.get("result")) && result.up.has(id.get("date_dim")));
  });
});
