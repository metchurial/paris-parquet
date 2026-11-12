// A shared table as a folder of Iceberg files, packed as a tar file (P11: the browser shapes' export and import),
// and the pieces the browser's store adds to the lake functions: file access through a BlobStore the page holds, and the
// store's `exclusive` taken by flushes and maintenance.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BlobStoreError } from "../../../../../src/page/application/ports/index.js";
import {
  iceBlobFileIO, lakeCreateTableAs, lakeDelete, lakeFlush, lakeImportFolder, lakeInsert, lakeMaintain, lakeTableFolder, lakeTar, lakeUntar, openIcebergTable,
} from "../../../../../src/page/infrastructure/iceberg/index.js";
import { fakeCatalog, LAKE_TEST_CODECS, LAKE_TEST_PARQUET, memoryFiles, relation } from "../../../../support/fake-lake.mjs";
import { readAllRows } from "../../../../support/iceberg-local.mjs";

const enc = new TextEncoder();
const LIMIT = { rows: 50, bytes: 1 << 20 };
const orders = (ids) => relation([{ name: "id", type: { t: "int" }, rows: ids }]);
const range = (n, from = 1) => Array.from({ length: n }, (_x, i) => i + from);

/** A table with rows in files, inline rows and an inline delete. */
async function lake() {
  const catalog = fakeCatalog();
  const io = memoryFiles();
  await catalog.createNamespace("sales", { location: "mem://lake/warehouse/sales" });
  const base = { catalog, namespace: "sales", table: "orders", storage: () => io, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS, inline: LIMIT };
  await lakeCreateTableAs({ ...base, source: orders(range(20)) });
  await lakeInsert({ ...base, source: orders([100, 101]) });
  await lakeDelete({ ...base, filter: { op: "in", ref: "id", values: [3] } });
  return { catalog, io, base };
}

async function idsOf(catalog, io, namespace, table) {
  const read = await catalog.read(namespace, table);
  const opened = await openIcebergTable({ io, metadataLocation: read.pointer.metadataLocation, inline: read.inline, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS });
  return (await readAllRows(opened.dataset)).rows.map((r) => Number(r[0])).sort((a, b) => a - b);
}

/** A BlobStore over a map, create-only, as the port says. */
function mapBlobStore() {
  const files = new Map();
  return {
    files,
    kind: "map",
    async head(key) {
      const b = files.get(key);
      return b ? { key, size: b.length, etag: "e", lastModified: 0 } : null;
    },
    async read(key, r = {}) {
      const b = files.get(key);
      if (!b) throw new BlobStoreError("not-found", key);
      return b.slice(r.start ?? 0, r.end ?? b.length);
    },
    async put(key, bytes) {
      if (files.has(key)) throw new BlobStoreError("exists", key);
      files.set(key, new Uint8Array(bytes));
      return { key, size: bytes.length, etag: "e", lastModified: 0 };
    },
    async list(prefix) {
      return { entries: [...files].filter(([k]) => k.startsWith(prefix)).sort().map(([key, b]) => ({ key, size: b.length, etag: "e", lastModified: 0 })), prefixes: [], cursor: null };
    },
    async deleteIfOrphan() {
      return { deleted: false, reason: "referenced" };
    },
  };
}

