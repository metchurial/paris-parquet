import assert from "node:assert/strict";
import { test } from "node:test";
import { pgsArrayText, pgsColumnStats, pgsPrefixValues } from "../../../../../src/page/infrastructure/sources/postgres-values.js";

test("pg_stats' anyarray text reads as its elements: quoted, escaped, NULL", () => {
  assert.deepEqual(pgsArrayText("{Paris,Porto}"), ["Paris", "Porto"]);
  assert.deepEqual(pgsArrayText('{"New York","a \\"b\\"",NULL,x}'), ["New York", 'a "b"', null, "x"]);
  assert.deepEqual(pgsArrayText("{0.32,0.19}").map(Number), [0.32, 0.19]);
  assert.deepEqual(pgsArrayText(null), []);
  assert.deepEqual(pgsArrayText("{}"), []);
});

/** A database that answers every statement with `rows` and records what it was sent. */
const fakeDb = (rows) => {
  const sent = [];
  return { sent, assistRead: async (sql, o) => { sent.push({ sql, o }); return rows ? { n: rows.length, columns: rows[0].map((_x, i) => rows.map((r) => r[i])) } : null; } };
};

test("the statistics are read once for the whole table, with each column's privilege", async () => {
  const db = fakeDb([["city", true, 0, 8, "{Paris,Porto}", "{0.32,0.19}", null], ["secret", false, null, null, null, null, null]]);
  const m = await pgsColumnStats(db, { oid: "16384", schema: "s", name: "t" });
  assert.equal(db.sent.length, 1);
  assert.match(db.sent[0].sql, /has_column_privilege\(16384::oid/);
  assert.deepEqual(m.get("city").mcv, [{ value: "Paris", freq: 0.32 }, { value: "Porto", freq: 0.19 }]);
  assert.equal(m.get("secret").readable, false);
  assert.equal(await pgsColumnStats(db, { oid: "x", schema: "s", name: "t" }), null, "an oid that is not one is never written into SQL");
});

test("a prefix query is bounded: grouped, limited, escaped, sampled past a size, under its own timeout, with the scope added", async () => {
  const db = fakeDb([["Porto", 12, 20]]);
  const rel = { schema: "s", name: "t", reltuples: 5e7, columns: [{ name: "city" }, { name: "country" }] };
  const r = await pgsPrefixValues(db, rel, "city", "P_%'", { scope: [{ column: "country", value: "PT" }] });
  const { sql, o } = db.sent[0];
  assert.ok(sql.includes("ILIKE E'P\\\\_\\\\%''%' ESCAPE '\\'"), sql);
  assert.match(sql, /sum\(count\(\*\)\) OVER \(\)/, "in scope, the rows the conditions keep are counted for the share");
  assert.match(sql, /TABLESAMPLE SYSTEM \(2\.0000\)/);
  assert.match(sql, /"country"::text = 'PT'/);
  assert.match(sql, /GROUP BY 1\) g WHERE .* ORDER BY 2 DESC, 1 LIMIT 20$/);
  assert.equal(o.timeoutMs, 150);
  assert.deepEqual(r.values, [{ value: "Porto", count: 600 }], "a sample's counts are scaled back up");
  assert.equal(r.total, 1000);
  assert.equal(await pgsPrefixValues(fakeDb(null), rel, "city", "P"), null, "a cancelled read answers nothing");
  assert.equal(await pgsPrefixValues(db, rel, "nope", "P"), null);
});
