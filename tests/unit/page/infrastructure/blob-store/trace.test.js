// Object storage's trace: one debug line per request with the path and never the query string (where a signed
// URL keeps its signature), the range asked for, the status and the bytes; a 4xx that is the store refusing is a warn
// with the store's error code, while a missing object or a failed precondition (an answer to a question) is not; the
// broker's signing is the backend's chatter, by table and operation, never the URL it returns.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { traceInstall, traceSet } from "../../../../../src/page/application/ports/index.js";
import { blobError, blobFetch, brokerSigner } from "../../../../../src/page/infrastructure/blob-store/index.js";
import { SECRET_PATTERNS } from "../../../../browser/support/console.mjs";

/** @type {{ name: string, level: string, text: string }[]} */
const lines = [];
traceInstall((name, level, args) => lines.push({ name, level, text: args.join(" ") }));

const SIGNED = "http://127.0.0.1:9000/lake/sales/orders/data/a.parquet?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=parisdev%2F20261105&X-Amz-Signature=0123456789abcdef";
const SAS = "http://127.0.0.1:10000/devstoreaccount1/lake/a.parquet?sv=2024-11-04&se=2026-11-05T10:00:00Z&sp=r&sig=AbCdEf0123456789%3D";

describe("object storage's trace", () => {
  beforeEach(() => {
    lines.length = 0;
    traceSet("lake,backend");
  });

  it("says each request by its path, range, status and bytes, never the query string", async () => {
    const fetch = async () => new Response(new Uint8Array(100), { status: 206, headers: { "content-length": "100" } });
    await blobFetch(SIGNED, { method: "GET", headers: { range: "bytes=0-99" } }, { fetch });
    await blobFetch(SAS, { method: "PUT", body: new Uint8Array(42) }, { fetch: async () => new Response(null, { status: 201 }) });
    assert.equal(lines.length, 2);
    assert.match(lines[0].text, /^GET http:\/\/127\.0\.0\.1:9000\/lake\/sales\/orders\/data\/a\.parquet bytes=0-99: 206, 100 bytes, \d+ ms$/);
    assert.match(lines[1].text, /^PUT http:\/\/127\.0\.0\.1:10000\/devstoreaccount1\/lake\/a\.parquet: 201, 42 bytes sent, \d+ ms$/);
    assert.ok(lines.every((l) => l.level === "debug" && l.name === "lake"));
    assert.deepEqual(lines.filter((l) => SECRET_PATTERNS.some((p) => p.test(l.text)) || /X-Amz|sig=|sv=/.test(l.text)), []);
  });

  it("says each attempt of a retried request", async () => {
    let n = 0;
    const fetch = async () => new Response(null, { status: n++ ? 200 : 503 });
    await blobFetch(SIGNED, { method: "HEAD" }, { fetch, sleep: async () => {} });
    assert.deepEqual(lines.map((l) => l.text.replace(/\d+ ms/, "N ms")), [
      "HEAD http://127.0.0.1:9000/lake/sales/orders/data/a.parquet: 503, N ms",
      "HEAD http://127.0.0.1:9000/lake/sales/orders/data/a.parquet: 200, N ms, attempt 2",
    ]);
  });

  it("warns of a refusal with the store's code, and not of a missing object or a precondition", async () => {
    const xml = (code) => `<?xml version="1.0"?><Error><Code>${code}</Code><Message>no</Message></Error>`;
    traceSet("");
    const refused = await blobError(new Response(xml("AccessDenied"), { status: 403 }), "read", { key: "sales/orders/a.parquet" });
    await blobError(new Response(xml("NoSuchKey"), { status: 404 }), "read", { key: "sales/orders/b.parquet" });
    await blobError(new Response(xml("PreconditionFailed"), { status: 412 }), "put", { key: "sales/orders/c.parquet", conditional: "create" });
    assert.equal(refused.code, "refused");
    assert.deepEqual(lines, [{ name: "lake", level: "warn", text: 'the object store answered 403 AccessDenied to read "sales/orders/a.parquet"' }]);
  });

  it("says the broker's signing by table and operation, never the URL it returns", async () => {
    const fetch = async () => new Response(JSON.stringify({ url: SIGNED, method: "GET", expiresAt: Date.now() + 60000 }), { status: 200 });
    const sign = brokerSigner({ endpoint: "/broker/sign", store: "minio", namespace: "sales", table: "orders", fetch });
    const signed = await sign({ op: "read", key: "data/a.parquet" });
    assert.equal(signed.url, SIGNED);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].name, "backend");
    assert.match(lines[0].text, /^broker signs read in store minio, sales\.orders data\/a\.parquet: 200, \d+ ms$/);
  });

  it("says nothing while off", async () => {
    traceSet("");
    await blobFetch(SIGNED, { method: "GET" }, { fetch: async () => new Response("x", { status: 200 }) });
    await brokerSigner({ endpoint: "/b", store: "s", namespace: "n", fetch: async () => new Response(JSON.stringify({ url: SAS }), { status: 200 }) })({ op: "read", key: "k" });
    assert.deepEqual(lines, []);
  });
});
