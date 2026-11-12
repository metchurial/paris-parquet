// Writing and reading a shared table with its inline part (P11), against the in-memory table store and file
// store: small INSERTs, DELETEs and UPDATEs go inline and write no file; bigger ones write files and take what they
// match out of the inline part in the same commit; a read sees the files, minus the inline deletes, plus the inline
// rows. Generated runs mixing all of them read back equal to the rows they should leave. A scan of the same inline part
// again reads the inline file it made the first time.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LakeCatalogError } from "../../../../../src/page/application/ports/index.js";
import { lakeCreateTableAs, lakeDelete, lakeFileValues, lakeFlush, lakeInsert, lakeMaintain, lakeMetadataFiles, lakeUpdate, openIcebergTable } from "../../../../../src/page/infrastructure/iceberg/index.js";
import { fakeCatalog, LAKE_TEST_CODECS, LAKE_TEST_PARQUET, memoryFiles, relation } from "../../../../support/fake-lake.mjs";
import { readAllRows } from "../../../../support/iceberg-local.mjs";

const noSleep = async () => {};
const LIMIT = { rows: 50, bytes: 1 << 20 };

async function lake() {
  const catalog = fakeCatalog();
  const io = memoryFiles();
  await catalog.createNamespace("sales", { location: "mem://lake/warehouse/sales" });
  const base = { catalog, namespace: "sales", table: "orders", storage: () => io, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS, sleep: noSleep, inline: LIMIT };
  return { catalog, io, base };
}

const orders = (ids) => relation([
  { name: "id", type: { t: "int" }, rows: ids },
  { name: "cat", type: { t: "string" }, rows: ids.map((i) => (i % 3 === 0 ? null : "c" + (i % 2))) },
]);
const range = (n, from = 1) => Array.from({ length: n }, (_x, i) => i + from);
const text = (id, cat) => `${id}|${cat ?? "∅"}`;

/** The table as the page reads it: the pointer and the inline part from one read, then the scan. */
async function rowsOf(catalog, io) {
  const read = await catalog.read("sales", "orders");
  const opened = await openIcebergTable({ io, metadataLocation: read.pointer.metadataLocation, inline: read.inline, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS });
  const got = await readAllRows(opened.dataset);
  return { rows: got.rows.map((r) => text(r[0], r[1])).sort(), opened, inline: read.inline };
}

/** A filter on ids, in the plain-data form. */
const idIn = (ids) => ({ op: "in", ref: "id", values: ids });

