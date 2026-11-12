// Writing Iceberg tables against an in-memory catalog and file store: CREATE TABLE AS, INSERT (append and
// overwrite) and DELETE read back through our own reader; the commit's compare-and-swap, its retries and the
// validation of P10, decision 3 when another writer gets in first; what a refused or lost commit leaves behind.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  iceBindRowFilter, iceEvalRowFilter, iceFindConflict, iceLoadTable, iceParseSchema, iceReadManifest, iceReadManifestList, iceUnscaled,
  lakeCreateTableAs, lakeDelete, lakeInsert, lakeListTables, openIcebergTable,
} from "../../../../../src/page/infrastructure/iceberg/index.js";
import { fakeCatalog, LAKE_TEST_CODECS, LAKE_TEST_PARQUET, memoryFiles, relation } from "../../../../support/fake-lake.mjs";
import { readAllRows } from "../../../../support/iceberg-local.mjs";

const noSleep = async () => {};

async function lake(options = {}) {
  const catalog = fakeCatalog(options);
  const io = memoryFiles();
  await catalog.createNamespace("sales", { location: "mem://lake/warehouse/sales" });
  const base = { catalog, namespace: "sales", table: "orders", storage: () => io, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS, sleep: noSleep };
  return { catalog, io, base };
}

/** The table's rows as sorted text, read through openIcebergTable. */
async function rowsOf(catalog, io, table = "orders") {
  const ref = await catalog.loadTable("sales", table);
  const opened = await openIcebergTable({ io, metadataLocation: ref.metadataLocation, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS });
  const got = await readAllRows(opened.dataset);
  return { names: got.names, rows: got.rows.map((r) => r.map((v) => (v === null || v === undefined ? "∅" : String(v))).join("|")).sort(), opened };
}

const ids = (n, from = 1) => Array.from({ length: n }, (_x, i) => i + from);
const orders = (n, from = 1) => relation([
  { name: "id", type: { t: "int" }, rows: ids(n, from) },
  { name: "cat", type: { t: "string" }, rows: ids(n, from).map((i) => (i % 3 === 0 ? null : "c" + (i % 2))) },
]);

describe("CREATE TABLE AS", () => {
  it("writes a version 2 table whose rows, types and field ids read back", async () => {
    const { catalog, io, base } = await lake();
    const r = await lakeCreateTableAs({
      ...base,
      source: relation([
        { name: "id", type: { t: "bigint" }, rows: [1, 2n ** 60n, null] },
        { name: "amt", type: { t: "decimal", p: 20, s: 2 }, rows: ["1.005", "-12345678901234567.5", null] },
        { name: "day", type: { t: "date" }, rows: [0, 86400000 * 19000, null] },
        { name: "at", type: { t: "timestamp", utc: true }, rows: [1700000000123.456, -1, null] },
        { name: "ok", type: { t: "boolean" }, rows: [true, false, null] },
        { name: "x", type: { t: "double" }, rows: [Number.NaN, 1.5, null] },
      ]),
    });
    assert.equal(r.rows, 3);
    assert.equal(r.dataFiles, 1);
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.names, ["id", "amt", "day", "at", "ok", "x"]);
    assert.deepEqual(got.rows, ["1|1.01|0|1700000000123.456|true|NaN", "1152921504606846976|-12345678901234567.50|1641600000000|-1|false|1.5", "∅|∅|∅|∅|∅|∅"].sort());
    const meta = got.opened.metadata;
    assert.equal(meta.formatVersion, 2);
    assert.deepEqual([...meta.schemas.get(0).byId.values()].map((e) => e.field.type.name), ["long", "decimal", "date", "timestamptz", "boolean", "double"]);
  });

  it("partitions by a spec, one file per partition, and summaries prune by them", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(30), spec: [{ column: "cat" }, { column: "id", transform: "bucket(4)" }] });
    const got = await rowsOf(catalog, io);
    assert.equal(got.rows.length, 30);
    assert.equal(got.opened.metadata.specs.get(0).fields.map((f) => f.transform.text).join(","), "identity,bucket[4]");
    const filtered = await openIcebergTable({
      io, metadataLocation: (await catalog.loadTable("sales", "orders")).metadataLocation, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS,
      filter: { op: "=", ref: "cat", value: "c1" },
    });
    assert.ok(filtered.plan.stats.filesSkippedByPartition > 0, "files of other partitions are skipped by their partition values");
    assert.equal((await readAllRows(filtered.dataset)).rows.filter((r) => r[1] === "c1").length, 10);
  });

  it("streams: a source of many chunks becomes many files, never one", async () => {
    const { catalog, io, base } = await lake();
    async function* chunks() {
      for (let k = 0; k < 10; k++) yield orders(500, k * 500 + 1);
    }
    const r = await lakeCreateTableAs({ ...base, source: chunks(), targetFileBytes: 20000, bufferBytes: 40000 });
    assert.equal(r.rows, 5000);
    assert.ok(r.dataFiles >= 5, `${r.dataFiles} files`);
    assert.equal((await rowsOf(catalog, io)).rows.length, 5000);
  });

  it("refuses a table that exists, a missing namespace, and a column of no type", async () => {
    const { base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    await assert.rejects(lakeCreateTableAs({ ...base, source: orders(2) }), { code: "exists" });
    assert.equal((await lakeCreateTableAs({ ...base, source: orders(2), ifNotExists: true })).committed, false);
    await assert.rejects(lakeCreateTableAs({ ...base, namespace: "nope", source: orders(2) }), { code: "missing" });
    await assert.rejects(lakeCreateTableAs({ ...base, table: "t2", source: relation([{ name: "n", type: { t: "null" }, rows: [null] }]) }), /CAST it/);
  });

  it("loses to a table of the same name created meanwhile, leaving only orphans", async () => {
    const { catalog, io, base } = await lake();
    const create = catalog.createTable.bind(catalog);
    catalog.createTable = async (ns, t, loc) => {
      catalog.createTable = create;
      await create(ns, t, "mem://other/metadata/00000-x.metadata.json");
      return create(ns, t, loc);
    };
    await assert.rejects(lakeCreateTableAs({ ...base, source: orders(3) }), (e) => e.code === "conflict" && e.winner.metadataLocation === "mem://other/metadata/00000-x.metadata.json");
    assert.ok(io.files.size > 0, "the files it wrote stay, unreferenced");
  });
});

