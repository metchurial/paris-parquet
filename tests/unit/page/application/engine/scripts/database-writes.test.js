// The script engine's routing of writes to a connected database (P12), against a database that only
// records what it is sent: which statements become database writes and which stay the page's own, the transaction a
// script's BEGIN opens and how it ends, and the asks.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { relationOf, T_INT } from "../../../../../../src/page/application/engine/expressions/core.js";
import { newSession, runScript } from "../../../../../../src/page/application/engine/scripts/script.js";
import { loadMetchurial } from "../../../../../conformance/lib.mjs";

const lib = loadMetchurial();

/** A connected database that has demo.t and the schemas demo and scratch, and records every statement sent to it. */
function recordingDatabase(name = "paris") {
  const sent = [];
  let tx = "I";
  const tables = new Map([["demo.t", { schema: "demo", name: "t", rows: 42 }]]);
  const find = (parts) => {
    const p = parts.map((x) => (typeof x === "string" ? x : x.quoted ? x.name : String(x.name).toLowerCase()));
    return tables.get(p.length === 2 ? p.join(".") : "demo." + p[0]) || null;
  };
  const dataset = { columns: [{ name: "id", spec: { kind: "number", label: "int32" } }], parts: [], relation: { kind: "r" } };
  const self = {
    sent, databaseName: name, label: name, stale: false, options: { user: "writer" },
    lookup: (parts) => (find(parts) ? { name: "t", label: name + ": demo.t", dataset, database: self } : null),
    writeTarget(parts) {
      const t = find(parts);
      if (t) return { schema: t.schema, name: t.name, exists: true, rows: t.rows };
      const p = parts.map((x) => (typeof x === "string" ? x : String(x.name).toLowerCase()));
      return p.length === 2 && ["demo", "scratch", "iceberg"].includes(p[0]) ? { schema: p[0], name: p[1], exists: false, rows: null } : null;
    },
    async write(sql) {
      sent.push(sql);
      const verb = sql.split(/\s+/)[0].toUpperCase();
      const committed = tx === "I";
      return { command: verb === "INSERT" ? "INSERT 0 1" : verb === "UPDATE" ? "UPDATE 2" : verb === "DELETE" ? "DELETE 1" : verb + " TABLE", rows: verb === "UPDATE" ? 2 : 1, committed, inTransaction: !committed, result: null };
    },
    async transaction(sql) {
      sent.push(sql);
      const verb = sql.split(/\s+/)[0].toUpperCase();
      const was = tx;
      if (verb === "BEGIN" || verb === "START") tx = "T";
      else if (verb === "COMMIT" || verb === "ROLLBACK" || verb === "END" || verb === "ABORT") tx = /\bTO\b/i.test(sql) ? tx : "I";
      return { command: verb === "END" ? "COMMIT" : verb, committed: was === "T" && tx === "I" && (verb === "COMMIT" || verb === "END"), inTransaction: tx !== "I" };
    },
    inTransaction: () => tx !== "I",
    async rollbackOpen() { sent.push("ROLLBACK (the run's end)"); tx = "I"; return true; },
    releaseSnapshot() { sent.push("(snapshot let go)"); },
    async freshen() {},
  };
  return self;
}

const run = (text, db, extra = {}) => runScript(text, { lib, session: extra.session || newSession({ databases: [db] }), ...extra });
const kinds = (r) => r.statements.filter((s) => s.kind !== "empty").map((s) => s.status);

