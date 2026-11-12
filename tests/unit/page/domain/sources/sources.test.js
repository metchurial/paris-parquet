// The Sources page apart from the DOM (src/page/domain/sources/sources.js): its addresses, every source as one list
// from what the page holds (and what the backend says of its stores), what each holds and who may use it, what a Test
// found, what to check when it failed, and which permissions give a store the backend signs for.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SOURCE_DB_FIELDS, SOURCE_KINDS, sourceAdvice, sourceCounts, sourceHeldText, sourceHoldsText, sourcePath, sourceRoute, sourceRows, sourceStatus, sourceWhoMay } from "../../../../../src/page/domain/sources/index.js";

const SERVED = [{ name: "lake", kind: "s3", endpoint: "http://localhost:8788/store", bucket: "lake" }, { name: "blob", kind: "azure", endpoint: "https://acct.blob.core.windows.net", container: "c" }];
const BROKER = [{ name: "lake", kind: "directory", directory: true, endpoint: "http://localhost:8788/store", bucket: "lake", container: null, region: null, account: null, namespaces: [{ name: "demo", prefix: "warehouse/demo/" }, { name: "sales", prefix: "warehouse/sales/" }], expiresIn: 300 }];

describe("Sources, the page's addresses", () => {
  it("reads the list, the steps with or without a kind, and a source by its kind and encoded name", () => {
    assert.deepEqual(sourceRoute(""), { view: "list" });
    assert.deepEqual(sourceRoute("add"), { view: "add", kind: null });
    assert.deepEqual(sourceRoute("add/database"), { view: "add", kind: "database" });
    assert.deepEqual(sourceRoute("add/ftp"), { view: "add", kind: null }, "an unknown kind picks none");
    assert.deepEqual(sourceRoute("storage/my%20bucket"), { view: "item", kind: "storage", name: "my bucket" });
    assert.deepEqual(sourceRoute("database/sales%20on%20db1"), { view: "item", kind: "database", name: "sales on db1" });
    assert.deepEqual(sourceRoute("printer/x"), { view: "list" });
    assert.deepEqual(sourceRoute("storage/%E0%A4%A"), { view: "list" }, "a name that does not decode");
  });

  it("writes them back, a name encoded", () => {
    assert.equal(sourcePath("list"), "");
    assert.equal(sourcePath("add"), "add");
    assert.equal(sourcePath("add", "s3"), "add/s3");
    assert.equal(sourcePath("item", "storage", "my bucket"), "storage/my%20bucket");
    for (const [kind, name] of [["storage", "a/b (2)"], ["database", "sales on db1"], ["files", "this-page"]]) assert.deepEqual(sourceRoute(sourcePath("item", kind, name)), { view: "item", kind, name });
  });

  it("offers each kind with a line on what it is, and each database field with what it is", () => {
    assert.deepEqual(SOURCE_KINDS.map((k) => k.value), ["s3", "azure", "database", "url", "files"]);
    for (const k of SOURCE_KINDS) assert.ok(k.does.endsWith("."), k.value);
    assert.deepEqual(Object.keys(SOURCE_DB_FIELDS), ["relay", "token", "label", "database", "user", "password"]);
    for (const f of Object.values(SOURCE_DB_FIELDS)) assert.ok(f.what.endsWith("."));
  });
});

