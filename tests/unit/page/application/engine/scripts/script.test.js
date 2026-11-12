// Scripts (src/page/application/engine/scripts/script.js): splitting a text into statements read by the front-end, the DDL a session runs, the
// session catalog (open files, temp tables, views), writes with PostgreSQL's assignment rules and key checks, the run
// report and the final statement's parts. Every script is PostgreSQL text; expected values are PostgreSQL 18.6's,
// metchurial-pg18 (database paris_probe5), with the open files created there as TEMP tables with the same rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalQuery } from "../../../../../../src/page/application/engine/executor/exec.js";
import { decimalType, newCol, relationOf, SqlRefusal, T_INT, T_STRING, typeText, valueText } from "../../../../../../src/page/application/engine/expressions/core.js";
import { newSession, readScript, runScript, scCapturePart, scPartText, scriptReport, scWrapQuery, sessionTables, statementAt } from "../../../../../../src/page/application/engine/scripts/script.js";
import { loadMetchurial } from "../../../../../conformance/lib.mjs";

/* the front-end exactly as the page carries it, with its facts handed to the engine */
const lib = loadMetchurial();

/* a fake executor: SELECT statements return a marker relation with what they were given; evalQuery returns a fixed relation */
function fakeExec(rows) {
  const calls = [];
  const rel = () => relationOf([newCol("id", T_INT, rows.map((r) => r[0])), newCol("name", T_STRING, rows.map((r) => r[1]))], rows.length);
  return {
    calls,
    runStatement: async (model, catalog, profile, env) => { calls.push({ op: "run", model, catalog, profile, env }); return { result: rel(), report: { steps: [{ op: "scan", rows: rows.length, ms: 1 }] } }; },
    evalQuery: async (model, catalog, profile, env) => { calls.push({ op: "eval", model, catalog, profile, env }); return rel(); },
    bindStatement: (model) => { calls.push({ op: "bind", model }); return { plan: {}, outputs: [{ name: "id", type: T_INT }, { name: "name", type: T_STRING }], unsupported: [] }; },
  };
}

const SCRIPT = `CREATE OR REPLACE TEMP VIEW big AS SELECT o.id, o.amount * 2 AS dbl, c.region FROM orders o JOIN customers c ON o.cust_id = c.id WHERE o.amount > 10;
WITH t AS (SELECT region, SUM(amount) s FROM orders GROUP BY region HAVING SUM(amount) > 5), u AS (SELECT * FROM t WHERE s < 100)
SELECT DISTINCT u.region, CASE WHEN s > 50 THEN 'hi' ELSE 'lo' END AS band, ROW_NUMBER() OVER (PARTITION BY region ORDER BY s DESC) rn, CAST(s AS numeric(10,2)) d, COALESCE(NULL, 1) x
FROM u LEFT JOIN customers c USING (region) WHERE u.region IN (SELECT region FROM t) AND EXISTS (SELECT 1 FROM orders WHERE amount > 3) ORDER BY 1 DESC NULLS LAST LIMIT 10 OFFSET 2;
INSERT INTO tmp SELECT * FROM orders WHERE amount > 3;
SELECT a FROM x UNION ALL SELECT b FROM y EXCEPT SELECT c FROM z;`;

const TEMPS = `CREATE TEMP TABLE t1 (id int, amount numeric(10,2)) ON COMMIT PRESERVE ROWS;
INSERT INTO t1 (id, amount) VALUES (1, 2.5), (2, 3.5);
INSERT INTO t1 SELECT id, amount FROM orders WHERE amount > 3;
CREATE TEMP TABLE t2 AS SELECT * FROM orders WITH NO DATA;
WITH t AS (SELECT region, SUM(amount) s FROM orders GROUP BY region HAVING SUM(amount) > 5)
SELECT t.region, t.s, CURRENT_DATE + 3 AS later, to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD') f FROM t INNER JOIN t1 x ON x.id = t.s FETCH FIRST 5 ROWS ONLY;`;

/* the first statement of a text, read the way a script reads it */
const first = (text) => readScript(text, { lib }).statements[0];
/* the text a model node spans: from the first range inside it to the last */
const bodyText = (text, node) => {
  let lo = Infinity, hi = -1;
  const walk = (n) => { if (!n || typeof n !== "object") return; if (Array.isArray(n.range)) { lo = Math.min(lo, n.range[0]); hi = Math.max(hi, n.range[1]); } for (const v of Object.values(n)) walk(v); };
  walk(node);
  return text.slice(lo, hi);
};
/* a column's values as PostgreSQL prints them (null for NULL) */
const texts = (rel, c) => Array.from(rel.cols[c].rows, (v) => (v === null || v === undefined ? null : valueText(v, rel.cols[c].type)));
const outcome = (s) => s.status + (s.error ? ":" + s.error.message : s.unsupported && s.unsupported.length ? ":" + s.unsupported[0].why : "");

test("statement heads and kinds come from the front-end's model", () => {
  const k = (t) => { const st = first(t); return st ? st.kind + ":" + st.head : "none"; };
  assert.equal(k("SELECT 1"), "query:select");
  assert.equal(k("-- c\nWITH a AS (SELECT 1) SELECT * FROM a"), "query:with");
  assert.equal(k("VALUES (1, 2)"), "query:values");
  assert.equal(k("INSERT INTO t VALUES (1)"), "write:insert");
  assert.equal(k("update t set a = 1"), "write:update");
  assert.equal(k("DELETE FROM t"), "write:delete");
  assert.equal(k("MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE"), "write:merge");
  assert.equal(k("CREATE OR REPLACE TEMP VIEW v AS SELECT 1"), "ddl:create-view");
  assert.equal(k("CREATE TABLE t (a INT)"), "ddl:create-table");
  assert.equal(k("CREATE TEMP TABLE t AS SELECT 1"), "ddl:ctas");
  assert.equal(k("CREATE TABLE t AS SELECT 1 WITH NO DATA"), "ddl:ctas");
  assert.equal(k("DROP TABLE IF EXISTS t"), "ddl:drop");
  assert.equal(k("TRUNCATE TABLE t"), "ddl:truncate");
  assert.equal(k("TRUNCATE t"), "ddl:truncate");
  assert.equal(k("SET search_path = public"), "other:set");
  assert.equal(k("COMMIT"), "other:commit");
  assert.equal(k("SHOW TimeZone"), "other:show");
  assert.equal(k("/* only */"), "none");
});

test("readScript: a script splits into four statements with absolute ranges and models", () => {
  const s = readScript(SCRIPT, { lib });
  assert.equal(s.dialect, "postgres");
  assert.equal(s.statements.length, 4);
  const [v, q, ins, setop] = s.statements;
  assert.equal(v.kind, "ddl"); assert.equal(v.head, "create-view");
  assert.equal(v.ddl.name[0].name, "big"); assert.equal(v.ddl.orReplace, true); assert.equal(v.ddl.temporary, true);
  assert.equal(v.ddl.query.kind, "query");
  /* the view's query ranges are absolute in the script: the first item is `o.id` */
  const item = v.ddl.query.body.items[0];
  assert.equal(SCRIPT.slice(item.range[0], item.range[1]), "o.id");
  assert.equal(q.kind, "query"); assert.equal(q.head, "with");
  assert.equal(q.model.ctes.length, 2);
  assert.equal(SCRIPT.slice(q.model.ctes[0].query.body.items[0].range[0], q.model.ctes[0].query.body.items[0].range[1]), "region");
  const lim = q.model.limit.count;
  assert.equal(SCRIPT.slice(lim.range[0], lim.range[1]), "10");
  assert.deepEqual(q.unsupported, []);
  assert.equal(ins.kind, "write"); assert.equal(ins.model.kind, "insert"); assert.equal(ins.model.source.kind, "query");
  assert.equal(SCRIPT.slice(ins.model.source.body.from[0].range[0], ins.model.source.body.from[0].range[1]), "orders");
  assert.equal(setop.model.body.kind, "setop");
});

