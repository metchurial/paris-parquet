// The database source without a server (P8, decision 5): PostgreSQL's types as the engine's, a batch's values, the
// keyset and block-range page plans and the statements that read them, the predicates and key sets pushed, the choice
// between a key set and a range, which queries may go to the database whole, and how a database finds a table's name.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { specToType, typeText } from "../../../../../src/page/application/engine/expressions/core.js";
import { chooseKeyAccess, DB_ANY_KEYS, pushTargetOf, wholeReadRefusal } from "../../../../../src/page/application/use-cases/index.js";
import { PG_OID } from "../../../../../src/page/infrastructure/postgres/index.js";
import {
  PGS_PAGE_ROWS, PgDatabase, pgSourceSpec, pgsBlockPages, pgsBlocksPerPage, pgsColumnValues, pgsKeyArray, pgsKeysetMarks, pgsKeysetPages,
  pgsLiteral, pgsNumericModifier, pgsPageRowsFor, pgsPageSelect, pgsPushablePredicates, pgsSelect, pgsValueStats,
} from "../../../../../src/page/infrastructure/sources/index.js";

const typmodOf = (p, s) => ((p << 16) | s) + 4;
const engineType = (oid, typmod, name) => typeText(specToType(pgSourceSpec(oid, typmod ?? -1, name)));

describe("PostgreSQL types as the engine's", () => {
  it("map each type to the engine type PostgreSQL would name", () => {
    assert.equal(engineType(PG_OID.bool), "boolean");
    assert.equal(engineType(PG_OID.int2), "smallint");
    assert.equal(engineType(PG_OID.int4), "integer");
    assert.equal(engineType(PG_OID.int8), "bigint");
    assert.equal(engineType(PG_OID.float4), "real");
    assert.equal(engineType(PG_OID.float8), "double precision");
    assert.equal(engineType(PG_OID.numeric, typmodOf(10, 2)), "numeric(10,2)");
    assert.equal(engineType(PG_OID.numeric, -1), "numeric");
    assert.equal(engineType(PG_OID.date), "date");
    assert.equal(engineType(PG_OID.time), "time");
    assert.equal(engineType(PG_OID.timestamp), "timestamp");
    assert.equal(engineType(PG_OID.timestamptz), "timestamp with time zone");
    assert.equal(engineType(PG_OID.interval), "interval");
    assert.equal(engineType(PG_OID.bytea), "bytea");
    for (const oid of [PG_OID.text, PG_OID.varchar, PG_OID.bpchar, PG_OID.name, PG_OID.json, PG_OID.jsonb, PG_OID.uuid]) assert.equal(engineType(oid), "text");
    /* a type the client reads as text (an array, inet, an enum) is its text */
    assert.equal(engineType(1007, -1, "integer[]"), "text");
    assert.equal(pgSourceSpec(1007, -1, "integer[]").label, "integer[]");
  });

  it("read a numeric's precision and scale from its typmod, a negative scale as none", () => {
    assert.deepEqual(pgsNumericModifier(typmodOf(12, 2)), { precision: 12, scale: 2 });
    assert.deepEqual(pgsNumericModifier(typmodOf(38, 0)), { precision: 38, scale: 0 });
    assert.equal(pgsNumericModifier(-1), null);
    /* numeric(5,-2): PostgreSQL 15 keeps the scale as 11 signed bits */
    assert.equal(pgsNumericModifier(((5 << 16) | (-2 & 0x7ff)) + 4), null);
  });

  it("turn a batch column into the engine's values, NULL as null", () => {
    const bits = (n, nulls) => {
      const v = new Uint8Array((n + 7) >> 3);
      for (let i = 0; i < n; i++) if (!nulls.includes(i)) v[i >> 3] |= 1 << (i & 7);
      return v;
    };
    const col = (kind, values, extra = {}) => {
      const n = values ? values.length : extra.offsets.length - 1;
      return { name: "c", kind, length: n, validity: bits(n, extra.nulls || []), values, ...extra };
    };
    assert.deepEqual(pgsColumnValues(col("int32", Int32Array.of(1, -2, 0), { nulls: [2] })), [1, -2, null]);
    assert.deepEqual(pgsColumnValues(col("int64", BigInt64Array.of(5n, 9007199254740993n))), [5, 9007199254740993n]);
    assert.deepEqual(pgsColumnValues(col("bool", Uint8Array.of(1, 0))), [true, false]);
    assert.deepEqual(pgsColumnValues(col("date", Int32Array.of(0, 1, 2147483647, -2147483648))), [0, 86400000, Infinity, -Infinity]);
    assert.deepEqual(pgsColumnValues(col("timestamptz", BigInt64Array.of(1500n, 9223372036854775807n))), [1.5, Infinity]);
    assert.deepEqual(pgsColumnValues(col("interval", BigInt64Array.of(3000n), { days: Int32Array.of(2), months: Int32Array.of(14) })), [{ months: 14, days: 2, ms: 3 }]);
    const text = (strings, kind = "text", extra = {}) => {
      const enc = new TextEncoder(), parts = strings.map((s) => enc.encode(s ?? ""));
      const offsets = new Int32Array(parts.length + 1);
      parts.forEach((p, i) => { offsets[i + 1] = offsets[i] + p.length; });
      const bytes = new Uint8Array(offsets[parts.length]);
      parts.forEach((p, i) => { bytes.set(p, offsets[i]); });
      return col(kind, undefined, { offsets, bytes, nulls: strings.flatMap((s, i) => (s === null ? [i] : [])), ...extra });
    };
    assert.deepEqual(pgsColumnValues(text(["abc", "héllo 🌍", "", null, "x".repeat(100)])), ["abc", "héllo 🌍", "", null, "x".repeat(100)]);
    assert.deepEqual(pgsColumnValues(text(["1.50", "-0.001"], "numeric")), ["1.50", "-0.001"]);
    assert.throws(() => pgsColumnValues(text(["NaN"], "numeric")), /numeric NaN/);
    const bytes = pgsColumnValues(text(["ab"], "bytes"))[0];
    assert.ok(bytes instanceof Uint8Array && bytes.length === 2);
  });
});

