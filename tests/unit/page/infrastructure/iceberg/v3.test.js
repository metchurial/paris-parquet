// Writing Iceberg format version 3, against the in-memory table store and file store:
// - Roaring bitmaps and Puffin deletion vectors as written read back through our reader, with the blob's framing as
//   the Puffin specification lays it out;
// - row lineage: each snapshot's first-row-id is the table's next-row-id, the manifest list gives data manifests
//   ranges that never overlap, and next-row-id moves past them;
// - deletes are deletion vectors, one per data file: a second delete of a file's rows writes its vector anew with the
//   first delete's rows in it, and the old one leaves the snapshot; inline deletes are folded in at the flush;
// - a compaction and an UPDATE keep the row ids of the rows they write again, an UPDATE that goes inline too: the
//   inline row carries its id, and the flush writes it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { avroCrc32 } from "../../../../../src/page/infrastructure/avro/index.js";
import {
  iceDeletionVectorBlob, iceDeletionVectorRanges, iceLoadTable, iceReadManifest, iceReadManifestList, iceReadPuffinFooter, iceRoaring64Bytes, iceRoaring64Ranges,
  iceRowLineage, iceWriteDeletionVectors, lakeCompact, lakeCreateTableAs, lakeDelete, lakeFileValues, lakeFlush, lakeInsert, lakeUpdate, openIcebergTable, planIcebergScan,
} from "../../../../../src/page/infrastructure/iceberg/index.js";
import { fakeCatalog, LAKE_TEST_CODECS, LAKE_TEST_PARQUET, memoryFiles, relation } from "../../../../support/fake-lake.mjs";
import { readAllRows } from "../../../../support/iceberg-local.mjs";

const noSleep = async () => {};
const range = (n, from = 1) => Array.from({ length: n }, (_x, i) => i + from);
const orders = (ids) => relation([
  { name: "id", type: { t: "int" }, rows: ids },
  { name: "cat", type: { t: "string" }, rows: ids.map((i) => "c" + (i % 2)) },
]);
const idIn = (ids) => ({ op: "in", ref: "id", values: ids });

async function lake(inline = null) {
  const catalog = fakeCatalog();
  const io = memoryFiles();
  await catalog.createNamespace("sales", { location: "mem://lake/warehouse/sales" });
  const base = { catalog, namespace: "sales", table: "orders", storage: () => io, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS, sleep: noSleep, inline };
  return { catalog, io, base };
}

/** The ids the table holds, sorted. */
async function idsOf(catalog, io) {
  const read = await catalog.read("sales", "orders");
  const opened = await openIcebergTable({ io, metadataLocation: read.pointer.metadataLocation, inline: read.inline, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS });
  return (await readAllRows(opened.dataset)).rows.map((r) => r[0]).sort((a, b) => a - b);
}

/** Every live delete file of the current snapshot, and the table's metadata. */
async function deletesOf(catalog, io) {
  const t = await iceLoadTable(catalog, "sales", "orders", io);
  const s = t.meta.snapshots.get(t.meta.currentSnapshotId);
  const out = [];
  for (const m of await iceReadManifestList(await io.readAll(s.manifestList), { codecs: LAKE_TEST_CODECS })) {
    if (m.content === 1) out.push(...(await iceReadManifest(await io.readAll(m.path), m, t.meta, { codecs: LAKE_TEST_CODECS })));
  }
  return { t, deletes: out };
}

/** Each live row's id column value with its row lineage, by id. */
async function lineageOf(catalog, io) {
  const t = await iceLoadTable(catalog, "sales", "orders", io);
  const plan = await planIcebergScan({ metadata: t.meta, io, codecs: LAKE_TEST_CODECS, parquet: LAKE_TEST_PARQUET });
  const out = new Map();
  for (const planned of plan.files) {
    const { rows, values } = await lakeFileValues(planned, [1], plan, io, LAKE_TEST_PARQUET);
    const live = range(rows, 0).filter((p) => !planned.survivors || planned.survivors[p >>> 3] & (1 << (p & 7)));
    const { rowIds, sequences } = await iceRowLineage(planned.file, live, io, LAKE_TEST_PARQUET);
    live.forEach((p, i) => {
      out.set(values.get(1)[p], { rowId: rowIds[i], sequence: sequences[i] });
    });
  }
  return out;
}