test("readScript: temp tables with ON COMMIT, INSERT VALUES, INSERT SELECT, CREATE TABLE AS ... WITH NO DATA and a final query", () => {
  const s = readScript(TEMPS, { lib });
  assert.equal(s.statements.length, 5);
  const [tt, insV, insS, ctas, q] = s.statements;
  assert.equal(tt.head, "create-table");
  assert.deepEqual(tt.ddl.name.map((p) => p.name), ["t1"]);
  assert.equal(tt.ddl.columns.length, 2);
  assert.deepEqual(tt.ddl.columns[1].type, decimalType(10, 2));
  assert.equal(tt.ddl.onCommit, "preserve");
  assert.equal(insV.model.source.kind, "values"); assert.equal(insV.model.source.rows.length, 2);
  assert.equal(TEMPS.slice(insV.model.source.rows[1][1].range[0], insV.model.source.rows[1][1].range[1]), "3.5");
  assert.equal(insS.model.source.kind, "query");
  assert.equal(ctas.head, "ctas"); assert.equal(ctas.ddl.withData, false); assert.equal(ctas.ddl.query.body.from[0].name[0].name, "orders");
  assert.equal(q.kind, "query"); assert.equal(q.model.limit.count.value, "5");
  assert.deepEqual(q.unsupported, []);
});

test("readScript: comments, blank statements, MERGE and SET", () => {
  const text = "-- header\nSELECT 1;\n/* gap */ ;\nMERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a;\nSET search_path = public;\nCOMMIT;";
  const s = readScript(text, { lib });
  assert.deepEqual(s.statements.map((x) => x.kind + ":" + x.head), ["query:select", "write:merge", "other:set", "other:commit"]);
  assert.equal(s.statements[1].unsupported[0].construct, "MERGE");
  assert.equal(s.statements[1].unsupported[0].why, "MERGE is not run yet");
  assert.deepEqual(s.statements[1].unsupported[0].range, s.statements[1].range);
  assert.ok(/settings/.test(s.statements[2].notes[0]));
  assert.ok(/transaction/.test(s.statements[3].notes[0]));
});

test("readScript: RETURNING, ON CONFLICT and DELETE ... USING are refused by name before anything runs", () => {
  for (const [text, construct] of [
    ["INSERT INTO k VALUES (5, 'q', 1) RETURNING a", "RETURNING"],
    ["UPDATE k SET v = 0 RETURNING a", "RETURNING"],
    ["DELETE FROM k WHERE a = 3 RETURNING *", "RETURNING"],
    ["INSERT INTO k VALUES (1, 'x', 1) ON CONFLICT DO NOTHING", "ON CONFLICT"],
    ["INSERT INTO k VALUES (1, 'x', 1) ON CONFLICT (a, b) DO UPDATE SET v = EXCLUDED.v", "ON CONFLICT"],
    ["DELETE FROM k USING s WHERE k.a = s.a", "DELETE ... USING"],
  ]) {
    const st = first(text);
    assert.equal(st.kind, "write", text);
    assert.equal(st.unsupported[0].construct, construct, text);
    assert.equal(st.model, null, text);
  }
});

test("DDL from the model: every form a script runs", () => {
  const ddl = (t) => first(t).ddl;
  let text = "CREATE TEMPORARY VIEW v (a, b) AS SELECT 1, 2";
  let d = ddl(text);
  assert.deepEqual(d.columnNames, ["a", "b"]); assert.equal(bodyText(text, d.query), "1, 2"); assert.equal(d.temporary, true);
  text = "CREATE TABLE IF NOT EXISTS t AS SELECT * FROM s";
  d = ddl(text);
  assert.equal(d.ifNotExists, true); assert.equal(d.withData, true); assert.equal(bodyText(text, d.query), "* FROM s");
  text = "CREATE TABLE t2 AS SELECT * FROM orders WITH NO DATA";
  d = ddl(text);
  assert.equal(d.withData, false); assert.equal(bodyText(text, d.query), "* FROM orders");
  d = ddl("CREATE TEMP TABLE t (id int NOT NULL, name varchar(20), amt numeric(10,2), d date, ok boolean, b bigint, f double precision, r real, z timestamptz, c char(5), e text, bt bytea, n numeric, s smallint) ON COMMIT DELETE ROWS");
  assert.equal(d.columns[0].nullable, false); assert.equal(d.columns[0].primaryKey, false);
  assert.equal(d.columns[1].n, 20); assert.equal(d.columns[1].char, false);
  assert.deepEqual(d.columns[2].type, decimalType(10, 2));
  /* PostgreSQL's format_type for the same table */
  assert.deepEqual(d.columns.map((c) => typeText(c.type)), ["integer", "character varying(20)", "numeric(10,2)", "date", "boolean", "bigint", "double precision", "real", "timestamp with time zone", "character(5)", "text", "bytea", "numeric", "smallint"]);
  assert.equal(d.columns[9].n, 5); assert.equal(d.columns[9].char, true);
  assert.equal(d.onCommit, "delete");
  /* a key over several columns is one key, and its columns are NOT NULL */
  d = ddl("CREATE TEMP TABLE k (a int, b text, v int, PRIMARY KEY (a, b))");
  assert.deepEqual(JSON.parse(JSON.stringify(d.keys)), [{ kind: "primary key", names: ["a", "b"] }]);
  assert.deepEqual(d.columns.map((c) => [c.name, c.nullable, c.primaryKey]), [["a", false, false], ["b", false, false], ["v", true, false]]);
  d = ddl("CREATE TEMP TABLE k (id int PRIMARY KEY, u int UNIQUE)");
  assert.deepEqual(d.columns.map((c) => [c.nullable, c.primaryKey, c.unique]), [[false, true, false], [true, false, true]]);
  /* a quoted name keeps its case; an unquoted one folds to lower case */
  d = ddl('CREATE TABLE "Mixed" (a INTEGER, "B c" CHAR(3) DEFAULT \'x\', u SMALLINT UNIQUE)');
  assert.equal(d.name[0].name, "Mixed"); assert.equal(d.name[0].quoted, true); assert.equal(d.columns[1].name, "B c"); assert.equal(d.columns[1].char, true); assert.equal(d.columns[2].unique, true);
  assert.ok(d.notes.some((n) => /DEFAULT/.test(n)));
  assert.equal(ddl("CREATE TABLE MyTable (A int)").name[0].name, "mytable");
  d = ddl("DROP TABLE IF EXISTS t");
  assert.equal(d.ifExists, true); assert.equal(d.what, "table");
  d = ddl("DROP VIEW v"); assert.equal(d.what, "view");
  d = ddl("TRUNCATE TABLE t"); assert.equal(d.name[0].name, "t");
  const refused = (t) => { const st = first(t); return st.unsupported.length ? st.unsupported[0].construct : null; };
  assert.match(refused("CREATE TABLE t (a point)"), /point/);
  assert.match(refused("CREATE TEMP TABLE t (id int) ON COMMIT DROP"), /ON COMMIT DROP/);
  assert.ok(refused("DROP INDEX i"));
  assert.ok(refused("CREATE INDEX ix ON t (a)"));
});

test("inline VALUES are the model's own relations: no hidden temp table, no rewritten text", () => {
  const text = "SELECT * FROM (VALUES (1, 'a'), (2, 'b,c')) AS v(id, name) WHERE id > 0";
  const st = first(text);
  const rel = st.model.body.from[0];
  assert.equal(rel.kind, "values"); assert.equal(rel.rows.length, 2); assert.equal(rel.alias, "v"); assert.deepEqual([...rel.columns], ["id", "name"]);
  assert.equal(text.slice(rel.rows[1][1].range[0], rel.rows[1][1].range[1]), "'b,c'");
  assert.deepEqual(st.notes, []);
  assert.equal(first("VALUES (1), (2)").model.body.kind, "values");
});

function session(extra) {
  const orders = relationOf([newCol("id", T_INT, [1, 2, 3]), newCol("amount", decimalType(10, 2), ["1.00", "5.50", "9.99"])], 3);
  return newSession({ sources: [{ name: "orders.parquet", relation: orders }, ...(extra || [])] });
}

