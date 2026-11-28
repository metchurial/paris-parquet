// The hooks under React (happy-dom, @testing-library/react), the engine on this thread over a range server: a table's
// lifetime follows its components (StrictMode opens it once), a table and its SQL in one hook, no provider needed, a
// query follows its text (the one before is cancelled,
// and the last answer stays, stale, until the next), refused and failed apart, diagnostics once the typing pauses.
import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { rangeServer } from "../support/range-server.mjs";

/* happy-dom brings a DOM; Node keeps its own fetch, which the engine reads ranges with */
const nodeFetch = globalThis.fetch;
GlobalRegistrator.register();
globalThis.fetch = nodeFetch;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const React = await import("react");
const { act, renderHook, waitFor } = await import("@testing-library/react");
const { createEngine, https } = await import("../../src/client/index.js");
const { ParisProvider, useDiagnostics, useParquet, useQuery, useTables } = await import("../../src/react/index.js");

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let server;
before(async () => {
  server = await rangeServer({ dir: path.join(root, "data") });
});
after(async () => {
  await server.close();
  await GlobalRegistrator.unregister();
});

/* the first query of a file loads the SQL front end, which can take more than waitFor's default second on CI */
const SLOW = { timeout: 15_000 };

/** A tree with one engine, StrictMode or not. */
function tree(engine, strict) {
  return ({ children }) => {
    const inner = React.createElement(ParisProvider, { engine }, children);
    return strict ? React.createElement(React.StrictMode, null, inner) : inner;
  };
}

describe("useParquet", () => {
  it("goes idle, loading, ready, and opens a table once under StrictMode", async () => {
    const store = https({ base: server.url });
    /* how many requests one open of customers.parquet takes, in an engine of its own */
    const plain = createEngine({ worker: false });
    const once = renderHook(() => useParquet(store, "customers.parquet"), { wrapper: tree(plain, false) });
    await waitFor(() => assert.equal(once.result.current.status, "ready"));
    const one = server.requests.get("/customers.parquet");
    once.unmount();

    const engine = createEngine({ worker: false });
    const seen = [];
    const { result, unmount } = renderHook(() => {
      const s = useParquet(store, "customers.parquet");
      seen.push(s.status);
      return s;
    }, { wrapper: tree(engine, true) });
    await waitFor(() => assert.equal(result.current.status, "ready"));
    assert.equal(server.requests.get("/customers.parquet"), 2 * one, "the StrictMode tree opened it once more, not twice");
    assert.deepEqual([...new Set(seen)], ["idle", "loading", "ready"], "idle until mounted, then loading, then ready");
    assert.equal(result.current.table.rows > 0, true);
    unmount();
    await act(async () => {});
    assert.equal(engine.table(store, "customers.parquet").getSnapshot().status, "idle", "closed once nothing holds it");
  });

  it("given SQL, opens the table and answers the query over it, in one state", async () => {
    const store = https({ base: server.url });
    const seen = [];
    const { result, rerender } = renderHook(({ sql }) => {
      const s = useParquet(store, "orders.parquet", sql);
      seen.push(s.status);
      return s;
    }, { wrapper: tree(createEngine({ worker: false }), true), initialProps: { sql: "SELECT count(*) AS n FROM orders" } });
    await waitFor(() => assert.equal(result.current.status, "success"), SLOW);
    assert.equal(result.current.data.rows[0].n, 600);
    assert.equal(result.current.table.name, "orders");
    assert.deepEqual([...new Set(seen)], ["idle", "loading", "success"], "loading while the table opens and while the query runs");
    rerender({ sql: "SELECT count(*) AS n FROM orders WHERE status = 'pending'" });
    await waitFor(() => assert.equal(result.current.data.rows[0].n, 107), SLOW);
    rerender({ sql: "SELECT * FROM no_such_table" });
    await waitFor(() => assert.equal(result.current.status, "refused"), SLOW);
    assert.equal(result.current.error, null, "refused, not failed");
  });

  it("needs no ParisProvider: without one, the hooks share one engine", async () => {
    const store = https({ base: server.url });
    const { result } = renderHook(() => ({
      t: useParquet(store, "customers.parquet"),
      q: useParquet(store, "products.parquet", "SELECT count(*) AS n FROM products"),
    }));
    await waitFor(() => assert.equal(result.current.q.status, "success"), SLOW);
    assert.equal(result.current.q.data.rows[0].n, 12);
    const both = renderHook(() => useQuery("SELECT (SELECT count(*) FROM customers) + (SELECT count(*) FROM products) AS n"));
    await waitFor(() => assert.equal(both.result.current.status, "success"), SLOW);
    assert.equal(both.result.current.data.rows[0].n, 52, "a hook elsewhere in the page sees both tables");
  });

  it("is idle while there is no store yet", () => {
    const { result } = renderHook(() => useParquet(null, "x.parquet"), { wrapper: tree(createEngine({ worker: false }), false) });
    assert.equal(result.current.status, "idle");
  });
});

