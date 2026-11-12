// The order of a statement's clauses and its bigrams: what the next clause after another usually is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sqlClauseBigrams, sqlClauseSequence } from "../../../../../src/page/domain/sql/index.js";

test("the outermost block's clauses, in order, a subquery's and a string's left out", () => {
  assert.deepEqual(sqlClauseSequence("SELECT a, count(*) FROM t WHERE x IN (SELECT y FROM u WHERE z = 'from') GROUP BY a ORDER BY 2 DESC LIMIT 5"),
    ["SELECT", "FROM", "WHERE", "GROUP BY", "ORDER BY", "LIMIT"]);
  assert.deepEqual(sqlClauseSequence("select * from t -- where\n"), ["SELECT", "FROM"]);
  assert.deepEqual(sqlClauseSequence("SELECT 1 UNION SELECT 2 ORDER BY 1"), ["SELECT"]);
});

test("bigrams end with the last clause's END", () => {
  assert.deepEqual(sqlClauseBigrams("SELECT status, count(*) FROM orders WHERE status = ? GROUP BY status"), ["SELECT>FROM", "FROM>WHERE", "WHERE>GROUP BY", "GROUP BY>END"]);
  assert.deepEqual(sqlClauseBigrams(""), []);
});
