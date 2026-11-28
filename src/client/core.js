// The engine's side of the client, where the engine runs (a worker in the browser, the same thread in Node or a
// test): tables opened from a store by their footers, queries in PostgreSQL's SQL over them, diagnostics while the text
// is typed, and a store's listing. It holds no credential: each request to a store is signed by `sign`, which asks the
// page's thread, where the app's credentials are.

import { newSession, runScript } from "../application/engine/scripts/index.js";
import { fileSource, isReadablePath, newTable, openBlobSource, readDataset } from "../infrastructure/sources/index.js";
import { dialectOf } from "./dialects/index.js";
import { QueryRefused, StoreError } from "./errors.js";
import { listGiven, listPage } from "./stores/listing.js";
import { columnsOut } from "./values.js";

/** The memory a query may hold unless the engine was made with another budget. */
export const DEFAULT_BUDGET = 512 * 1024 * 1024;

/* every call to the front end names the dialect the text is in: the model it builds is dialect-neutral, and what the
   engine does not answer in that dialect it refuses by name */
function inDialect(lib, dialect) {
  const out = { ...lib };
  for (const k of ["parse", "parseText", "splitStatements", "buildModel", "buildModels", "analyze"]) if (typeof lib[k] === "function") out[k] = (text, o) => lib[k](text, { ...o, dialect });
  return out;
}

/**
 * @param {{
 *   lib: any | (() => Promise<any>),
 *   sign: (storeId: string, request: object) => Promise<{ url: string, method?: string, headers?: Record<string, string>, expiresAt?: number }>,
 *   budget?: number,
 *   fetch?: typeof fetch,
 * }} o `lib` is metchurial's front end (or a function that loads it once)
 */