describe("which statements become database writes", () => {
  it("sends a write, a DDL and an ALTER on a database's table to it whole, as written", async () => {
    const db = recordingDatabase();
    const r = await run("INSERT INTO demo.t VALUES (1);\nUPDATE t SET id = 2 WHERE id = 1;\nCREATE TABLE scratch.n (a jsonb);\nALTER TABLE demo.t ADD COLUMN b int;", db);
    assert.deepEqual(kinds(r), ["done", "done", "done", "done"], JSON.stringify(r.statements.map((s) => s.error || s.unsupported)));
    assert.deepEqual(db.sent, ["INSERT INTO demo.t VALUES (1)", "UPDATE t SET id = 2 WHERE id = 1", "CREATE TABLE scratch.n (a jsonb)", "(snapshot let go)", "ALTER TABLE demo.t ADD COLUMN b int"]);
    assert.equal(r.statements[0].note, "INSERT 1 in demo.t (committed)");
    assert.equal(r.wrote.length, 4);
  });

  it("keeps the page's own: an unqualified CREATE TABLE, a temp table, pg_temp, a schema the database does not have", async () => {
    const db = recordingDatabase();
    const r = await run("CREATE TABLE mine (a int);\nINSERT INTO mine VALUES (1);\nCREATE TABLE pg_temp.x (a int);\nCREATE TABLE elsewhere.y (a int);", db);
    assert.deepEqual(kinds(r), ["done", "done", "done", "done"]);
    assert.deepEqual(db.sent, [], "nothing went to the database");
    assert.equal(r.wrote.length, 0);
  });

  it("drops a refusal that holds only for the page's own tables (RETURNING, ON CONFLICT, MERGE) for a database's table", async () => {
    const db = recordingDatabase();
    const r = await run("INSERT INTO demo.t VALUES (1) ON CONFLICT DO NOTHING;\nMERGE INTO demo.t d USING demo.t s ON d.id = s.id WHEN MATCHED THEN DELETE;", db);
    assert.deepEqual(kinds(r), ["done", "done"]);
    const session = newSession({ databases: [db], sources: [{ name: "local", relation: relationOf([{ name: "id", type: T_INT, rows: [1] }], 1) }] });
    const own = await run("CREATE TABLE mine (id int);\nINSERT INTO mine VALUES (1) RETURNING id;", db, { session });
    assert.equal(own.statements[1].status, "refused", "RETURNING on the page's own table is still refused");
  });

  it("refuses an iceberg.* target before sending it", async () => {
    const db = recordingDatabase();
    const r = await run("DELETE FROM iceberg.iceberg_tables WHERE true;", db);
    assert.equal(r.statements[0].status, "refused");
    assert.match(r.statements[0].unsupported[0].why, /the schema iceberg is the shared tables' catalog/);
    assert.deepEqual(db.sent, []);
  });
});

describe("a script's transaction", () => {
  it("runs BEGIN … COMMIT on the write session, the writes inside it not committed until COMMIT", async () => {
    const db = recordingDatabase();
    const r = await run("BEGIN;\nINSERT INTO demo.t VALUES (1);\nUPDATE demo.t SET id = 3 WHERE id = 1;\nCOMMIT;", db);
    assert.deepEqual(kinds(r), ["done", "done", "done", "done"]);
    assert.deepEqual(db.sent, ["BEGIN", "INSERT INTO demo.t VALUES (1)", "UPDATE demo.t SET id = 3 WHERE id = 1", "COMMIT"]);
    assert.equal(r.statements[1].note, "INSERT 1 in demo.t (in the open transaction, not committed yet)");
    assert.equal(r.statements[3].note, "COMMIT on paris: 2 statements committed");
    assert.equal(r.rolledBack, null);
  });

  it("rolls back a transaction the script did not end, and says so", async () => {
    const db = recordingDatabase();
    const r = await run("BEGIN;\nINSERT INTO demo.t VALUES (1);", db);
    assert.deepEqual(r.rolledBack, { database: "paris", statements: 1 });
    assert.equal(db.sent.at(-1), "ROLLBACK (the run's end)");
    assert.equal(db.inTransaction(), false);
  });

  it("skips a COMMIT with no transaction open, and refuses a SAVEPOINT outside one as PostgreSQL does", async () => {
    const db = recordingDatabase();
    const r = await run("COMMIT;", db);
    assert.equal(r.statements[0].status, "skipped");
    const s = await run("SAVEPOINT a;", db);
    assert.equal(s.statements[0].status, "failed");
    assert.equal(s.statements[0].error.code, "postgres-25P01");
  });

  it("with several databases, opens the transaction on the one the first write goes to, and refuses a second", async () => {
    const a = recordingDatabase("a"), b = recordingDatabase("b");
    b.writeTarget = (parts) => (String(parts[0].name || parts[0]) === "other" ? { schema: "other", name: "u", exists: false, rows: null } : null);
    const session = newSession({ databases: [a, b] });
    const r = await run("BEGIN;\nINSERT INTO demo.t VALUES (1);\nINSERT INTO other.u VALUES (1);\nCOMMIT;", a, { session });
    assert.deepEqual(kinds(r), ["done", "done", "refused", "not-run"]);
    assert.match(r.statements[2].unsupported[0].why, /a transaction spans one database/);
    assert.deepEqual(a.sent, ["BEGIN", "INSERT INTO demo.t VALUES (1)", "ROLLBACK (the run's end)"]);
    assert.deepEqual(b.sent, []);
  });

  it("without a database, BEGIN and COMMIT are skipped", async () => {
    const r = await runScript("BEGIN;\nCOMMIT;", { lib });
    assert.deepEqual(kinds(r), ["skipped", "skipped"]);
  });
});

describe("the asks", () => {
  it("asks for exactly an UPDATE or DELETE without WHERE, a DROP and a TRUNCATE, and runs nothing declined", async () => {
    const db = recordingDatabase();
    const asked = [];
    const confirm = async (ask) => { asked.push(ask.kind + " " + ask.table); return false; };
    const r = await run("UPDATE demo.t SET id = 1 WHERE id = 2;\nDELETE FROM demo.t WHERE id = 9;\nINSERT INTO demo.t VALUES (5);\nUPDATE demo.t SET id = 1;", db, { confirm });
    assert.deepEqual(kinds(r), ["done", "done", "done", "refused"]);
    for (const text of ["DELETE FROM demo.t;", "TRUNCATE demo.t;", "DROP TABLE demo.t;"]) assert.equal((await run(text, db, { confirm })).statements[0].status, "refused", text);
    assert.deepEqual(asked, ["unbounded demo.t", "unbounded demo.t", "destructive demo.t", "destructive demo.t"]);
    assert.deepEqual(db.sent, ["UPDATE demo.t SET id = 1 WHERE id = 2", "DELETE FROM demo.t WHERE id = 9", "INSERT INTO demo.t VALUES (5)", "(snapshot let go)"].slice(0, 3));
  });
});