describe("pages of a table", () => {
  it("are exact from the keys at each page's first and last row", () => {
    const marks = [1, 4, 5, 8, 9, 10].map((n) => ({ n, key: n * 10 }));
    assert.deepEqual(pgsKeysetPages(marks, 4), [
      { rows: 4, first: 1, lo: 10, hi: 40 },
      { rows: 4, first: 5, lo: 50, hi: 80 },
      { rows: 2, first: 9, lo: 90, hi: 100 },
    ]);
    assert.deepEqual(pgsKeysetPages([{ n: 1, key: "a" }], 4), [{ rows: 1, first: 1, lo: "a", hi: "a" }]);
    assert.throws(() => pgsKeysetPages([{ n: 1, key: 1 }, { n: 9, key: 9 }], 4), /no first key/);
  });

  it("by block range skip ranges with no rows", () => {
    assert.deepEqual(pgsBlockPages([{ p: 0, n: 10 }, { p: 1, n: 0 }, { p: 3, n: 7 }], 100), [
      { rows: 10, blockFrom: 0, blockTo: 100 },
      { rows: 7, blockFrom: 300, blockTo: 400 },
    ]);
    assert.equal(pgsBlocksPerPage(1000, 100000, 1000), 10);
    assert.equal(pgsBlocksPerPage(0, -1, 1000), 1024);
  });

  it("hold a bounded number of rows: a row group's at most, never fewer than a screenful", () => {
    assert.equal(pgsPageRowsFor(8), PGS_PAGE_ROWS);
    assert.equal(pgsPageRowsFor(1024), 65536);
    assert.equal(pgsPageRowsFor(1e9), 4096);
  });

  it("are read in the page's own order, whole or in part", () => {
    const rel = { schema: "public", name: "big", kind: "r", key: { name: "id", type: "bigint" } };
    assert.equal(pgsPageSelect(rel, ["id", "Na me"], { lo: "1", hi: "131072" }),
      `SELECT "id", "Na me" FROM "public"."big" WHERE "id" >= '1'::bigint AND "id" <= '131072'::bigint ORDER BY "id"`);
    assert.equal(pgsPageSelect(rel, ["id"], { lo: "1", hi: "9" }, 3, 5), `SELECT "id" FROM "public"."big" WHERE "id" >= '1'::bigint AND "id" <= '9'::bigint ORDER BY "id" OFFSET 3 LIMIT 2`);
    const heap = { schema: "s", name: "h", kind: "r", key: null };
    assert.equal(pgsPageSelect(heap, ["a"], { blockFrom: 0, blockTo: 64 }), `SELECT "a" FROM "s"."h" WHERE ctid >= '(0,0)'::tid AND ctid < '(64,0)'::tid ORDER BY ctid`);
    assert.match(pgsPageSelect({ ...heap, kind: "p" }, ["a"], { blockFrom: 0, blockTo: 64 }), /ORDER BY tableoid, ctid$/);
    assert.match(pgsKeysetMarks(rel, 4096), /row_number\(\) OVER w AS n, lead\("id"\) OVER w IS NULL AS last .* WHERE n % 4096 IN \(0, 1\) OR last ORDER BY n$/);
  });

  it("know a page's exact bounds from its own rows, and none for kinds pruning does not use", () => {
    assert.deepEqual(pgsValueStats([3, null, 1, 7], { kind: "number" }), { min: 1, max: 7, nullCount: 1 });
    assert.deepEqual(pgsValueStats(["b", "a"], { kind: "string" }), { min: "a", max: "b", nullCount: 0 });
    assert.equal(pgsValueStats(["1.5"], { kind: "number", decimal: true }), null);
    assert.equal(pgsValueStats([1, NaN], { kind: "number" }), null);
  });
});

