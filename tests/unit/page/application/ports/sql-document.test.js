// The SQL editor's document port: the page's own document, the listeners a document tells, and the page's
// object stores by kind, which the Community page and object storage register into.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BLOB_STORE_KINDS, BlobStoreKind, blobStores, DocumentOrigin, documentListeners, localSqlDocument, SQL_DOCUMENT_MEMBERS } from "../../../../../src/page/application/ports/index.js";

describe("the page's own SQL document", () => {
  it("has every member of the port", () => {
    const doc = localSqlDocument("select 1");
    for (const name of SQL_DOCUMENT_MEMBERS) assert.equal(typeof doc[name], "function", name);
  });

  it("takes every edit, and tells its listeners of each as the editor's", () => {
    const doc = localSqlDocument("select 1");
    const heard = [];
    const stop = doc.listen((change) => heard.push(change));
    assert.equal(doc.apply([{ at: 8, insert: ", 2" }]), true);
    assert.equal(doc.text(), "select 1, 2");
    assert.deepEqual(heard, [{ edits: [{ at: 8, insert: ", 2" }], origin: DocumentOrigin.LOCAL }]);
    stop();
    doc.apply([{ at: 0, remove: 7 }]);
    assert.equal(doc.text(), "1, 2");
    assert.equal(heard.length, 1, "a listener stopped hears nothing more");
  });

  it("maps a position across edits", () => {
    assert.equal(localSqlDocument().mapPosition(5, [{ at: 0, insert: "-- " }]), 8);
  });
});

describe("a document's listeners", () => {
  it("each hear a change though one before it throws, and the first error is thrown after", () => {
    const { listen, tell } = documentListeners();
    const heard = [];
    listen(() => { throw new Error("first"); });
    listen((c) => heard.push(c.origin));
    assert.throws(() => tell({ edits: null, origin: DocumentOrigin.REMOTE }), /first/);
    assert.deepEqual(heard, ["remote"]);
  });
});

describe("the page's object stores", () => {
  it("are S3 and Azure Blob, by the kind a catalog names", () => {
    assert.deepEqual(BLOB_STORE_KINDS, ["s3", "azure"]);
    assert.equal(Object.isFrozen(BlobStoreKind), true);
  });

  it("make only the kinds registered: Azure Blob only once object storage registers it", () => {
    const stores = blobStores();
    const s3 = () => ({ kind: "s3" }), azure = () => ({ kind: "azure" });
    stores.register(BlobStoreKind.S3, s3);
    assert.equal(stores.of(BlobStoreKind.S3), s3);
    assert.equal(stores.of(BlobStoreKind.AZURE), null);
    stores.register(BlobStoreKind.AZURE, azure);
    assert.equal(stores.of(BlobStoreKind.AZURE), azure);
  });

  it("refuse a kind they do not know, a maker that is not a function, and a second maker for a kind", () => {
    const stores = blobStores();
    const s3 = () => ({});
    assert.throws(() => stores.register("gcs", s3), /not an object store's kind: gcs/);
    assert.throws(() => stores.of("gcs"), /not an object store's kind: gcs/);
    assert.throws(() => stores.register(BlobStoreKind.S3, null), /not a function/);
    stores.register(BlobStoreKind.S3, s3);
    stores.register(BlobStoreKind.S3, s3);
    assert.throws(() => stores.register(BlobStoreKind.S3, () => ({})), /registered twice/);
  });
});
