/**
 * A blob store in IndexedDB (P11, decision 5): the browser shapes' files, in the same database as the table store
 * (infrastructure/indexeddb): each file's entry in `files`, its bytes in pieces in `file_chunks`. The BlobStore port as
 * the object stores answer it, without a broker: the page holds the store itself.
 *
 * A put writes the entry with IndexedDB's `add`, which refuses a key already there, and the pieces in the same
 * transaction: a file appears whole or not at all, and only once, across tabs. That is the rule Iceberg's atomicity
 * rests on, and why the files are here rather than in the origin private file system (OPFS): it has no create-only
 * write, and Chromium refuses it on `file://` (probed 2026-11-03).
 *
 * A file is never changed after it is written, so its ETag is the id it was given then; `read` pinned to an ETag
 * fails with `changed` only when the file was deleted and written again meanwhile.
 */

import { BlobStoreError } from "../../application/ports/index.js";
import { IDB_CHUNK_BYTES, idbDatabase, idbRequest, idbTransaction } from "../indexeddb/index.js";
import { bodyChunks, fixedParts } from "./body.js";

/**
 * @typedef {import("../../application/ports/blob-store.js").BlobStore} BlobStore
 * @typedef {import("../../application/ports/blob-store.js").BlobEntry} BlobEntry
 */

/** @param {any} f @returns {BlobEntry} */
const idbEntryOf = (f) => ({ key: f.key, size: f.size, etag: f.etag, lastModified: f.lastModified, contentType: f.contentType ?? null });

/** A file's pieces from `first` to `last`. @param {string} key @param {number} first @param {number} last */
const idbPieces = (key, first, last) => IDBKeyRange.bound([key, first], [key, last]);

/**
 * @param {{ database: string, now?: () => number }} options `database` is the IndexedDB database, one per edition
 * @returns {BlobStore & { database: string }}
 */
export function indexedDbBlobStore(options) {
  const database = options.database;
  const now = options.now ?? (() => Date.now());
  const open = () => idbDatabase(database);

  /** @type {BlobStore & { database: string }} */
  const store = {
    kind: "indexeddb",
    database,
    async list(prefix, opts = {}) {
      const limit = opts.limit ?? 1000;
      const range = IDBKeyRange.bound(opts.cursor ?? prefix, prefix + "￿", opts.cursor != null, false);
      const { tx } = idbTransaction(await open(), ["files"], "readonly", () => "list " + prefix);
      const found = await idbRequest(tx.objectStore("files").getAll(range, limit + 1));
      const more = found.length > limit;
      const page = more ? found.slice(0, limit) : found;
      /** @type {BlobEntry[]} */
      const entries = [];
      const prefixes = new Set();
      for (const f of page) {
        const at = opts.delimiter ? f.key.indexOf(opts.delimiter, prefix.length) : -1;
        if (at >= 0) prefixes.add(f.key.slice(0, at + /** @type {string} */ (opts.delimiter).length));
        else entries.push(idbEntryOf(f));
      }
      return { entries, prefixes: [...prefixes], cursor: more ? page[page.length - 1].key : null };
    },
    async head(key) {
      const { tx } = idbTransaction(await open(), ["files"], "readonly", () => "head " + key);
      const f = await idbRequest(tx.objectStore("files").get(key));
      return f ? idbEntryOf(f) : null;
    },
    async read(key, range = {}) {
      const { tx } = idbTransaction(await open(), ["files", "file_chunks"], "readonly", () => "read " + key + (range.start != null || range.end != null ? " bytes " + (range.start ?? 0) + "-" + (range.end ?? "") : ""));
      const f = await idbRequest(tx.objectStore("files").get(key));
      if (!f) throw new BlobStoreError("not-found", `no file ${key}`, { key });
      if (range.etag && range.etag !== f.etag) throw new BlobStoreError("changed", `${key} is not the version read before`, { key });
      const start = Math.max(0, range.start ?? 0), end = Math.min(range.end ?? f.size, f.size);
      if (end <= start) return new Uint8Array(0);
      const first = Math.floor(start / IDB_CHUNK_BYTES), last = Math.floor((end - 1) / IDB_CHUNK_BYTES);
      /** @type {Uint8Array[]} */
      const pieces = await idbRequest(tx.objectStore("file_chunks").getAll(idbPieces(key, first, last)));
      if (first === last) return pieces[0].slice(start - first * IDB_CHUNK_BYTES, end - first * IDB_CHUNK_BYTES);
      const out = new Uint8Array(end - start);
      pieces.forEach((p, i) => {
        const at = (first + i) * IDB_CHUNK_BYTES;
        const from = Math.max(start, at), to = Math.min(end, at + p.length);
        out.set(p.subarray(from - at, to - at), from - start);
      });
      return out;
    },
    async put(key, body, opts = {}) {
      /* gathered before the transaction: one that waits on anything but its own requests commits early */
      /** @type {Uint8Array[]} */
      const pieces = [];
      let size = 0;
      for await (const p of fixedParts(bodyChunks(body), IDB_CHUNK_BYTES)) {
        /* a stored view keeps its whole buffer, so the short last piece is copied out of it */
        pieces.push(p.byteLength === p.buffer.byteLength ? p : p.slice());
        size += p.length;
      }
      const entry = { key, size, etag: crypto.randomUUID(), lastModified: now(), contentType: opts.contentType ?? null };
      const { tx, done } = idbTransaction(await open(), ["files", "file_chunks"], "readwrite", () => "put " + key + ", " + size + " bytes");
      tx.objectStore("files").add(entry);
      const chunks = tx.objectStore("file_chunks");
      for (let i = 0; i < pieces.length; i++) chunks.put(pieces[i], [key, i]);
      await done.catch((e) => {
        throw e?.name === "ConstraintError" ? new BlobStoreError("exists", `${key} is already there, and files are written once`, { key }) : e;
      });
      return idbEntryOf(entry);
    },
    putLarge(key, body, opts = {}) {
      return store.put(key, body, { contentType: opts.contentType });
    },
    async deleteIfOrphan(key, opts) {
      if (!opts || typeof opts.isReferenced !== "function") throw new TypeError("deleteIfOrphan needs isReferenced(key)");
      const entry = await store.head(key);
      if (!entry) return { deleted: false, reason: "missing" };
      const cutoff = opts.olderThan ?? now() - 24 * 3600 * 1000;
      if (!(/** @type {number} */ (entry.lastModified) < cutoff)) return { deleted: false, reason: "young" };
      if (await opts.isReferenced(key)) return { deleted: false, reason: "referenced" };
      const { tx, done } = idbTransaction(await open(), ["files", "file_chunks"], "readwrite", () => "delete " + key);
      const current = await idbRequest(tx.objectStore("files").get(key));
      const same = !!current && current.etag === entry.etag;
      if (same) {
        tx.objectStore("files").delete(key);
        tx.objectStore("file_chunks").delete(idbPieces(key, 0, Number.MAX_SAFE_INTEGER));
      }
      await done;
      if (!current) return { deleted: false, reason: "missing" };
      return same ? { deleted: true, reason: null } : { deleted: false, reason: "changed" };
    },
  };
  return store;
}
