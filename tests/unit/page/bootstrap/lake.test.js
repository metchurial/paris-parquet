// The SQL path to shared tables: a PostgreSQL script read by the page's front-end and run by its script runner,
// whose writes to `lake.<namespace>.<table>` go to the lake hooks (src/page/bootstrap/lake.js) over an in-memory catalog.
// CREATE TABLE … AS (partitioned by its `partitioning` storage parameter), INSERT … SELECT and VALUES, and DELETE with
// the engine's own WHERE each make one commit; `FROM lake.sales.orders` reads the current snapshot; what is not
// PostgreSQL (PARTITIONED BY, INSERT OVERWRITE) and what the lake does not run are refused by name. An overwrite is
// the API's: one commit that replaces every row.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { specToType } from "../../../../src/page/application/engine/expressions/core.js";
import { newSession, runScript } from "../../../../src/page/application/engine/scripts/script.js";
import { lakeBackendCatalogs, lakeCatalogEntry, lakeEngine, lakePartitionSpec, lakeServedCatalogs, lakeTableOptions, lakeWarehouseUri } from "../../../../src/page/bootstrap/lake.js";
import { parisConfigParse } from "../../../../src/page/infrastructure/config/index.js";
import { openIcebergTable } from "../../../../src/page/infrastructure/iceberg/index.js";
import { loadMore } from "../../../../src/page/infrastructure/sources/columns.js";
import { newTable } from "../../../../src/page/infrastructure/sources/dataset.js";
import { loadMetchurial } from "../../../conformance/lib.mjs";
import { fakeCatalog, LAKE_TEST_CODECS, LAKE_TEST_PARQUET, memoryFiles, relation } from "../../../support/fake-lake.mjs";
import { readAllRows } from "../../../support/iceberg-local.mjs";

/** A data file's rows as the engine's relation, the way the page reads one (main.js does the same). */
async function relationOf(dataset) {
  const table = newTable(dataset);
  await loadMore(dataset, table, Infinity);
  return { n: table.rowsLoaded, cols: table.cols.map((c) => ({ name: c.name, type: specToType(c.spec, c.leaf), rows: c.rows })) };
}