describe("a table as a tar file of its folder", () => {
  it("packs files as ustar, a long path by a pax record, and unpacks them as they were", async () => {
    const long = "data/" + "p=".padEnd(150, "x") + "/f.parquet";
    const files = [
      { path: "metadata/v1.metadata.json", size: 2, bytes: async () => enc.encode("{}") },
      { path: long, size: 700, bytes: async () => new Uint8Array(700).map((_x, i) => i % 251) },
      { path: "empty", size: 0, bytes: async () => new Uint8Array(0) },
    ];
    const tar = await lakeTar("orders", files, 0);
    assert.equal(tar.size % 512, 0);
    const back = await lakeUntar(tar);
    assert.deepEqual(back.map((f) => f.path), files.map((f) => "orders/" + f.path));
    for (let i = 0; i < files.length; i++) assert.deepEqual(await back[i].bytes(), await files[i].bytes());
  });

  it("is read by the system's tar as the folder", async (t) => {
    if (spawnSync("tar", ["--version"]).status !== 0) return t.skip("no tar on this system");
    const dir = mkdtempSync(path.join(tmpdir(), "paris-tar-"));
    try {
      const long = "data/" + "q=".padEnd(140, "y") + "/g.parquet";
      const tar = await lakeTar("t", [{ path: long, size: 3, bytes: async () => enc.encode("abc") }, { path: "metadata/m.json", size: 1, bytes: async () => enc.encode("1") }], 0);
      writeFileSync(path.join(dir, "t.tar"), new Uint8Array(await tar.arrayBuffer()));
      const r = spawnSync("tar", ["-xf", "t.tar"], { cwd: dir });
      assert.equal(r.status, 0, String(r.stderr));
      assert.equal(readFileSync(path.join(dir, "t", long), "utf8"), "abc");
      assert.equal(readFileSync(path.join(dir, "t", "metadata/m.json"), "utf8"), "1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports what the table's metadata reaches, and imports it as a table that reads the same", async () => {
    const { catalog, io, base } = await lake();
    await lakeFlush(base);
    const folder = await lakeTableFolder({ catalog, io, namespace: "sales", table: "orders", codecs: LAKE_TEST_CODECS });
    assert.ok(folder.some((f) => /^metadata\/.*\.metadata\.json$/.test(f.path)) && folder.some((f) => f.path.startsWith("data/")));
    /* an orphan under the table's location is not part of it */
    await io.put("mem://lake/warehouse/sales/orders/data/orphan.parquet", enc.encode("x"));
    assert.equal((await lakeTableFolder({ catalog, io, namespace: "sales", table: "orders", codecs: LAKE_TEST_CODECS })).length, folder.length);

    const files = await lakeUntar(await lakeTar("orders", folder));
    const there = fakeCatalog({ name: "other" });
    const theirs = memoryFiles();
    const r = await lakeImportFolder({ catalog: there, io: theirs, namespace: "copy", table: "orders", files });
    assert.equal(r.files, folder.length);
    assert.deepEqual(await idsOf(there, theirs, "copy", "orders"), await idsOf(catalog, io, "sales", "orders"));
    assert.deepEqual(await idsOf(there, theirs, "copy", "orders"), [...range(20).filter((i) => i !== 3), 100, 101]);
    await assert.rejects(lakeImportFolder({ catalog: there, io: theirs, namespace: "copy", table: "orders", files }), { code: "exists" });
    await assert.rejects(lakeImportFolder({ catalog: there, io: theirs, namespace: "copy", table: "x", files: files.filter((f) => !f.path.includes(".metadata.json")) }), /no metadata/);
  });
});

describe("file access through a BlobStore the page holds", () => {
  it("reads ranges, writes create-only and lists, by the keys its keyOf gives", async () => {
    const store = mapBlobStore();
    const io = iceBlobFileIO({ store, keyOf: (loc) => "t/" + loc.replace(/^\w+:\/\/[^/]*\//, "") });
    await io.put("x://a/b/c.bin", enc.encode("hello"));
    assert.deepEqual([...store.files.keys()], ["t/b/c.bin"]);
    assert.equal(new TextDecoder().decode(await io.readAll("x://a/b/c.bin")), "hello");
    const src = await io.open("x://a/b/c.bin");
    assert.equal(src.size, 5);
    assert.equal(new TextDecoder().decode(await src.read(1, 4)), "ell");
    await assert.rejects(io.put("x://a/b/c.bin", enc.encode("again")), { code: "exists" });
    await assert.rejects(io.open("x://a/b/none"), { code: "missing" });
    const listed = [];
    for await (const e of io.list("t/")) listed.push(e.key);
    assert.deepEqual(listed, ["t/b/c.bin"]);
  });
});

describe("a store's exclusive", () => {
  it("is taken by a flush and by maintenance, on the table they work on", async () => {
    const { catalog, base } = await lake();
    const taken = [];
    catalog.exclusive = async (namespace, table, work) => {
      taken.push(namespace + "." + table);
      return work();
    };
    assert.equal((await lakeFlush(base)).committed, true);
    await lakeMaintain({ ...base, action: "expire", olderThanMs: 0 });
    assert.deepEqual(taken, ["sales.orders", "sales.orders"]);
  });
});
