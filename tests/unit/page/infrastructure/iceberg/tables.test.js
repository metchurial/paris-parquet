// Two tiny tables PyIceberg wrote (tests/unit/page/infrastructure/iceberg/fixtures/tables, made by
// `tests/support/iceberg-interop.py fixtures`): v2 with a rename, position and equality deletes; v3 with a deletion
// vector. Every snapshot must read as the oracle read it, from the local disk and through broker-signed URLs on an
// object store; their manifests show the inheritance rules; and locations map to store keys.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  iceLocationKeys, iceParseMetadata, iceReadManifest, iceReadManifestList, iceSelectSnapshot, openIcebergTable, planIcebergScan,
} from "../../../../../src/page/infrastructure/iceberg/index.js";
import { fakeObjectStore } from "../../../../support/fake-object-store.mjs";
import { ICE_TEST_CODECS, ICE_TEST_PARQUET, localFileIO, readAllRows } from "../../../../support/iceberg-local.mjs";
import { canonicalRows, rowsDiffer } from "../../../../support/iceberg-oracle.mjs";

const base = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tables");
const expected = JSON.parse(readFileSync(path.join(base, "expected.json"), "utf8"));
const noSleep = { sleep: async () => {} };

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return readdirSync(dir).flatMap((n) => (statSync(path.join(dir, n)).isDirectory() ? walk(path.join(dir, n)) : [path.join(dir, n)]));
}

describe("tiny tables from the local disk", () => {
  for (const table of expected.tables) {
    for (const snap of table.snapshots) {
      it(`${table.name} (v${table.formatVersion}) at "${snap.label}" holds the ${snap.rows.length} rows ${snap.oracle === "pyiceberg" ? "PyIceberg" : "the specification (and DuckDB)"} reads`, async () => {
        const opened = await openIcebergTable({
          io: localFileIO({ base }), metadataLocation: table.metadata, snapshotId: snap.id, parquet: ICE_TEST_PARQUET, codecs: ICE_TEST_CODECS,
        });
        const got = await readAllRows(opened.dataset);
        assert.deepEqual(got.names, snap.names);
        assert.equal(rowsDiffer(canonicalRows(opened.dataset, opened.plan.schema, got), snap.rows), null);
      });
    }
  }

  it("plans without reading delete files when asked, still listing them per data file", async () => {
    const table = expected.tables.find((t) => t.name === "tiny_v2");
    const io = localFileIO({ base });
    const metadata = iceParseMetadata(await io.readAll(table.metadata));
    const plan = await planIcebergScan({ metadata, io, codecs: ICE_TEST_CODECS, parquet: ICE_TEST_PARQUET }, { deletes: false });
    assert.ok(plan.files.some((f) => f.deletes.positions.length && f.deletes.equalities.length));
    assert.ok(plan.files.every((f) => f.survivors === null));
    assert.equal(plan.stats.deleteFilesRead, 0);
  });
});

describe("tiny tables through broker-signed URLs", () => {
  it("reads every snapshot from an object store, by key, with the table mounted under another prefix", async () => {
    const fake = fakeObjectStore({ dialect: "azure" });
    const mount = "warehouse/sales/mounted/";
    for (const f of walk(path.join(base, "warehouse"))) {
      fake.objects.set(mount + path.relative(base, f).split(path.sep).join("/"), { bytes: new Uint8Array(readFileSync(f)), etag: '"v1"', time: 0 });
    }
    let reads = 0;
    const fetch = async (url, init) => {
      reads++;
      return fake.fetch(url, init);
    };
    for (const table of expected.tables) {
      for (const snap of table.snapshots) {
        const opened = await openIcebergTable({
          signer: fake.sign, metadataKey: mount + table.metadata, http: { fetch, ...noSleep }, snapshotId: snap.id, parquet: ICE_TEST_PARQUET, codecs: ICE_TEST_CODECS,
        });
        const got = await readAllRows(opened.dataset);
        assert.equal(rowsDiffer(canonicalRows(opened.dataset, opened.plan.schema, got), snap.rows), null, `${table.name} at ${snap.label}`);
      }
    }
    assert.ok(reads > 0);
  });
});

describe("manifests", () => {
  it("fill in snapshot ids and sequence numbers the writer left out, and decode partition values by field id", async () => {
    const table = expected.tables.find((t) => t.name === "tiny_v2");
    const io = localFileIO({ base });
    const metadata = iceParseMetadata(await io.readAll(table.metadata));
    const snapshot = /** @type {any} */ (iceSelectSnapshot(metadata).snapshot);
    const list = await iceReadManifestList(await io.readAll(snapshot.manifestList), { codecs: ICE_TEST_CODECS });
    assert.equal(list.filter((m) => m.content === 1).length, 2, "two delete manifests: positions, then equalities");
    for (const m of list) {
      const entries = await iceReadManifest(await io.readAll(m.path), m, metadata, { codecs: ICE_TEST_CODECS });
      for (const e of entries) {
        assert.ok(e.dataSequenceNumber <= m.sequenceNumber && e.dataSequenceNumber >= 1n, "a sequence number is the manifest's or older");
        if (e.status === 1) assert.equal(e.dataSequenceNumber, m.sequenceNumber, "an ADDED entry inherits its manifest's sequence number");
        assert.equal(typeof e.snapshotId, "bigint");
        assert.ok(["x", "y"].includes(/** @type {string} */ (e.partition.get(1000))), "the identity partition value, by field id 1000");
        if (e.content === 2) assert.deepEqual(e.equalityIds, [1]);
      }
    }
  });
});

describe("locations as store keys", () => {
  it("maps the table's own files under the metadata's prefix, and other URIs by their path", () => {
    const keys = iceLocationKeys("s3://lake/warehouse/sales/orders", "mnt/orders/metadata/00003-x.metadata.json");
    assert.equal(keys("s3://lake/warehouse/sales/orders/data/a.parquet"), "mnt/orders/data/a.parquet");
    assert.equal(keys("s3://lake/warehouse/sales/orders"), "mnt/orders");
    assert.equal(keys("s3://lake/warehouse/sales/ordersX/data/a.parquet"), "warehouse/sales/ordersX/data/a.parquet", "a sibling with a longer name is not inside");
    assert.equal(keys("abfss://lake@acct.dfs.core.windows.net/other/b.parquet"), "other/b.parquet");
    assert.equal(keys("/abs/c.parquet"), "abs/c.parquet");
    assert.throws(() => keys("mailto:someone"), /cannot tell which key/);
    const relative = iceLocationKeys("warehouse/lake/t", "w/lake/t/metadata/v1.metadata.json");
    assert.equal(relative("warehouse/lake/t/data/x.parquet"), "w/lake/t/data/x.parquet");
  });
});