test("session: unquoted names fold to lower case, a schema qualifier is ignored with a note, a temp shadows a file, unbound is null", () => {
  const s = session();
  assert.equal(s.catalog.resolve([{ name: "orders", quoted: false }]).kind, "source");
  assert.equal(s.catalog.resolve([{ name: "ORDERS", quoted: false }]).name, "orders");
  assert.equal(s.catalog.resolve([{ name: "public", quoted: false }, { name: "orders", quoted: false }]).name, "orders");
  assert.ok(s.report.notes.some((n) => /qualifier public/.test(n)));
  assert.equal(s.catalog.resolve([{ name: "nothing", quoted: false }]), null);
  const t1 = relationOf([newCol("id", T_INT, [9])], 1);
  s.temps.set(s.key("t1", false), { kind: "temp", name: "t1", columns: [{ name: "id", type: T_INT, nullable: true }], relation: t1, onCommit: "preserve" });
  assert.equal(s.catalog.resolve([{ name: "T1", quoted: false }]).kind, "temp");
  assert.equal(s.catalog.resolve("t1").relation, t1);
  /* a temp shadows a source with the same name, and says so */
  s.temps.set(s.key("orders", false), { kind: "temp", name: "orders", columns: [], relation: t1, onCommit: "preserve" });
  assert.equal(s.catalog.resolve("orders").kind, "temp");
  assert.ok(s.report.notes.some((n) => /shadows the open file orders/.test(n)));
  const other = session();
  const bound = other.bind("customers", { name: "cust.parquet", relation: relationOf([newCol("id", T_INT, [])], 0) });
  assert.equal(other.catalog.resolve("customers"), bound);
  assert.equal(sessionTables(other).map((t) => t.kind + ":" + t.name).join(","), "source:orders");
});
test("session: a quoted name is compared exactly, so \"ORDERS\" is not orders", () => {
  /* PostgreSQL: relation "ORDERS" does not exist */
  const s = session();
  assert.equal(s.catalog.resolve([{ name: "ORDERS", quoted: true }]), null);
  assert.equal(s.catalog.resolve([{ name: "orders", quoted: true }]).kind, "source");
});
test("session: an unquoted column name finds a file's column with capitals; a table made by SQL matches PostgreSQL exactly", async () => {
  const file = relationOf([newCol("CustomerID", T_INT, [7]), newCol("plain", T_INT, [1])], 1);
  const s = newSession({ sources: [{ name: "orders.parquet", relation: file }] });
  const run = async (sql) => (await runScript(sql, { lib, session: s, continueOnError: true })).statements;
  const value = (st) => (st.status === "done" ? st.result.cols[0].rows[0] : st.status);
  /* the file's own column, also through a CTE or a subquery that passes it on under its own name */
  assert.deepEqual((await run("SELECT customerid FROM orders; SELECT \"CustomerID\" FROM orders; WITH w AS (SELECT * FROM orders) SELECT CUSTOMERID FROM w; SELECT customerid FROM (SELECT CustomerID FROM orders) d")).map(value), [7, 7, 7, 7]);
  /* quoted is exact; a column renamed by SQL, a temp table and a view are named as PostgreSQL names them (42703) */
  assert.deepEqual((await run("SELECT \"customerid\" FROM orders; SELECT x FROM (SELECT CustomerID AS \"X\" FROM orders) d; SELECT customerid FROM orders AS o(\"Cid\", p)")).map((st) => st.status), ["failed", "failed", "failed"]);
  const made = await run("CREATE TEMP TABLE t AS SELECT * FROM orders; CREATE TEMP VIEW v AS SELECT * FROM orders; SELECT customerid FROM t; SELECT \"CustomerID\" FROM t; SELECT customerid FROM v; SELECT \"CustomerID\" FROM v");
  assert.deepEqual(made.slice(2).map(value), ["failed", 7, "failed", 7]);
});

test("session: a quoted name that is a file's location is the open file it names, compared from the file name backwards", () => {
  const rel = (n) => relationOf([newCol("id", T_INT, Array.from({ length: n }, (_x, i) => i))], n);
  const q = (name) => [{ name, quoted: true }];
  const s = newSession({ sources: [
    { name: "orders.tsv", path: "orders.tsv", relation: rel(1) },
    { name: "items.csv", path: "sales/2024/items.csv", relation: rel(2) },
    { name: null, path: "returns/2024/items.csv", relation: rel(3) },
    { name: null, path: "2024-budget.tsv", relation: rel(4) },
  ] });
  /* the page knows only the file's name: any location that ends in it is that file, either way the slashes lean */
  assert.equal(s.catalog.resolve(q("C:\\data\\orders.tsv")).relation.n, 1);
  assert.equal(s.catalog.resolve(q("C:\\\\data\\\\ORDERS.tsv")).relation.n, 1);
  assert.equal(s.catalog.resolve(q("/home/me/data/orders.tsv")).relation.n, 1);
  assert.equal(s.catalog.resolve(q("orders.tsv")).relation.n, 1);
  assert.equal(s.catalog.resolve([{ name: "tsv", quoted: false }, { name: "C:/data/orders.tsv", quoted: true }]).relation.n, 1);
  /* a file with no SQL name of its own is read this way and no other */
  assert.equal(s.catalog.resolve(q("2024-budget.tsv")).relation.n, 4);
  /* the folders the page does know have to agree */
  assert.equal(s.catalog.resolve(q("D:\\x\\sales\\2024\\items.csv")).relation.n, 2);
  assert.equal(s.catalog.resolve(q("returns/2024/items.csv")).relation.n, 3);
  assert.equal(s.catalog.resolve(q("C:\\other\\2023\\items.csv")), null);
  assert.equal(s.catalog.resolve(q("items.csv")), null);
  assert.match(s.catalog.why(q("items.csv")), /could be any of 2 open files \(sales\/2024\/items\.csv, returns\/2024\/items\.csv\)/);
  assert.match(s.catalog.why(q("C:\\data\\missing.tsv")), /has not been opened in this page/);
  /* a location is a quoted name: unquoted, and for any other quoted name, nothing changes */
  assert.equal(s.catalog.resolve([{ name: "orders", quoted: false }, { name: "tsv", quoted: false }]), null);
  assert.equal(s.catalog.why(q("nothing")), null);
  assert.equal(sessionTables(s).map((t) => t.name).join(","), "orders,items");
});

test("runScript: FROM and JOIN read files by their location in double quotes; one not opened is refused in words", async () => {
  const orders = relationOf([newCol("id", T_INT, [1, 2, 3]), newCol("cust", T_INT, [10, 10, 20])], 3);
  const custs = relationOf([newCol("cust", T_INT, [10, 20]), newCol("name", T_STRING, ["Kim", "Lee"])], 2);
  const sources = () => [{ name: "orders.tsv", path: "orders.tsv", relation: orders }, { name: null, path: "ref/cust-list.csv", relation: custs }];
  const joined = await runScript('SELECT c.name, COUNT(*) AS n FROM "C:\\data\\orders.tsv" o JOIN "C:\\data\\ref\\cust-list.csv" c ON o.cust = c.cust GROUP BY c.name ORDER BY c.name', { lib, session: newSession({ sources: sources() }) });
  assert.equal(joined.statements[0].status, "done");
  assert.deepEqual(joined.statements[0].result.cols.map((c) => [...c.rows].map(String)), [["Kim", "Lee"], ["2", "1"]]);
  const one = await runScript('SELECT COUNT(*) AS n FROM "C:\\data\\orders.tsv"', { lib, session: newSession({ sources: sources() }) });
  assert.equal(one.statements[0].status, "done");
  assert.equal(String(one.statements[0].result.cols[0].rows[0]), "3");
  const missing = await runScript('SELECT * FROM "C:\\data\\nowhere.tsv"', { lib, session: newSession({ sources: sources() }) });
  assert.equal(missing.statements[0].status, "refused");
  assert.match(missing.statements[0].unsupported[0].why, /the file C:\\data\\nowhere\.tsv has not been opened in this page/);
});

