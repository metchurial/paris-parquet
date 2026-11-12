/**
 * A table store in IndexedDB (P11, decision 5): the browser shapes' catalog, with every table's pointer, inline part and
 * commit log in one database of the page's origin (infrastructure/indexeddb). A commit is one strict read-write
 * transaction: it reads the table's catalog row, inline part and the commit's id in the log, decides by the commit rule
 * of domain/lake (`applyTableChange`), the same rule the in-memory store runs, and writes what the rule says changes.
 * Two tabs' commits to a table run one after the other, as two sessions' do in PostgreSQL.
 *
 * A read gives back the one before while the table's pointer and version have not moved, so a table scanned again
 * reads one catalog row, not its inline rows (last-reads.js).
 *
 * Two things only a browser store needs, beside the port:
 * - `exclusive(namespace, table, work)` runs `work` while no other tab runs work on that table under the same lock
 *   (Web Locks). Flushes and maintenance take it, so two tabs do not write the same files twice; correctness never
 *   rests on it, since a commit that lost its race changes nothing.
 * - `watch(listener)` calls `listener` when a commit, from any tab, has changed the catalog. It reads the tables'
 *   versions every two seconds while the page is shown: BroadcastChannel and `storage` events both say nothing
 *   between two WebKit tabs on `file://`, and the store itself always can.
 *
 * Every page of the origin shares the database, and on `file://` every local HTML file is one origin: the page says
 * so where it offers the store.
 */

import { LakeCatalogError, traceFor } from "../../application/ports/index.js";
import { applyTableChange, checkTableChange, commitLogExpired, inlineRow } from "../../domain/lake/index.js";
import { idbDatabase, idbRequest, idbTableRange, idbTransaction } from "../indexeddb/index.js";
import { lakeLastReads } from "./last-reads.js";

/**
 * @typedef {import("../../application/ports/table-store.js").TableStore} TableStore
 * @typedef {import("../../domain/lake/inline-part.js").TableState} TableState
 */

/**
 * @typedef {TableStore & {
 *   database: string,
 *   exclusive<T>(namespace: string, table: string, work: () => Promise<T>): Promise<T>,
 *   watch(listener: () => void, everyMs?: number): () => void,
 * }} IndexedDbTableStore
 */

/** How often `watch` reads the tables' versions. */
const IDB_WATCH_MS = 2000;

/* The trace: the browser's store is the session producer's; Web Locks taken and released, and the versions
   another tab committed, as debug lines (each transaction's line is infrastructure/indexeddb's). */
const idbLockTrace = traceFor("session");

/** @param {any} row */
const idbPointerOf = (row) => ({ namespace: row.namespace, table: row.table, metadataLocation: row.pointer, previousMetadataLocation: row.previous });

/**
 * @param {{ name?: string, database: string }} options `name` is the catalog's, as SQL names it (`local`); `database`
 *   the IndexedDB database, one per edition
 * @returns {IndexedDbTableStore}
 */
