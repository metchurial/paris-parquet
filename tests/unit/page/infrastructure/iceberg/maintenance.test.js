// Lake maintenance and the commit's care for what it carries, against an in-memory catalog and file store:
// expiring snapshots (what goes, what stays, which files are deleted), orphan removal and its safety window,
// compaction and its conflicts with concurrent deletes in both orders, the maintain gate, and a commit whose answer
// was lost with its connection.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LakeCatalogError } from "../../../../../src/page/application/ports/index.js";
import {
  iceExpiryPlan, iceLoadTable, iceReachable, iceReadManifestList, lakeCompact, lakeCreateTableAs, lakeDelete, lakeExpireSnapshots, lakeInsert,
  lakeMaintain, lakeRemoveOrphans, openIcebergTable,
} from "../../../../../src/page/infrastructure/iceberg/index.js";
import { fakeCatalog, LAKE_TEST_CODECS, LAKE_TEST_PARQUET, memoryFiles, relation } from "../../../../support/fake-lake.mjs";
import { readAllRows } from "../../../../support/iceberg-local.mjs";

const noSleep = async () => {};

async function lake(options = {}) {
  let clock = 1_000_000_000_000;
  const tick = (ms = 1000) => {
    clock += ms;
    return clock;
  };
  const now = () => clock;
  const catalog = fakeCatalog({ now, ...options });
  const io = memoryFiles({ clock: now });
  await catalog.createNamespace("sales", { location: "mem://lake/warehouse/sales" });
  const base = { catalog, namespace: "sales", table: "orders", storage: () => io, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS, sleep: noSleep, now };
  return { catalog, io, base, tick, now };
}

const ids = (n, from = 1) => Array.from({ length: n }, (_x, i) => i + from);
const orders = (n, from = 1) => relation([
  { name: "id", type: { t: "int" }, rows: ids(n, from) },
  { name: "cat", type: { t: "string" }, rows: ids(n, from).map((i) => "c" + (i % 2)) },
]);

/** The table's rows as sorted text, and what was opened. */
async function rowsOf(catalog, io, snapshotId) {
  const ref = await catalog.loadTable("sales", "orders");
  const opened = await openIcebergTable({ io, metadataLocation: ref.metadataLocation, snapshotId, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS });
  const got = await readAllRows(opened.dataset);
  return { rows: got.rows.map((r) => r.join("|")).sort(), opened };
}

/** Every file the current metadata reaches, by location. */
async function reachableNow(catalog, io) {
  const t = await iceLoadTable(catalog, "sales", "orders", io);
  const r = await iceReachable(t.meta, t.meta.snapshots.values(), io, LAKE_TEST_CODECS);
  return new Set([...r.lists, ...r.manifests, ...r.files, t.metadataLocation]);
}

