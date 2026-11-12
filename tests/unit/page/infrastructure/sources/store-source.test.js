// A store read in place: the URLs a public bucket's and a SAS container's requests go to, the listings read from
// S3's and Azure's XML, a level at a time, and an object opened as a source with the file's bytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { publicS3Signer, s3BucketBase, sasParts, sasSigner, storeListPage, storeReader, storeWhere } from "../../../../../src/page/infrastructure/sources/index.js";
import { fakeObjectStore } from "../../../../support/fake-object-store.mjs";

const ORDERS = new Uint8Array(readFileSync(new URL("../../../../../data/orders.parquet", import.meta.url)));
const SAS = "https://acct.blob.core.windows.net/box?sv=2025-01-05&sr=c&sp=rl&sig=abc%2Bdef";

describe("a store read in place", () => {
  it("addresses a bucket path style, or virtual-hosted on AWS", () => {
    assert.equal(s3BucketBase({ endpoint: "http://127.0.0.1:9000", bucket: "pub" }), "http://127.0.0.1:9000/pub");
    assert.equal(s3BucketBase({ endpoint: "https://minio.example.org/s3/", bucket: "pub" }), "https://minio.example.org/s3/pub");
    assert.equal(s3BucketBase({ endpoint: "https://s3.eu-west-1.amazonaws.com", bucket: "pub" }), "https://pub.s3.eu-west-1.amazonaws.com");
    assert.equal(s3BucketBase({ endpoint: "https://pub.s3.eu-west-1.amazonaws.com", bucket: "pub" }), "https://pub.s3.eu-west-1.amazonaws.com", "a host that already names the bucket");
  });

  it("signs a public bucket's listing and reads with plain URLs, and nothing else", async () => {
    const sign = publicS3Signer({ endpoint: "http://127.0.0.1:9000", bucket: "pub" });
    const list = await sign({ op: "list", prefix: "sales/", delimiter: "/", limit: 2, cursor: "c1" });
    const u = new URL(list.url);
    assert.equal(u.origin + u.pathname, "http://127.0.0.1:9000/pub/");
    assert.deepEqual(Object.fromEntries(u.searchParams), { "list-type": "2", prefix: "sales/", delimiter: "/", "max-keys": "2", "continuation-token": "c1" });
    assert.equal((await sign({ op: "read", key: "sales/a b#1.parquet" })).url, "http://127.0.0.1:9000/pub/sales/a%20b%231.parquet");
    await assert.rejects(sign({ op: "put", key: "x" }), (e) => e.code === "refused");
  });

  it("puts a container's SAS beside each request, and says where it is without it", async () => {
    assert.deepEqual(sasParts(SAS), { base: "https://acct.blob.core.windows.net/box", container: "box", sas: "sv=2025-01-05&sr=c&sp=rl&sig=abc%2Bdef" });
    assert.equal(sasParts("https://acct.blob.core.windows.net/box?sv=1"), null, "no signature");
    assert.equal(sasParts("https://acct.blob.core.windows.net/?sig=1"), null, "no container");
    const sign = sasSigner(SAS);
    const list = await sign({ op: "list", prefix: "", delimiter: "/" });
    assert.match(list.url, /^https:\/\/acct\.blob\.core\.windows\.net\/box\?restype=container&comp=list&prefix=&delimiter=%2F&sv=2025-01-05&sr=c&sp=rl&sig=abc%2Bdef$/);
    assert.equal((await sign({ op: "read", key: "a/b.parquet" })).url, "https://acct.blob.core.windows.net/box/a/b.parquet?sv=2025-01-05&sr=c&sp=rl&sig=abc%2Bdef");
    await assert.rejects(sign({ op: "delete", key: "a/b.parquet" }), (e) => e.code === "refused");
    assert.equal(storeWhere(SAS), "https://acct.blob.core.windows.net/box");
  });

  it("reads S3's and Azure's listings: objects, folders and where the next page starts", () => {
    const s3 = storeListPage("s3", "<ListBucketResult><Contents><Key>a/x.parquet</Key><Size>12</Size><ETag>&quot;e&quot;</ETag><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents>" +
      "<CommonPrefixes><Prefix>a/b/</Prefix></CommonPrefixes><IsTruncated>true</IsTruncated><NextContinuationToken>t2</NextContinuationToken></ListBucketResult>");
    assert.deepEqual(s3, { entries: [{ key: "a/x.parquet", size: 12, etag: '"e"', lastModified: Date.UTC(2026, 0, 2, 3, 4, 5) }], prefixes: ["a/b/"], cursor: "t2" });
    const az = storeListPage("azure", "<EnumerationResults><Blobs><Blob><Name>a/x.parquet</Name><Properties><Content-Length>12</Content-Length><Etag>0x1</Etag></Properties></Blob>" +
      "<BlobPrefix><Name>a/b/</Name></BlobPrefix></Blobs><NextMarker /></EnumerationResults>");
    assert.deepEqual(az.prefixes, ["a/b/"]);
    assert.equal(az.entries[0].key, "a/x.parquet");
    assert.equal(az.cursor, null);
    assert.throws(() => storeListPage("s3", "<Error><Code>AccessDenied</Code></Error>"), /AccessDenied/);
  });

  it("lists what the asked prefix covers only, and opens an object with the file's bytes, marked remote", async () => {
    const fake = fakeObjectStore({ dialect: "azure" });
    fake.objects.set("t/orders.parquet", { bytes: ORDERS, etag: '"v1"', time: 0 });
    fake.objects.set("u/other.parquet", { bytes: ORDERS, etag: '"v2"', time: 0 });
    const reader = storeReader({ kind: "azure", sign: fake.sign, http: { fetch: fake.fetch } });
    const page = await reader.list("t/");
    assert.deepEqual(page.entries.map((e) => e.key), ["t/orders.parquet"]);
    const src = await reader.open("t/orders.parquet");
    assert.equal(src.size, ORDERS.length);
    assert.equal(src.remote, true);
    assert.deepEqual(await src.read(0, 4), ORDERS.subarray(0, 4));
  });
});