describe("SQL writes to shared tables", () => {
  let lib;
  before(() => {
    lib = loadMetchurial();
  });

  async function setup() {
    const catalog = fakeCatalog();
    const io = memoryFiles();
    await catalog.createNamespace("sales", { location: "mem://lake/warehouse/sales" });
    const commits = [];
    const lake = lakeEngine({
      catalogs: [{ name: "lake", catalog, storage: () => io }], parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS, relationOf,
      onCommit: (c) => commits.push(c),
    });
    const src = relation([
      { name: "id", type: { t: "int" }, rows: [1, 2, 3, 4, 5, 6] },
      { name: "cat", type: { t: "string" }, rows: ["a", "b", "a", "c", "b", "a"] },
      { name: "amount", type: { t: "double" }, rows: [1.5, 2.5, 3.5, 4.5, 5.5, 6.5] },
    ]);
    const session = newSession({ sources: [{ name: "src", relation: src }] });
    const run = (text) => runScript(text, { lib, session, lake });
    /* the table as the page reads it: the pointer and the inline part from one read of the table store */
    const rows = async (table) => {
      const read = await catalog.read("sales", table);
      const opened = await openIcebergTable({ io, metadataLocation: read.pointer.metadataLocation, inline: read.inline, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS });
      return { ...(await readAllRows(opened.dataset)), opened, inline: read.inline };
    };
    return { catalog, io, commits, run, rows, lake, src };
  }

  it("CREATE TABLE AS, INSERT, DELETE, one commit each, and an overwrite through the API", async () => {
    const { commits, run, rows, lake, src } = await setup();
    const r = await run(`CREATE TABLE lake.sales.orders USING iceberg WITH (partitioning = 'cat') AS SELECT id, cat, amount * 2 AS doubled FROM src WHERE id <= 4;
INSERT INTO lake.sales.orders SELECT id + 10, cat, amount FROM src WHERE cat = 'b';
INSERT INTO lake.sales.orders VALUES (99, 'z', 0.25);
DELETE FROM lake.sales.orders AS o WHERE o.doubled > 6 AND o.id IN (SELECT id FROM src WHERE cat = 'a') OR o.id = 12;`);
    assert.deepEqual(r.statements.map((s) => s.status), ["done", "done", "done", "done"], JSON.stringify(r.statements.map((s) => s.error || s.unsupported)));
    assert.match(r.statements[0].note, /^shared table lake\.sales\.orders created: 4 rows in 3 files, snapshot \d+$/);
    assert.deepEqual(r.statements[0].notes, []);
    assert.deepEqual(r.statements.map((s) => s.rows), [4, 2, 1, 2]);
    assert.equal(commits.length, 4);
    const got = await rows("orders");
    assert.deepEqual(got.names, ["id", "cat", "doubled"]);
    assert.deepEqual(got.rows.map((x) => x.join("|")).sort(), ["1|a|3", "15|b|5.5", "2|b|5", "4|c|9", "99|z|0.25"].sort());
    assert.equal(got.opened.metadata.specs.get(0).fields[0].name, "cat");
    const six = { n: 1, cols: src.cols.map((c) => ({ ...c, rows: [c.rows[5]] })) };
    const o = await lake.insert({ name: ["lake", "sales", "orders"], relation: six, overwrite: true });
    assert.equal(o.committed, true);
    assert.deepEqual((await rows("orders")).rows.map((x) => x.join("|")), ["6|a|6.5"]);
    assert.equal(commits.length, 5);
  });

  it("reads a shared table by its three-part name, the snapshot current when each statement starts", async () => {
    const { run } = await setup();
    const r = await run(`CREATE TABLE lake.sales.t WITH (partitioning = 'bucket(4, id), cat') AS SELECT id, cat FROM src;
SELECT COUNT(*) AS n, SUM(id) AS s FROM lake.sales.t;
DELETE FROM lake.sales.t WHERE cat = 'a';
SELECT o.cat, COUNT(*) AS n FROM lake.sales.t AS o JOIN src ON src.id = o.id GROUP BY o.cat ORDER BY o.cat;
CREATE TABLE lake.sales.copy AS SELECT id FROM lake.sales.t WHERE id > 2;
INSERT INTO lake.sales.copy SELECT id + 100 FROM lake.sales.t;
SELECT SUM(id) AS s FROM lake.sales.copy;`);
    assert.deepEqual(r.statements.map((s) => s.status), Array(7).fill("done"), JSON.stringify(r.statements.map((s) => s.error || s.unsupported)));
    const cells = (i) => r.statements[i].result.cols.map((c) => c.rows.map(String));
    assert.deepEqual(cells(1), [["6"], ["21"]]);
    assert.deepEqual(cells(3), [["b", "c"], ["2", "1"]]);
    assert.deepEqual(cells(6), [[String(4 + 5 + 102 + 104 + 105)]]);
    const missing = await run("SELECT * FROM lake.sales.nothing");
    assert.equal(missing.statements[0].status, "failed");
    assert.match(missing.statements[0].error.message, /relation "lake\.sales\.nothing" does not exist/);
  });

  it("refuses what is not PostgreSQL, and points at the PostgreSQL spelling", async () => {
    const { run } = await setup();
    const p = await run("CREATE TABLE lake.sales.t USING iceberg PARTITIONED BY (cat) AS SELECT id, cat FROM src");
    assert.equal(p.statements[0].status, "refused");
    assert.match(p.statements[0].unsupported[0].why, /not PostgreSQL; a shared table's partitions are a storage parameter: WITH \(partitioning = /);
    await run("CREATE TABLE lake.sales.t AS SELECT id FROM src");
    const o = await run("INSERT OVERWRITE TABLE lake.sales.t SELECT id FROM src");
    assert.equal(o.statements[0].status, "refused");
    assert.match(o.statements[0].unsupported[0].why, /INSERT OVERWRITE is not PostgreSQL/);
    const t = await run("TRUNCATE lake.sales.t");
    assert.equal(t.statements[0].status, "refused");
    assert.match(t.statements[0].unsupported[0].why, /DELETE FROM it removes every row in one commit/);
    const k = await run("CREATE TABLE lake.sales.u WITH (fillfactor = 70) AS SELECT id FROM src");
    assert.equal(k.statements[0].status, "failed");
    assert.match(k.statements[0].error.message, /unrecognized parameter "fillfactor"/);
    const h = await run("CREATE TABLE lake.sales.u USING heap AS SELECT id FROM src");
    assert.equal(h.statements[0].status, "failed");
    assert.match(h.statements[0].error.message, /USING heap is not one/);
  });

  it("writes small changes inline (P11): INSERT, DELETE and UPDATE write no file, and a read sees them", async () => {
    const { run, rows, io } = await setup();
    await run("CREATE TABLE lake.sales.t AS SELECT id, cat FROM src");
    const puts = io.puts;
    const r = await run(`INSERT INTO lake.sales.t VALUES (7, 'n'), (8, 'n');
DELETE FROM lake.sales.t WHERE id IN (2, 8);
UPDATE lake.sales.t AS t SET cat = upper(cat) || '!', id = t.id * 10 WHERE t.cat IN ('a', 'n');
SELECT COUNT(*) AS n, SUM(id) AS s FROM lake.sales.t;
UPDATE lake.sales.t SET id = 0 WHERE false;`);
    assert.deepEqual(r.statements.map((s) => s.status), Array(5).fill("done"), JSON.stringify(r.statements.map((s) => s.error || s.unsupported)));
    assert.deepEqual(r.statements.map((s) => s.rows).slice(0, 3), [2, 2, 4]);
    assert.match(r.statements[0].lake.note, /inline, no file written/);
    assert.equal(io.puts, puts, "no file was written");
    assert.deepEqual(r.statements[3].result.cols.map((c) => String(c.rows[0])), ["6", String(10 + 30 + 4 + 5 + 60 + 70)]);
    assert.ok(r.report.notes.some((n) => /^lake\.sales\.t: 2 rows from files \(4 deleted inline\) and 4 from the inline part, snapshot \d+$/.test(n)), JSON.stringify(r.report.notes));
    const got = await rows("t");
    assert.deepEqual(got.rows.map((x) => x.join("|")).sort(), ["10|A!", "30|A!", "4|c", "5|b", "60|A!", "70|N!"].sort());
    assert.equal(got.inline.rows.length, 4);
  });

  it("refuses what a shared table does not take, by name, and leaves the session's own tables alone", async () => {
    const { run } = await setup();
    await run("CREATE TABLE lake.sales.t AS SELECT id FROM src");
    const u = await run("UPDATE lake.sales.t SET id = 1 FROM src");
    assert.equal(u.statements[0].status, "refused");
    assert.match(u.statements[0].unsupported[0].why, /UPDATE with a FROM clause is not run yet/);
    const d = await run("DROP TABLE lake.sales.t");
    assert.equal(d.statements[0].status, "refused");
    const x = await run("CREATE TABLE lake.sales.t AS SELECT id FROM src");
    assert.equal(x.statements[0].status, "failed");
    assert.match(x.statements[0].error.message, /already exists/);
    const local = await run("CREATE TABLE plain AS SELECT id FROM src; SELECT COUNT(*) AS n FROM plain");
    assert.equal(local.statements[1].result.cols[0].rows[0], 6);
    const bad = await run("INSERT INTO lake.sales.t SELECT cat FROM src");
    assert.equal(bad.statements[0].status, "failed");
    assert.match(bad.statements[0].error.message, /CAST it first/);
  });

  it("reads the partitioning storage parameter as Iceberg's transforms", () => {
    assert.deepEqual(lakePartitionSpec(`days(ts), bucket(16, id), truncate(name, 4), "cat"`), [
      { column: "ts", transform: "days" }, { column: "id", transform: "bucket[16]" }, { column: "name", transform: "truncate[4]" }, { column: "cat", transform: "identity" },
    ]);
    /* the storage parameters as the front-end's model holds them */
    assert.deepEqual(lakeTableOptions({ using: "ICEBERG", storage: [{ name: "partitioning", value: "day(ts)" }] }).spec, [{ column: "ts", transform: "day" }]);
    assert.equal(lakeTableOptions({ using: null, storage: [] }).spec, null);
    assert.throws(() => lakeTableOptions({ storage: [{ name: "partitioning", value: "bucket(id)" }] }), /bucket takes a width and a column/);
    assert.throws(() => lakeTableOptions({ storage: [{ name: "fillfactor", value: "70" }] }), /unrecognized parameter "fillfactor"/);
    assert.equal(lakeTableOptions({ storage: [] }).formatVersion, 2);
    assert.equal(lakeTableOptions({ storage: [{ name: "format_version", value: "3" }, { name: "partitioning", value: "id" }] }).formatVersion, 3);
    assert.throws(() => lakeTableOptions({ storage: [{ name: "format_version", value: "4" }] }), /invalid value for parameter "format_version": "4"/);
  });
});

describe("the lake a served page's connection opens", () => {
  const raw = {
    version: 1, backend: "http://localhost:8788", signIn: "password",
    objectStores: [
      { name: "lake", kind: "azure-blob", endpoint: "http://localhost:10000/devstoreaccount1", container: "lake" },
      { name: "s3", kind: "s3", endpoint: "https://s3.eu-west-3.amazonaws.com", bucket: "paris-lake", region: "eu-west-3" },
    ],
    catalogs: [
      { name: "lake", objectStore: "lake", warehouse: "warehouse/", database: "paris", role: "paris_catalog" },
      { name: "archive", objectStore: "s3", warehouse: "/old/" },
    ],
  };
  const config = parisConfigParse(raw);
  const connection = { url: "ws://localhost:8788/relay", token: "t", user: "paris_catalog", password: "p", database: "paris" };

  it("opens the catalogs in the database it connected to, as the role it connected as, through the same relay and the backend's broker", () => {
    const got = lakeServedCatalogs(config, connection);
    assert.equal(got.endpoint, "http://localhost:8788/broker/sign");
    assert.deepEqual(got.catalogs, [
      { name: "lake", store: "lake", storeKind: "azure", warehouse: "abfs://lake@devstoreaccount1.dfs.core.windows.net/warehouse", relay: { url: connection.url, token: "t" }, user: "paris_catalog", password: "p", database: "paris" },
      { name: "archive", store: "s3", storeKind: "s3", warehouse: "s3://paris-lake/old", relay: { url: connection.url, token: "t" }, user: "paris_catalog", password: "p", database: "paris" },
    ]);
  });

  it("leaves a catalog out when the database or the role is another, and opens nothing without a backend", () => {
    assert.deepEqual(lakeServedCatalogs(config, { ...connection, user: "paris_reader" }).catalogs.map((c) => c.name), ["archive"]);
    assert.deepEqual(lakeServedCatalogs(config, { ...connection, database: "other" }).catalogs.map((c) => c.name), ["archive"]);
    const one = { ...config, catalogs: config.catalogs.slice(0, 1) };
    assert.equal(lakeServedCatalogs(one, { ...connection, user: "paris_reader" }), null);
    assert.equal(lakeServedCatalogs({ ...one, backend: null }, connection), null);
    assert.equal(lakeServedCatalogs(null, connection), null);
  });

  it("opens a catalog through the backend at sign-in, as the person, and never through a connection", async () => {
    const both = parisConfigParse({ ...raw, catalogs: [...raw.catalogs, { name: "team", objectStore: "s3", warehouse: "team/", through: "backend" }] });
    assert.deepEqual(lakeServedCatalogs(both, connection).catalogs.map((c) => c.name), ["lake", "archive"]);
    const got = lakeBackendCatalogs(both, "alice");
    assert.deepEqual(got, { endpoint: "http://localhost:8788/broker/sign", catalogs: [{ name: "team", store: "s3", storeKind: "s3", warehouse: "s3://paris-lake/team", through: "backend", user: "alice" }] });
    assert.equal(lakeBackendCatalogs(both, ""), null);
    assert.equal(lakeBackendCatalogs(config, "alice"), null);
    const asked = [];
    const entry = lakeCatalogEntry(got.catalogs[0], { request: async (method, path) => { asked.push(method + " " + path); return { namespaces: ["demo"] }; }, pgConnect: () => assert.fail("no connection"), transport: () => assert.fail("no relay"), brokerSigner: () => null, blobStore: () => null });
    assert.deepEqual(await entry.catalog.listNamespaces(), ["demo"]);
    assert.deepEqual(asked, ["GET /lake/team/namespaces"]);
    assert.equal(await entry.catalog.role(), "alice");
  });

  it("names the warehouse as other engines find it: the account from Azurite's path or Azure's host", () => {
    assert.equal(lakeWarehouseUri({ name: "b", kind: "azure-blob", endpoint: "https://acct.blob.core.windows.net", container: "c" }, "w/"), "abfs://c@acct.dfs.core.windows.net/w");
    assert.equal(lakeWarehouseUri({ name: "b", kind: "s3", endpoint: "https://s3.example.com", bucket: "b" }, ""), "s3://b/");
  });
});
