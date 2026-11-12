/**
 * The browser's one store (P11, decision 5): one IndexedDB database per edition holds the lake's catalog, every table's
 * inline part and commit log, and the tables' files. IndexedDB transactions are atomic, and with `durability:
 * "strict"` a transaction completes only once it is on disk; two tabs of one origin share the database, and their
 * read-write transactions over the same object stores run one after the other. That is all the table store needs to
 * be a transactional store, in Chromium and WebKit, from `file://` as from http (probed 2026-11-03).
 *
 * The object stores:
 * - `namespaces`: `{ namespace, properties }`, by namespace;
 * - `catalog`: a table's pointer, `{ namespace, table, pointer, previous, version, lastRowId }`, by [namespace, table];
 * - `inline_rows`: `{ id, schemaId, record }`, by [namespace, table, row number], so a table's rows are read in the
 *   order they were written;
 * - `inline_deletes`: `{ file, position }`, by [namespace, table, file, position];
 * - `commits`: the commit log, `{ version, at }` (`at` when it was committed), by [namespace, table, commit id];
 * - `files`: a file's entry, `{ key, size, etag, lastModified, contentType }`, by key;
 * - `file_chunks`: its bytes, in pieces of `IDB_CHUNK_BYTES` (the last one shorter), by [key, piece number]. Bytes,
 *   not Blobs: WebKit refuses to store a Blob in IndexedDB (probed 2026-11-04), and in pieces a read of a range reads
 *   only the pieces it covers.
 *
 * Only IndexedDB's own requests may be awaited inside a transaction: awaiting anything else lets it commit early.
 */
import { traceFor } from "../../application/ports/index.js";

const IDB_VERSION = 1;

/* The trace: the browser's store is the session producer's. One debug line per transaction, when it ends:
   its stores, its mode, what it was for and its ms; never a record. */
const idbTrace = traceFor("session");

/** The size of a file's pieces in `file_chunks`. */
export const IDB_CHUNK_BYTES = 1024 * 1024;

/** @type {Map<string, Promise<IDBDatabase>>} */
const idbOpened = new Map();

/**
 * The database named `name`, made on first use. Opened once per page; a newer page that upgrades it makes this one
 * close it, and the next use opens it again.
 *
 * @param {string} name
 * @returns {Promise<IDBDatabase>}
 */
export function idbDatabase(name) {
  let opened = idbOpened.get(name);
  if (!opened) {
    opened = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") throw new Error("this browser has no IndexedDB, where the lake's tables are kept");
      const req = indexedDB.open(name, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore("namespaces", { keyPath: "namespace" });
        db.createObjectStore("catalog", { keyPath: ["namespace", "table"] });
        db.createObjectStore("inline_rows");
        db.createObjectStore("inline_deletes");
        db.createObjectStore("commits");
        db.createObjectStore("files", { keyPath: "key" });
        db.createObjectStore("file_chunks");
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          idbOpened.delete(name);
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    });
    opened.catch(() => idbOpened.delete(name));
    idbOpened.set(name, opened);
  }
  return opened;
}

/**
 * A request's result, as a promise.
 *
 * @template T
 * @param {IDBRequest<T>} req
 * @returns {Promise<T>}
 */
export function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * A transaction over some object stores, and a promise of its end: resolved once it has committed (on disk, for a
 * read-write one), rejected when it aborted. A read-write transaction is strict: it completes only once durable. A
 * request that fails aborts the whole transaction, so nothing of it is written.
 *
 * @param {IDBDatabase} db
 * @param {string[]} stores
 * @param {"readonly" | "readwrite"} mode
 * @param {(() => string) | false} [what] what the transaction is for, as the trace says it, asked only while the trace
 *   is on; `false` for one the trace leaves out (a poll every few seconds would drown the rest)
 * @returns {{ tx: IDBTransaction, done: Promise<void> }}
 */
export function idbTransaction(db, stores, mode, what) {
  const tx = mode === "readwrite" ? db.transaction(stores, mode, { durability: "strict" }) : db.transaction(stores, mode);
  const began = idbTrace.on && what !== false ? performance.now() : -1;
  const said = (/** @type {string} */ end) => began >= 0 && idbTrace.debug("IndexedDB " + mode + " " + stores.join(",") + (what ? " (" + what() + ")" : "") + ": " + end + " in " + Math.round(performance.now() - began) + " ms");
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = () => {
      said(mode === "readwrite" ? "committed" : "done");
      resolve(undefined);
    };
    tx.onabort = () => {
      said("aborted");
      reject(tx.error ?? new Error("the transaction was aborted"));
    };
  });
  /* a read that nobody awaits the end of is not an unhandled rejection when it fails: its requests say so */
  done.catch(() => {});
  return { tx, done };
}

/**
 * The keys of one table's records in a store keyed by [namespace, table, …].
 *
 * @param {string} namespace
 * @param {string} table
 */
export function idbTableRange(namespace, table) {
  /* an array key sorts after every number and string, so [ns, t, []] is above every [ns, t, …] */
  return IDBKeyRange.bound([namespace, table], [namespace, table, []]);
}