describe("writing inline", () => {
  it("adds a small INSERT to the inline part, writing no file, and reads it with the files", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(5)) });
    const puts = io.puts;
    const r = await lakeInsert({ ...base, source: orders([10, 11]) });
    assert.equal(r.inline, true);
    assert.equal(r.rows, 2);
    assert.equal(io.puts, puts, "no file was written");
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows, [...range(5), 10, 11].map((i) => text(i, i % 3 === 0 ? null : "c" + (i % 2))).sort());
    assert.deepEqual(got.opened.dataset.iceberg.inline, { fileRows: 5, inlineRows: 2, inlineDeletes: 0 });
  });

  it("reads a table's metadata file once for many writes, and the new one after a commit moved the pointer", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(5)) });
    const reads = [];
    const counted = { ...io, readAll: (location) => (location.endsWith(".metadata.json") && reads.push(location), io.readAll(location)) };
    const o = { ...base, storage: () => counted, metadataFiles: lakeMetadataFiles() };
    for (const i of range(5, 10)) await lakeInsert({ ...o, source: orders([i]) });
    assert.equal(reads.length, 1, "five inline INSERTs, one read of the metadata file");
    const flushed = await lakeFlush(o);
    await lakeInsert({ ...o, source: orders([20]) });
    assert.deepEqual(reads, [reads[0], flushed.metadataLocation], "the flush's new metadata file, read once");
    const got = await rowsOf(catalog, io);
    assert.equal(got.rows.length, 11);
  });

  it("deletes inline: a row of a file becomes an inline delete, an inline row is removed", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(6)) });
    await lakeInsert({ ...base, source: orders([10, 11, 12]) });
    const puts = io.puts;
    const r = await lakeDelete({ ...base, filter: idIn([2, 4, 11]) });
    assert.equal(r.rows, 3);
    assert.equal(r.inline, true);
    assert.equal(io.puts, puts);
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows, [1, 3, 5, 6, 10, 12].map((i) => text(i, i % 3 === 0 ? null : "c" + (i % 2))).sort());
    assert.equal(got.inline.deletes.length, 2);
    assert.equal(got.inline.rows.length, 2);
    assert.deepEqual(got.opened.dataset.iceberg.inline, { fileRows: 4, inlineRows: 2, inlineDeletes: 2 });
    /* deleting them again finds nothing */
    assert.equal((await lakeDelete({ ...base, filter: idIn([2, 4, 11]) })).committed, false);
  });

  it("updates inline: the old rows deleted, the new ones added, in one commit", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(4)) });
    await lakeInsert({ ...base, source: orders([7]) });
    const r = await lakeUpdate({
      ...base,
      match: async ({ planned, plan, io: fileIO }) => {
        const { rows, values } = await lakeFileValues(planned, [1], plan, fileIO, LAKE_TEST_PARQUET);
        const ids = /** @type {number[]} */ (values.get(1));
        const positions = range(rows, 0).filter((p) => ids[p] % 2 === 1);
        return { positions, rows: relation([{ name: "id", type: { t: "int" }, rows: positions.map((p) => ids[p] * 100) }, { name: "cat", type: { t: "string" }, rows: positions.map(() => "u") }]) };
      },
    });
    assert.equal(r.rows, 3);
    assert.equal(r.inline, true);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["100|u", "2|c0", "300|u", "4|c0", "700|u"].sort());
  });

  it("writes files for a change past the limit, taking what it matched out of the inline part in the same commit", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(100)) });
    const big = await lakeInsert({ ...base, source: orders(range(60, 1000)) });
    assert.equal(big.inline, undefined);
    assert.equal(big.dataFiles, 1);
    await lakeInsert({ ...base, source: orders([5000, 5001]) });
    await lakeDelete({ ...base, filter: idIn([1, 2]) });
    /* a delete of most rows: past the limit, so position deletes and dropped files, and the inline row 5000 goes too */
    const r = await lakeDelete({ ...base, filter: { op: "or", args: [{ op: "<", ref: "id", value: 90 }, idIn([5000])] } });
    assert.equal(r.inline, undefined);
    assert.equal(r.rows, 87 + 1);
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows, [...range(11, 90), ...range(60, 1000), 5001].map((i) => text(i, i % 3 === 0 ? null : "c" + (i % 2))).sort());
    assert.deepEqual(got.inline.rows.length, 1);
  });

  it("drops a file's inline deletes with the file, and an overwrite empties the inline part", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(3)) });
    await lakeDelete({ ...base, filter: idIn([1]) });
    await lakeInsert({ ...base, source: orders([9]) });
    /* every live row of the file goes, past a limit of one: the file is dropped and its inline delete with it */
    const dropped = await lakeDelete({ ...base, inline: { rows: 1, bytes: 1 << 20 }, filter: idIn([2, 3]) });
    assert.equal(dropped.removedFiles, 1);
    let got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows, ["9|∅"]);
    assert.deepEqual(got.inline.deletes, []);
    await lakeInsert({ ...base, source: orders([20]) });
    await lakeInsert({ ...base, overwrite: true, source: orders([30, 31]) });
    got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows, ["30|∅", "31|c1"]);
    assert.deepEqual(got.inline, { rows: [], deletes: [] });
  });

  it("makes a refused inline delete anew: a row another writer deleted first is not counted twice", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(4)) });
    const commit = catalog.commit.bind(catalog);
    let first = true;
    catalog.commit = async (ns, t, change) => {
      if (first && change.addDeletes?.length) {
        first = false;
        /* another writer deletes row 2 and moves the pointer first */
        await lakeDelete({ ...base, catalog: { ...catalog, commit }, filter: idIn([2]) });
        await lakeInsert({ ...base, catalog: { ...catalog, commit }, inline: null, source: orders([40]) });
      }
      return commit(ns, t, change);
    };
    const r = await lakeDelete({ ...base, filter: idIn([2, 3]) });
    assert.equal(r.attempts, 2);
    assert.equal(r.rows, 1, "row 2 was the other writer's to delete");
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["1|c1", "4|c0", "40|c0"].sort());
  });
});