test("runScript: assignment to numeric(p,s), varchar(n) and char(n) follows PostgreSQL: rounding, blank-trimming, padding and errors", async () => {
  const exec = fakeExec([]);
  const text = "CREATE TEMP TABLE t1 (id int NOT NULL PRIMARY KEY, amount numeric(10,2), note varchar(3), code char(3));\nINSERT INTO t1 (id, amount, note, code) VALUES (1, 2.5, 'a', 'x'), (2, 3, NULL, 'yz');\nINSERT INTO t1 VALUES (3, '7.125', 'b  ', 'q  ');\nINSERT INTO t1 VALUES (4, 7.135, 'c', NULL);\nINSERT INTO t1 (id, amount) VALUES (5, -0.005);";
  const r = await runScript(text, { lib, exec, now: "2026-01-02T03:04:05Z" });
  assert.deepEqual(r.statements.map((s) => s.status), ["done", "done", "done", "done", "done"]);
  assert.equal(r.statements[1].rows, 2);
  assert.equal(r.report.registers.timestamp, Date.UTC(2026, 0, 2, 3, 4, 5));
  const t1 = r.session.catalog.resolve("t1").relation;
  /* numeric(10,2) rounds half away from zero; varchar(3) keeps 'b  ' as written; char(3) pads to three */
  assert.deepEqual(texts(t1, 1), ["2.50", "3.00", "7.13", "7.14", "-0.01"]);
  assert.deepEqual(texts(t1, 2), ["a", null, "b  ", "c", null]);
  assert.deepEqual(texts(t1, 3), ["x  ", "yz ", "q  ", null, null]);
  const q = await runScript("SELECT id, length(note) AS ln, length(code) AS lc, code || '|' AS cc, octet_length(code) AS oc FROM t1 WHERE id <= 4 ORDER BY id", { lib, session: r.session });
  const res = q.statements[0].result;
  /* a char(n) value's trailing blanks do not count in length() or survive ||, but octet_length() counts them */
  assert.deepEqual([1, 2, 3, 4].map((c) => texts(res, c)), [["1", null, "3", "1"], ["1", "2", "1", null], ["x|", "yz|", "q|", null], ["3", "3", "3", null]]);
  /* PostgreSQL's errors: nothing past n but blanks, and no more than p - s digits before the point */
  for (const [sql, re] of [
    ["INSERT INTO t1 (id, note) VALUES (6, 'abcd')", /value too long for type character varying\(3\)/],
    ["INSERT INTO t1 (id, code) VALUES (6, 'abcd')", /value too long for type character\(3\)/],
    ["INSERT INTO t1 (id, amount) VALUES (6, 123456789.5)", /numeric field overflow/],
    ["INSERT INTO t1 (id, amount) VALUES (6, 99999999.995)", /numeric field overflow/],
  ]) {
    const bad = await runScript(sql, { lib, exec, session: r.session });
    assert.equal(bad.statements[0].status, "failed", sql);
    assert.match(bad.statements[0].error.message, re, sql);
  }
  /* blanks past n are dropped */
  const trimmed = await runScript("INSERT INTO t1 (id, note) VALUES (6, 'abc   ')", { lib, exec, session: r.session });
  assert.equal(trimmed.statements[0].status, "done");
  assert.equal(r.session.catalog.resolve("t1").relation.cols[2].rows[5], "abc");
});

test("runScript: numeric(p) and numeric(p,s) columns round on assignment and refuse NaN", async () => {
  const s = session();
  const r = await runScript("CREATE TEMP TABLE nn (x numeric(5,2), y numeric(3));\nINSERT INTO nn (x, y) VALUES (1.005, 1.5), (-1.005, -2.5), (999.994, 999.4);\nINSERT INTO nn (x) VALUES (2.5::float8);", { lib, session: s });
  assert.deepEqual(r.statements.map(outcome), ["done", "done", "done"]);
  const nn = s.catalog.resolve("nn").relation;
  assert.deepEqual(texts(nn, 0), ["1.01", "-1.01", "999.99", "2.50"]);
  assert.deepEqual(texts(nn, 1), ["2", "-3", "999", null]);
  for (const sql of ["INSERT INTO nn (x) VALUES (999.995)", "INSERT INTO nn (y) VALUES (999.5)"]) {
    const bad = await runScript(sql, { lib, session: s });
    assert.match(bad.statements[0].error.message, /numeric field overflow/, sql);
  }
  /* NaN fits any numeric(p, s), an infinity none, as PostgreSQL stores them */
  const nan = await runScript("INSERT INTO nn (x) VALUES ('NaN')", { lib, session: s });
  assert.equal(nan.statements[0].status, "done");
  assert.equal(texts(s.catalog.resolve("nn").relation, 0).at(-1), "NaN");
  const inf = await runScript("INSERT INTO nn (x) VALUES ('Infinity')", { lib, session: s });
  assert.match(inf.statements[0].error.message, /numeric field overflow/);
});

test("runScript: an integer assigned to char(n) longer than n is an error", async () => {
  const s = session();
  await runScript("CREATE TEMP TABLE c3 (a char(3))", { lib, session: s });
  const r = await runScript("INSERT INTO c3 (a) VALUES (12345)", { lib, session: s });
  assert.equal(r.statements[0].status, "failed");
  assert.match(r.statements[0].error.message, /value too long for type character\(3\)/);
});
test("runScript: char(n) compares without its trailing blanks against varchar too", async () => {
  const s = session();
  await runScript("CREATE TEMP TABLE c3 (a char(3), v varchar(3));\nINSERT INTO c3 VALUES ('ab', 'ab'), ('ab ', 'ab ')", { lib, session: s });
  const r = await runScript("SELECT a = v AS eq, a = 'ab' AS ac, v = 'ab' AS vc FROM c3", { lib, session: s });
  const res = r.statements[0].result;
  assert.deepEqual([0, 1, 2].map((c) => texts(res, c)), [["true", "true"], ["true", "true"], ["true", "false"]]);
});

test("runScript: types written as PostgreSQL writes them, filled from untyped literals", async () => {
  const s = session();
  const r = await runScript("CREATE TEMP TABLE g (a int, s text, d date, ts timestamp, tz timestamptz, b boolean, n numeric, r real, f double precision, bi bigint, si smallint, bt bytea);\nINSERT INTO g VALUES (1, 'x', '2024-01-02', '2024-01-02 03:04:05', '2024-01-02 03:04:05+02', 'yes', 1.50, 1.5, 2.5, 3, 4, '\\x41');\nINSERT INTO g (a) VALUES ('12');\nINSERT INTO g (a) VALUES (1.5);", { lib, session: s });
  assert.deepEqual(r.statements.map(outcome), ["done", "done", "done", "done"]);
  const g = s.catalog.resolve("g").relation;
  assert.deepEqual(g.cols.map((_c, i) => texts(g, i)[0]), ["1", "x", "2024-01-02", "2024-01-02 03:04:05", "2024-01-02 01:04:05+00", "true", "1.50", "1.5", "2.5", "3", "4", "\\x41"]);
  /* '12' is read as an integer; 1.5 is rounded to 2 */
  assert.deepEqual(texts(g, 0), ["1", "12", "2"]);
  for (const [sql, re] of [
    ["INSERT INTO g (a) VALUES ('1.5')", /invalid input syntax for type integer: "1.5"/],
    ["INSERT INTO g (si) VALUES (40000)", /smallint out of range/],
    ["INSERT INTO g (a) VALUES (2, 3)", /more expressions than target columns/],
    ["INSERT INTO g (zz) VALUES (2)", /no column named zz/],
  ]) {
    const bad = await runScript(sql, { lib, session: s });
    assert.equal(bad.statements[0].status, "failed", sql);
    assert.match(bad.statements[0].error.message, re, sql);
  }
});
test("runScript: INSERT with fewer values than columns fills the rest with NULL", async () => {
  const s = session();
  await runScript("CREATE TEMP TABLE t4 (id int, amount numeric(10,2), note varchar(3), code char(3))", { lib, session: s });
  const r = await runScript("INSERT INTO t4 VALUES (9, 1)", { lib, session: s });
  assert.equal(r.statements[0].status, "done");
  const t4 = s.catalog.resolve("t4").relation;
  assert.deepEqual(t4.cols.map((_c, i) => texts(t4, i)[0]), ["9", "1.00", null, null]);
});