export function indexedDbTableStore(options) {
  const name = options.name ?? "local";
  const database = options.database;
  const open = () => idbDatabase(database);
  const missing = (/** @type {string} */ namespace, /** @type {string} */ table) => new LakeCatalogError("missing", `no table ${namespace}.${table} in catalog ${name}`);
  const reads = lakeLastReads();
  /** the versions this tab committed (`ns.t@v`), so the trace can tell another tab's apart; kept while the trace is on */
  const mine = new Set();
  const committed = (/** @type {string} */ namespace, /** @type {string} */ table, /** @type {number} */ version) => {
    if (!idbLockTrace.on) return;
    if (mine.size > 4096) mine.clear();
    mine.add(`${namespace}.${table}@${version}`);
  };

  /** @type {IndexedDbTableStore} */
  const store = {
    name,
    database,
    async listNamespaces() {
      const { tx } = idbTransaction(await open(), ["namespaces", "catalog"], "readonly");
      const [named, tables] = await Promise.all([idbRequest(tx.objectStore("namespaces").getAllKeys()), idbRequest(tx.objectStore("catalog").getAllKeys())]);
      return [...new Set([...named.map(String), ...tables.map((k) => String(/** @type {any[]} */ (k)[0]))])].sort();
    },
    async namespaceProperties(namespace) {
      const { tx } = idbTransaction(await open(), ["namespaces", "catalog"], "readonly");
      const [row, tables] = await Promise.all([
        idbRequest(tx.objectStore("namespaces").get(namespace)),
        idbRequest(tx.objectStore("catalog").getAllKeys(IDBKeyRange.bound([namespace], [namespace, []]), 1)),
      ]);
      if (row) return { ...row.properties };
      return tables.length ? {} : null;
    },
    async listTables(namespace) {
      const { tx } = idbTransaction(await open(), ["catalog"], "readonly");
      const keys = await idbRequest(tx.objectStore("catalog").getAllKeys(IDBKeyRange.bound([namespace], [namespace, []])));
      return keys.map((k) => String(/** @type {any[]} */ (k)[1])).sort();
    },
    async loadTable(namespace, table) {
      const { tx } = idbTransaction(await open(), ["catalog"], "readonly");
      const row = await idbRequest(tx.objectStore("catalog").get([namespace, table]));
      return row ? idbPointerOf(row) : null;
    },
    async createNamespace(namespace, properties = {}) {
      const { tx, done } = idbTransaction(await open(), ["namespaces"], "readwrite");
      tx.objectStore("namespaces").add({ namespace, properties: { ...properties } });
      await done.catch((e) => {
        throw e?.name === "ConstraintError" ? new LakeCatalogError("exists", `namespace ${namespace} already exists in catalog ${name}`) : e;
      });
    },
    async createTable(namespace, table, metadataLocation) {
      const { tx, done } = idbTransaction(await open(), ["catalog"], "readwrite", () => "create " + namespace + "." + table);
      tx.objectStore("catalog").add({ namespace, table, pointer: metadataLocation, previous: null, version: 0, lastRowId: 0 });
      await done.catch((e) => {
        throw e?.name === "ConstraintError" ? new LakeCatalogError("exists", `table ${namespace}.${table} already exists in catalog ${name}`) : e;
      });
      committed(namespace, table, 0);
    },
    async may() {
      return null;
    },
    async swap(namespace, table, expected, next) {
      return (await store.commit(namespace, table, { expected, next })).committed;
    },
    async read(namespace, table) {
      const { tx } = idbTransaction(await open(), ["catalog", "inline_rows", "inline_deletes"], "readonly", () => "read " + namespace + "." + table);
      const row = await idbRequest(tx.objectStore("catalog").get([namespace, table]));
      if (!row) {
        reads.forget(namespace, table);
        return null;
      }
      /* the same pointer and version: the inline part this store read before, its rows not read again */
      const same = reads.same(namespace, table, row.pointer, row.version);
      if (same) return same;
      const range = idbTableRange(namespace, table);
      const [rows, deletes] = await Promise.all([idbRequest(tx.objectStore("inline_rows").getAll(range)), idbRequest(tx.objectStore("inline_deletes").getAll(range))]);
      return reads.keep(namespace, table, { pointer: idbPointerOf(row), inline: { rows, deletes }, version: row.version });
    },
    async commit(namespace, table, change) {
      checkTableChange(change);
      const commitId = change.commitId ?? crypto.randomUUID();
      const { tx, done } = idbTransaction(await open(), ["catalog", "inline_rows", "inline_deletes", "commits"], "readwrite", () => "commit " + namespace + "." + table);
      const range = idbTableRange(namespace, table);
      /* the rule decides by row ids, so the rows' records are not read */
      const [row, rowKeys, deletes, before] = await Promise.all([
        idbRequest(tx.objectStore("catalog").get([namespace, table])),
        idbRequest(tx.objectStore("inline_rows").getAllKeys(range)),
        idbRequest(tx.objectStore("inline_deletes").getAll(range)),
        idbRequest(tx.objectStore("commits").get([namespace, table, commitId])),
      ]);
      if (!row) {
        tx.abort();
        await done.catch(() => {});
        throw missing(namespace, table);
      }
      /** @type {TableState} */
      const state = {
        pointer: row.pointer,
        inline: { rows: rowKeys.map((k) => ({ id: String(/** @type {any[]} */ (k)[2]), schemaId: 0, record: new Uint8Array(0) })), deletes },
        version: row.version,
        /* the log as far as the rule asks it: whether this commit's id is in it */
        log: new Map(before ? [[commitId, before.version]] : []),
      };
      let lastRowId = row.lastRowId;
      const outcome = applyTableChange(state, { ...change, commitId }, () => String(++lastRowId));
      if (!outcome.ok || outcome.again) {
        await done;
        return outcome.ok ? { committed: true, rowIds: [], version: outcome.version, again: true } : { committed: false, reason: outcome.reason, detail: outcome.detail };
      }
      const rowsStore = tx.objectStore("inline_rows"), deletesStore = tx.objectStore("inline_deletes");
      for (const id of change.removeRows ?? []) rowsStore.delete([namespace, table, Number(id)]);
      (change.addRows ?? []).forEach((r, i) => {
        const id = outcome.rowIds[i];
        rowsStore.put(inlineRow(id, r), [namespace, table, Number(id)]);
      });
      for (const d of change.removeDeletes ?? []) deletesStore.delete([namespace, table, d.file, d.position]);
      for (const d of change.addDeletes ?? []) deletesStore.put({ file: d.file, position: d.position }, [namespace, table, d.file, d.position]);
      const moved = outcome.state.pointer !== row.pointer;
      tx.objectStore("catalog").put({ ...row, pointer: outcome.state.pointer, previous: moved ? row.pointer : row.previous, version: outcome.version, lastRowId });
      tx.objectStore("commits").put({ version: outcome.version, at: Date.now() }, [namespace, table, commitId]);
      await done;
      committed(namespace, table, outcome.version);
      /* the read kept for the table moves on with the commit, so the next read of it reads no rows */
      reads.advance(namespace, table, change, outcome);
      return { committed: true, rowIds: outcome.rowIds, version: outcome.version };
    },
    async history(namespace, table) {
      const { tx } = idbTransaction(await open(), ["commits"], "readonly", () => "the log of " + namespace + "." + table);
      const range = idbTableRange(namespace, table);
      const [keys, values] = await Promise.all([idbRequest(tx.objectStore("commits").getAllKeys(range)), idbRequest(tx.objectStore("commits").getAll(range))]);
      return keys.map((k, i) => ({ version: values[i].version, commitId: String(/** @type {any[]} */ (k)[2]) })).sort((a, b) => a.version - b.version);
    },
    async pruneLog(namespace, table, windowMs) {
      const { tx, done } = idbTransaction(await open(), ["commits"], "readwrite", () => "prune the log of " + namespace + "." + table);
      const log = tx.objectStore("commits");
      const range = idbTableRange(namespace, table);
      const [keys, values] = await Promise.all([idbRequest(log.getAllKeys(range)), idbRequest(log.getAll(range))]);
      /* an entry logged before the log kept times counts as old */
      const gone = commitLogExpired(keys.map((k, i) => ({ key: k, version: values[i].version, at: values[i].at ?? 0 })), Date.now(), windowMs);
      for (const e of gone) log.delete(e.key);
      await done;
      return gone.length;
    },
    exclusive(namespace, table, work) {
      if (typeof navigator === "undefined" || !navigator.locks) return work();
      const lock = `${database}/${namespace}.${table}`;
      const asked = performance.now();
      /* two tabs' turns on a flush read in the trace as one lock handed over: taken after a wait, released after a hold */
      return navigator.locks.request(lock, async () => {
        const taken = performance.now();
        idbLockTrace.on && idbLockTrace.debug("Web Lock " + lock + " taken after " + Math.round(taken - asked) + " ms waiting");
        try {
          return await work();
        } finally {
          idbLockTrace.on && idbLockTrace.debug("Web Lock " + lock + " released, held " + Math.round(performance.now() - taken) + " ms");
        }
      });
    },
    watch(listener, everyMs = IDB_WATCH_MS) {
      let seen = /** @type {string | null} */ (null), busy = false;
      const look = async () => {
        if (busy || (typeof document !== "undefined" && document.hidden)) return;
        busy = true;
        try {
          /* the poll's own transactions stay out of the trace: one every two seconds would drown the rest */
          const { tx } = idbTransaction(await open(), ["catalog"], "readonly", false);
          const rows = await idbRequest(tx.objectStore("catalog").getAll());
          const now = rows.map((r) => `${r.namespace}.${r.table}@${r.version}`).join("\n");
          if (seen !== null && now !== seen) {
            if (idbLockTrace.on) {
              const before = new Set(seen.split("\n"));
              const learned = now.split("\n").filter((v) => v && !before.has(v) && !mine.has(v));
              if (learned.length) idbLockTrace.debug("versions learned from another tab: " + learned.join(", "));
            }
            listener();
          }
          seen = now;
        } catch {
          /* a database being upgraded or closed is read again next time */
        } finally {
          busy = false;
        }
      };
      look();
      const timer = setInterval(look, everyMs);
      return () => clearInterval(timer);
    },
  };
  return store;
}
