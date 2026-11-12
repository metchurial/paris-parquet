// An in-memory lake for the unit tests: a catalog that is the in-memory table store (the pointer and the inline part,
// committed by the commit rule of domain/lake), with a hook to let another writer in just before a commit that moves the
// pointer; and file access that, like the BlobStore port, never replaces a file. What it holds can be listed, so a test can count orphans.
import { memoryTableStore } from "../../src/page/infrastructure/lake-catalog/index.js";
import { pwWrite } from "../../src/page/infrastructure/parquet/write.js";
import { ICE_TEST_CODECS, ICE_TEST_PARQUET } from "./iceberg-local.mjs";

/** The parquet reader and writer the lake functions are handed, as the page hands them. */
export const LAKE_TEST_PARQUET = { ...ICE_TEST_PARQUET, write: pwWrite };
export const LAKE_TEST_CODECS = ICE_TEST_CODECS;

/**
 * The in-memory table store (P11), as the lake functions see a catalog, with what the tests steer it by.
 *
 * @param {{ name?: string, readOnly?: Set<string>, may?: (namespace: string, privilege: string) => boolean | null, now?: () => number }} [options]
 *   `now` is the clock the commit log's times are read from; `readOnly` namespaces commit as a role without a grant does under row-level security: the row is hidden from the
 *   update, so nothing moves; `may` answers the rights question (none: a catalog that keeps no rights)
 */
export function fakeCatalog(options = {}) {
  const store = memoryTableStore({ name: options.name ?? "lake", now: options.now });
  const log = [];
  const catalog = {
    ...store,
    /** called before each commit that moves a pointer; may commit something else first (another writer) */
    beforeSwap: /** @type {null | ((ns: string, t: string) => Promise<void>)} */ (null),
    log,
    async createTable(ns, t, metadataLocation) {
      await store.createTable(ns, t, metadataLocation);
      log.push({ op: "create", ns, t, metadataLocation });
    },
    async may(ns, privilege) {
      return options.may ? options.may(ns, privilege) : null;
    },
    async swap(ns, t, expected, next) {
      return (await catalog.commit(ns, t, { expected, next })).committed;
    },
    async commit(ns, t, change) {
      if (change.next !== undefined && catalog.beforeSwap) {
        const hook = catalog.beforeSwap;
        catalog.beforeSwap = null;
        await hook(ns, t);
      }
      if (options.readOnly && options.readOnly.has(ns)) {
        log.push({ op: "swap", ns, t, ok: false });
        return { committed: false, reason: "moved", detail: "the row is hidden from this role" };
      }
      const out = await store.commit(ns, t, change);
      if (change.next !== undefined) log.push({ op: "swap", ns, t, ok: out.committed });
      return out;
    },
  };
  return catalog;
}

/**
 * Files in memory, by location; `put` refuses an existing one (as a create-only put does). For maintenance it also
 * lists by prefix (locations are their own keys), with each file's time of writing from `clock`, and deletes as the
 * BlobStore port's deleteIfOrphan does.
 *
 * @param {{ clock?: () => number }} [options]
 */
export function memoryFiles(options = {}) {
  const files = new Map();
  const written = new Map();
  const clock = options.clock ?? (() => Date.now());
  const io = {
    files,
    written,
    puts: 0,
    deletes: 0,
    keyOf: (/** @type {string} */ location) => location,
    async *list(/** @type {string} */ prefix) {
      for (const [key, b] of [...files].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
        if (key.startsWith(prefix)) yield { key, size: b.length, etag: String(b.length), lastModified: written.get(key) ?? 0 };
      }
    },
    async deleteIfOrphan(/** @type {string} */ key, /** @type {any} */ opts) {
      if (!files.has(key)) return { deleted: false, reason: "missing" };
      const cutoff = opts.olderThan ?? clock() - 86400000;
      if (!((written.get(key) ?? 0) < cutoff)) return { deleted: false, reason: "young" };
      if (await opts.isReferenced(key)) return { deleted: false, reason: "referenced" };
      files.delete(key);
      io.deletes++;
      return { deleted: true, reason: null };
    },
    async readAll(location) {
      const b = files.get(location);
      if (!b) throw new Error("no file " + location);
      return b;
    },
    async open(location, size) {
      const b = files.get(location);
      if (!b) throw new Error("no file " + location);
      if (size != null && size !== b.length) throw new Error(`${location}: ${b.length} bytes, the manifest says ${size}`);
      return { name: location.split("/").pop(), size: b.length, read: async (a, z) => b.slice(a, z) };
    },
    async put(location, bytes) {
      if (files.has(location)) throw Object.assign(new Error("exists: " + location), { code: "exists" });
      files.set(location, new Uint8Array(bytes));
      written.set(location, clock());
      io.puts++;
    },
  };
  return io;
}

/** A relation in the engine's form. */
export function relation(cols) {
  const n = cols.length ? cols[0].rows.length : 0;
  return { n, cols };
}