test("runScript: primary keys and unique columns, one column or several: NOT NULL, duplicates by INSERT and by UPDATE", async () => {
  const s = session();
  const r = await runScript("CREATE TEMP TABLE k (a int, b text, v int, PRIMARY KEY (a, b));\nINSERT INTO k VALUES (1, 'x', 1), (1, 'y', 2), (2, 'x', 3);\nCREATE TEMP TABLE u (a int UNIQUE, b int);\nINSERT INTO u VALUES (1, 1), (NULL, 2), (NULL, 3);", { lib, session: s });
  assert.deepEqual(r.statements.map(outcome), ["done", "done", "done", "done"]);
  /* each is an error in PostgreSQL: duplicate key value violates unique constraint "k_pkey" / "u_a_key", or a NULL in a key column */
  for (const [sql, re] of [
    ["INSERT INTO k VALUES (1, 'x', 9)", /duplicate key value violates the primary key \(a, b\)/],
    ["INSERT INTO k VALUES (1, NULL, 9)", /column b is NOT NULL/],
    ["INSERT INTO k VALUES (3, 'z', 4), (3, 'z', 5)", /duplicate key value violates the primary key \(a, b\)/],
    ["UPDATE k SET b = 'x' WHERE a = 1 AND b = 'y'", /duplicate key value violates the primary key \(a, b\)/],
    ["INSERT INTO u VALUES (1, 4)", /duplicate key value violates the unique \(a\)/],
  ]) {
    const bad = await runScript(sql, { lib, session: s });
    assert.equal(bad.statements[0].status, "failed", sql);
    assert.match(bad.statements[0].error.message, re, sql);
  }
  /* a failed statement leaves the table as it was; an UPDATE that keeps the pairs distinct runs */
  assert.equal(s.catalog.resolve("k").relation.n, 3);
  assert.equal((await runScript("UPDATE k SET b = 'y' WHERE a = 2", { lib, session: s })).statements[0].status, "done");
  const rows = (await runScript("SELECT a, b, v FROM k ORDER BY a, b", { lib, session: s })).statements[0].result;
  assert.deepEqual([0, 1, 2].map((c) => texts(rows, c)), [["1", "1", "2"], ["x", "y", "y"], ["1", "2", "3"]]);
  assert.equal(String((await runScript("SELECT count(*) FROM u", { lib, session: s })).statements[0].result.cols[0].rows[0]), "3");
});
test("runScript: a keyed table through INSERT VALUES, a NOT NULL violation, a duplicate key, an UPDATE that shifts every key down", async () => {
  const exec = fakeExec([]);
  const r = await runScript("CREATE TEMP TABLE t1 (id int NOT NULL PRIMARY KEY, amount numeric(10,2));\nINSERT INTO t1 VALUES (1, 2.5), (2, 3), (3, 7.125)", { lib, exec });
  assert.deepEqual(r.statements.map((s) => s.status), ["done", "done"]);
  const bad = await runScript("INSERT INTO t1 (id) VALUES (NULL)", { lib, exec, session: r.session });
  assert.equal(bad.statements[0].status, "failed");
  assert.match(bad.statements[0].error.message, /id is NOT NULL/);
  assert.equal(r.session.catalog.resolve("t1").relation.n, 3, "a failed insert leaves the table as it was");
  const dup = await runScript("INSERT INTO t1 (id) VALUES (2)", { lib, exec, session: r.session });
  assert.match(dup.statements[0].error.message, /duplicate key value violates the primary key \(id\)/);
  /* the real executor: UPDATE finds its rows with a query */
  const clash = await runScript("UPDATE t1 SET id = 1 WHERE id = 2", { lib, session: r.session });
  assert.equal(clash.statements[0].status, "failed");
  assert.match(clash.statements[0].error.message, /duplicate key value violates the primary key \(id\)/);
  /* PostgreSQL updates the rows in the order they were inserted, each moving onto a key already freed */
  const shift = await runScript("UPDATE t1 SET id = id - 1", { lib, session: r.session });
  assert.equal(shift.statements[0].status, "done");
  assert.deepEqual(r.session.catalog.resolve("t1").relation.cols[0].rows, [0, 1, 2]);
});
test("runScript: an UPDATE that moves a key onto one a later row still holds fails, as PostgreSQL checks a key row by row", async () => {
  const s = session();
  await runScript("CREATE TEMP TABLE t1 (id int PRIMARY KEY);\nINSERT INTO t1 VALUES (1), (2), (3)", { lib, session: s });
  const r = await runScript("UPDATE t1 SET id = id + 1", { lib, session: s });
  assert.equal(r.statements[0].status, "failed");
  assert.match(r.statements[0].error.message, /duplicate key/);
});