describe("useQuery", () => {
  let engine;
  before(() => {
    engine = createEngine({ worker: false });
  });

  it("waits for its table, answers, and cancels the query its text replaced", async () => {
    const orders = https({ base: server.url });
    const signals = [];
    const watched = { ...engine, query: (sql, o) => (signals.push(o.signal), engine.query(sql, o)) };
    const { result, rerender } = renderHook(({ sql }) => {
      const t = useParquet(orders, "orders.parquet");
      return { t, q: useQuery(sql, { enabled: t.status === "ready" }) };
    }, { wrapper: tree(watched, true), initialProps: { sql: "SELECT count(*) AS n FROM orders" } });
    assert.equal(result.current.q.status, "idle");
    await waitFor(() => assert.equal(result.current.q.status, "success"));
    assert.equal(result.current.q.data.rows[0].n, 600);
    const refetch = result.current.q.refetch;

    rerender({ sql: "SELECT count(*) AS n FROM orders WHERE status = 'paid'" });
    assert.equal(result.current.q.status, "loading");
    assert.equal(result.current.q.isStale, true, "the last answer stays while the next comes");
    assert.equal(result.current.q.data.rows[0].n, 600);
    rerender({ sql: "SELECT count(*) AS n FROM orders WHERE status = 'pending'" });
    await waitFor(() => assert.equal(result.current.q.status, "success"));
    assert.equal(result.current.q.data.rows[0].n, 107);
    assert.ok(signals.slice(0, -1).every((s) => s.aborted), "every query before the last was cancelled");
    assert.equal(result.current.q.refetch, refetch, "refetch is the same function across renders");
  });

  it("tells a refused query from a failed one", async () => {
    const { result, rerender } = renderHook(({ sql }) => useQuery(sql), { wrapper: tree(engine, false), initialProps: { sql: "SELECT * FROM no_such_table" } });
    await waitFor(() => assert.equal(result.current.status, "refused"));
    assert.match(result.current.refused.why, /no_such_table/);
    assert.equal(result.current.error, null);
    rerender({ sql: "SELECT 1/0" });
    await waitFor(() => assert.notEqual(result.current.status, "loading"));
    assert.ok(["error", "refused"].includes(result.current.status), result.current.status);
  });
});

describe("useDiagnostics and useTables", () => {
  it("says what is wrong once the typing pauses, against the open tables, which useTables lists", async () => {
    const engine = createEngine({ worker: false });
    const orders = https({ base: server.url });
    const { result } = renderHook(() => ({ t: useParquet(orders, "orders.parquet"), d: useDiagnostics("SELECT amout FROM orders", { debounceMs: 10 }), all: useTables() }), { wrapper: tree(engine, false) });
    await waitFor(() => assert.equal(result.current.t.status, "ready"));
    await waitFor(() => assert.ok(result.current.d.diagnostics.length > 0));
    assert.match(result.current.d.diagnostics[0].message, /amount/);
    assert.deepEqual(result.current.all.map((t) => [t.name, t.status]), [["orders", "ready"]]);
  });
});