/** The table as another engine reads it: its files only. */
async function filesOf(catalog, io) {
  const ref = await catalog.loadTable("sales", "orders");
  const opened = await openIcebergTable({ io, metadataLocation: ref.metadataLocation, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS });
  return (await readAllRows(opened.dataset)).rows.map((r) => text(r[0], r[1])).sort();
}

describe("scanning again", () => {
  it("makes the inline file once per inline part: a second scan of the same part reads the same file", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(5)) });
    await lakeInsert({ ...base, source: orders([10, 11]) });
    const read = await catalog.read("sales", "orders");
    const open = (/** @type {any} */ inline) => openIcebergTable({ io, metadataLocation: read.pointer.metadataLocation, inline, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS });
    const inlineFile = (/** @type {any} */ opened) => opened.plan.files.find((f) => f.inlineIds).file.path;
    const first = await open(read.inline), again = await open(read.inline);
    assert.equal(inlineFile(again), inlineFile(first), "the same part: the file made before");
    assert.deepEqual((await readAllRows(again.dataset)).rows, (await readAllRows(first.dataset)).rows);
    /* an equal part that is another object (another read) is made anew: a store gives one object per version */
    const other = await open({ rows: [...read.inline.rows], deletes: [...read.inline.deletes] });
    assert.notEqual(inlineFile(other), inlineFile(first));
  });
});

describe("flushing", () => {
  it("moves the inline rows and deletes into files in one commit, the table reading the same before and after", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(6)) });
    await lakeInsert({ ...base, source: orders([10, 11]) });
    await lakeDelete({ ...base, filter: idIn([2, 11]) });
    const before = (await rowsOf(catalog, io)).rows;
    assert.notDeepEqual(await filesOf(catalog, io), before, "other engines do not see the inline part");
    const f = await lakeFlush(base);
    assert.equal(f.committed, true);
    assert.deepEqual([f.rows, f.deletes, f.dataFiles, f.deleteFiles], [1, 1, 1, 1]);
    const after = await rowsOf(catalog, io);
    assert.deepEqual(after.rows, before);
    assert.deepEqual(after.inline, { rows: [], deletes: [] });
    assert.deepEqual(await filesOf(catalog, io), before, "the files now hold every row");
    assert.equal((await lakeFlush(base)).committed, false);
    const log = await catalog.history("sales", "orders");
    assert.deepEqual(log.map((c) => c.version), [1, 2, 3]);
    assert.equal(f.version, 3, "the flush is the table's third commit");
  });

  it("runs once the inline part passes the limit; a compaction takes a rewritten file's inline deletes in its own commit", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(4)) });
    const small = { ...base, inline: { rows: 5, bytes: 1 << 20 } };
    const a = await lakeInsert({ ...small, source: orders([20, 21, 22]) });
    assert.equal(a.flushed, null);
    const b = await lakeInsert({ ...small, source: orders([23, 24, 25]) });
    assert.equal(b.inline, true);
    assert.equal(b.flushed.committed, true, "six inline rows passed the limit of five");
    assert.deepEqual((await rowsOf(catalog, io)).inline.rows, []);
    await lakeDelete({ ...base, filter: idIn([1]) });
    const c = await lakeMaintain({ ...base, action: "compact", minFiles: 1, smallFileBytes: 1 << 20, olderThanMs: Date.now() });
    assert.equal(c.committed, true);
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.inline, { rows: [], deletes: [] });
    assert.deepEqual(got.rows, [...range(3, 2), 20, 21, 22, 23, 24, 25].map((i) => text(i, i % 3 === 0 ? null : "c" + (i % 2))).sort());
  });

  it("is made anew when a delete takes a row it is flushing, so the row does not come back", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(2)) });
    await lakeInsert({ ...base, source: orders([7, 8]) });
    const commit = catalog.commit.bind(catalog);
    let first = true;
    catalog.commit = async (ns, t, change) => {
      if (first && change.next !== undefined && change.removeRows?.length) {
        first = false;
        await lakeDelete({ ...base, catalog: { ...catalog, commit }, filter: idIn([7]) });
      }
      return commit(ns, t, change);
    };
    const f = await lakeFlush(base);
    assert.equal(f.attempts, 2);
    catalog.commit = commit;
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["1|c1", "2|c0", "8|c0"]);
    assert.deepEqual(await filesOf(catalog, io), ["1|c1", "2|c0", "8|c0"]);
  });

  it("finds out a commit whose answer was lost from the log, and does not apply it twice", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(2)) });
    const commit = catalog.commit.bind(catalog);
    let first = true;
    catalog.commit = async (ns, t, change) => {
      const out = await commit(ns, t, change);
      if (first) {
        first = false;
        throw new LakeCatalogError("failed", "the connection broke", { lost: true });
      }
      return out;
    };
    const r = await lakeInsert({ ...base, source: orders([5]) });
    catalog.commit = commit;
    assert.equal(r.committed, true);
    assert.equal(r.version, 1);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["1|c1", "2|c0", "5|c1"]);
  });
});