describe("expiring snapshots", () => {
  it("removes old snapshots but the newest few, deletes what only they reached, and the table reads the same", async () => {
    const { catalog, io, base, tick, now } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(4) });
    for (let k = 0; k < 4; k++) {
      tick(60_000);
      await lakeInsert({ ...base, source: orders(2, 100 + 10 * k) });
    }
    tick(60_000);
    await lakeDelete({ ...base, filter: { op: "<", ref: "id", value: 3 } });
    tick(60_000);
    await lakeInsert({ ...base, overwrite: true, source: orders(3, 500) });
    const before = await rowsOf(catalog, io);
    const old = [...before.opened.metadata.snapshots.values()].sort((a, b) => a.timestampMs - b.timestampMs);
    assert.equal(old.length, 7);
    const filesBefore = io.files.size;
    const r = await lakeExpireSnapshots({ ...base, olderThanMs: now() + 1, retainLast: 2 });
    assert.equal(r.committed, true);
    assert.equal(r.expired.length, 5);
    assert.equal(r.retained, 2);
    const after = await rowsOf(catalog, io);
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual([...after.opened.metadata.snapshots.keys()].sort(), old.slice(-2).map((s) => s.snapshotId).sort());
    assert.deepEqual(after.opened.metadata.snapshotLog.map((e) => e.snapshotId), old.slice(-2).map((s) => s.snapshotId));
    /* the kept delete snapshot still reaches every older data file and manifest: only the five manifest lists go */
    assert.equal(r.files.deleted, 5, JSON.stringify(r.files));
    assert.equal(io.files.size, filesBefore + 1 - r.files.deleted, "one metadata file more, five lists fewer");
    assert.equal(r.files.refused, null);
    for (const loc of await reachableNow(catalog, io)) assert.ok(io.files.has(loc), `${loc} is reached and still there`);
    await assert.rejects(rowsOf(catalog, io, old[0].snapshotId), /no snapshot/);
    /* keeping only the overwrite, the data files it replaced go too, with the delete file and their manifests */
    const again = await lakeExpireSnapshots({ ...base, olderThanMs: now() + 1, retainLast: 1 });
    assert.equal(again.expired.length, 1);
    const live = await reachableNow(catalog, io);
    const data = [...io.files.keys()].filter((k) => k.includes("/data/"));
    assert.deepEqual(data.filter((k) => !live.has(k)), [], "no data or delete file is left that no snapshot reaches");
    assert.equal(data.length, 1, "the overwrite's one file");
    assert.deepEqual((await rowsOf(catalog, io)).rows, before.rows);
  });

  it("prunes the commit log to its retry window, keeping the newest entry, and the next commit counts on", async () => {
    const { catalog, base, tick } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(4) });
    for (let k = 0; k < 3; k++) {
      await lakeInsert({ ...base, source: orders(1, 100 + k) });
      tick(30 * 60_000);
    }
    await lakeInsert({ ...base, source: orders(1, 200) });
    const versions = async () => (await catalog.history("sales", "orders")).map((e) => e.version);
    assert.deepEqual(await versions(), [1, 2, 3, 4]);
    /* an hour by default: the commit made 90 minutes ago goes; those 60 and 30 minutes old, and the newest, stay */
    const r = await lakeExpireSnapshots({ ...base, olderThanDays: 5 });
    assert.equal(r.committed, false, "no snapshot is old enough");
    assert.equal(r.prunedLog, 1);
    assert.deepEqual(await versions(), [2, 3, 4]);
    tick(2 * 60 * 60_000);
    assert.equal((await lakeExpireSnapshots({ ...base, olderThanDays: 5 })).prunedLog, 2);
    assert.deepEqual(await versions(), [4], "the newest stays, however old");
    await lakeInsert({ ...base, source: orders(1, 300) });
    assert.deepEqual(await versions(), [4, 5]);
    assert.equal((await lakeExpireSnapshots({ ...base, olderThanDays: 5, logWindowMs: 0 })).prunedLog, 1);
  });

  it("keeps every snapshot newer than the cut-off and every snapshot a ref names", async () => {
    const { base, tick, now } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    const cutoff = tick(60_000);
    tick(60_000);
    await lakeInsert({ ...base, source: orders(1, 10) });
    await lakeInsert({ ...base, source: orders(1, 20) });
    const t = await iceLoadTable(base.catalog, "sales", "orders", base.storage());
    const first = [...t.meta.snapshots.values()].find((s) => s.parentSnapshotId === null);
    t.meta.refs.set("v1", { name: "v1", snapshotId: first.snapshotId, type: "tag" });
    const plan = iceExpiryPlan(t.meta, cutoff, 1);
    assert.deepEqual(plan.expire, [], "the old one is tagged; the other two are newer than the cut-off");
    t.meta.refs.delete("v1");
    assert.deepEqual(iceExpiryPlan(t.meta, cutoff, 1).expire, [first.snapshotId]);
    const r = await lakeExpireSnapshots({ ...base, olderThanMs: now() - 5 * 60_000 });
    assert.equal(r.committed, false, "nothing is old enough");
  });

  it("loses its swap to a writer, reloads and expires on top of it; the writer's snapshot stays", async () => {
    const { catalog, io, base, tick, now } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    tick();
    await lakeInsert({ ...base, source: orders(1, 10) });
    tick();
    let theirs = null;
    catalog.beforeSwap = async () => {
      theirs = await lakeInsert({ ...base, source: orders(1, 20) });
    };
    const r = await lakeExpireSnapshots({ ...base, olderThanMs: now() + 1, retainLast: 1 });
    assert.equal(r.attempts, 2);
    const after = await rowsOf(catalog, io);
    assert.deepEqual([...after.opened.metadata.snapshots.keys()].map(String), [theirs.snapshotId]);
    assert.deepEqual(after.rows, ["1|c1", "10|c0", "2|c0", "20|c0"].sort());
  });
});

