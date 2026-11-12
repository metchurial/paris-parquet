/**
 * The contract of a BlobStore adapter (application/ports/blob-store.js) against the in-memory store of its dialect
 * (fake-object-store.mjs): puts, heads, ranged reads, a refused overwrite, listings, large puts, retries and signed
 * URLs renewed after a 403. tests/unit/page/infrastructure/blob-store/blob-store.test.js runs it on S3's adapter; an
 * extension that registers a store of another kind (registerBlobStore) runs it on its own.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BlobStoreError } from "../../src/page/application/ports/index.js";
import { fakeObjectStore } from "./fake-object-store.mjs";

const bytes = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);
const stream = (data, chunk) => new ReadableStream({
  start(c) {
    for (let i = 0; i < data.length; i += chunk) c.enqueue(data.slice(i, i + chunk));
    c.close();
  },
});
const noSleep = { sleep: async () => {} };

/**
 * Describes the adapter suite for one dialect.
 *
 * @param {string} dialect the in-memory store's dialect: "s3" or "azure"
 * @param {(options: object) => import("../../src/page/application/ports/blob-store.js").BlobStore} adapter the adapter's factory
 */
export function describeBlobStore(dialect, adapter) {
  const make = (fake, extra = {}) => adapter({ sign: fake.sign, http: { fetch: fake.fetch, ...noSleep }, ...extra });

  describe(dialect + " adapter", () => {
    it("puts, heads, reads ranges and refuses to overwrite", async () => {
      const fake = fakeObjectStore({ dialect });
      const store = make(fake);
      const data = bytes(1000);
      const put = await store.put("t/a.parquet", data);
      assert.equal(put.size, 1000);
      assert.ok(put.etag);
      const head = await store.head("t/a.parquet");
      assert.equal(head.size, 1000);
      assert.equal(head.etag, put.etag);
      assert.equal(await store.head("t/none"), null);
      assert.deepEqual(await store.read("t/a.parquet", { start: 10, end: 20 }), data.slice(10, 20));
      assert.deepEqual(await store.read("t/a.parquet", { start: 990 }), data.slice(990));
      assert.deepEqual(await store.read("t/a.parquet"), data);
      await assert.rejects(store.put("t/a.parquet", bytes(5)), (e) => e instanceof BlobStoreError && e.code === "exists");
      assert.deepEqual(fake.objects.get("t/a.parquet").bytes, data);
      await assert.rejects(store.read("t/a.parquet", { start: 0, end: 5, etag: '"other"' }), (e) => e.code === "changed");
      await assert.rejects(store.read("t/none"), (e) => e.code === "not-found");
      await assert.rejects(store.put("t/b", bytes(1), { ifNoneMatch: "x" }), (e) => e.code === "refused");
    });

    it("switches a large streamed put to parts, and putLarge splits by the part size", async () => {
      const fake = fakeObjectStore({ dialect });
      const store = make(fake, { singlePutMax: 1024, partSize: 5 * 1024 * 1024, blockSize: 3000 });
      const data = bytes(11 * 1024 * 1024 + 7, 3);
      const out = await store.put("t/big", stream(data, 100000));
      assert.equal(out.size, data.length);
      assert.deepEqual(fake.objects.get("t/big").bytes, data);
      const large = await store.putLarge("t/large", data.slice(0, 7000), { partSize: dialect === "s3" ? undefined : 3000 });
      assert.equal(large.parts, dialect === "s3" ? 1 : 3);
      assert.deepEqual(fake.objects.get("t/large").bytes, data.slice(0, 7000));
      await assert.rejects(store.putLarge("t/large", bytes(10)), (e) => e.code === "exists");
    });

    it("lists page by page, with the cursor the store hands back", async () => {
      const fake = fakeObjectStore({ dialect, pageSize: 2 });
      const store = make(fake);
      for (const k of ["t/1", "t/2", "t/3", "u/1", "t/a&b"]) await store.put(k, bytes(3));
      const seen = [];
      let cursor = null, pages = 0;
      do {
        const page = await store.list("t/", { cursor });
        seen.push(...page.entries.map((e) => e.key + ":" + e.size));
        cursor = page.cursor;
        pages++;
      } while (cursor);
      assert.deepEqual(seen, ["t/1:3", "t/2:3", "t/3:3", "t/a&b:3"]);
      assert.equal(pages, 2);
    });

    it("deletes an orphan only when it is old, unreferenced and still the version checked", async () => {
      let t = 1_000_000;
      const fake = fakeObjectStore({ dialect, now: () => t });
      const store = make(fake, { now: () => t });
      await store.put("t/orphan", bytes(3));
      await store.put("t/live", bytes(3));
      const referenced = (k) => k === "t/live";
      assert.deepEqual(await store.deleteIfOrphan("t/orphan", { isReferenced: referenced }), { deleted: false, reason: "young" });
      t += 2 * 24 * 3600 * 1000;
      assert.deepEqual(await store.deleteIfOrphan("t/live", { isReferenced: referenced }), { deleted: false, reason: "referenced" });
      assert.deepEqual(await store.deleteIfOrphan("t/none", { isReferenced: referenced }), { deleted: false, reason: "missing" });
      assert.deepEqual(await store.deleteIfOrphan("t/orphan", { isReferenced: referenced }), { deleted: true, reason: null });
      assert.equal(fake.objects.has("t/orphan"), false);
      assert.equal(fake.objects.has("t/live"), true);
    });

    it("asks the broker again after a 403 and goes on", async () => {
      const fake = fakeObjectStore({ dialect });
      await make(fake).put("t/a", bytes(10));
      let refusals = 1;
      const flaky = { ...fake, fetch: async (url, init) => (refusals-- > 0 ? new Response(null, { status: 403 }) : fake.fetch(url, init)) };
      const store = make(flaky);
      assert.deepEqual(await store.read("t/a", { start: 0, end: 4 }), bytes(10).slice(0, 4));
      assert.equal(store.signs(), 2);
    });
  });
}
