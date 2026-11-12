// Where an Iceberg file is, as a key of the blob store the broker signs for. Metadata names files by absolute URI
// (s3://bucket/…, abfss://container@account…/…, file:///…, or whatever the writer's warehouse was), and the store
// knows only keys under its bucket or container. Two rules, in order:
// - a location under the table's own location becomes the table's key prefix plus the rest, the prefix being where
//   the metadata file was found (`…/metadata/x.metadata.json` → `…/`), so a table copied or mounted anywhere reads;
// - otherwise the URI's scheme and authority are dropped and the path is the key (s3://lake/a/b → a/b).
// Every byte is read through the URL source: small files whole, data files by range, all on broker-signed URLs.
import { openBlobSource } from "../sources/index.js";
import { IcebergError } from "./json.js";

/**
 * @typedef {import("./deletes.js").IceFileIO} IceFileIO
 */

/**
 * A function from file locations to store keys.
 *
 * @param {string} tableLocation the metadata's `location`
 * @param {string} metadataKey the key the metadata file was read from
 * @returns {(location: string) => string}
 */
export function iceLocationKeys(tableLocation, metadataKey) {
  const root = tableLocation.replace(/\/+$/, "");
  const at = metadataKey.lastIndexOf("/metadata/");
  const prefix = at >= 0 ? metadataKey.slice(0, at) : null;
  return (location) => {
    if (prefix !== null && (location === root || location.startsWith(root + "/"))) return prefix + location.slice(root.length);
    const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*\/(.*)$/.exec(location);
    if (m) return m[1];
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(location)) throw new IcebergError(`cannot tell which key ${location} is`, "invalid");
    return location.replace(/^\/+/, "");
  };
}

/**
 * File access over a broker signer: every file through the URL source, keyed by {@link iceLocationKeys}.
 *
 * @param {{
 *   signer: import("../../application/ports/blob-store.js").BlobSigner,
 *   keyOf: (location: string) => string,
 *   http?: any,
 * }} options
 * @returns {IceFileIO & { sources: Map<string, any> }}
 */
export function iceSignedFileIO(options) {
  /** @type {Map<string, any>} */
  const sources = new Map();
  /** @param {string} location @param {number} [size] */
  const open = async (location, size) => {
    const key = options.keyOf(location);
    let src = sources.get(key);
    if (!src) {
      src = await openBlobSource(options.signer, key, { size, name: location.split("/").pop(), http: options.http });
      sources.set(key, src);
    }
    return src;
  };
  return {
    sources,
    open,
    async readAll(location) {
      const src = await open(location);
      return src.read(0, src.size);
    },
  };
}

/**
 * File access that can also create files, for writing a table: reads as {@link iceSignedFileIO} does, puts through a
 * BlobStore adapter built on the same signer. Puts are create-only (the port's rule), so a file a committed snapshot
 * names can never be replaced.
 *
 * Maintenance also lists what is under a table's location and removes files no snapshot references, by store key
 * (`keyOf` turns a location into one): `deleteIfOrphan` is the port's, pinned to the ETag it checked, and the broker
 * signs it only for a session with the namespace's `maintain` grant.
 *
 * @param {{
 *   signer: import("../../application/ports/blob-store.js").BlobSigner,
 *   store: import("../../application/ports/blob-store.js").BlobStore,
 *   keyOf?: (location: string) => string,
 *   http?: any,
 * }} options `keyOf` defaults to the location's path without its scheme and authority (s3://lake/a/b is a/b)
 * @returns {import("./write-files.js").IceWriteIO & import("./maintenance.js").IceMaintainIO & { sources: Map<string, any> }}
 */
export function iceStoreFileIO(options) {
  const keyOf = options.keyOf ?? iceLocationKeys("", "");
  return { ...iceSignedFileIO({ signer: options.signer, keyOf, http: options.http }), ...iceWritingIO(options.store, keyOf) };
}

/**
 * File access through a BlobStore that the page holds itself (the browser's, infrastructure/blob-store/indexeddb.js):
 * reads ask the store for the ranges they need, and writes and maintenance are as {@link iceStoreFileIO}'s.
 *
 * @param {{ store: import("../../application/ports/blob-store.js").BlobStore, keyOf?: (location: string) => string }} options
 * @returns {import("./write-files.js").IceWriteIO & import("./maintenance.js").IceMaintainIO}
 */
export function iceBlobFileIO(options) {
  const keyOf = options.keyOf ?? iceLocationKeys("", "");
  const store = options.store;
  /** @param {string} location @param {number} [size] */
  const open = async (location, size) => {
    const key = keyOf(location);
    const entry = size === undefined ? await store.head(key) : null;
    if (size === undefined && !entry) throw new IcebergError(`no file ${location} in the table's store`, "missing");
    return { name: location.split("/").pop(), size: size ?? /** @type {any} */ (entry).size, read: (/** @type {number} */ start, /** @type {number} */ end) => store.read(key, { start, end }) };
  };
  return {
    open,
    readAll: (location) => store.read(keyOf(location)),
    ...iceWritingIO(store, keyOf),
  };
}

/**
 * What writing and maintenance need of a store: create-only puts, listing and orphan removal, by store key.
 *
 * @param {import("../../application/ports/blob-store.js").BlobStore} store
 * @param {(location: string) => string} keyOf
 */
function iceWritingIO(store, keyOf) {
  return {
    keyOf,
    /** @param {string} location @param {Uint8Array} bytes */
    async put(location, bytes) {
      await store.put(keyOf(location), bytes);
    },
    /** @param {string} prefix */
    async *list(prefix) {
      let cursor = null;
      do {
        const page = await store.list(prefix, { cursor });
        yield* page.entries;
        cursor = page.cursor;
      } while (cursor);
    },
    /** @param {string} key @param {any} opts */
    deleteIfOrphan(key, opts) {
      return store.deleteIfOrphan(key, opts);
    },
  };
}
