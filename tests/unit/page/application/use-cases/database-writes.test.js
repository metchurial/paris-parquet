// The decisions about writing a connected database (P12): the targets refused before sending, the asks, the line
// under the editor, and the column types a load declares.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DB_METASTORE_SCHEMA, dbAskOf, dbColumnTypeOf, dbIdent, dbMetastoreRefusal, dbWriteLine } from "../../../../../src/page/application/use-cases/index.js";

describe("the metastore is not a target", () => {
  it("refuses a target in the schema iceberg and points to the shared table's name", () => {
    assert.equal(DB_METASTORE_SCHEMA, "iceberg");
    const why = dbMetastoreRefusal("iceberg", "iceberg_tables");
    assert.match(why, /shared tables' catalog/);
    assert.match(why, /lake\.<namespace>\.<table>/);
    assert.match(why, /iceberg_tables is one of the catalog's own tables/);
  });

  it("lets every other schema through, a quoted ICEBERG too, as PostgreSQL folds names", () => {
    assert.equal(dbMetastoreRefusal("demo", "orders"), null);
    assert.equal(dbMetastoreRefusal("ICEBERG", "t"), null);
  });
});

describe("the asks (P12, decision 7): exactly the unbounded and destructive forms", () => {
  const t = { table: "demo.orders", rows: 1234 };
  it("asks before an UPDATE or DELETE with no WHERE, a DROP and a TRUNCATE, with the table and its estimate", () => {
    assert.deepEqual(dbAskOf({ kind: "write", head: "update", where: false }, t), {
      kind: "unbounded", text: "UPDATE with no WHERE changes every row of demo.orders. It holds about 1,234 rows. A committed write cannot be undone." });
    assert.equal(dbAskOf({ kind: "write", head: "delete", where: false }, { table: "demo.t", rows: null }).text, "DELETE with no WHERE changes every row of demo.t. A committed write cannot be undone.");
    assert.equal(dbAskOf({ kind: "ddl", head: "drop", where: false }, t).kind, "destructive");
    assert.match(dbAskOf({ kind: "ddl", head: "truncate", where: false }, t).text, /^TRUNCATE empties demo\.orders\./);
  });

  it("asks nothing else: a write with WHERE, an INSERT, a MERGE, a CREATE, an ALTER", () => {
    for (const head of ["update", "delete"]) assert.equal(dbAskOf({ kind: "write", head, where: true }, t), null, head);
    for (const head of ["insert", "merge"]) assert.equal(dbAskOf({ kind: "write", head, where: false }, t), null, head);
    for (const head of ["ctas", "create-table", "alter"]) assert.equal(dbAskOf({ kind: "ddl", head, where: false }, t), null, head);
  });
});

describe("the line under the editor (P12, decision 10)", () => {
  it("says the command, the rows, the table and whether it committed", () => {
    assert.equal(dbWriteLine({ command: "UPDATE 12", rows: 12, table: "sales.orders", committed: true, inTransaction: false }), "UPDATE 12 in sales.orders (committed)");
    assert.equal(dbWriteLine({ command: "INSERT 0 1234", rows: 1234, table: "demo.t", committed: false, inTransaction: true }), "INSERT 1,234 in demo.t (in the open transaction, not committed yet)");
    assert.equal(dbWriteLine({ command: "SELECT 1", rows: 1, table: "demo.c", committed: true, inTransaction: false }), "CREATE TABLE AS 1 row in demo.c (committed)");
    assert.equal(dbWriteLine({ command: "DROP TABLE", rows: null, table: "demo.c", committed: true, inTransaction: false }), "DROP TABLE demo.c (committed)");
    assert.equal(dbWriteLine({ command: "DELETE 3", rows: 3, table: "demo.t", committed: true, inTransaction: false, returned: 3, dropped: 0 }), "DELETE 3 in demo.t (committed); 3 rows returned");
    assert.equal(dbWriteLine({ command: "DELETE 30", rows: 30, table: "demo.t", committed: true, inTransaction: false, returned: 30, dropped: 20 }), "DELETE 30 in demo.t (committed); 30 rows returned, 20 more not kept");
  });
});

describe("the column types a load declares (P12, decision 3)", () => {
  it("maps the page's types to PostgreSQL's, keeping widths, precision, length and the time zone", () => {
    const cases = [
      [{ t: "boolean" }, "boolean", "bool"], [{ t: "smallint" }, "smallint", "int2"], [{ t: "int" }, "integer", "int4"], [{ t: "bigint" }, "bigint", "int8"],
      [{ t: "float" }, "real", "float4"], [{ t: "double" }, "double precision", "float8"],
      [{ t: "decimal", p: 12, s: 3 }, "numeric(12,3)", "numeric"], [{ t: "decimal", p: null, s: null }, "numeric", "numeric"],
      [{ t: "string" }, "text", "text"], [{ t: "string", n: 20 }, "character varying(20)", "text"], [{ t: "string", n: 2, fixed: true }, "character(2)", "text"],
      [{ t: "null" }, "text", "text"], [{ t: "date" }, "date", "date"], [{ t: "time" }, "time", "time"],
      [{ t: "timestamp" }, "timestamp", "timestamp"], [{ t: "timestamp", utc: true }, "timestamp with time zone", "timestamptz"],
      [{ t: "interval" }, "interval", "interval"], [{ t: "binary" }, "bytea", "bytea"],
    ];
    for (const [type, sql, copy] of cases) assert.deepEqual(dbColumnTypeOf(type), { sql, copy }, JSON.stringify(type));
    assert.equal(dbColumnTypeOf({ t: "array", elem: { t: "int" } }), null, "an array has no column type here, and is refused by name");
  });

  it("quotes a name as PostgreSQL reads it", () => {
    assert.equal(dbIdent("Order Lines"), '"Order Lines"');
    assert.equal(dbIdent('a"b'), '"a""b"');
  });
});
