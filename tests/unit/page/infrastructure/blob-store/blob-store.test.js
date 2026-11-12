// The S3 BlobStore adapter against an in-memory store (tests/support/blob-store-suite.mjs), and the pieces they share: the XML reader,
// retries with backoff, and signed URLs that are reused, renewed and re-asked for after a 403.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { blobBackoff, blobFetch, parseXml, s3BlobStore, signedUrls, xmlChildren, xmlText } from "../../../../../src/page/infrastructure/blob-store/index.js";
import { describeBlobStore } from "../../../../support/blob-store-suite.mjs";
import { fakeObjectStore } from "../../../../support/fake-object-store.mjs";

const bytes = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);
const noSleep = { sleep: async () => {} };

describe("XML reader", () => {
  it("reads an S3 listing with entities, namespaces and a declaration", () => {
    const doc = parseXml('<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      "<Contents><Key>a&amp;b/&#233;&#x4E2D;.parquet</Key><ETag>&quot;abc&quot;</ETag><Size>12</Size></Contents>" +
      "<Contents><Key>c</Key><Size>0</Size></Contents><IsTruncated>false</IsTruncated></ListBucketResult>");
    assert.equal(doc.name, "ListBucketResult");
    const contents = xmlChildren(doc, "Contents");
    assert.deepEqual(contents.map((c) => xmlText(c, "Key")), ["a&b/é中.parquet", "c"]);
    assert.equal(xmlText(contents[0], "ETag"), '"abc"');
    assert.equal(xmlText(doc, "Missing", "Deeper"), null);
  });

  it("reads attributes, self-closing tags, CDATA and comments", () => {
    const doc = parseXml("<a x='1' y=\"&lt;2&gt;\"><!-- c --><b/><c><![CDATA[<raw & text>]]></c><ns:d>t</ns:d></a>");
    assert.deepEqual(doc.attrs, { x: "1", y: "<2>" });
    assert.deepEqual(doc.children.map((c) => c.name), ["b", "c", "d"]);
    assert.equal(xmlText(doc, "c"), "<raw & text>");
  });

  it("refuses a DOCTYPE, unknown entities and broken nesting", () => {
    assert.throws(() => parseXml('<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>'), /DOCTYPE/);
    assert.throws(() => parseXml("<x>&nope;</x>"), /unknown entity/);
    assert.throws(() => parseXml("<x><y></x></y>"), /does not match/);
    assert.throws(() => parseXml("<x>"), /unclosed/);
    assert.throws(() => parseXml("<x/><y/>"), /second root/);
  });
});

describe("retries and signed URLs", () => {
  it("retries 503, 429 and network failures with growing waits, honouring Retry-After", async () => {
    const answers = [() => new Response(null, { status: 503 }), () => { throw new TypeError("network"); },
      () => new Response(null, { status: 429, headers: { "retry-after": "2" } }), () => new Response("ok", { status: 200 })];
    const waits = [];
    const response = await blobFetch("http://x", {}, { fetch: async () => answers.shift()(), sleep: async (ms) => waits.push(ms), random: () => 1 });
    assert.equal(await response.text(), "ok");
    assert.deepEqual(waits, [200, 400, 2000]);
  });

  it("returns the last answer once retries run out, and never retries a 4xx", async () => {
    let calls = 0;
    const r = await blobFetch("http://x", {}, { fetch: async () => (calls++, new Response(null, { status: 500 })), retries: 2, ...noSleep });
    assert.equal(r.status, 500);
    assert.equal(calls, 3);
    calls = 0;
    assert.equal((await blobFetch("http://x", {}, { fetch: async () => (calls++, new Response(null, { status: 404 })), ...noSleep })).status, 404);
    assert.equal(calls, 1);
    assert.equal(blobBackoff(10, null, { random: () => 1 }), 5000);
  });

  it("reuses a read URL until shortly before it expires", async () => {
    let t = 0, n = 0;
    const urls = signedUrls(async () => ({ url: "u" + ++n, method: "GET", headers: {}, expiresAt: t + 60000 }), { now: () => t });
    assert.equal((await urls.get({ op: "read", key: "k" }, true)).url, "u1");
    t = 29000;
    assert.equal((await urls.get({ op: "read", key: "k" }, true)).url, "u1");
    t = 31000;
    assert.equal((await urls.get({ op: "read", key: "k" }, true)).url, "u2");
    assert.equal((await urls.get({ op: "read", key: "k" }, true, true)).url, "u3");
    assert.equal(urls.signs(), 3);
  });
});

describeBlobStore("s3", s3BlobStore);

describe("s3 adapter: multipart failures", () => {
  it("aborts the upload when a part fails, leaving no object and no parts", async () => {
    const fake = fakeObjectStore({ dialect: "s3", failPart: 2 });
    const store = s3BlobStore({ sign: fake.sign, http: { fetch: fake.fetch, retries: 1, ...noSleep } });
    await assert.rejects(store.putLarge("t/big", bytes(16 * 1024 * 1024), { partSize: 5 * 1024 * 1024 }), (e) => e.code === "failed");
    assert.equal(fake.objects.has("t/big"), false);
    assert.equal(fake.uploads.size, 0);
    assert.ok(fake.log.some((l) => l.op === "multipart-abort"));
  });
});