describe("generated runs, inline and files mixed", () => {
  it("read back exactly the rows the writes leave", async (t) => {
    let seed = 7;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    let checks = 0, inlineWrites = 0, fileWrites = 0;
    for (let run = 0; run < 8; run++) {
      const { catalog, io, base } = await lake();
      let next = 1;
      const fresh = (n) => {
        const ids = range(n, next);
        next += n;
        return ids;
      };
      const model = new Map();
      const add = (ids) => {
        for (const i of ids) model.set(i, text(i, i % 3 === 0 ? null : "c" + (i % 2)));
      };
      const first = fresh(20);
      await lakeCreateTableAs({ ...base, source: orders(first) });
      add(first);
      for (let step = 0; step < 14; step++) {
        const kind = rnd();
        const limit = rnd() < 0.7 ? LIMIT : { rows: 2, bytes: 1 << 20 };
        let r;
        if (kind < 0.45) {
          const ids = fresh(1 + Math.floor(rnd() * 8));
          r = await lakeInsert({ ...base, inline: limit, source: orders(ids) });
          add(ids);
        } else if (kind < 0.8) {
          const live = [...model.keys()];
          const ids = live.filter(() => rnd() < 0.25);
          r = await lakeDelete({ ...base, inline: limit, filter: idIn(ids.length ? ids : [-1]) });
          assert.equal(r.rows, ids.length);
          for (const i of ids) model.delete(i);
        } else if (kind < 0.88) {
          r = await lakeFlush(base);
        } else {
          const ids = fresh(3);
          const overwrite = rnd() < 0.3;
          r = await lakeInsert({ ...base, inline: limit, overwrite, source: orders(ids) });
          if (overwrite) model.clear();
          add(ids);
        }
        if (r.committed) r.inline ? inlineWrites++ : fileWrites++;
        if (r.committed) assert.equal(r.version, (await catalog.read("sales", "orders")).version - (r.flushed?.committed ? 1 : 0));
        assert.deepEqual((await rowsOf(catalog, io)).rows, [...model.values()].sort(), `run ${run}, step ${step}`);
        checks++;
      }
    }
    assert.ok(inlineWrites > 0 && fileWrites > 0);
    t.diagnostic(`${checks} reads equal; ${inlineWrites} inline commits, ${fileWrites} of files`);
  });
});
