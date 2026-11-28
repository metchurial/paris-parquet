// The client end to end, the engine on this thread (as in Node or a test): tables opened by their footers from a
// server that answers range requests, shared by everything that holds them, folders read as one partitioned table,
// a broker that signs every request, queries refused, failed, cancelled and cut to a row limit.
import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { broker, createEngine, files, https, QueryRefused, s3 } from "../../src/client/index.js";
import { rangeServer } from "../support/range-server.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ready = async (entry) => {
  while (entry.getSnapshot().status === "loading") await new Promise((r) => setTimeout(r, 5));
  return entry.getSnapshot();
};
const EVENTS = ["events/year=2024/month=01/part-0.parquet", "events/year=2024/month=02/part-0.parquet", "events/year=2024/month=03/part-0.parquet", "events/year=2024/month=04/part-0.parquet"];

let server, engine, store;
before(async () => {
  server = await rangeServer({
    dir: path.join(root, "data"),
    /* products.parquet is the broker's: a read of it needs the token the broker put in its URL */
    allow: (_req, url) => url.pathname !== "/products.parquet" || url.searchParams.get("t") === "ok",
    routes: {
      "/sign": (_req, res, body) => {
        const r = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: `${server.url}/${r.key}?t=ok`, expiresAt: Date.now() + 60_000 }));
      },
    },
  });
  engine = createEngine({ worker: false });
  store = https({ base: server.url, keys: ["orders.parquet", "customers.parquet", ...EVENTS] });
});
after(() => server.close());

describe("a table", () => {
  it("opens by its footer: a request or two, whatever its size", async () => {
    const t = engine.table(store, "orders.parquet");
    assert.equal(t.getSnapshot().status, "idle");
    const release = t.acquire();
    const s = await ready(t);
    assert.equal(s.status, "ready");
    assert.deepEqual([s.table.name, s.table.rows, s.table.rowGroups, s.table.files], ["orders", 600, 6, 1]);
    assert.ok(server.requests.get("/orders.parquet") <= 2, `${server.requests.get("/orders.parquet")} requests`);
    release();
  });

  it("is one table for everything that holds it, closed once nothing does", async () => {
    const a = engine.table(store, "customers.parquet");
    const b = engine.table(store, "customers.parquet");
    assert.equal(a, b);
    const ra = a.acquire(), rb = b.acquire();
    await ready(a);
    const asked = server.requests.get("/customers.parquet");
    ra();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(a.getSnapshot().status, "ready", "still held");
    assert.equal(server.requests.get("/customers.parquet"), asked, "opened once");
    rb();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(a.getSnapshot().status, "idle");
    assert.ok(!engine.tables().some((t) => t.name === "customers"));
  });

  it("reads a folder as one partitioned table", async () => {
    const t = engine.table(store, "events/", { as: "events" });
    const release = t.acquire();
    const s = await ready(t);
    assert.equal(s.table.files, 4);
    assert.ok(s.table.columns.some((c) => c.name === "year") && s.table.columns.some((c) => c.name === "month"), JSON.stringify(s.table.columns));
    const { data } = await engine.query("SELECT month, count(*) AS n FROM events GROUP BY month ORDER BY month");
    assert.equal(data.numRows, 4);
    assert.deepEqual(data.column("month").map(String), ["1", "2", "3", "4"]);
    release();
  });

  it("keeps its name when the app makes its store again, and closes only for the store that opened it", async () => {
    const first = https({ base: server.url });
    const a = engine.table(first, "events/year=2024/month=01/part-0.parquet", { as: "goods" });
    const ra = a.acquire();
    await ready(a);
    /* the same render releases the table of the old store and takes the one of the new store under the same name */
    const again = https({ base: server.url });
    const b = engine.table(again, "events/year=2024/month=01/part-0.parquet", { as: "goods" });
    ra();
    const rb = b.acquire();
    const s = await ready(b);
    assert.equal(s.status, "ready", String(s.error));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(a.getSnapshot().status, "idle");
    const { data } = await engine.query("SELECT count(*) AS n FROM goods");
    assert.ok(data.rows[0].n > 0, "the new table answers: the old one's close did not close it");
    rb();
    await new Promise((r) => setTimeout(r, 0));
  });

  it("is an error, not a crash, when the object is not there", async () => {
    const t = engine.table(store, "nothing.parquet");
    const release = t.acquire();
    const s = await ready(t);
    assert.equal(s.status, "error");
    assert.ok(s.error instanceof Error);
    release();
  });

  it("is signed request by request by the app's broker", async () => {
    const denied = engine.table(store, "products.parquet", { as: "unsigned" });
    const r0 = denied.acquire();
    assert.equal((await ready(denied)).status, "error", "the server refuses a read without the broker's token");
    r0();
    const brokered = s3({ bucket: "lake", endpoint: server.url, auth: broker(`${server.url}/sign`) });
    const t = engine.table(brokered, "products.parquet");
    const release = t.acquire();
    const s = await ready(t);
    assert.equal(s.status, "ready", String(s.error));
    assert.ok(server.requests.get("/products.parquet") >= 1);
    release();
  });
});

describe("a query", () => {
  let release;
  before(async () => {
    const t = engine.table(store, "orders.parquet");
    release = t.acquire();
    await ready(t);
  });
  after(() => release());

  it("answers with typed columns, rows made when asked for, and what it read", async () => {
    const { data, report } = await engine.query("SELECT status, count(*) AS n, sum(amount) AS amount FROM orders GROUP BY status ORDER BY n DESC");
    assert.deepEqual(data.columns.map((c) => c.type), ["text", "bigint", "numeric"]);
    assert.deepEqual(data.rows[0], { status: "paid", n: 334, amount: "112261.10" });
    assert.equal(report.dialect, "postgres");
    assert.match(report.profile, /PostgreSQL/);
    assert.ok(report.steps.some((s) => s.op === "scan"));
  });

  it("keeps the row limit it is given, and says it cut", async () => {
    const { data } = await engine.query("SELECT order_id FROM orders", { limit: 10 });
    assert.deepEqual([data.numRows, data.truncated, data.rows.length], [10, true, 10]);
  });

  it("is refused by name when the engine would not answer it as PostgreSQL does", async () => {
    await assert.rejects(engine.query("SELECT * FROM not_open"), (e) => e instanceof QueryRefused && /not_open/.test(e.why));
  });

  it("is cancelled in the engine when its signal aborts", async () => {
    const c = new AbortController();
    const p = engine.query("SELECT count(*) FROM orders a CROSS JOIN orders b", { signal: c.signal });
    c.abort();
    await assert.rejects(p, (e) => e.name === "AbortError");
  });

  it("has diagnostics read against the open tables", async () => {
    const d = await engine.diagnostics("SELECT statu FROM orders");
    assert.equal(d[0].code, "unknown-column");
    assert.match(d[0].message, /did you mean 'status'/);
  });
});

describe("a listing", () => {
  it("of the keys a store was given, a level at a time", async () => {
    const top = await engine.list(store, "events/");
    assert.deepEqual(top.prefixes, ["events/year=2024/"]);
    assert.equal((await engine.list(store, "events/", { deep: true })).entries.length, 4);
  });
  it("of files picked in the browser", async () => {
    const picked = files({ "a/x.parquet": new Blob(["x"]), "a/b/y.parquet": new Blob(["yy"]) });
    assert.deepEqual(await engine.list(picked, "a/"), { entries: [{ key: "a/x.parquet", size: 1 }], prefixes: ["a/b/"], cursor: null });
  });
});