describe("INSERT and DELETE", () => {
  it("appends, coercing a narrower type and refusing one that does not fit", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: relation([{ name: "id", type: { t: "bigint" }, rows: [1] }, { name: "v", type: { t: "double" }, rows: [0.5] }]) });
    const r = await lakeInsert({ ...base, source: relation([{ name: "a", type: { t: "int" }, rows: [2] }, { name: "b", type: { t: "int" }, rows: [3] }]) });
    assert.equal(r.rows, 1);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["1|0.5", "2|3"]);
    await assert.rejects(lakeInsert({ ...base, source: relation([{ name: "a", type: { t: "string" }, rows: ["x"] }, { name: "b", type: { t: "int" }, rows: [3] }]) }), /CAST it/);
    const named = await lakeInsert({ ...base, columns: ["v"], source: relation([{ name: "x", type: { t: "double" }, rows: [9] }]) });
    assert.equal(named.rows, 1);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["1|0.5", "2|3", "∅|9"]);
  });

  it("deletes with position-delete files where some rows stay, and drops a file whose rows all go", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(10) });
    await lakeInsert({ ...base, source: orders(5, 101) });
    const r = await lakeDelete({ ...base, filter: { op: "or", args: [{ op: "in", ref: "id", values: [2, 4] }, { op: ">", ref: "id", value: 100 }] } });
    assert.deepEqual([r.rows, r.deleteFiles, r.removedFiles], [7, 1, 1]);
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows.map((x) => Number(x.split("|")[0])).sort((a, b) => a - b), [1, 3, 5, 6, 7, 8, 9, 10]);
    const meta = got.opened.metadata;
    const snap = meta.snapshots.get(meta.currentSnapshotId);
    assert.equal(snap.summary.operation, "delete");
    assert.equal(snap.summary["deleted-data-files"], "1");
    assert.equal(snap.summary["added-position-deletes"], "2");
    assert.equal(snap.summary["total-records"], "10");
    /* the delete file names its data file and sits in a delete manifest */
    const list = await iceReadManifestList(await io.readAll(snap.manifestList), { codecs: LAKE_TEST_CODECS });
    const del = list.find((m) => m.content === 1);
    const [entry] = await iceReadManifest(await io.readAll(del.path), del, meta, { codecs: LAKE_TEST_CODECS });
    assert.equal(entry.content, 1);
    assert.match(entry.referencedDataFile, /\.parquet$/);
    /* deleting rows already deleted deletes nothing, and commits nothing */
    const again = await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 2 } });
    assert.deepEqual([again.rows, again.committed], [0, false]);
  });

  it("deletes only where the filter is TRUE: NULL is not, NOT IN with a NULL never is", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(6) });
    assert.equal((await lakeDelete({ ...base, filter: { op: "not in", ref: "cat", values: ["c1", null] } })).rows, 0);
    assert.equal((await lakeDelete({ ...base, filter: { op: "not", arg: { op: "=", ref: "cat", value: "c1" } } })).rows, 2);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["1|c1", "3|∅", "5|c1", "6|∅"]);
    await assert.rejects(lakeDelete({ ...base, filter: { op: "=", ref: "id", value: "x" } }), /compares exactly/);
  });

  it("deletes the positions a match function names (the engine's WHERE)", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(5) });
    const seen = [];
    const r = await lakeDelete({ ...base, match: async ({ path }) => { seen.push(path); return [0, 4, 99]; } });
    assert.equal(r.rows, 2);
    assert.equal(seen.length, 1);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["2|c0", "3|∅", "4|c0"]);
  });

  it("overwrites: every row it saw goes, the new ones stay", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(4) });
    await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 1 } });
    const r = await lakeInsert({ ...base, overwrite: true, source: orders(2, 50) });
    assert.equal(r.removedFiles, 1);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["50|c0", "51|∅"]);
  });

  it("lists namespaces, tables and their snapshot counts", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    await lakeInsert({ ...base, source: orders(2) });
    await lakeCreateTableAs({ ...base, table: "empty", source: relation([{ name: "a", type: { t: "int" }, rows: [] }]) });
    const listed = await lakeListTables({ catalog, storage: () => io });
    assert.deepEqual(listed, [{ name: "sales", tables: [
      { name: "empty", snapshots: 0, metadataLocation: listed[0].tables[0].metadataLocation, error: null },
      { name: "orders", snapshots: 2, metadataLocation: listed[0].tables[1].metadataLocation, error: null },
    ] }]);
  });
});