test("runScript: writes to an open file are refused with the way out", async () => {
  const exec = fakeExec([]);
  const r = await runScript("INSERT INTO orders VALUES (9, 1.0);\nSELECT 1", { lib, exec, session: session() });
  assert.equal(r.statements[0].status, "refused");
  assert.match(r.statements[0].unsupported[0].why, /orders\.parquet` is an open file and read-only; insert into a temp table/);
  assert.equal(r.statements[1].status, "not-run");
  assert.equal(r.statements[1].note, "not run: statement 1 was refused");
  const d = await runScript("DELETE FROM orders WHERE id = 1", { lib, exec, session: session() });
  assert.match(d.statements[0].unsupported[0].why, /read-only/);
  const dr = await runScript("DROP TABLE orders", { lib, exec, session: session() });
  assert.match(dr.statements[0].unsupported[0].why, /read-only/);
});

test("runScript: INSERT SELECT, CREATE TABLE AS, WITH NO DATA and views through a fake executor", async () => {
  const exec = fakeExec([[1, "a"], [2, "b"]]);
  const text = "CREATE TABLE t2 AS SELECT id, name FROM orders;\nCREATE TABLE t3 AS SELECT id FROM orders WITH NO DATA;\nINSERT INTO t3 SELECT id FROM t2;\nCREATE OR REPLACE TEMP VIEW v AS SELECT * FROM t2 WHERE id > 1;\nSELECT * FROM v;";
  const s = session();
  const r = await runScript(text, { lib, exec, session: s });
  assert.deepEqual(r.statements.map((x) => x.status), ["done", "done", "done", "done", "done"]);
  assert.equal(s.catalog.resolve("t2").relation.n, 2);
  assert.equal(r.statements[0].rows, 2);
  const t3 = s.catalog.resolve("t3");
  assert.deepEqual(t3.columns.map((c) => c.name), ["id", "name"], "WITH NO DATA takes the columns from bindStatement's outputs");
  assert.equal(t3.relation.n, 2, "INSERT SELECT appended the executor's rows");
  assert.equal(s.catalog.resolve("v").kind, "view");
  assert.equal(s.catalog.resolve("v").query.kind, "query");
  const last = r.statements[4];
  assert.equal(last.final, true); assert.equal(last.result.n, 2); assert.equal(last.rows, 2);
  assert.equal(r.report.steps.length, 1);
  const run = exec.calls.find((c) => c.op === "run");
  assert.equal(run.catalog, s.catalog);
  assert.equal(run.env.now.timestamp, r.report.registers.timestamp);
});

test("runScript: CREATE TABLE AS, WITH NO DATA, INSERT SELECT, views and TRUNCATE through the real executor", async () => {
  const customers = relationOf([newCol("id", T_INT, [1, 2, 3, 4]), newCol("name", T_STRING, ["Ann", "Bob", "Cy", null])], 4);
  const s = newSession({ sources: [{ name: "customers", relation: customers }] });
  const text = "CREATE TEMP TABLE s AS SELECT id, name FROM customers WHERE id < 3;\nCREATE TABLE s2 AS SELECT id FROM customers WITH NO DATA;\nINSERT INTO s2 SELECT id FROM customers WHERE id > 2;\nCREATE TEMP VIEW v AS SELECT id FROM s2 WHERE id > 3;\nSELECT (SELECT count(*) FROM s) AS ns, (SELECT count(*) FROM s2) AS n2, (SELECT max(id) FROM v) AS mv;";
  const r = await runScript(text, { lib, session: s });
  assert.deepEqual(r.statements.map(outcome), ["done", "done", "done", "done", "done"]);
  const fin = r.statements[4].result;
  assert.deepEqual([0, 1, 2].map((c) => texts(fin, c)[0]), ["2", "2", "4"]);
  assert.deepEqual(s.catalog.resolve("s").columns.map((c) => c.name + ":" + c.type.t), ["id:int", "name:string"]);
  const t = await runScript("TRUNCATE s2;\nSELECT count(*) FROM s2;", { lib, session: s });
  assert.deepEqual(t.statements.map(outcome), ["done", "done"]);
  assert.equal(String(t.statements[1].result.cols[0].rows[0]), "0");
});

test("runScript: UPDATE and DELETE build a new relation and leave the old one alone", async () => {
  /* UPDATE and DELETE evaluate their WHERE and SET through the query executor */
  const exec = { ...fakeExec([]), evalQuery };
  const s = session();
  await runScript("CREATE TABLE t (id int, amount numeric(10,2), tag text);\nINSERT INTO t VALUES (1, 1.5, 'a'), (2, 2.5, 'b'), (3, 3.5, NULL)", { lib, exec, session: s });
  const before = s.catalog.resolve("t").relation;
  const r = await runScript("UPDATE t AS x SET amount = amount * 2, tag = UPPER(tag) WHERE x.id >= 2;\nDELETE FROM t WHERE tag IS NULL", { lib, exec, session: s });
  assert.deepEqual(r.statements.map((x) => x.status + ":" + x.rows), ["done:2", "done:1"]);
  const after = s.catalog.resolve("t").relation;
  assert.notEqual(after, before);
  assert.deepEqual(before.cols[1].rows, ["1.50", "2.50", "3.50"], "the old relation is untouched");
  assert.deepEqual(after.cols[1].rows, ["1.50", "5.00"]);
  assert.deepEqual(after.cols[2].rows, ["a", "B"]);
  assert.equal(after.n, 2);
  /* PostgreSQL: column "nothere" of relation "t" does not exist */
  const bad = await runScript("UPDATE t SET nothere = 1", { lib, exec, session: s });
  assert.equal(bad.statements[0].status, "failed");
  assert.match(bad.statements[0].error.message, /no column named nothere/);
  const from = await runScript("UPDATE t SET amount = o.amount FROM orders o WHERE t.id = o.id", { lib, exec, session: s });
  assert.equal(from.statements[0].status, "refused");
  assert.match(from.statements[0].unsupported[0].why, /UPDATE with a FROM clause is not run/);
});

test("runScript: an unbound table is refused by name, later statements are not run, `only` and `to` select statements", async () => {
  const exec = fakeExec([[1, "a"]]);
  const text = "SELECT 1 FROM orders;\nSELECT * FROM prod.customers c;\nSELECT 2 FROM orders;";
  const r = await runScript(text, { lib, exec, session: session() });
  assert.deepEqual(r.statements.map((x) => x.status), ["done", "refused", "not-run"]);
  assert.match(r.statements[1].unsupported[0].why, /table prod\.customers is not open; open a file named customers or bind it/);
  assert.equal(r.statements[1].unbound[0].name, "prod.customers");
  assert.equal(r.statements[0].final, true);
  const one = await runScript(text, { lib, exec, session: session(), only: 2 });
  assert.deepEqual(one.statements.map((x) => x.status), ["not-run", "not-run", "done"]);
  assert.equal(one.statements[2].final, true);
  const upTo = await runScript(text, { lib, exec, session: session(), to: 0 });
  assert.deepEqual(upTo.statements.map((x) => x.status), ["done", "not-run", "not-run"]);
  assert.equal(upTo.statements[1].note, "not run: outside the selection");
});

test("runScript: MERGE is refused, SET is skipped, a table made twice fails, a syntax error fails the statement", async () => {
  const exec = fakeExec([]);
  const r = await runScript("SET search_path = public;\nCREATE TABLE t (a int);\nCREATE TABLE t (a int);", { lib, exec, session: session() });
  assert.deepEqual(r.statements.map((x) => x.status), ["skipped", "done", "failed"]);
  /* PostgreSQL: relation "t" already exists */
  assert.match(r.statements[2].error.message, /already exists/);
  const again = await runScript("CREATE TABLE IF NOT EXISTS t (a int)", { lib, exec, session: r.session });
  assert.equal(again.statements[0].status, "done");
  const m = await runScript("MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE", { lib, exec });
  assert.equal(m.statements[0].status, "refused");
  assert.equal(m.statements[0].unsupported[0].construct, "MERGE");
  const synt = await runScript("CREATE TABLE (a int)", { lib, exec });
  assert.equal(synt.statements[0].status, "failed");
});

test("readScript: a statement the front-end modelled past a parse error is not run; the parser's error and position are", async () => {
  /* the model reads MySQL's WITH ROLLUP as a rollup; PostgreSQL: syntax error at or near "WITH" */
  const text = "SELECT 1 AS a;\nSELECT id FROM orders GROUP BY id WITH ROLLUP;\nSELECT 2 AS b";
  const at = text.indexOf("WITH ROLLUP");
  const st = readScript(text, { lib }).statements[1];
  assert.equal(st.model, null);
  assert.equal(st.diagnostics[0].code, "syntax");
  assert.equal(st.diagnostics[0].range[0], at);
  const r = await runScript(text, { lib, exec: fakeExec([]), session: session(), continueOnError: true });
  assert.deepEqual(r.statements.map((x) => x.status), ["done", "failed", "done"]);
  /* what PostgreSQL 14 added reads clean: JOIN ... USING (...) AS j, a string continued on the next line */
  for (const ok of ["SELECT 'a'\n'b' AS ab", "SELECT x.id FROM orders JOIN customers USING (id) AS x"]) assert.deepEqual(readScript(ok, { lib }).statements[0].diagnostics, [], ok);
  /* Spark's PARTITIONED BY is refused by name, with PostgreSQL's spelling */
  const p = readScript("CREATE TABLE t2 PARTITIONED BY (region) AS SELECT * FROM orders", { lib }).statements[0];
  assert.equal(p.unsupported[0].construct, "PARTITIONED BY");
  assert.match(p.unsupported[0].why, /is not PostgreSQL; .*WITH \(partitioning = /);
});

test("runScript: ON COMMIT DELETE ROWS keeps its rows through the run, which is one transaction, and empties after; DROP and TRUNCATE work on temps", async () => {
  const s = session();
  /* in PostgreSQL the same text sent as one query is one implicit transaction: the last SELECT gives 2,1 */
  const r = await runScript("CREATE TEMP TABLE d (id int) ON COMMIT DELETE ROWS;\nCREATE TEMP TABLE p (id int) ON COMMIT PRESERVE ROWS;\nINSERT INTO d VALUES (1), (2);\nINSERT INTO p VALUES (1);\nSELECT (SELECT count(*) FROM d) || ',' || (SELECT count(*) FROM p) AS n", { lib, session: s });
  assert.deepEqual(r.statements.map((x) => x.status), ["done", "done", "done", "done", "done"]);
  assert.equal(r.statements[2].rows, 2);
  assert.equal(r.statements[4].result.cols[0].rows[0], "2,1");
  assert.equal(s.catalog.resolve("d").relation.n, 0);
  assert.equal(s.catalog.resolve("p").relation.n, 1);
  /* PostgreSQL: relation "p" already exists */
  const again = await runScript("CREATE TEMP TABLE p (id int)", { lib, session: s });
  assert.match(again.statements[0].error.message, /already exists/);
  const t = await runScript("TRUNCATE p;\nDROP TABLE d;\nDROP TABLE IF EXISTS d;\nDROP TABLE d", { lib, session: s });
  assert.deepEqual(t.statements.map((x) => x.status), ["done", "done", "done", "failed"]);
  assert.equal(s.catalog.resolve("p").relation.n, 0);
  assert.equal(s.catalog.resolve("d"), null);
  assert.deepEqual(sessionTables(s).map((x) => x.kind + ":" + x.name), ["source:orders", "temp:p"]);
});

test("runScript: inline VALUES are run from the model, in a view and on their own; rows of different widths fail", async () => {
  const s = session();
  const r = await runScript("CREATE TEMP VIEW hav AS SELECT * FROM (VALUES ('one', 1), ('two', 2), (NULL, 3)) AS hav(k, v);\nSELECT k, sum(v) AS s FROM hav GROUP BY k ORDER BY k", { lib, session: s, now: 0 });
  assert.deepEqual(r.statements.map((x) => x.status), ["done", "done"]);
  const view = s.catalog.resolve("hav");
  assert.equal(view.kind, "view");
  assert.equal(view.query.body.from[0].kind, "values");
  assert.deepEqual(view.columns.map((c) => c.name + ":" + c.type.t), ["k:string", "v:int"]);
  /* the NULL group sorts last */
  assert.deepEqual(r.statements[1].result.cols[0].rows, ["one", "two", null]);
  assert.deepEqual(r.statements[1].result.cols[1].rows.map(Number), [1, 2, 3]);
  assert.ok(!sessionTables(s).some((t) => /__values/.test(t.name)), "no hidden table is made for them");
  const bare = await runScript("VALUES (1, 'a'), (2, 'b')", { lib, session: s });
  assert.equal(bare.statements[0].status, "done");
  assert.equal(bare.statements[0].model.body.kind, "values");
  assert.deepEqual(bare.statements[0].result.cols.map((c) => c.name), ["column1", "column2"]);
  assert.equal(bare.statements[0].result.n, 2);
  /* PostgreSQL: VALUES lists must all be the same length */
  const bad = await runScript("SELECT * FROM (VALUES (1, 2), (3)) AS t(a, b)", { lib, session: s });
  assert.equal(bad.statements[0].status, "failed");
  assert.match(bad.statements[0].error.message, /VALUES row 2 has 1 values, the first has 2/);
});

test("runScript: a refusal or an error from the executor is positioned and stops the run", async () => {
  const exec = fakeExec([]);
  exec.runStatement = async (model) => { throw new SqlRefusal("DISTINCT ON", model.range, "DISTINCT ON is not run"); };
  const r = await runScript("SELECT 1 FROM orders;\nSELECT 2 FROM orders", { lib, exec, session: session() });
  assert.deepEqual(r.statements.map((x) => x.status), ["refused", "not-run"]);
  assert.deepEqual(r.statements[0].unsupported[0].range, r.statements[0].model.range);
  exec.runStatement = async () => { throw new Error("boom"); };
  const f = await runScript("SELECT 1 FROM orders", { lib, exec, session: session() });
  assert.equal(f.statements[0].status, "failed"); assert.equal(f.statements[0].error.code, "internal");
  const ac = new AbortController(); ac.abort();
  const c = await runScript("SELECT 1 FROM orders", { lib, exec, session: session(), signal: ac.signal });
  assert.equal(c.statements[0].error.code, "cancelled");
});

test("scriptReport counts kinds, refusals, unbound names and writes to sources without running", () => {
  const exec = fakeExec([]);
  exec.bindStatement = (model) => ({ plan: null, outputs: [], unsupported: model.body && model.body.kind === "setop" ? [{ construct: "UNION", range: model.range, why: "no" }] : [] });
  const text = "SET a = 1;\nSELECT * FROM orders;\nSELECT * FROM prod.customers;\nSELECT a FROM x UNION SELECT b FROM orders;\nINSERT INTO orders VALUES (1, 2);\nMERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE;\nCREATE TEMP TABLE t (a int);";
  const rep = scriptReport(text, { lib, exec, session: session() });
  assert.equal(rep.statements, 7);
  assert.deepEqual(rep.kinds, { query: 3, write: 2, ddl: 1, other: 1, unknown: 0, empty: 0 });
  assert.deepEqual(rep.refused.map((r) => r.construct + ":" + r.count).sort(), ["MERGE:1", "UNION:1"]);
  assert.deepEqual(rep.unbound.map((u) => u.name).sort(), ["prod.customers", "x"]);
  assert.deepEqual(rep.writesToSources.map((w) => w.head + ":" + w.name), ["insert:orders"]);
  assert.equal(exec.calls.filter((c) => c.op !== "bind").length, 0, "nothing ran");
});

test("statementAt finds the statement under the caret or the nearest before it", () => {
  const s = readScript("SELECT 1;\n\nSELECT 2;  \nSELECT 3", { lib });
  assert.equal(statementAt(s, 3).index, 0);
  assert.equal(statementAt(s, 10).index, 0, "the blank line after a statement belongs to it");
  assert.equal(statementAt(s, 13).index, 1);
  assert.equal(statementAt(s, 100).index, 2);
  assert.equal(statementAt(s, 0).index, 0);
});

/* end to end, through the real executor (application/engine/executor/exec.js), on in-memory relations; the same script sent to PostgreSQL as
   one query gives the same final rows */
test("end to end: a temp table, INSERT VALUES, INSERT SELECT, a CTE, a join and FETCH FIRST", async () => {
  const orders = relationOf([newCol("id", T_INT, [1, 2, 3, 4]), newCol("region", T_STRING, ["north", "south", "north", "east"]), newCol("amount", decimalType(10, 2), ["10.00", "2.50", "5.25", "40.00"])], 4);
  const text = `CREATE TEMP TABLE t1 (id int NOT NULL, amount numeric(10,2)) ON COMMIT PRESERVE ROWS;
INSERT INTO t1 (id, amount) VALUES (9, 2.5), (1, 3.5);
INSERT INTO t1 SELECT id, amount FROM orders WHERE amount > 3;
WITH t AS (SELECT region, SUM(amount) AS s FROM orders GROUP BY region HAVING SUM(amount) > 5)
SELECT t.region, t.s, x.amount FROM t INNER JOIN t1 x ON x.id = 1 ORDER BY t.region, x.amount FETCH FIRST 5 ROWS ONLY;`;
  const r = await runScript(text, { lib, tables: { orders }, now: "2026-01-02T03:04:05Z" });
  assert.deepEqual(r.statements.map(outcome), ["done", "done", "done", "done"]);
  assert.equal(r.statements[2].rows, 3);
  assert.deepEqual(r.session.catalog.resolve("t1").relation.cols[0].rows, [9, 1, 1, 3, 4]);
  const fin = r.statements[3];
  assert.equal(fin.final, true);
  assert.deepEqual(fin.result.cols.map((c) => c.name), ["region", "s", "amount"]);
  /* north 15.25 and east 40.00 pass HAVING; t1 has two rows with id 1 (3.50 and 10.00), so four rows */
  assert.deepEqual([0, 1, 2].map((c) => texts(fin.result, c)), [["east", "east", "north", "north"], ["40.00", "40.00", "15.25", "15.25"], ["3.50", "10.00", "3.50", "10.00"]]);
  assert.equal(r.profile, "PostgreSQL 18");
  assert.equal(r.dialect, "postgres");
});

test("end to end: a view over VALUES, CREATE TABLE AS with GROUP BY, a final joined select", async () => {
  const text = `CREATE TEMP VIEW hav AS SELECT * FROM (VALUES ('one', 1), ('two', 2), ('three', 3), ('one', 5)) AS hav(k, v);
CREATE TABLE totals AS SELECT k, sum(v) AS total FROM hav GROUP BY k;
SELECT h.k, h.v, t.total FROM hav h JOIN totals t ON h.k = t.k WHERE t.total > 2 ORDER BY h.k, h.v;`;
  const r = await runScript(text, { lib, now: 0 });
  assert.deepEqual(r.statements.map(outcome), ["done", "done", "done"]);
  const totals = r.session.catalog.resolve("totals");
  assert.equal(totals.relation.n, 3);
  /* sum of integers is bigint */
  assert.deepEqual(totals.columns.map((c) => c.name + ":" + c.type.t), ["k:string", "total:bigint"]);
  const fin = r.statements[2].result;
  assert.deepEqual(fin.cols[0].rows, ["one", "one", "three"]);
  assert.deepEqual(fin.cols[1].rows, [1, 5, 3]);
  assert.deepEqual(fin.cols[2].rows.map(Number), [6, 6, 3]);
  const div = await runScript("SELECT 7 / 2 AS q, 7 / 2.0 AS d", { lib });
  assert.deepEqual([texts(div.statements[0].result, 0), texts(div.statements[0].result, 1)], [["3"], ["3.5000000000000000"]]);
});

test("a statement that starts with no statement word is an error with its position, not a skipped statement", () => {
  const text = "ELECT customer_id FROM orders UNION ALL SELECT customer_id FROM orders;\nSET x = 1;";
  const r = readScript(text, { lib });
  assert.equal(r.statements[0].kind, "unknown");
  assert.deepEqual(r.statements[0].diagnostics.map((d) => [d.message, d.range]), [["no statement starts with ELECT; did you mean SELECT?", [0, 5]]]);
  assert.equal(r.statements[1].kind, "other");
  assert.ok(/SET is not run here|skipped/.test(r.statements[1].notes[0] || ""));
});

test("scWrapQuery: another alias, for a join over the statement", () => {
  const q = "SELECT a FROM v;";
  const read = readScript(q, { lib });
  assert.equal(scWrapQuery(q, read.statements[0], "SELECT *\nFROM q\nJOIN c ON q.a = c.a;", "q"), "SELECT *\nFROM (\n  SELECT a FROM v\n) AS q\nJOIN c ON q.a = c.a;");
  assert.equal(scWrapQuery(q, read.statements[0], "SELECT * FROM t", "q"), null);
});
test("scWrapQuery: the builder's query printed over q takes the final statement as FROM (...) AS q", () => {
  const q = "CREATE TEMP VIEW v AS SELECT 1 AS a;\nSELECT a, b\nFROM v;";
  const read = readScript(q, { lib });
  assert.equal(scWrapQuery(q, read.statements[1], "SELECT b AS bee\nFROM q\nWHERE a = 1;"), "CREATE TEMP VIEW v AS SELECT 1 AS a;\nSELECT b AS bee\nFROM (\n  SELECT a, b\n  FROM v\n) AS q\nWHERE a = 1;");
});

test("a part read after the script has the rows the final statement read, not what a later statement left", async () => {
  const run = await runScript("CREATE TABLE t1 (k int);\nINSERT INTO t1 VALUES (1), (2);\nWITH w AS (SELECT k FROM t1) SELECT COUNT(*) AS n FROM w;\nINSERT INTO t1 VALUES (3);", { lib });
  const st = run.statements.find((s) => s.final);
  const [w] = st.report.intermediates;
  assert.equal(w.rows, 2);
  const r = await scCapturePart(run, st, w.path);
  assert.deepEqual(r.result.cols[0].rows, [1, 2]);
  /* and a table ON COMMIT DELETE ROWS, emptied when the script ends */
  const del = await runScript("CREATE TEMP TABLE t (k int) ON COMMIT DELETE ROWS;\nINSERT INTO t VALUES (1), (2);\nWITH w AS (SELECT k FROM t) SELECT COUNT(*) AS n FROM w;", { lib });
  const st2 = del.statements.find((s) => s.final);
  assert.equal(del.session.catalog.resolve("t").relation.n, 0);
  assert.equal((await scCapturePart(del, st2, st2.report.intermediates[0].path)).result.n, 2);
});

test("a CTE several parts read is made once, under its first reader; the others say they read it; a failure marks its part", async () => {
  const text = "WITH base AS (SELECT * FROM (VALUES (1, 'a'), (2, 'b'), (3, 'a')) AS o(k, g)),\n a AS (SELECT g, COUNT(*) AS n FROM base GROUP BY g),\n b AS (SELECT COUNT(*) AS n FROM base)\nSELECT a.g, a.n, b.n AS total FROM a CROSS JOIN b ORDER BY a.g;";
  const run = await runScript(text, { lib });
  const st = run.statements.find((s) => s.final);
  const shape = (nodes) => nodes.map((n) => n.kind + " " + n.name + " " + n.rows + (n.reads ? " reads " + n.reads.join(",") : "") + (n.children.length ? " [" + shape(n.children) + "]" : "")).join(", ");
  assert.equal(shape(st.report.intermediates), "cte a 2 [cte base 3], cte b 1 reads 0/0");
  /* a click on the part reads it where it was made */
  assert.equal((await scCapturePart(run, st, "0/0")).result.n, 3);
  /* PostgreSQL: invalid input syntax for type integer: "x1" */
  const bad = await runScript("WITH good AS (SELECT 1 AS x), bad AS (SELECT CAST('x' || x::text AS int) AS y FROM good)\nSELECT (SELECT COUNT(*) FROM good) AS n, (SELECT MAX(y) FROM bad) AS y;", { lib });
  const failed = bad.statements[0];
  assert.equal(failed.status, "failed");
  assert.match(failed.error.message, /invalid input syntax for type integer: "x1"/);
  assert.equal(shape(failed.report.intermediates), "subquery null 1 [cte good 1], subquery null null [cte bad null reads 0/0]");
  assert.deepEqual(failed.report.intermediates.map((n) => !!n.failed), [false, true]);
  assert.equal(failed.report.intermediates[1].children[0].failed, true);
});

test("a part of a derived table is read by its two-part name, apart from a file of the same own name", async () => {
  const rel = (n) => relationOf([newCol("id", T_INT, Array.from({ length: n }, (_, i) => i))], n);
  const s = newSession({ sources: [{ name: "customers", relation: rel(40) }, { name: "derived_3_customers", relation: rel(41), qualifier: "derived_3", part: "customers" }] });
  const count = async (sql) => (await runScript(sql, { lib, session: s })).statements[0].result.cols[0].rows[0];
  assert.equal(Number(await count("SELECT COUNT(*) FROM derived_3.customers")), 41);
  assert.equal(Number(await count("SELECT COUNT(*) FROM customers")), 40);
  assert.equal(Number(await count("SELECT COUNT(*) FROM derived_3_customers")), 41);
});

test("scPartText: a part's own text in the script, as the plan outline places it: a CTE's body under its own WITH when a nested one uses its name, a subquery's query inside its parentheses", async () => {
  const text = "WITH t AS (SELECT 1 AS x),\n t2 AS (WITH t AS (SELECT 2 AS x) SELECT * FROM t)\nSELECT * FROM t2 WHERE x IN (SELECT x FROM t) AND EXISTS (SELECT 1 FROM t);";
  const run = await runScript(text, { lib });
  const st = run.statements.find((s) => s.final);
  const all = [];
  const walk = (nodes) => { for (const n of nodes) { all.push(n); walk(n.children); } };
  walk(st.report.intermediates);
  assert.deepEqual(all.map((n) => n.kind + " " + n.name + ": " + (scPartText(text, st, n) || {}).text), [
    "cte t2: WITH t AS (SELECT 2 AS x) SELECT * FROM t",
    "cte t: SELECT 2 AS x",
    "subquery null: SELECT x FROM t",
    "cte t: SELECT 1 AS x",
    "subquery null: SELECT 1 FROM t",
  ]);
});