describe("deletion vectors as written", () => {
  it("reads back every position, across array and bitmap containers and several 32-bit buckets", () => {
    for (const positions of [[0], range(10, 0), range(5000, 0).map((i) => i * 3), [7, 65535, 65536, 2 ** 32 - 1, 2 ** 32, 3 * 2 ** 32 + 5]]) {
      const got = [];
      iceRoaring64Ranges(iceRoaring64Bytes(positions), (lo, hi) => {
        for (let p = lo; p < hi; p++) got.push(p);
      });
      assert.deepEqual(got, positions);
    }
    assert.throws(() => iceRoaring64Bytes([3, 2]), /sorted, distinct/);
  });

  it("frames a blob as the Puffin specification does, and lists each in the footer by its data file", async () => {
    const blob = iceDeletionVectorBlob([1, 2, 3]);
    const view = new DataView(blob.buffer);
    assert.equal(view.getUint32(0, false), blob.length - 8, "the length counts the magic and the vector");
    assert.deepEqual([...blob.subarray(4, 8)], [0xd1, 0xd3, 0x39, 0x64]);
    assert.equal(view.getUint32(blob.length - 4, false), avroCrc32(blob.subarray(4, blob.length - 4)));
    const { bytes, blobs } = iceWriteDeletionVectors([{ dataFile: "a.parquet", positions: [1, 5] }, { dataFile: "b.parquet", positions: range(70000, 0) }]);
    const footer = await iceReadPuffinFooter({ size: bytes.length, read: async (a, b) => bytes.subarray(a, b) });
    assert.deepEqual(footer.blobs.map((b) => [b.type, b.offset, b.length, b.snapshotId, b.sequenceNumber, b.compression, b.properties]), [
      ["deletion-vector-v1", blobs[0].offset, blobs[0].length, -1n, -1n, null, { "referenced-data-file": "a.parquet", cardinality: "2" }],
      ["deletion-vector-v1", blobs[1].offset, blobs[1].length, -1n, -1n, null, { "referenced-data-file": "b.parquet", cardinality: "70000" }],
    ]);
    let n = 0;
    iceDeletionVectorRanges(bytes.subarray(blobs[1].offset, blobs[1].offset + blobs[1].length), (lo, hi) => (n += hi - lo));
    assert.equal(n, 70000);
  });
});