describe("commits under concurrency (P10, decision 3)", () => {
  it("an append that loses the swap is rebased and commits, keeping the other writer's rows", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    catalog.beforeSwap = async () => {
      await lakeInsert({ ...base, source: orders(1, 10) });
    };
    const retries = [];
    const r = await lakeInsert({ ...base, source: orders(1, 20), onRetry: (x) => retries.push(x.attempt) });
    assert.equal(r.attempts, 2);
    assert.deepEqual(retries, [1]);
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows, ["1|c1", "10|c0", "2|c0", "20|c0"].sort());
    const meta = got.opened.metadata;
    assert.equal(meta.snapshots.size, 3);
    assert.equal(meta.lastSequenceNumber, 3n);
    /* the rebased snapshot's parent is the one that won */
    const mine = meta.snapshots.get(BigInt(r.snapshotId));
    assert.equal(meta.snapshots.get(mine.parentSnapshotId).summary["added-records"], "1");
  });

  it("a delete loses to a delete of the same file, naming the winner; the table is the winner's", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(6) });
    let winner = null;
    catalog.beforeSwap = async () => {
      winner = await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 1 } });
    };
    await assert.rejects(lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 2 } }), (e) => e.code === "conflict" && e.winner.snapshotId === winner.snapshotId && /delete/.test(e.message));
    assert.equal((await catalog.loadTable("sales", "orders")).metadataLocation, winner.metadataLocation);
    assert.equal((await rowsOf(catalog, io)).rows.length, 5);
  });

  it("an overwrite racing a delete on the same file fails with the delete named", async () => {
    const { catalog, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(6) });
    let winner = null;
    catalog.beforeSwap = async () => {
      winner = await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 3 } });
    };
    await assert.rejects(lakeInsert({ ...base, overwrite: true, source: orders(1, 9) }), (e) => e.code === "conflict" && e.winner.snapshotId === winner.snapshotId && e.winner.operation === "delete");
  });

  it("a delete racing an append rebases: the appended rows were not what it touched", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(4) });
    catalog.beforeSwap = async () => {
      await lakeInsert({ ...base, source: orders(2, 30) });
    };
    const r = await lakeDelete({ ...base, filter: { op: "<=", ref: "id", value: 2 } });
    assert.equal(r.attempts, 2);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["3|∅", "30|∅", "31|c1", "4|c0"].sort());
  });

  it("a delete of another file still commits after a concurrent delete", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    await lakeInsert({ ...base, source: orders(2, 10) });
    catalog.beforeSwap = async () => {
      await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 10 } });
    };
    const r = await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 1 } });
    assert.equal(r.attempts, 2);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["11|c1", "2|c0"]);
  });

  it("a schema change conflicts with any snapshot committed under the old schema", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    const before = await iceLoadTable(catalog, "sales", "orders", io);
    await lakeInsert({ ...base, source: orders(1, 5) });
    const after = await iceLoadTable(catalog, "sales", "orders", io);
    const change = { kind: "schema", removed: new Set(), touched: new Set() };
    const found = await iceFindConflict(change, before.meta.currentSnapshotId, 0, after, io, LAKE_TEST_CODECS);
    assert.equal(found.operation, "append");
    assert.equal(await iceFindConflict(change, after.meta.currentSnapshotId, 0, after, io, LAKE_TEST_CODECS), null);
    assert.equal(await iceFindConflict({ ...change, kind: "append" }, before.meta.currentSnapshotId, 0, after, io, LAKE_TEST_CODECS), null);
  });

  it("gives up after its retries when every swap loses, committing nothing of its own", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(1) });
    const commit = catalog.commit.bind(catalog);
    /* another writer, whose own commits go straight through */
    const other = { ...base, catalog: { ...catalog, commit } };
    let n = 0;
    catalog.commit = async (ns, t, change) => {
      n++;
      await lakeInsert({ ...other, source: orders(1, 100 + n) });
      return commit(ns, t, change);
    };
    await assert.rejects(lakeInsert({ ...base, retries: 2, source: orders(1, 9) }), { code: "conflict" });
    assert.equal(n, 3);
    catalog.commit = commit;
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["1|c1", "101|c1", "102|∅", "103|c1"].sort());
  });

  it("is refused, not retried, where the role may not write the namespace", async () => {
    const { catalog, base } = await lake({ readOnly: new Set(["sales"]) });
    await lakeCreateTableAs({ ...base, source: orders(1) });
    const before = (await catalog.loadTable("sales", "orders")).metadataLocation;
    await assert.rejects(lakeInsert({ ...base, source: orders(1, 5) }), (e) => e.code === "refused" && /no write grant on namespace sales/.test(e.message));
    assert.equal((await catalog.loadTable("sales", "orders")).metadataLocation, before);
    assert.equal(catalog.log.filter((l) => l.op === "swap").length, 1);
  });
});

