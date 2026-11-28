/**
 * The last read of each table, kept by a store so that reading a table again costs only its pointer and version.
 * Every commit takes the next version (domain/lake), and a pointer names one metadata file, so while both are
 * the same the inline part is the same, and the store returns the read it made before instead of reading the rows
 * again. A scan reads the table this way every time a statement opens it, and the inline part is the costly part of
 * that read: thousands of records through IndexedDB or the relay.
 *
 * The read given back is the same object each time, frozen, so a caller cannot change what the next one sees, and a
 * reader may key its own work on it (the scan's inline file, iceberg/inline-scan.js).
 *
 * A store's own commit moves the kept read forward (`advance`): when the commit took the version right after the kept
 * one, nothing else came between, so the commit rule applied to the kept read is the table as the commit left it. The
 * next read then finds the pointer and version it keeps and reads no rows, so a writer's INSERT after INSERT reads
 * only the pointer and version, however big the inline part has grown.
 */
import { applyTableChange } from "../../domain/lake/index.js";

/**
 * @typedef {import("../../application/ports/table-store.js").TableRead} TableRead
 * @typedef {import("../../domain/lake/inline-part.js").TableChange} TableChange
 */

export function lakeLastReads() {
  /** @type {Map<string, TableRead>} */
  const reads = new Map();
  const key = (/** @type {string} */ namespace, /** @type {string} */ table) => namespace + "\u0000" + table;
  const keep = (/** @type {string} */ namespace, /** @type {string} */ table, /** @type {TableRead} */ read) => {
    const kept = Object.freeze({
      pointer: Object.freeze({ ...read.pointer }),
      inline: Object.freeze({ rows: Object.freeze(read.inline.rows), deletes: Object.freeze(read.inline.deletes) }),
      version: read.version,
    });
    reads.set(key(namespace, table), kept);
    return kept;
  };
  return {
    /**
     * The read kept for this table, or undefined.
     * @param {string} namespace
     * @param {string} table
     */
    get: (namespace, table) => reads.get(key(namespace, table)),
    /**
     * The read kept for this table if it was of this pointer and version, else null.
     * @param {string} namespace
     * @param {string} table
     * @param {string} pointer the metadata location the store has now
     * @param {number} version the version the store has now
     */
    same(namespace, table, pointer, version) {
      const kept = reads.get(key(namespace, table));
      return kept && kept.pointer.metadataLocation === pointer && kept.version === version ? kept : null;
    },
    /**
     * Keeps a read for the next one, and gives it back frozen.
     * @param {string} namespace
     * @param {string} table
     * @param {TableRead} read
     * @returns {TableRead}
     */
    keep,
    /**
     * Moves the read kept for this table forward over a commit this store just made: `change` applied, taking
     * `version` and giving the added rows `rowIds`. Kept only when the commit came right after the kept read;
     * otherwise the next read reads the table again, as it would have.
     * @param {string} namespace
     * @param {string} table
     * @param {TableChange} change
     * @param {{ version: number, rowIds: string[] }} done
     */
    advance(namespace, table, change, done) {
      const kept = reads.get(key(namespace, table));
      if (!kept || done.version !== kept.version + 1) return;
      const ids = done.rowIds[Symbol.iterator]();
      const state = { pointer: kept.pointer.metadataLocation, inline: kept.inline, version: kept.version, log: new Map() };
      const out = applyTableChange(state, { ...change, commitId: undefined }, () => /** @type {string} */ (ids.next().value), () => "");
      if (!out.ok) {
        reads.delete(key(namespace, table));
        return;
      }
      const moved = out.state.pointer !== kept.pointer.metadataLocation;
      keep(namespace, table, {
        pointer: moved ? { ...kept.pointer, metadataLocation: out.state.pointer, previousMetadataLocation: kept.pointer.metadataLocation } : kept.pointer,
        inline: out.state.inline,
        version: done.version,
      });
    },
    /**
     * Forgets a table the store no longer has.
     * @param {string} namespace
     * @param {string} table
     */
    forget(namespace, table) {
      reads.delete(key(namespace, table));
    },
  };
}
