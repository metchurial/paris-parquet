// The engine as a page (or a Node program) holds it: tables opened from stores and shared by everything that asks for
// the same one, queries and their cancelling, diagnostics, listings. Each table is a small store of its own state
// (subscribe, getSnapshot) for React's useSyncExternalStore, or anything else that watches.

import { resultData } from "./result.js";
import { storeOut, workerTransport } from "./worker/transport.js";

const IDLE = Object.freeze({ status: "idle", table: null, error: null });

/* the engine on this thread, imported on its first call: a page that runs it in a Worker never loads it */
function lazyLocal(o) {
  let local = null;
  const ready = () => (local ??= import("./worker/local.js").then((m) => m.localTransport({ budget: o.budget, lib: o.lib })));
  const registered = new Map();
  return {
    call: async (method, args) => (await ready()).call(method, args),
    register: (store) => {
      registered.set(store.id, store);
      ready().then((t) => t.register(store));
      return storeOut(store);
    },
    terminate: () => {},
  };
}

/**
 * @param {{ worker?: boolean | Worker, budget?: number, lib?: any }} [o] `worker`: true (the default where there are
 *   Workers) runs the engine in one, false on this thread, or a Worker the app made from engine.worker.js; `budget`,
 *   the memory a query may hold (512 MB); `lib`, metchurial's front end already loaded (this thread only)
 */
export function createEngine(o = {}) {
  const useWorker = o.worker ?? typeof Worker !== "undefined";
  const transport = useWorker ? workerTransport({ budget: o.budget, worker: typeof useWorker === "object" ? useWorker : undefined }) : lazyLocal(o);
  const entries = new Map(); // key -> table entry
  const named = new Map(); // table name -> key of the entry holding it
  const tableWatchers = new Set();
  let tablesSnapshot = Object.freeze([]);
  let queries = 0;

  const tablesChanged = () => {
    tablesSnapshot = Object.freeze([...entries.values()].filter((e) => e.snapshot.status !== "idle").map((e) => Object.freeze({ name: e.as, status: e.snapshot.status, ...(e.snapshot.table ?? {}), error: e.snapshot.error })));
    for (const fn of tableWatchers) fn();
  };

  /** The entry for a table: made the first time it is asked for, opened while anything holds it. */
  function tableEntry(store, path, as) {
    const name = as ?? (path.replace(/\/+$/, "").split("/").pop() || store.name).replace(/\.(parquet|pq|csv|tsv|psv)(\.gz)?$/i, "").replace(/[^A-Za-z0-9_]/g, "_");
    const key = `${store.id}\u0000${path}\u0000${name}`;
    let e = entries.get(key);
    if (e) return e;
    const watchers = new Set();
    e = {
      key, as: name, store, path, refs: 0, snapshot: IDLE, opening: null,
      subscribe: (fn) => (watchers.add(fn), () => watchers.delete(fn)),
      getSnapshot: () => e.snapshot,
      set(next) {
        e.snapshot = Object.freeze(next);
        for (const fn of watchers) fn();
        tablesChanged();
      },
      acquire() {
        e.refs++;
        if (e.snapshot.status === "idle" || e.snapshot.status === "error") open(e);
        return () => release(e);
      },
    };
    entries.set(key, e);
    return e;
  }

  function open(e) {
    const holder = named.get(e.as);
    if (holder && holder !== e.key) {
      const h = entries.get(holder);
      /* a name held by a table nothing holds any more (released in this same render, its close a microtask away)
         passes to the new one: an app that makes its store again (a new files() for more files) keeps its names */
      if (h && h.refs === 0) close(h);
      else {
        e.set({ status: "error", table: null, error: new Error(`a table named ${e.as} is already open from another store or path; give this one another name (as)`) });
        return;
      }
    }
    named.set(e.as, e.key);
    e.set({ status: "loading", table: null, error: null });
    const desc = transport.register(e.store);
    const opening = transport.call("open", { as: e.as, store: desc, path: e.path, owner: e.key }).then(
      (table) => {
        if (e.opening !== opening) return;
        e.opening = null;
        e.set({ status: "ready", table, error: null });
        if (e.refs === 0) close(e);
      },
      (error) => {
        if (e.opening !== opening) return;
        e.opening = null;
        if (named.get(e.as) === e.key) named.delete(e.as);
        e.set({ status: "error", table: null, error });
      },
    );
    e.opening = opening;
  }

  /* a release waits a microtask before it closes: React's StrictMode mounts, unmounts and mounts again at once, and the
     second mount takes the table back before it is let go */
  function release(e) {
    e.refs = Math.max(0, e.refs - 1);
    if (e.refs > 0) return;
    queueMicrotask(() => {
      if (e.refs === 0 && e.snapshot.status === "ready") close(e);
    });
  }

  function close(e) {
    if (named.get(e.as) === e.key) named.delete(e.as);
    /* a table still opening is dropped as it arrives; the engine closes a name only for the entry that opened it */
    e.opening = null;
    transport.call("close", { as: e.as, owner: e.key }).catch(() => {});
    e.set(IDLE);
  }

  return {
    /**
     * A table from a store: one object, or every readable object under a prefix (a path ending in /). Hold it with
     * `acquire()` (which returns its release) to open it; it closes when nothing holds it.
     * @param {any} store
     * @param {string} path
     * @param {{ as?: string }} [opts] `as`, the name SQL reads it by (else the file's or the folder's name)
     */
    table: (store, path, opts = {}) => tableEntry(store, path, opts.as),

    /** The tables open or opening now, as one frozen list that changes when any of them does. */
    tables: () => tablesSnapshot,
    subscribeTables: (fn) => (tableWatchers.add(fn), () => tableWatchers.delete(fn)),

    /**
     * Runs `sql` (PostgreSQL) over the open tables.
     * @param {string} sql
     * @param {{ signal?: AbortSignal, limit?: number, budget?: number, dialect?: string }} [opts]
     * @returns {Promise<{ data: ReturnType<typeof resultData>, report: any }>}
     */
    async query(sql, opts = {}) {
      const queryId = `q${++queries}`;
      const stop = () => transport.call("abort", { queryId }).catch(() => {});
      if (opts.signal?.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      opts.signal?.addEventListener("abort", stop, { once: true });
      try {
        const out = await transport.call("query", { queryId, sql, limit: opts.limit, budget: opts.budget, dialect: opts.dialect });
        return { data: resultData(out), report: out.report };
      } finally {
        opts.signal?.removeEventListener("abort", stop);
      }
    },

    /** What the front end says of `sql` as it stands: its diagnostics, with the open tables as the schema. */
    diagnostics: (sql, opts = {}) => transport.call("diagnostics", { sql, dialect: opts.dialect }),

    /**
     * One level of a store's listing (or every key under the prefix, `deep`).
     * @param {any} store
     * @param {string} [prefix]
     * @param {{ cursor?: string | null, limit?: number, deep?: boolean }} [opts]
     */
    list: (store, prefix = "", opts = {}) => transport.call("list", { store: transport.register(store), prefix, cursor: opts.cursor ?? null, limit: opts.limit, deep: !!opts.deep }),

    /** Ends the engine's worker; the engine answers nothing after. */
    terminate: () => transport.terminate(),
  };
}
