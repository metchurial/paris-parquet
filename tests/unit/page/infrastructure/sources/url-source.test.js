// The parquet URL source: the same bytes as the file, from fewer and smaller requests, re-signed when its URL
// expires, and pinned to one version of the object.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { BlobStoreError } from "../../../../../src/page/application/ports/index.js";
import { readColumnChunk } from "../../../../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../../../../src/page/infrastructure/parquet/thrift.js";
import { fileSource } from "../../../../../src/page/infrastructure/sources/dataset.js";
import { openBlobSource, openUrlSource, urlContentRange } from "../../../../../src/page/infrastructure/sources/index.js";
import { fakeObjectStore } from "../../../../support/fake-object-store.mjs";

const ORDERS = new URL("../../../../../data/orders.parquet", import.meta.url);
const noSleep = { sleep: async () => {} };

/** A fake store holding `data` under `key`, and a fetch that counts what went over the wire. */
function served(data, key = "t/orders.parquet") {
  const fake = fakeObjectStore({ dialect: "s3" });
  fake.objects.set(key, { bytes: data, etag: '"v1"', time: 0 });
  const wire = { requests: 0, bytes: 0, ranges: [] };
  const fetch = async (url, init) => {
    const r = await fake.fetch(url, init);
    wire.requests++;
    wire.ranges.push(new Headers(init.headers).get("range"));
    const body = new Uint8Array(await r.arrayBuffer());
    wire.bytes += body.length;
    return new Response(r.status === 204 || r.status === 304 ? null : body, { status: r.status, headers: r.headers });
  };
  return { fake, wire, fetch, key };
}

/* the footer's tree points back at itself; what matters to a reader is its numbers */
const footerPrint = (m) => ({
  version: m.version, numRows: m.numRows, createdBy: m.createdBy, footerLength: m.footerLength, keyValue: m.keyValue,
  leaves: m.schema.leaves.map((l) => [l.path, l.type, l.maxDef, l.maxRep]),
  rowGroups: m.rowGroups.map((g) => [g.numRows, g.columns.map((c) => [c.meta.dataPageOffset, c.meta.totalCompressedSize, c.meta.numValues])]),
});
const json = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() + "n" : x instanceof Uint8Array ? [...x] : x));