describe("what a read pushes to the database", () => {
  const cols = [
    { name: "id", spec: pgSourceSpec(PG_OID.int8, -1) },
    { name: "price", spec: pgSourceSpec(PG_OID.numeric, typmodOf(12, 2)) },
    { name: "name", spec: pgSourceSpec(PG_OID.text, -1), plainText: true },
    { name: "code", spec: pgSourceSpec(PG_OID.bpchar, 8), plainText: false },
    { name: "day", spec: pgSourceSpec(PG_OID.date, -1) },
    { name: "ok", spec: pgSourceSpec(PG_OID.bool, -1) },
    { name: "Mixed", spec: pgSourceSpec(PG_OID.int4, -1) },
  ];
  const c = (name, quoted) => ({ kind: "column", name, quoted });
  const n = (value) => ({ kind: "literal", type: "number", value });
  const s = (value) => ({ kind: "literal", type: "string", value });
  const bin = (op, left, right) => ({ kind: "binary", op, left, right });
  const and = (...xs) => xs.reduce((a, b) => bin("and", a, b));

  it("is each conjunct PostgreSQL runs exactly as the engine does", () => {
    const where = and(
      bin(">", c("id"), n("100")),
      bin("<=", n("5"), c("price")),
      bin("=", c("name"), s("o'k")),
      bin(">=", c("name"), s("m")),
      { kind: "isNull", expr: c("day"), negated: true },
      { kind: "between", expr: c("day"), low: s("2020-01-01"), high: { kind: "literal", type: "date", value: "2020-12-31" } },
      { kind: "in", expr: c("id"), list: [n("1"), { kind: "unary", op: "-", operand: n("2") }] },
      { kind: "like", expr: c("name"), pattern: s("ab%") },
      bin("=", c("ok"), { kind: "literal", type: "boolean", value: true }),
      bin("=", c("Mixed", true), n("3")),
    );
    assert.deepEqual(pgsPushablePredicates(where, cols), [
      `"id" > 100`, `"price" >= 5`, `"name" = 'o''k'`, `"name" COLLATE "C" >= 'm'`, `"day" IS NOT NULL`,
      `"day" BETWEEN DATE '2020-01-01' AND DATE '2020-12-31'`, `"id" IN (1, -2)`, `"name" LIKE 'ab%'`, `"ok" = TRUE`, `"Mixed" = 3`,
    ]);
  });

  it("is never a conjunct PostgreSQL could read differently", () => {
    const none = [
      bin("=", c("id"), s("1")),
      bin("=", c("code"), s("ab")),
      bin("or", bin("=", c("id"), n("1")), bin("=", c("id"), n("2"))),
      bin("=", { kind: "call", name: "lower", args: [c("name")] }, s("a")),
      { kind: "like", expr: c("name"), pattern: s("a%"), insensitive: true },
      { kind: "in", expr: c("id"), list: [n("1")], negated: true },
      bin("=", c("id"), c("price")),
      bin("=", c("mixed"), n("3")),
      bin("=", c("day"), s("yesterday")),
      bin("=", c("id"), n("0x10")),
      bin("=", c("nope"), n("1")),
    ];
    for (const w of none) assert.deepEqual(pgsPushablePredicates(w, cols), [], JSON.stringify(w));
    assert.equal(pgsLiteral("a\\b'c"), "E'a\\\\b''c'");
  });

  it("sends key values as one array parameter, only those the column can equal", () => {
    assert.deepEqual(pgsKeyArray([1, 2.5, 3, 9007199254740993n], cols[0]), { text: "{1,3,9007199254740993}", count: 3 });
    assert.deepEqual(pgsKeyArray(["a", 'b"c', "d\\e"], cols[2]), { text: '{"a","b\\"c","d\\\\e"}', count: 3 });
    assert.deepEqual(pgsKeyArray([0, 86400000], cols[4]), { text: "{1970-01-01,1970-01-02}", count: 2 });
    assert.deepEqual(pgsKeyArray(["1.50", 2], cols[1]), { text: "{1.50,2}", count: 2 });
    assert.equal(pgsKeyArray(["1"], cols[0]), null);
    assert.equal(pgsKeyArray([1], cols[2]), null);
    assert.equal(pgsKeyArray(["x"], cols[3]), null);
    assert.equal(pgsKeyArray([1.5], cols[4]), null);
  });

  it("reads the columns asked for under the conjuncts pushed", () => {
    assert.equal(pgsSelect({ schema: "public", name: "big" }, ["id", "name"], [`"id" > 1`, `"id" = ANY($1::bigint[])`], 10),
      `SELECT "id", "name" FROM "public"."big" WHERE "id" > 1 AND "id" = ANY($1::bigint[]) LIMIT 10`);
    assert.equal(pgsSelect({ schema: "public", name: "big" }, [], []), `SELECT NULL FROM "public"."big"`);
  });
});

