// Each store's addresses and each auth's way of signing, as the vendors document them: no network here.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anonymous, azureBlob, broker, gcs, https, presigned, s3, sas, sts, token } from "../../src/client/index.js";

describe("S3", () => {
  it("addresses AWS virtual-hosted and another endpoint path style", async () => {
    const aws = s3({ bucket: "sales", region: "eu-west-1", auth: anonymous() });
    assert.equal((await aws.sign({ op: "read", key: "a b/c.parquet" })).url, "https://sales.s3.eu-west-1.amazonaws.com/a%20b/c.parquet");
    const minio = s3({ bucket: "sales", endpoint: "http://127.0.0.1:9000", auth: anonymous() });
    const list = new URL((await minio.sign({ op: "list", prefix: "orders/", delimiter: "/", limit: 10 })).url);
    assert.equal(list.origin + list.pathname, "http://127.0.0.1:9000/sales/");
    assert.deepEqual([list.searchParams.get("list-type"), list.searchParams.get("prefix"), list.searchParams.get("delimiter"), list.searchParams.get("max-keys")], ["2", "orders/", "/", "10"]);
  });
  it("keeps a Hive partition's = in the path, and encodes what a path must not hold", async () => {
    const store = s3({ bucket: "b", endpoint: "http://127.0.0.1:9000", auth: anonymous() });
    assert.equal((await store.sign({ op: "read", key: "events/year=2024/a b#c?.parquet" })).url, "http://127.0.0.1:9000/b/events/year=2024/a%20b%23c%3F.parquet");
  });
  it("signs with temporary keys: a SigV4 URL that expires before the keys do", async () => {
    const store = s3({ bucket: "b", region: "us-east-1", auth: sts(async () => ({ accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "T", expiresAt: Date.now() + 120_000 })) });
    const s = await store.sign({ op: "read", key: "k.parquet" });
    const u = new URL(s.url);
    assert.equal(u.searchParams.get("X-Amz-Security-Token"), "T");
    assert.ok(Number(u.searchParams.get("X-Amz-Expires")) <= 90, "expires before the keys");
    assert.ok(s.expiresAt <= Date.now() + 90_000);
  });
  it("refuses an auth it cannot sign with", async () => {
    await assert.rejects(s3({ bucket: "b", auth: token(async () => "t") }).sign({ op: "read", key: "k" }), /cannot sign with token/);
  });
});

describe("Azure Blob", () => {
  it("puts a container's SAS in each request, and renews a SAS the app fetches", async () => {
    const at = "https://acct.blob.core.windows.net/c?sv=2023-01-03&se=2099-01-01T00%3A00%3A00Z&sr=c&sp=rl&sig=abc";
    const store = azureBlob({ account: "acct", container: "c", auth: sas(at) });
    const s = await store.sign({ op: "read", key: "x/y.parquet" });
    assert.match(s.url, /^https:\/\/acct\.blob\.core\.windows\.net\/c\/x\/y\.parquet\?sv=.*sig=abc/);
    assert.equal(s.expiresAt, Date.parse("2099-01-01T00:00:00Z"));
    let asked = 0;
    const fresh = azureBlob({ account: "acct", container: "c", auth: sas(async () => (asked++, at)) });
    await fresh.sign({ op: "read", key: "a" });
    await fresh.sign({ op: "list", prefix: "p/" });
    assert.equal(asked, 1, "one SAS for both");
  });
  it("sends an Entra ID token with the version that accepts one", async () => {
    const store = azureBlob({ account: "acct", container: "c", auth: token(async () => ({ token: "TKN", expiresAt: Date.now() + 3_600_000 })) });
    const s = await store.sign({ op: "list", prefix: "", delimiter: "/" });
    assert.equal(s.headers.authorization, "Bearer TKN");
    assert.equal(s.headers["x-ms-version"], "2021-08-06");
    assert.match(s.url, /\?restype=container&comp=list&prefix=&delimiter=%2F$/);
  });
});

describe("GCS", () => {
  it("reads and lists through the JSON API with a bearer token", async () => {
    const store = gcs({ bucket: "lake", auth: token(async () => "G") });
    assert.equal((await store.sign({ op: "read", key: "a/b.parquet" })).url, "https://storage.googleapis.com/download/storage/v1/b/lake/o/a%2Fb.parquet?alt=media");
    const l = await store.sign({ op: "list", prefix: "a/", delimiter: "/" });
    assert.equal(l.url, "https://storage.googleapis.com/storage/v1/b/lake/o?prefix=a%2F&delimiter=%2F");
    assert.equal(l.headers.authorization, "Bearer G");
  });
});

describe("the app's own signing", () => {
  it("presigned: the app's function signs each request, told the store", async () => {
    const seen = [];
    const store = s3({ bucket: "b", auth: presigned(async (r, s) => (seen.push([r.op, r.key, s.kind]), { url: `https://signed/${r.key}`, expiresAt: 5 })) });
    assert.deepEqual(await store.sign({ op: "read", key: "k" }), { url: "https://signed/k", method: "GET", headers: {}, expiresAt: 5 });
    assert.deepEqual(seen, [["read", "k", "s3"]]);
  });
  it("broker: the app's server is asked, with the store's name and the request", async () => {
    const asked = [];
    const store = gcs({ bucket: "lake", name: "the-lake", auth: broker(async (body) => (asked.push(body), { url: "https://x/y" })) });
    await store.sign({ op: "head", key: "t.parquet" });
    assert.deepEqual(asked, [{ store: "the-lake", op: "head", key: "t.parquet" }]);
  });
  it("never asks a store to write", async () => {
    await assert.rejects(https({ base: "https://cdn" }).sign({ op: "put", key: "k" }), /read only/);
  });
});