describe("removing orphan files", () => {
  it("deletes what no snapshot reaches once it is older than the window, and never a younger file", async () => {
    const { catalog, io, base, tick, now } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(4) });
    /* a commit that loses for good leaves orphans: data file, manifest, manifest lists, metadata files */
    const never = { ...catalog, commit: async () => ({ committed: false, reason: "moved", detail: "" }) };
    await assert.rejects(lakeInsert({ ...base, catalog: never, source: orders(1, 50) }), (e) => e.code === "refused");
    const live = await reachableNow(catalog, io);
    const orphans = [...io.files.keys()].filter((k) => !live.has(k));
    assert.ok(orphans.length >= 3, `orphans: ${orphans.join(", ")}`);
    tick(10_000);
    const young = await lakeRemoveOrphans({ ...base, olderThanMs: now() - 60_000 });
    assert.equal(young.files.deleted, 0);
    assert.equal(young.young, orphans.length, "every orphan is younger than the window: spared");
    const dry = await lakeRemoveOrphans({ ...base, olderThanMs: now(), dryRun: true });
    assert.deepEqual(dry.orphans.sort(), orphans.sort());
    assert.equal(io.deletes, 0);
    const done = await lakeRemoveOrphans({ ...base, olderThanMs: now() });
    assert.equal(done.files.deleted, orphans.length);
    for (const k of orphans) assert.ok(!io.files.has(k));
    for (const k of live) assert.ok(io.files.has(k));
    assert.equal((await rowsOf(catalog, io)).rows.length, 4);
  });

  it("spares a writer's files between its upload and its commit, which then lands whole", async () => {
    const { catalog, io, base, tick, now } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    tick(60_000);
    let swept = null;
    /* the sweep runs while the insert's files are written and its swap not yet made */
    catalog.beforeSwap = async () => {
      swept = await lakeRemoveOrphans({ ...base, olderThanMs: now() - 1000 });
    };
    await lakeInsert({ ...base, source: orders(3, 10) });
    assert.ok(swept.young >= 3 && swept.files.deleted === 0, JSON.stringify(swept));
    assert.equal((await rowsOf(catalog, io)).rows.length, 5);
  });

  it("is refused before anything is deleted for a role without the maintain grant", async () => {
    const { base } = await lake({ may: () => false });
    await lakeCreateTableAs({ ...base, source: orders(2) });
    await assert.rejects(lakeMaintain({ ...base, action: "orphans", olderThanMs: Date.now() }), (e) => e instanceof LakeCatalogError && e.code === "refused" && /maintain/.test(e.message));
  });
});