describe("a format version 3 table", () => {
  it("gives row ids: each snapshot starts at next-row-id, manifests take ranges that never overlap", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(10)), formatVersion: 3 });
    await lakeInsert({ ...base, source: orders(range(5, 100)) });
    await lakeInsert({ ...base, source: orders(range(3, 200)) });
    const t = await iceLoadTable(catalog, "sales", "orders", io);
    assert.equal(t.meta.formatVersion, 3);
    assert.equal(t.meta.nextRowId, 18n);
    const snaps = [...t.meta.snapshots.values()].sort((a, b) => Number(a.sequenceNumber - b.sequenceNumber));
    assert.deepEqual(snaps.map((s) => [t.raw.snapshots.find((x) => BigInt(x["snapshot-id"]) === s.snapshotId)["first-row-id"], s.firstRowId]), [[0, 0n], [10, 10n], [15, 15n]]);
    const lineage = await lineageOf(catalog, io);
    const ids = [...lineage.values()].map((l) => l.rowId).sort((a, b) => (a < b ? -1 : 1));
    assert.deepEqual(ids, range(18, 0).map(BigInt), "every row has its own id, 0 to 17");
    assert.equal(lineage.get(100).rowId, 10n);
    assert.equal(lineage.get(100).sequence, 2n, "a new row's sequence number is its file's");
  });

  it("deletes rows as one deletion vector per data file, folding earlier deletes in, inline ones at the flush", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(20)), formatVersion: 3 });
    await lakeDelete({ ...base, filter: idIn([2, 3]) });
    await lakeDelete({ ...base, filter: idIn([5]) });
    let { deletes } = await deletesOf(catalog, io);
    assert.equal(deletes.length, 1, "one live deletion vector for the one data file");
    assert.equal(deletes[0].format, "PUFFIN");
    assert.equal(deletes[0].recordCount, 3, "it holds the first delete's rows too");
    assert.ok(deletes[0].referencedDataFile && deletes[0].contentOffset === 4 && deletes[0].contentSize > 12);
    /* an inline delete, folded in at the flush */
    await lakeDelete({ ...base, filter: idIn([7]), inline: { rows: 10, bytes: 1 << 20 } });
    const f = await lakeFlush({ ...base });
    assert.equal(f.deleteFiles, 1);
    ({ deletes } = await deletesOf(catalog, io));
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0].recordCount, 4);
    assert.deepEqual(await idsOf(catalog, io), range(20).filter((i) => ![2, 3, 5, 7].includes(i)));
    assert.equal([...io.files.keys()].filter((k) => k.endsWith("-deletes.parquet")).length, 0, "no position-delete file is written to a v3 table");
    const s = (await iceLoadTable(catalog, "sales", "orders", io)).meta;
    const summary = s.snapshots.get(s.currentSnapshotId).summary;
    assert.deepEqual([summary["added-dvs"], summary["removed-dvs"], summary["total-delete-files"], summary["total-position-deletes"]], ["1", "1", "1", "4"]);
  });

  it("keeps row ids through a compaction, which takes the deletion vectors with the files it rewrites", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(10)), formatVersion: 3 });
    await lakeInsert({ ...base, source: orders(range(10, 11)) });
    await lakeDelete({ ...base, filter: idIn([1, 12]) });
    const before = await lineageOf(catalog, io);
    const r = await lakeCompact({ ...base, minFiles: 2, smallFileBytes: 1 << 20 });
    assert.equal(r.committed, true);
    const after = await lineageOf(catalog, io);
    assert.deepEqual([...after].sort((a, b) => a[0] - b[0]), [...before].sort((a, b) => a[0] - b[0]));
    assert.equal((await deletesOf(catalog, io)).deletes.length, 0);
    /* the new file still takes a range of ids, as every added file does; its rows read theirs from its _row_id column */
    assert.equal((await iceLoadTable(catalog, "sales", "orders", io)).meta.nextRowId, 20n + 18n, "20 rows written, then the 18 live ones again");
  });

  /** An UPDATE that adds `by` to the ids it finds, of file rows and inline rows alike. */
  const bump = (base, ids, by) => lakeUpdate({
    ...base,
    match: async ({ planned, plan, io: fileIO }) => {
      const { rows, values } = await lakeFileValues(planned, [1], plan, fileIO, LAKE_TEST_PARQUET);
      const positions = range(rows, 0).filter((p) => ids.includes(values.get(1)[p]));
      return { positions, rows: orders(positions.map((p) => values.get(1)[p] + by)) };
    },
  });

  it("keeps a row's id through an UPDATE written to files, with the sequence number of the update", async () => {
    const { catalog, io, base } = await lake({ rows: 50, bytes: 1 << 20 });
    await lakeCreateTableAs({ ...base, source: orders(range(6)), formatVersion: 3 });
    await lakeInsert({ ...base, source: orders([7]) });
    const before = await lineageOf(catalog, io);
    const r = await bump({ ...base, inline: null }, [4, 7], 1000);
    assert.equal(r.inline, undefined, "no inline limit: the update writes files");
    const after = await lineageOf(catalog, io);
    const t = await iceLoadTable(catalog, "sales", "orders", io);
    assert.equal(after.get(1004).rowId, before.get(4).rowId, "the updated row keeps its id");
    assert.equal(after.get(1004).sequence, t.meta.lastSequenceNumber, "and takes the update's sequence number");
    assert.ok(after.get(1007).rowId >= 6n && after.get(1007).rowId !== after.get(1004).rowId, "an inline row had no id yet: it takes a new one");
    assert.deepEqual(await idsOf(catalog, io), [1, 2, 3, 5, 6, 1004, 1007]);
  });

  it("updates file rows inline, the inline rows keeping their ids, which the flush writes", async () => {
    const { catalog, io, base } = await lake({ rows: 50, bytes: 1 << 20 });
    await lakeCreateTableAs({ ...base, source: orders(range(6)), formatVersion: 3 });
    await lakeInsert({ ...base, source: orders([7]) });
    const before = await lineageOf(catalog, io);
    const puts = io.puts;
    const r = await bump(base, [4, 7], 1000);
    assert.equal(r.inline, true, "a small update of a v3 table's file rows goes inline");
    assert.equal(io.puts, puts, "and writes no file");
    const read = await catalog.read("sales", "orders");
    assert.deepEqual(read.inline.rows.map((x) => x.lineageId ?? null).sort(), [String(before.get(4).rowId), null], "the file row's id goes with it; the inserted row has none yet");
    /* an inline row updated again keeps the id it carries */
    assert.equal((await bump(base, [1004], 1000)).inline, true);
    assert.deepEqual(await idsOf(catalog, io), [1, 2, 3, 5, 6, 1007, 2004]);
    const f = await lakeFlush(base);
    assert.equal(f.committed, true);
    const after = await lineageOf(catalog, io);
    const t = await iceLoadTable(catalog, "sales", "orders", io);
    assert.equal(after.get(2004).rowId, before.get(4).rowId, "after the flush the updated row has its old id");
    assert.equal(after.get(2004).sequence, t.meta.lastSequenceNumber, "and the flush's sequence number");
    for (const id of [1, 2, 3, 5, 6]) assert.deepEqual(after.get(id), before.get(id), `row ${id} is as it was`);
    const ids = [...after.values()].map((x) => x.rowId);
    assert.equal(new Set(ids).size, ids.length, "no two rows share an id");
    assert.ok(after.get(1007).rowId >= 6n, "the inserted row takes a new id at the flush");
    assert.deepEqual(await idsOf(catalog, io), [1, 2, 3, 5, 6, 1007, 2004]);
  });
});