describe("url source", () => {
  it("parses Content-Range", () => {
    assert.deepEqual(urlContentRange("bytes 0-99/1234"), { start: 0, end: 100, total: 1234 });
    assert.deepEqual(urlContentRange("bytes 5-5/*"), { start: 5, end: 6, total: null });
    assert.equal(urlContentRange("items 0-1/2"), null);
  });

  it("learns the size and holds the footer after one request, then reads the footer for free", async () => {
    const data = new Uint8Array(readFileSync(ORDERS));
    const s = served(data);
    const src = await openBlobSource(s.fake.sign, s.key, { http: { fetch: s.fetch, ...noSleep } });
    assert.equal(src.size, data.length);
    assert.equal(src.name, "orders.parquet");
    assert.equal(s.wire.requests, 1);
    assert.equal(s.wire.ranges[0], "bytes=0-65535");
    const meta = await readFooter(src);
    assert.equal(s.wire.requests, 1, "the footer came out of the read-ahead");
    const local = await readFooter(fileSource(new File([data], "orders.parquet")));
    assert.equal(json(footerPrint(meta)), json(footerPrint(local)));
  });

  it("decodes every column chunk to the same values as the local file, with a tail too small to hold them", async () => {
    const data = new Uint8Array(readFileSync(ORDERS));
    const s = served(data);
    const src = await openBlobSource(s.fake.sign, s.key, { tailBytes: 2048, gapBytes: 0, http: { fetch: s.fetch, ...noSleep } });
    const local = fileSource(new File([data], "orders.parquet"));
    const meta = await readFooter(local);
    for (const rg of meta.rowGroups) {
      const remote = await Promise.all(rg.columns.map((c, j) => readColumnChunk(src, c, meta.schema.leaves[j])));
      const here = await Promise.all(rg.columns.map((c, j) => readColumnChunk(local, c, meta.schema.leaves[j])));
      assert.equal(json(remote), json(here));
    }
    assert.ok(src.stats.bytesFetched <= data.length + 2048, "nothing fetched twice beyond the tail: " + json(src.stats));
  });

  it("merges reads asked for together when they are near, and keeps far ones apart", async () => {
    const data = Uint8Array.from({ length: 1 << 20 }, (_, i) => i & 255);
    const s = served(data, "t/blob");
    const src = await openUrlSource({ name: "blob", sign: () => s.fake.sign({ op: "read", key: "t/blob" }), tailBytes: 1024, gapBytes: 100, http: { fetch: s.fetch, ...noSleep } });
    const before = s.wire.requests;
    const [a, b, c] = await Promise.all([src.read(1000, 2000), src.read(2050, 3000), src.read(500000, 500010)]);
    assert.deepEqual(a, data.slice(1000, 2000));
    assert.deepEqual(b, data.slice(2050, 3000));
    assert.deepEqual(c, data.slice(500000, 500010));
    assert.equal(s.wire.requests - before, 2);
    assert.deepEqual(s.wire.ranges.slice(-2).sort(), ["bytes=1000-2999", "bytes=500000-500009"]);
    assert.equal(src.stats.bytesFetched, 2 * 1024 + 2000 + 10, "the head and tail read-ahead, then the two merged requests");
    assert.equal(src.stats.bytesAsked, 1000 + 950 + 10);
  });

  it("hands each read a buffer of its own, so a worker taking one cannot detach another's bytes", async () => {
    const data = Uint8Array.from({ length: 10000 }, (_, i) => i & 255);
    const s = served(data, "t/blob");
    const src = await openUrlSource({ name: "blob", sign: () => s.fake.sign({ op: "read", key: "t/blob" }), tailBytes: 100, http: { fetch: s.fetch, ...noSleep } });
    const [a, b] = await Promise.all([src.read(0, 10), src.read(10, 20)]);
    assert.notEqual(a.buffer, b.buffer);
    structuredClone(a.buffer, { transfer: [a.buffer] });
    assert.deepEqual(b, data.slice(10, 20));
    const tail = await src.read(9950, 9960);
    structuredClone(tail.buffer, { transfer: [tail.buffer] });
    assert.deepEqual(await src.read(9950, 9960), data.slice(9950, 9960));
  });

  it("signs again shortly before the URL expires, and once more after a 403", async () => {
    const data = Uint8Array.from({ length: 5000 }, (_, i) => i & 255);
    const s = served(data, "t/blob");
    let t = 0, refuse = 0;
    const fetch = async (url, init) => (refuse > 0 ? (refuse--, new Response(null, { status: 403 })) : s.fetch(url, init));
    const sign = async () => ({ ...(await s.fake.sign({ op: "read", key: "t/blob" })), expiresAt: t + 60000 });
    const src = await openUrlSource({ name: "blob", sign, tailBytes: 100, now: () => t, http: { fetch, ...noSleep } });
    await src.read(1000, 1010);
    assert.equal(src.stats.signs, 1);
    t = 40000;
    await src.read(2000, 2010);
    assert.equal(src.stats.signs, 2, "signed again within 30 s of expiry");
    refuse = 1;
    assert.deepEqual(await src.read(3000, 3010), data.slice(3000, 3010));
    assert.equal(src.stats.signs, 3, "signed again after the store refused");
  });

  it("fails with `changed` when the object is replaced between reads", async () => {
    const data = Uint8Array.from({ length: 5000 }, (_, i) => i & 255);
    const s = served(data, "t/blob");
    const src = await openUrlSource({ name: "blob", sign: () => s.fake.sign({ op: "read", key: "t/blob" }), tailBytes: 100, http: { fetch: s.fetch, ...noSleep } });
    s.fake.objects.set("t/blob", { bytes: data, etag: '"v2"', time: 0 });
    assert.deepEqual(await src.read(0, 10), data.slice(0, 10), "what the read-ahead holds is the version pinned");
    await assert.rejects(src.read(1000, 1010), (e) => e instanceof BlobStoreError && e.code === "changed");
  });

  it("copes with a store that ignores Range, and with an empty object", async () => {
    const data = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) & 255);
    const s = served(data, "t/blob");
    const plain = async (url, init) => {
      const h = new Headers(init.headers);
      h.delete("range");
      return s.fetch(url, { ...init, headers: h });
    };
    const src = await openUrlSource({ name: "blob", sign: () => s.fake.sign({ op: "read", key: "t/blob" }), tailBytes: 100, http: { fetch: plain, ...noSleep } });
    assert.equal(src.size, 3000);
    assert.deepEqual(await src.read(100, 200), data.slice(100, 200));
    s.fake.objects.set("t/empty", { bytes: new Uint8Array(0), etag: '"e"', time: 0 });
    const empty = await openUrlSource({ name: "empty", sign: () => s.fake.sign({ op: "read", key: "t/empty" }), http: { fetch: s.fetch, ...noSleep } });
    assert.equal(empty.size, 0);
    assert.deepEqual(await empty.read(0, 10), new Uint8Array(0));
  });
});