describe("compaction", () => {
  /** A table of many small files, two of them with position deletes. */
  async function smallFiles() {
    const l = await lake();
    await lakeCreateTableAs({ ...l.base, source: orders(3), spec: [{ column: "cat" }] });
    for (let k = 0; k < 5; k++) await lakeInsert({ ...l.base, source: orders(3, 10 * (k + 1)) });
    await lakeDelete({ ...l.base, filter: { op: "in", ref: "id", values: [10, 21] } });
    return l;
  }

  it("rewrites the small files of each partition into one, deletes applied and gone, as one replace", async () => {
    const { catalog, io, base } = await smallFiles();
    const before = await rowsOf(catalog, io);
    const filesBefore = before.opened.plan.files.length;
    const r = await lakeCompact({ ...base, targetFileBytes: 1 << 20 });
    assert.equal(r.committed, true);
    assert.equal(r.rewrittenFiles, filesBefore);
    assert.equal(r.addedFiles, 2, "one file per partition (cat = c0, c1)");
    const after = await rowsOf(catalog, io);
    assert.deepEqual(after.rows, before.rows);
    const snap = after.opened.metadata.snapshots.get(after.opened.metadata.currentSnapshotId);
    assert.equal(snap.summary.operation, "replace");
    assert.equal(snap.summary["total-delete-files"], "0", "the position deletes of rewritten files left with them");
    assert.equal(after.opened.plan.stats.deleteFiles, 0);
    /* the compaction records its removals in rewritten manifests of its own; the next snapshot leaves them behind */
    await lakeInsert({ ...base, source: orders(1, 99) });
    const next = (await rowsOf(catalog, io)).opened.metadata;
    const list = await iceReadManifestList(await io.readAll(next.snapshots.get(next.currentSnapshotId).manifestList), { codecs: LAKE_TEST_CODECS });
    assert.deepEqual(list.map((m) => [m.addedFiles + m.existingFiles > 0, m.content]), [[true, 0], [true, 0]], "the append's manifest and the compaction's");
  });

  it("fails when a delete of one of its files commits first, and the deleted row stays deleted", async () => {
    const { catalog, io, base } = await smallFiles();
    let winner = null;
    catalog.beforeSwap = async () => {
      winner = await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 30 } });
    };
    await assert.rejects(lakeCompact({ ...base, targetFileBytes: 1 << 20 }), (e) => e.code === "conflict" && e.winner.snapshotId === winner.snapshotId);
    const rows = (await rowsOf(catalog, io)).rows;
    assert.ok(!rows.some((r) => r.startsWith("30|")));
  });

  it("makes a delete that read the table before it fail when the compaction commits first", async () => {
    const { catalog, io, base } = await smallFiles();
    let compacted = null;
    catalog.beforeSwap = async () => {
      compacted = await lakeCompact({ ...base, targetFileBytes: 1 << 20 });
    };
    await assert.rejects(lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 30 } }), (e) => e.code === "conflict" && e.winner.snapshotId === compacted.snapshotId && /replace/.test(e.message));
    assert.ok((await rowsOf(catalog, io)).rows.some((r) => r.startsWith("30|")), "the delete failed whole: its row is still there");
  });

  it("rewrites at most maxFiles files in one commit, the partition with deletes first", async () => {
    const { catalog, io, base } = await smallFiles();
    const before = await rowsOf(catalog, io);
    const r = await lakeCompact({ ...base, targetFileBytes: 1 << 20, maxFiles: 3 });
    assert.equal(r.rewrittenFiles, 3);
    assert.deepEqual((await rowsOf(catalog, io)).rows, before.rows);
  });

  it("does nothing where no partition has enough small files", async () => {
    const { base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(4) });
    assert.equal((await lakeCompact({ ...base })).committed, false);
  });
});

describe("what a snapshot carries", () => {
  it("leaves out manifests with no live file and the deletes of removed files", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(6) });
    await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 2 } });
    await lakeInsert({ ...base, overwrite: true, source: orders(2, 50) });
    await lakeInsert({ ...base, source: orders(1, 60) });
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows, ["50|c0", "51|c1", "60|c0"]);
    const meta = got.opened.metadata;
    const snap = meta.snapshots.get(meta.currentSnapshotId);
    const list = await iceReadManifestList(await io.readAll(snap.manifestList), { codecs: LAKE_TEST_CODECS });
    assert.equal(list.length, 2, "the overwrite's manifest and the append's; the emptied ones were left behind");
    const overwrite = meta.snapshots.get(snap.parentSnapshotId);
    assert.equal(overwrite.summary["removed-delete-files"], "1");
    assert.equal(overwrite.summary["total-delete-files"], "0");
  });
});

