/**
 * A table store in memory (P11, decision 5): the catalog's namespaces and tables, and each table's pointer and inline
 * part, held in maps. Its commit is the commit rule of domain/lake as it is, so it is the reference the other adapters
 * are tested against. Nothing is durable; it serves tests, and a page that keeps nothing.
 *
 * `readOnly` namespaces behave as a role without a write grant does under row-level security: they read, and every
 * commit or swap to them is refused.
 */

import { LakeCatalogError } from "../../application/ports/index.js";
import { applyTableChange, commitLogExpired, newTableState } from "../../domain/lake/index.js";

/**
 * @typedef {import("../../application/ports/table-store.js").TableStore} TableStore
 * @typedef {import("../../domain/lake/inline-part.js").TableState} TableState
 */

/**
 * @param {{ name?: string, readOnly?: Iterable<string>, now?: () => number }} [options] `now` is the clock the commit log's
 *   times are read from (tests move it)
 * @returns {TableStore & { states: Map<string, TableState> }}
 */
export function memoryTableStore(options = {}) {
  const name = options.name ?? "memory";
  const readOnly = new Set(options.readOnly ?? []);
  /** @type {Map<string, Record<string, string>>} */
  const namespaces = new Map();
  /** @type {Map<string, { namespace: string, table: string, previous: string | null }>} */
  const tables = new Map();
  /** @type {Map<string, TableState>} */
  const states = new Map();
  /** when each logged commit was made, by table and commit id */
  /** @type {Map<string, Map<string, number>>} */
  const committedAt = new Map();
  const now = options.now ?? (() => Date.now());
  let lastRowId = 0;
  const key = (/** @type {string} */ namespace, /** @type {string} */ table) => namespace + "\u0000" + table;

  /** @param {string} namespace @param {string} table */
  const existing = (namespace, table) => {
    const state = states.get(key(namespace, table));
    if (!state) throw new LakeCatalogError("missing", `no table ${namespace}.${table} in catalog ${name}`);
    if (readOnly.has(namespace)) throw new LakeCatalogError("refused", `this session may not commit to ${namespace}.${table} in catalog ${name} (no write grant on namespace ${namespace})`);
    return state;
  };

  /** @type {TableStore & { states: Map<string, TableState> }} */
  const store = {
    name,
    states,
    async listNamespaces() {
      return [...new Set([...namespaces.keys(), ...[...tables.values()].map((t) => t.namespace)])].sort();
    },
    async namespaceProperties(namespace) {
      if (namespaces.has(namespace)) return { ...namespaces.get(namespace) };
      return [...tables.values()].some((t) => t.namespace === namespace) ? {} : null;
    },
    async listTables(namespace) {
      return [...tables.values()].filter((t) => t.namespace === namespace).map((t) => t.table).sort();
    },
    async loadTable(namespace, table) {
      const t = tables.get(key(namespace, table));
      if (!t) return null;
      const state = /** @type {TableState} */ (states.get(key(namespace, table)));
      return { namespace, table, metadataLocation: state.pointer, previousMetadataLocation: t.previous };
    },
    async createNamespace(namespace, properties = {}) {
      if (namespaces.has(namespace)) throw new LakeCatalogError("exists", `namespace ${namespace} already exists in catalog ${name}`);
      namespaces.set(namespace, { ...properties });
    },
    async createTable(namespace, table, metadataLocation) {
      if (tables.has(key(namespace, table))) throw new LakeCatalogError("exists", `table ${namespace}.${table} already exists in catalog ${name}`);
      tables.set(key(namespace, table), { namespace, table, previous: null });
      states.set(key(namespace, table), newTableState(metadataLocation));
    },
    async may() {
      return null;
    },
    async swap(namespace, table, expected, next) {
      return (await store.commit(namespace, table, { expected, next })).committed;
    },
    async read(namespace, table) {
      const pointer = await store.loadTable(namespace, table);
      if (!pointer) return null;
      const { inline, version } = /** @type {TableState} */ (states.get(key(namespace, table)));
      return { pointer, inline: { rows: inline.rows.map((r) => ({ ...r })), deletes: inline.deletes.map((d) => ({ ...d })) }, version };
    },
    async commit(namespace, table, change) {
      const state = existing(namespace, table);
      const commitId = change.commitId ?? crypto.randomUUID();
      const outcome = applyTableChange(state, { ...change, commitId }, () => String(++lastRowId));
      if (!outcome.ok) return { committed: false, reason: outcome.reason, detail: outcome.detail };
      if (outcome.again) return { committed: true, rowIds: [], version: outcome.version, again: true };
      if (outcome.state.pointer !== state.pointer) /** @type {any} */ (tables.get(key(namespace, table))).previous = state.pointer;
      states.set(key(namespace, table), outcome.state);
      committedAt.set(key(namespace, table), (committedAt.get(key(namespace, table)) ?? new Map()).set(commitId, now()));
      return { committed: true, rowIds: outcome.rowIds, version: outcome.version };
    },
    async history(namespace, table) {
      const state = states.get(key(namespace, table));
      if (!state) return [];
      return [...state.log].map(([commitId, version]) => ({ version, commitId })).sort((a, b) => a.version - b.version);
    },
    async pruneLog(namespace, table, windowMs) {
      const state = existing(namespace, table);
      const at = committedAt.get(key(namespace, table)) ?? new Map();
      const gone = commitLogExpired([...state.log].map(([commitId, version]) => ({ commitId, version, at: at.get(commitId) ?? 0 })), now(), windowMs);
      if (!gone.length) return 0;
      const log = new Map(state.log);
      for (const e of gone) {
        log.delete(e.commitId);
        at.delete(e.commitId);
      }
      states.set(key(namespace, table), { ...state, log });
      return gone.length;
    },
  };
  return store;
}