describe("a key set or a range", () => {
  it("is a key set while it is small, in batches when an index finds each key, else the keys' range", () => {
    assert.deepEqual(chooseKeyAccess({ keys: 0, indexed: true, tableRows: 10 }), { mode: "none" });
    assert.deepEqual(chooseKeyAccess({ keys: 5, indexed: false, tableRows: 1e7 }), { mode: "any", statements: 1, perStatement: 5 });
    assert.deepEqual(chooseKeyAccess({ keys: DB_ANY_KEYS, indexed: false, tableRows: 1e7 }), { mode: "any", statements: 1, perStatement: DB_ANY_KEYS });
    assert.deepEqual(chooseKeyAccess({ keys: 200000, indexed: true, tableRows: 1e7 }), { mode: "any", statements: 20, perStatement: DB_ANY_KEYS });
    assert.deepEqual(chooseKeyAccess({ keys: 200000, indexed: false, tableRows: 1e7, range: { lo: 1, hi: 9 } }), { mode: "range", lo: 1, hi: 9 });
    /* most of the table's keys: one pass over the range beats a lookup per key */
    assert.deepEqual(chooseKeyAccess({ keys: 900000, indexed: true, tableRows: 1e6, range: { lo: 1, hi: 9 } }), { mode: "range", lo: 1, hi: 9 });
    /* more keys than a hundred statements carry */
    assert.equal(chooseKeyAccess({ keys: 2e6, indexed: true, tableRows: 1e9 }).mode, "scan");
  });

  it("never reads a whole table past the budget, and says by how much", () => {
    assert.equal(wholeReadRefusal({ name: "big", rows: 1000, rowBytes: 100, budget: 1e6 }), null);
    assert.match(wholeReadRefusal({ name: "big", rows: 1e7, rowBytes: 200, budget: 512 * 1048576 }), /reading every row of big \(about 10,000,000 rows\) would hold about 1\.9 GB once decoded, over this page's 512 MB memory budget/);
  });
});

describe("a query sent whole", () => {
  const db = { id: "a" }, other = { id: "b" };
  it("is one whose every table is in the same database", () => {
    assert.equal(pushTargetOf([{ database: db }, { database: db }]), db);
    assert.equal(pushTargetOf([{ database: db }, { database: other }]), null);
    assert.equal(pushTargetOf([{ database: db }, { dataset: {} }]), null);
    assert.equal(pushTargetOf([{ database: db }, null]), null);
    assert.equal(pushTargetOf([]), null);
  });
});

describe("a database's names", () => {
  const db = new PgDatabase({ openTransport: async () => { throw new Error("not connected"); }, user: "u", database: "shop" });
  const table = (schema, name) => ({ schema, name, kind: "r", reltuples: 1, relpages: 1, bytes: 8192, key: null, indexed: new Set(), columns: [] });
  db.databaseName = "shop";
  db.searchPath = ["app", "public"];
  db.byName = new Map([table("public", "orders"), table("app", "orders"), table("public", "Mixed Case"), table("public", "only_public")].map((t) => [t.schema + "\u0000" + t.name, t]));
  const where = (parts) => {
    const hit = db.lookup(parts);
    return hit ? hit.dataset.relation.schema + "." + hit.dataset.relation.name : null;
  };
  it("fold unquoted parts to lower case and keep quoted ones exact", () => {
    assert.equal(where([{ name: "ORDERS", quoted: false }]), "app.orders");
    assert.equal(where([{ name: "ORDERS", quoted: true }]), null);
    assert.equal(where([{ name: "Mixed Case", quoted: true }]), "public.Mixed Case");
    assert.equal(where([{ name: "mixed case", quoted: true }]), null);
  });
  it("find a name without a schema along the search path, and a schema's or database's name exactly", () => {
    assert.equal(where(["only_public"]), "public.only_public");
    assert.equal(where(["public", "orders"]), "public.orders");
    assert.equal(where(["shop", "app", "orders"]), "app.orders");
    assert.equal(where(["other", "app", "orders"]), null);
  });
});