describe("merging manifests", () => {
  it("packs carried manifests once there are more than the table's minimum, and the table reads the same", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2), properties: { "commit.manifest.min-count-to-merge": "4" } });
    for (let k = 0; k < 9; k++) await lakeInsert({ ...base, source: orders(1, 10 + k) });
    await lakeDelete({ ...base, filter: { op: "in", ref: "id", values: [10, 11, 12] } });
    for (let k = 0; k < 3; k++) await lakeInsert({ ...base, source: orders(1, 30 + k) });
    const got = await rowsOf(catalog, io);
    assert.deepEqual(got.rows, [1, 2, ...ids(9, 10), 30, 31, 32].filter((i) => ![10, 11, 12].includes(i)).map((i) => `${i}|c${i % 2}`).sort());
    const meta = got.opened.metadata;
    const list = await iceReadManifestList(await io.readAll(meta.snapshots.get(meta.currentSnapshotId).manifestList), { codecs: LAKE_TEST_CODECS });
    assert.ok(list.length <= 5, `${list.length} manifests after 14 commits`);
    /* every snapshot still reads its own rows: merging changed no snapshot's content */
    const first = [...meta.snapshots.values()].find((x) => x.parentSnapshotId === null);
    assert.deepEqual((await rowsOf(catalog, io, first.snapshotId)).rows, ["1|c1", "2|c0"]);
  });

  it("keeps the conflict check right across a merge: a delete of a merged file still loses to one that removed it", async () => {
    const { catalog, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2), properties: { "commit.manifest.min-count-to-merge": "2" } });
    for (let k = 0; k < 4; k++) await lakeInsert({ ...base, source: orders(1, 10 + k) });
    let winner = null;
    catalog.beforeSwap = async () => {
      winner = await lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 11 } });
      await lakeInsert({ ...base, source: orders(1, 40) });
    };
    await assert.rejects(lakeDelete({ ...base, filter: { op: "=", ref: "id", value: 11 } }), (e) => e.code === "conflict" && e.winner.snapshotId === winner.snapshotId);
  });
});

describe("a commit whose answer was lost", () => {
  const lost = () => new LakeCatalogError("failed", "the connection broke", { lost: true });

  it("is found committed when the lost swap had landed", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    let first = true;
    const flaky = { ...catalog, commit: async (...a) => {
      const ok = await catalog.commit(...a);
      if (first) {
        first = false;
        throw lost();
      }
      return ok;
    } };
    const r = await lakeInsert({ ...base, catalog: flaky, source: orders(1, 10) });
    assert.equal(r.committed, true);
    assert.equal(r.attempts, 1);
    assert.equal((await rowsOf(catalog, io)).rows.length, 3);
  });

  it("commits once when the lost swap never reached the server", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    let first = true;
    const flaky = { ...catalog, commit: async (...a) => {
      if (first) {
        first = false;
        throw lost();
      }
      return catalog.commit(...a);
    } };
    const r = await lakeInsert({ ...base, catalog: flaky, source: orders(1, 10) });
    assert.equal(r.committed, true);
    const got = await rowsOf(catalog, io);
    assert.equal(got.rows.length, 3);
    assert.equal(got.opened.metadata.snapshots.size, 2, "one snapshot of its own, not two");
  });

  it("is found committed when another writer committed on top of it meanwhile", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    let first = true;
    const flaky = { ...catalog, commit: async (...a) => {
      const ok = await catalog.commit(...a);
      if (first) {
        first = false;
        await lakeInsert({ ...base, source: orders(1, 20) });
        throw lost();
      }
      return ok;
    } };
    const r = await lakeInsert({ ...base, catalog: flaky, source: orders(1, 10) });
    assert.equal(r.committed, true);
    assert.equal(r.attempts, 1);
    assert.deepEqual((await rowsOf(catalog, io)).rows, ["1|c1", "10|c0", "2|c0", "20|c0"].sort());
  });

  it("says it cannot tell when the catalog stays out of reach", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(2) });
    const down = { ...catalog, commit: async () => {
      throw lost();
    } };
    await assert.rejects(lakeInsert({ ...base, catalog: down, source: orders(1, 10) }), (e) => e.code === "unknown" && /reload the table/.test(e.message));
    assert.equal((await rowsOf(catalog, io)).rows.length, 2);
  });
});
