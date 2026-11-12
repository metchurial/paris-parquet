// The Sources page's forms, apart from the DOM: what each kind of object storage asks for, whether what was typed is
// one, and what "remember in this browser" keeps of it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SRC_FORMS, srcCheck, srcKept, srcRestore } from "../../../../../src/page/domain/sources/index.js";

describe("Sources, the forms", () => {
  it("asks a URL, S3 and Azure Blob for their fields, each with what it is and an example", () => {
    assert.deepEqual(Object.fromEntries(Object.entries(SRC_FORMS).map(([k, f]) => [k, f.fields.map((x) => x.name)])), { url: ["url"], s3: ["endpoint", "bucket"], azure: ["sas"] });
    for (const f of Object.values(SRC_FORMS).flatMap((x) => x.fields)) {
      assert.ok(f.what && f.what.endsWith("."), f.name + " says what it is");
      assert.ok(srcCheck(Object.keys(SRC_FORMS).find((k) => SRC_FORMS[k].fields.includes(f)), {}).problem, "an empty form is not one");
      assert.match(f.example, /^(https:\/\/|[a-z])/, f.name + " has an example");
    }
    assert.ok(srcCheck("s3", { endpoint: SRC_FORMS.s3.fields[0].example, bucket: SRC_FORMS.s3.fields[1].example }).spec, "the S3 examples make a bucket");
  });

  it("takes a URL to a file, names it by its last segment, and keeps its query out of the name and the path", () => {
    assert.deepEqual(srcCheck("url", { url: " https://h.example.org:8443/a/orders%20q1.parquet?X-Amz-Signature=abc " }).spec,
      { kind: "url", url: "https://h.example.org:8443/a/orders%20q1.parquet?X-Amz-Signature=abc", name: "orders q1.parquet", path: "h.example.org:8443/a/orders q1.parquet" });
    assert.ok(srcCheck("url", { url: "ftp://h/a.parquet" }).problem);
    assert.ok(srcCheck("url", { url: "https://h/" }).problem, "a URL that names no file");
  });

  it("takes an endpoint and a bucket, and refuses a query or a bucket that is not a plain name", () => {
    assert.deepEqual(srcCheck("s3", { endpoint: "https://s3.eu-west-1.amazonaws.com/", bucket: "pub" }).spec, { kind: "s3", endpoint: "https://s3.eu-west-1.amazonaws.com", bucket: "pub", name: "pub" });
    assert.ok(srcCheck("s3", { endpoint: "https://s3.example.org?key=1", bucket: "pub" }).problem);
    assert.ok(srcCheck("s3", { endpoint: "https://s3.example.org", bucket: "a/b" }).problem);
    assert.ok(srcCheck("s3", { endpoint: "s3.example.org", bucket: "pub" }).problem);
  });

  it("takes a container's SAS URL, named by its account and container, and refuses one with no signature", () => {
    assert.equal(srcCheck("azure", { sas: "https://acct.blob.core.windows.net/box?sp=rl&sig=x" }).spec.name, "acct/box");
    assert.equal(srcCheck("azure", { sas: "http://127.0.0.1:10000/devstoreaccount1/box?sp=rl&sig=x" }).spec.name, "devstoreaccount1/box", "Azurite's path style");
    assert.match(srcCheck("azure", { sas: "https://acct.blob.core.windows.net/box?sp=rl" }).problem, /sig=/);
  });

  it("remembers a store's kind and fields only, never a URL to one file, and drops what is not one", () => {
    const s3 = srcCheck("s3", { endpoint: "https://s3.example.org", bucket: "pub" }).spec;
    const az = srcCheck("azure", { sas: "https://acct.blob.core.windows.net/box?sp=rl&sig=x" }).spec;
    assert.deepEqual(srcKept(s3), { kind: "s3", endpoint: "https://s3.example.org", bucket: "pub" });
    assert.equal(srcKept(srcCheck("url", { url: "https://h/a.parquet" }).spec), null);
    const text = JSON.stringify([srcKept(s3), srcKept(az), { kind: "url", url: "https://h/a.parquet" }, { kind: "s3", endpoint: "nope" }, null]);
    assert.deepEqual(srcRestore(text), [s3, az]);
    assert.deepEqual(srcRestore("not json"), []);
    assert.deepEqual(srcRestore(null), []);
  });
});
