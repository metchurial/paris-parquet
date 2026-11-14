// /paris.json (src/page/infrastructure/config): what a valid one looks like, every refusal, the origins it lets a page
// reach, and the page's one read of it, which a page opened from a file never makes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PARIS_CONFIG_META, parisConfigLoad, parisConfigOrigins, parisConfigParse } from "../../../../../src/page/infrastructure/config/index.js";

const FULL = {
  version: 1,
  backend: "https://paris.example.com",
  signIn: "password",
  relays: ["ws://127.0.0.1:8787"],
  objectStores: [
    { name: "lake", kind: "s3", endpoint: "https://s3.eu-west-3.amazonaws.com/", bucket: "paris", region: "eu-west-3" },
    { name: "blob", kind: "azure-blob", endpoint: "http://127.0.0.1:10000/devstoreaccount1", container: "paris" },
  ],
  catalogs: [{ name: "lake", objectStore: "lake", warehouse: "warehouse/" }],
};

/** The message of the error parsing throws. */
const refusal = (value) => {
  try {
    parisConfigParse(value);
  } catch (e) {
    return e.message;
  }
  return "";
};

describe("paris.json", () => {
  it("fills in the defaults: no backend, no sign-in, nothing to reach", () => {
    assert.deepEqual(parisConfigParse({ version: 1 }), { version: 1, backend: null, signIn: "none", relays: [], objectStores: [], catalogs: [], collab: false, prefill: null });
  });

  it("keeps a full document, with URLs in one canonical form", () => {
    const c = parisConfigParse(FULL);
    assert.equal(c.backend, "https://paris.example.com");
    assert.equal(c.objectStores[0].endpoint, "https://s3.eu-west-3.amazonaws.com");
    assert.equal(c.objectStores[1].endpoint, "http://127.0.0.1:10000/devstoreaccount1");
    assert.deepEqual(c.catalogs, [{ name: "lake", objectStore: "lake", warehouse: "warehouse/", database: null, role: null, through: "database" }]);
    const named = parisConfigParse({ ...FULL, catalogs: [{ ...FULL.catalogs[0], database: "paris", role: "paris_catalog" }] });
    assert.deepEqual(named.catalogs, [{ name: "lake", objectStore: "lake", warehouse: "warehouse/", database: "paris", role: "paris_catalog", through: "database" }]);
  });

  it("opens a catalog through the backend, with no database or role, for signed-in pages", () => {
    const c = parisConfigParse({ ...FULL, catalogs: [{ ...FULL.catalogs[0], through: "backend" }] });
    assert.equal(c.catalogs[0].through, "backend");
    /* the server serves the parsed document as /paris.json, and the page parses it again */
    assert.deepEqual(parisConfigParse(JSON.parse(JSON.stringify(c))), c);
    assert.deepEqual(parisConfigParse(JSON.parse(JSON.stringify(parisConfigParse(FULL)))), parisConfigParse(FULL));
    assert.match(refusal({ ...FULL, catalogs: [{ ...FULL.catalogs[0], through: "backend", database: "paris" }] }), /catalogs\[0\]\.database has no use with "through": "backend"/);
    assert.match(refusal({ ...FULL, catalogs: [{ ...FULL.catalogs[0], through: "relay" }] }), /through must be "database" or "backend"/);
    assert.match(refusal({ ...FULL, signIn: "none", prefill: undefined, catalogs: [{ ...FULL.catalogs[0], through: "backend" }] }), /needs signIn "password"/);
  });

  it("turns live co-working on only with a backend that signs people in", () => {
    assert.equal(parisConfigParse({ version: 1, backend: "http://localhost:8788", signIn: "password", collab: true }).collab, true);
    assert.match(refusal({ version: 1, collab: true }), /\bcollab needs signIn "password"/);
    assert.match(refusal({ version: 1, backend: "http://localhost:8788", signIn: "password", collab: "yes" }), /\bcollab must be true or false/);
  });

  it("keeps a prefill for Connect database, each part optional, and refuses one that does not fit", () => {
    const backend = { version: 1, backend: "http://localhost:8788", signIn: "password" };
    const c = parisConfigParse({ ...backend, prefill: { signIn: { user: "paris" }, connect: { database: "paris", user: "paris_catalog" } } });
    assert.deepEqual(c.prefill, { signIn: { user: "paris" }, connect: { database: "paris", user: "paris_catalog", auto: false } });
    assert.deepEqual(parisConfigParse({ version: 1, prefill: { connect: { user: "reader" } } }).prefill, { signIn: null, connect: { database: "", user: "reader", auto: false } });
    assert.match(refusal({ version: 1, prefill: { signIn: { user: "paris" } } }), /prefill\.signIn needs signIn "password"/);
    assert.match(refusal({ ...backend, prefill: { connect: { host: "x" } } }), /prefill\.connect has an unknown key "host"/);
    assert.match(refusal({ ...backend, prefill: "yes" }), /prefill must be an object/);
  });

  it("refuses a password anywhere in the prefill: /paris.json is served to anyone", () => {
    const backend = { version: 1, backend: "http://localhost:8788", signIn: "password" };
    assert.match(refusal({ ...backend, prefill: { signIn: { user: "paris", password: "pw" } } }), /prefill\.signIn\.password is refused/);
    assert.match(refusal({ ...backend, prefill: { connect: { database: "paris", user: "paris", password: "pw" } } }), /prefill\.connect\.password is refused/);
    assert.match(refusal({ ...backend, prefill: { connect: { password: "" } } }), /prefill\.connect\.password is refused/);
    assert.doesNotMatch(refusal({ ...backend, prefill: { connect: { password: "" } } }), /unknown key/);
  });

  it("connects as yourself after a sign-in only when prefill.connect.auto says so, with a sign-in and no user", () => {
    const backend = { version: 1, backend: "http://localhost:8788", signIn: "password" };
    const connect = { database: "paris" };
    assert.deepEqual(parisConfigParse({ ...backend, prefill: { connect: { ...connect, auto: true } } }).prefill.connect, { database: "paris", user: "", auto: true });
    assert.equal(parisConfigParse({ ...backend, prefill: { connect: { ...connect, auto: false } } }).prefill.connect.auto, false);
    assert.equal(parisConfigParse({ ...backend, prefill: { connect } }).prefill.connect.auto, false, "off unless it is said");
    assert.match(refusal({ ...backend, prefill: { connect: { ...connect, auto: "yes" } } }), /prefill\.connect\.auto must be true or false/);
    assert.match(refusal({ ...backend, prefill: { signIn: { user: "paris", auto: true } } }), /prefill\.signIn has an unknown key "auto"/);
    assert.match(refusal({ version: 1, prefill: { connect: { ...connect, auto: true } } }), /prefill\.connect\.auto needs signIn "password"/);
    assert.match(refusal({ ...backend, prefill: { connect: { database: "paris", user: "paris", auto: true } } }), /takes no prefill\.connect\.user/);
  });

  it("refuses what is not an object or not version 1", () => {
    assert.match(refusal([]), /must be a JSON object/);
    assert.match(refusal(null), /must be a JSON object/);
    assert.match(refusal({ version: 2 }), /version must be 1/);
  });

  it("refuses unknown keys, at the top and inside, since a misspelt key would be ignored", () => {
    assert.match(refusal({ version: 1, backnd: "https://x" }), /unknown key "backnd"/);
    assert.match(refusal({ ...FULL, objectStores: [{ ...FULL.objectStores[0], container: "x" }] }), /objectStores\[0\] has an unknown key "container"/);
    assert.match(refusal({ ...FULL, catalogs: [{ ...FULL.catalogs[0], table: "t" }] }), /unknown key "table"/);
  });

  it("wants the backend as an origin over http(s), without credentials, path or query", () => {
    assert.match(refusal({ version: 1, backend: "ftp://x" }), /backend must be a https:\/\/ or http:\/\/ URL/);
    assert.match(refusal({ version: 1, backend: "https://x/api" }), /origin only/);
    assert.match(refusal({ version: 1, backend: "https://u:p@x" }), /user name or password/);
    assert.match(refusal({ version: 1, backend: "https://x?a=1" }), /query or a fragment/);
    assert.match(refusal({ version: 1, backend: 42 }), /backend must be/);
  });

  it("needs a backend to sign in to, and for a catalog, which lives in its PostgreSQL", () => {
    assert.match(refusal({ version: 1, signIn: "password" }), /needs a backend/);
    assert.match(refusal({ version: 1, signIn: "sso" }), /signIn must be/);
    assert.match(refusal({ ...FULL, backend: null, signIn: "none" }), /catalogs\[0\] needs a backend/);
  });

  it("checks relays, object stores and catalogs", () => {
    assert.match(refusal({ version: 1, relays: ["http://127.0.0.1:8787"] }), /relays\[0\] must be a wss:\/\/ or ws:\/\/ URL/);
    assert.match(refusal({ version: 1, relays: "ws://x" }), /relays must be a list/);
    assert.match(refusal({ version: 1, objectStores: [{ name: "a", kind: "gcs", endpoint: "https://x" }] }), /kind must be "s3" or "azure-blob"/);
    assert.match(refusal({ version: 1, objectStores: [{ name: "A b", kind: "s3", endpoint: "https://x" }] }), /lower-case name/);
    assert.match(refusal({ version: 1, objectStores: [{ name: "a", kind: "s3", endpoint: "https://x", bucket: "" }] }), /bucket must be a non-empty string/);
    const twice = [{ name: "a", kind: "s3", endpoint: "https://x" }, { name: "a", kind: "s3", endpoint: "https://y" }];
    assert.match(refusal({ version: 1, objectStores: twice }), /"a" is used twice/);
    assert.match(refusal({ ...FULL, catalogs: [{ name: "lake", objectStore: "nowhere" }] }), /objectStore must name one of objectStores/);
    assert.match(refusal({ ...FULL, catalogs: [{ ...FULL.catalogs[0], database: "" }] }), /catalogs\[0\]\.database must be a non-empty string/);
    assert.match(refusal({ ...FULL, catalogs: [{ ...FULL.catalogs[0], role: 7 }] }), /catalogs\[0\]\.role must be a non-empty string/);
  });

  it("lists every problem at once", () => {
    const m = refusal({ version: 3, signIn: "x", relays: ["http://a"] });
    assert.match(m, /version must be 1; signIn must be/);
    assert.match(m, /relays\[0\]/);
  });

  it("names the origins a page may reach: the backend by HTTP and WebSocket, relays, object stores", () => {
    assert.deepEqual(parisConfigOrigins(parisConfigParse(FULL)), [
      "https://paris.example.com", "wss://paris.example.com", "ws://127.0.0.1:8787", "https://s3.eu-west-3.amazonaws.com", "http://127.0.0.1:10000",
    ]);
    assert.deepEqual(parisConfigOrigins(parisConfigParse({ version: 1, backend: "http://localhost:8788" })), ["http://localhost:8788", "ws://localhost:8788"]);
  });
});