export function createCore(o) {
  const tables = new Map(); // name -> { dataset, sources: [{ key, src }], info }
  const running = new Map(); // queryId -> AbortController
  const doFetch = o.fetch ?? ((...a) => fetch(...a));
  let lib = typeof o.lib === "function" ? null : o.lib;
  const libOf = async () => (lib ??= await o.lib());

  /** One level of a store's listing, or every key under a prefix (`deep`). */
  async function list({ store, prefix = "", cursor = null, limit, deep = false }) {
    if (store.kind === "files") return listGiven([...store.blobs].map(([key, b]) => ({ key, size: b.size })), prefix, deep);
    if (store.kind === "https") return listGiven(store.keys.map((key) => ({ key })), prefix, deep);
    const s = await o.sign(store.id, { op: "list", prefix, ...(deep ? {} : { delimiter: "/" }), cursor, ...(limit ? { limit } : {}) });
    const r = await doFetch(s.url, { method: s.method ?? "GET", headers: s.headers ?? {} });
    if (!r.ok) throw new StoreError(r.status === 403 || r.status === 401 ? "denied" : "failed", `listing ${store.name}/${prefix} answered ${r.status}`);
    const page = listPage(store.kind, await r.text());
    /* a SAS lists the whole container: only what the asked prefix covers is kept */
    return { entries: page.entries.filter((e) => e.key.startsWith(prefix)), prefixes: page.prefixes.filter((p) => p.startsWith(prefix)), cursor: page.cursor };
  }

  /** Every readable key under a prefix, page by page. */
  async function keysUnder(store, prefix) {
    const out = [];
    let cursor = null;
    do {
      const page = await list({ store, prefix, cursor, deep: true, limit: 1000 });
      for (const e of page.entries) if (isReadablePath(e.key)) out.push(e);
      cursor = page.cursor;
    } while (cursor);
    return out;
  }

  /**
   * Opens a table: one object, or every readable object under a prefix (a path ending in /), by its footers alone.
   * @param {{ as: string, store: any, path: string }} a
   */
  async function open({ as, store, path, owner = null }) {
    const folder = path === "" || path.endsWith("/");
    const objects = folder ? await keysUnder(store, path) : [{ key: path, size: undefined }];
    if (!objects.length) throw new StoreError("missing", `nothing readable under ${store.name}/${path}`);
    const sources = await Promise.all(objects.map(async (e) => {
      if (store.kind === "files") {
        const blob = store.blobs.get(e.key);
        if (!blob) throw new StoreError("missing", `no file ${e.key}`);
        return { key: e.key, src: fileSource(blob) };
      }
      const sign = (request) => o.sign(store.id, request);
      return { key: e.key, src: await openBlobSource(sign, e.key, { name: e.key.split("/").pop(), ...(e.size ? { size: e.size } : {}) }) };
    }));
    /* a folder's files by their path under it, so a partitioned table's year=2024/ parts become columns */
    const dataset = await readDataset(sources.map((s) => ({ path: folder ? s.key.slice(path.length) : s.key.split("/").pop(), src: s.src })));
    const cols = newTable(dataset).cols;
    const info = {
      name: as,
      store: store.name,
      path,
      files: sources.length,
      size: sources.reduce((n, s) => n + (s.src.size || 0), 0),
      rows: dataset.numRows ?? dataset.reference?.numRows ?? null,
      rowGroups: dataset.numGroups ?? null,
      columns: cols.map((c) => ({ name: c.name, type: c.spec?.label ?? String(c.spec?.kind ?? "") })),
    };
    tables.set(as, { dataset, sources, info, owner });
    return info;
  }

  /* only the table the asking entry opened: a name another entry has opened since is not closed by the old one */
  function close({ as, owner = null }) {
    const t = tables.get(as);
    if (t && (owner === null || t.owner === owner)) tables.delete(as);
    return true;
  }

  /** What each table's sources have fetched so far. */
  const fetched = () => new Map([...tables].flatMap(([name, t]) => t.sources.map((s) => [name + "\u0000" + s.key, { requests: s.src.stats?.requests ?? 0, bytes: s.src.stats?.bytesFetched ?? 0 }])));

  /**
   * Runs `sql` over the open tables: the last statement's result, at most `limit` rows of it, and what was read.
   * @param {{ queryId: string, sql: string, limit?: number, budget?: number, dialect?: string }} a
   */
  async function query({ queryId, sql, limit = 10_000, budget = o.budget ?? DEFAULT_BUDGET, dialect = "postgres" }) {
    const d = dialectOf(dialect);
    const controller = new AbortController();
    running.set(queryId, controller);
    const t0 = performance.now();
    try {
      const front = inDialect(await libOf(), d.frontend);
      const before = fetched();
      const session = newSession({ sources: [...tables].map(([name, t]) => ({ name, dataset: t.dataset })), databases: [] });
      const run = await runScript(sql, { session, lib: front, budget: () => budget, signal: controller.signal });
      const st = run.statements.filter((s) => s.kind !== "empty").at(-1);
      if (!st) throw new QueryRefused("empty", "nothing to run");
      if (st.status === "refused") throw new QueryRefused(st.unsupported?.[0]?.construct ?? "statement", st.unsupported?.[0]?.why ?? "refused", st.unsupported?.[0]?.range ?? null);
      if (st.error?.code === "cancelled" || controller.signal.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      if (st.status !== "done" || !st.result) throw Object.assign(new Error(st.error ? st.error.message : `statement ${st.status}`), { code: st.error?.code ?? null });
      const after = fetched();
      return {
        ...columnsOut(st.result, limit),
        report: {
          profile: run.profile,
          dialect: d.id,
          ms: Math.round(performance.now() - t0),
          steps: (st.report?.steps || []).map((s) => ({ op: s.op, rows: s.rows, ms: s.ms, where: s.where ?? null, groupsRead: s.groupsRead ?? null, groupsSkipped: s.groupsSkipped ?? null })),
          sources: [...after].map(([k, v]) => {
            const [table, key] = k.split("\u0000");
            const b = before.get(k) ?? { requests: 0, bytes: 0 };
            return { table, key, requests: v.requests - b.requests, bytesFetched: v.bytes - b.bytes };
          }),
        },
      };
    } finally {
      running.delete(queryId);
    }
  }

  function abort({ queryId }) {
    running.get(queryId)?.abort();
    return true;
  }

  /** What the front end says of the text, with the open tables as its schema. */
  async function diagnostics({ sql, dialect = "postgres" }) {
    const d = dialectOf(dialect);
    const front = await libOf();
    const schema = { tables: [...tables.values()].map((t) => ({ name: t.info.name, columns: t.info.columns.map((c) => ({ name: c.name, type: c.type })) })) };
    const r = front.analyze(sql, { dialect: d.frontend, schema });
    return (r.diagnostics || []).map((x) => ({ severity: x.severity, message: x.message, code: x.code ?? null, range: x.range ?? null }));
  }

  return { open, close, query, abort, diagnostics, list, tables: () => [...tables.values()].map((t) => t.info) };
}
