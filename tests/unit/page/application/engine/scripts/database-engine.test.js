// The engine and a connected database without a server (P8, decision 5): a script whose tables are all one
// database's goes to it whole, printed from the model; a script joining a database table with a file runs here and reads
// the table through the file's keys; a database's tables are a script's tables by name after the session's own.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { relationOf, specToType } from "../../../../../../src/page/application/engine/expressions/core.js";
import { newSession, runScript } from "../../../../../../src/page/application/engine/scripts/script.js";
import { PG_OID } from "../../../../../../src/page/infrastructure/postgres/index.js";
import { PgDatabase, pgSourceSpec } from "../../../../../../src/page/infrastructure/sources/index.js";
import { loadMetchurial } from "../../../../../conformance/lib.mjs";

describe("a query sent whole", () => {
  it("goes to the database from a script, printed from the model; a query that reads a file runs here", async () => {
    const lib = loadMetchurial();
    const sent = [];
    const columns = [{ name: "id", spec: pgSourceSpec(PG_OID.int4, -1) }];
    const dataset = {
      kind: "postgres", columns: columns.map((c) => ({ ...c, key: c.name, nullable: true, leaf: { nativeSpec: c.spec } })), partitionCols: [], parts: [], numRows: 3, numGroups: 1,
      relation: { key: { name: "id" }, indexed: new Set(["id"]), columns },
    };
    const scans = [];
    const fake = {
      id: "fake", generation: 1, label: "shop",
      lookup: (parts) => {
        const last = parts[parts.length - 1];
        const name = last.quoted ? last.name : String(last.name).toLowerCase();
        return name === "orders" && (parts.length === 1 || parts[0].name.toLowerCase() === "public") ? { name, label: "shop: public.orders", dataset, database: fake } : null;
      },
      pushQuery: async (model) => {
        sent.push(lib.printModel(model, "postgres", { pretty: false }).text);
        return { sql: sent[sent.length - 1], database: "shop", columns: [{ name: "id", spec: columns[0].spec, rows: [1, 2] }], n: 2, bytes: 100, more: null, notes: ["sent whole"] };
      },
      scan: (request) => {
        scans.push(request);
        const it = (async function* () { yield { n: 3, columns: [[1, 2, 3]] }; })();
        return Object.assign(it, { report: { statements: 1, sql: ["SELECT ..."], pushed: [], access: "1 key", rows: 3, bytes: 10 } });
      },
    };
    dataset.database = fake;
    const file = relationOf([{ name: "id", type: specToType(columns[0].spec), spec: columns[0].spec, rows: [1] }], 1);
    const session = newSession({ sources: [{ name: "keys", relation: file }], databases: [fake] });
    const run = await runScript("SELECT id FROM public.ORDERS WHERE id > 0; SELECT o.id FROM orders o JOIN keys k ON o.id = k.id", { lib, session });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /SELECT id FROM public\.ORDERS WHERE id > 0/i);
    assert.equal(run.statements[0].status, "done");
    assert.deepEqual(run.statements[0].result.cols[0].rows, [1, 2]);
    assert.equal(run.statements[0].report.pushed.database, "shop");
    assert.equal(run.statements[0].report.steps[0].op, "database");
    /* the join reads a file: the engine runs it, and reads orders through the file's keys */
    assert.equal(run.statements[1].status, "done", JSON.stringify(run.statements[1].error));
    assert.deepEqual(run.statements[1].result.cols[0].rows, [1]);
    assert.equal(scans.length, 1);
    assert.deepEqual(scans[0].columns, ["id"]);
    assert.deepEqual(scans[0].keys, { column: "id", values: [1] });
    assert.deepEqual(scans[0].access, { mode: "any", statements: 1, perStatement: 1 });
  });
});

describe("a database's tables in a script", () => {
  const db = new PgDatabase({ openTransport: async () => { throw new Error("not connected"); }, user: "u", database: "shop" });
  const table = (schema, name) => ({ schema, name, kind: "r", reltuples: 1, relpages: 1, bytes: 8192, key: null, indexed: new Set(), columns: [] });
  db.databaseName = "shop";
  db.searchPath = ["app", "public"];
  db.byName = new Map([table("public", "orders"), table("app", "orders"), table("public", "Mixed Case"), table("public", "only_public")].map((t) => [t.schema + "\u0000" + t.name, t]));
  it("are a script's tables after the session's own and the open files", () => {
    const fake = { id: "f", generation: 1, lookup: (parts) => db.lookup(parts) };
    const file = relationOf([{ name: "x", type: specToType({ kind: "number", label: "int32" }), rows: [] }], 0);
    const session = newSession({ sources: [{ name: "orders", relation: file }], databases: [fake] });
    assert.equal(session.catalog.resolve([{ name: "orders", quoted: false }]).relation, file);
    assert.equal(session.catalog.resolve([{ name: "public", quoted: false }, { name: "orders", quoted: false }]).dataset.relation.schema, "public");
    assert.equal(session.catalog.resolve([{ name: "only_public", quoted: false }]).database, db);
  });
});