describe("the page's read of /paris.json", () => {
  const answer = (status, body) => async () => ({ ok: status < 300, status, json: async () => (typeof body === "string" ? JSON.parse(body) : body) });
  const never = async () => assert.fail("no request was to be made");

  it("makes no request at all from a file, or any scheme but http(s), even when marked", async () => {
    for (const protocol of ["file:", "blob:", "about:"]) {
      const got = await parisConfigLoad({ location: { protocol, href: protocol + "//x/index.html" }, marked: "paris.json", fetch: never });
      assert.deepEqual(got, { config: null, problem: null });
    }
  });

  it("makes no request from a host that did not mark the page (a static site, GitHub Pages)", async () => {
    const got = await parisConfigLoad({ location: { protocol: "https:", href: "https://cynicdog.github.io/paris-parquet/" }, marked: null, fetch: never });
    assert.deepEqual(got, { config: null, problem: null });
  });

  it("reads the document the mark names, next to the page, once, without the cache's stale copy", async () => {
    assert.equal(PARIS_CONFIG_META, "paris-config");
    const asked = [];
    const got = await parisConfigLoad({
      location: { protocol: "https:", href: "https://h.example/app/index.html?x=1" },
      marked: "paris.json",
      fetch: async (url, init) => {
        asked.push([url, init.cache, init.credentials]);
        return answer(200, FULL)();
      },
    });
    assert.deepEqual(asked, [["https://h.example/app/paris.json", "no-cache", "same-origin"]]);
    assert.equal(got.config.backend, "https://paris.example.com");
    assert.equal(got.problem, null);
  });

  it("goes on as from a file when the named document is missing or wrong, and says why", async () => {
    const at = { protocol: "http:", href: "http://127.0.0.1:8080/" };
    const load = (fetch, marked = "paris.json") => parisConfigLoad({ location: at, marked, fetch });
    for (const [got, why] of [
      [await load(answer(404)), /answered 404/],
      [await load(answer(500)), /answered 500/],
      [await load(answer(200, "[1]")), /must be a JSON object/],
      [await load(answer(200, "{nope")), /JSON/],
      [await load(() => Promise.reject(new TypeError("offline"))), /offline/],
      [await load(never, "https://elsewhere.example/paris.json"), /another origin/],
    ]) {
      assert.equal(got.config, null);
      assert.match(got.problem, why);
    }
  });
});
