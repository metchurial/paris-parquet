// What a statement names, read without the front-end: tables and aliases, the clause at the
// caret, and the conditions already written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { assistClauseAt, assistScopeConditions, assistStatementAt, assistTableRefs } from "../../../../../src/page/domain/assist/index.js";

const names = (sql) => assistTableRefs(sql).map((r) => r.name + (r.alias ? " " + r.alias : ""));

test("the tables a statement names, qualified, quoted, aliased, in FROM lists, joins and writes", () => {
  assert.deepEqual(names("SELECT * FROM lake.demo.customers WHERE city = 'P"), ["lake.demo.customers"]);
  assert.deepEqual(names("SELECT * FROM demo.Orders o JOIN \"Paris\".demo.\"Items\" AS i ON o.id = i.oid, x"), ["demo.orders o", "Paris.demo.Items i", "x"]);
  assert.deepEqual(names("INSERT INTO t SELECT * FROM (SELECT * FROM u) s"), ["t", "u"]);
  assert.deepEqual(names("UPDATE a SET x = 1 FROM b WHERE a.id = b.id"), ["a", "b"]);
  assert.deepEqual(names("SELECT * FROM generate_series(1, 3) g, t WHERE 'FROM x' = '1'"), ["t"]);
  assert.deepEqual(names("SELECT * FROM t -- FROM u\nJOIN v ON true"), ["t", "v"]);
  assert.equal(assistTableRefs("SELECT * FROM a.b")[0].last, "b");
});

test("the statement the caret is in", () => {
  const text = "SELECT 1; SELECT * FROM t WHERE x = ';'; SELECT 2";
  const st = assistStatementAt(text, 25);
  assert.equal(st.text.trim(), "SELECT * FROM t WHERE x = ';'");
});

test("the clause at the caret, and whether the block is grouped", () => {
  assert.deepEqual(assistClauseAt("SELECT * FROM t GROUP BY ", 25), { clause: "group-by", grouped: true });
  assert.deepEqual(assistClauseAt("SELECT a, count(*) FROM t GROUP BY a ORDER BY ", 46), { clause: "order-by", grouped: true });
  assert.deepEqual(assistClauseAt("SELECT * FROM t ORDER BY ", 25), { clause: "order-by", grouped: false });
  assert.equal(assistClauseAt("SELECT * FROM t WHERE x IN (SELECT y FROM u WHERE ", 50).clause, "where");
  assert.equal(assistClauseAt("SELECT count(", 13).clause, "select");
});

test("the conditions written before the comparison being typed", () => {
  assert.deepEqual(assistScopeConditions("SELECT * FROM t WHERE country = 'PT' AND city = 'P", 50), [{ qualifier: null, column: "country", value: "PT" }]);
  assert.deepEqual(assistScopeConditions("SELECT * FROM t c WHERE c.country = 'PT' AND n = 3 AND city = ", 61), [{ qualifier: "c", column: "country", value: "PT" }, { qualifier: null, column: "n", value: 3 }]);
  assert.deepEqual(assistScopeConditions("SELECT * FROM t WHERE country = 'PT' OR city = 'P", 49), [], "an OR keeps no scope");
  assert.deepEqual(assistScopeConditions("SELECT * FROM t WHERE city = 'P", 30), []);
});