describe("Sources, the list", () => {
  it("lists the stores the backend signs for (what it says of them, else the lake catalogs' namespaces), the stores added, the databases and the files", () => {
    const rows = sourceRows({
      served: SERVED, broker: BROKER, catalogs: [{ name: "blobcat", objectStore: "blob", namespaces: [{ name: "hr", tables: 2 }] }],
      added: [{ id: "1", key: "mine-1", kind: "s3", name: "lake", where: "s3.example.org · lake", remembered: false }, { id: "2", key: "mine-2", kind: "azure", name: "acct/box", where: "acct.blob.core.windows.net", remembered: true }],
      databases: [{ id: "pg1", name: "sales", user: "analyst", label: "", relay: "", viaBackend: true, schemas: [{ name: "public", tables: 3 }, { name: "demo", tables: 2 }] }, { id: "pg2", name: "sales", user: "bob", schemas: [] }],
      files: ["orders.parquet", "events/2024/a.parquet"],
    });
    assert.deepEqual(rows.map((r) => [r.kind, r.name, r.type, r.held, r.key]), [
      ["storage", "lake", "Directory store", "backend", "store-lake"],
      ["storage", "blob", "Azure Blob", "backend", "store-blob"],
      ["storage", "lake (2)", "S3", "page", "mine-1"],
      ["storage", "acct/box", "Azure Blob", "browser", "mine-2"],
      ["database", "sales", "PostgreSQL", "page", "db-pg1"],
      ["database", "sales (2)", "PostgreSQL", "page", "db-pg2"],
      ["files", "this-page", "Files", "page", "files"],
    ], "names are unique in a section: they are the addresses");
    const [lake, blob, mine, , db] = rows;
    assert.deepEqual(lake.holds, ["demo", "sales"]);
    assert.equal(lake.where, "localhost:8788/store · lake");
    assert.deepEqual(blob.holds, ["hr"], "the backend said nothing of blob: the catalogs kept in it say its namespaces");
    assert.equal(sourceHoldsText(lake), "namespaces demo, sales");
    assert.equal(sourceHoldsText(mine), "its objects, listed on the Datasets page");
    assert.equal(sourceHoldsText(db), "2 schemas, 5 tables");
    assert.equal(sourceHoldsText(rows[6]), "2 files");
    assert.match(lake.who, /lake permission on lake, and admins/);
    assert.match(mine.who, /^Only you, in this page/);
    assert.match(db.who, /as analyst/);
    assert.match(sourceHeldText(lake), /read-only here/);
    assert.match(sourceHeldText(rows[3]), /remembered in this browser/);
    assert.deepEqual(sourceCounts(rows), { stores: 4, backend: 2, databases: 2, files: 2 });
  });

  it("says a store's namespaces are not known when neither the backend nor a catalog says them", () => {
    const [row] = sourceRows({ served: [SERVED[1]] });
    assert.equal(sourceHoldsText(row), "namespaces not known to this page");
    assert.deepEqual(sourceRows({}), [], "nothing held: no row, not even the files'");
  });
});

describe("Sources, a Test", () => {
  it("says nothing was tested until someone presses Test, then what it found and when", () => {
    assert.deepEqual(sourceStatus(undefined, 0), { icon: "none", word: "Not tested", line: "Not tested yet: Test asks it once, and nothing polls." });
    assert.equal(sourceStatus({ state: "testing", at: 0, text: "" }, 0).word, "Testing…");
    assert.deepEqual(sourceStatus({ state: "ok", at: 1000, text: "lake answered." }, 3000), { icon: "healthy", word: "Reachable", line: "lake answered. (just now)" });
    assert.deepEqual(sourceStatus({ state: "failed", at: 0, text: "No answer.", check: "Check the address." }, 125000), { icon: "down", word: "Unreachable", line: "No answer. Check the address. (2 min ago)" });
  });

  it("says what to check for what failed: no answer, a refusal, a missing bucket, the broker", () => {
    assert.match(sourceAdvice("s3", "could not list pub: no answer (is the URL right?)", "http://localhost:8080"), /CORS rules allow this page's origin \(http:\/\/localhost:8080\)/);
    assert.doesNotMatch(sourceAdvice("url", "could not read a.csv: no answer", "null"), /\(null\)/, "a page from a file has no origin to name");
    assert.match(sourceAdvice("azure", "list: 403 AuthenticationFailed"), /not expired \(se=\), allowed to read and list \(sp=rl\)/);
    assert.match(sourceAdvice("s3", "list: 403 AccessDenied"), /lets anyone list and read it/);
    assert.match(sourceAdvice("s3", "list: 404 NoSuchBucket"), /bucket's name/);
    assert.match(sourceAdvice("azure", "list: 404 ContainerNotFound"), /container's name/);
    assert.match(sourceAdvice("served", "the broker would not sign list: list in demo needs Read on lake.demo"), /lake permission with Read/);
    assert.match(sourceAdvice("served", "namespace demo of lake: no answer"), /backend is up/);
    assert.equal(sourceAdvice("s3", "something else"), "");
  });
});

describe("Sources, who may use a store the backend signs for", () => {
  it("takes the lake's permissions whose first level is the store, by name", () => {
    const perms = [
      { name: "orders read", kind: "lake-table", pattern: "lake.demo.orders", actions: 4, roles: ["analyst"] },
      { name: "all lakes", kind: "lake-catalog", pattern: "*", actions: 4, roles: [] },
      { name: "Demo writers", kind: "lake-namespace", pattern: "lake.demo", actions: 12, roles: ["writer"] },
      { name: "other store", kind: "lake-namespace", pattern: "lakehouse.demo", actions: 4, roles: [] },
      { name: "a database", kind: "database", pattern: "lake", actions: 4, roles: [] },
    ];
    assert.deepEqual(sourceWhoMay("lake", perms).map((p) => p.name), ["all lakes", "Demo writers", "orders read"]);
    assert.deepEqual(sourceWhoMay("blob", perms).map((p) => p.name), ["all lakes"]);
    assert.deepEqual(sourceWhoMay("lake", null), []);
  });
});