describe("pieces", () => {
  it("rounds decimals half away from zero, as numeric(p, s) assignment does", () => {
    assert.deepEqual([iceUnscaled("1.005", 2), iceUnscaled("-1.005", 2), iceUnscaled("2", 2), iceUnscaled(1.5e3, 1), iceUnscaled("1e-3", 2), iceUnscaled(7n, 3)], [101n, -101n, 200n, 15000n, 0n, 7000n]);
  });

  it("evaluates a filter in three-valued logic, NaN equal to itself and above every number", () => {
    const schema = iceParseSchema({ type: "struct", "schema-id": 0, fields: [{ id: 1, name: "x", required: false, type: "double" }, { id: 2, name: "n", required: false, type: "int" }] });
    const ev = (f, x, n) => iceEvalRowFilter(iceBindRowFilter(f, schema), (id) => (id === 1 ? x : n));
    assert.equal(ev({ op: ">", ref: "x", value: 1e308 }, Number.NaN, 0), true);
    assert.equal(ev({ op: "<", ref: "x", value: 1 }, Number.NaN, 0), false);
    assert.equal(ev({ op: "<", ref: "n", value: 2.5 }, 0, 2), true);
    assert.equal(ev({ op: ">", ref: "n", value: 2.5 }, 0, 2), false);
    assert.equal(ev({ op: "=", ref: "n", value: 2.5 }, 0, 2), false);
    assert.equal(ev({ op: "and", args: [{ op: "=", ref: "n", value: 1 }, { op: "is null", ref: "x" }] }, null, null), null);
    assert.equal(ev({ op: "or", args: [{ op: "=", ref: "n", value: 1 }, { op: "is null", ref: "x" }] }, null, null), true);
  });
});
