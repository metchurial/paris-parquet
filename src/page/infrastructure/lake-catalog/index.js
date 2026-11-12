/**
 * The lake catalog's adapters (P10, decision 2; P11, decision 5): Iceberg's JDBC catalog tables in PostgreSQL, read and
 * swapped through the page's own protocol client; the browser shapes' table store in IndexedDB; and a table store in
 * memory, the reference for the commit rule.
 */

export { indexedDbTableStore } from "./indexeddb.js";
export { memoryTableStore } from "./memory.js";
export { postgresLakeCatalog } from "./postgres.js";
