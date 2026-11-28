/**
 * The lake catalog's adapters (P10, decision 2; P11, decision 5; P17, decision 1): Iceberg's JDBC catalog tables in
 * PostgreSQL, read and swapped through the page's own protocol client; the same catalog through the backend's routes,
 * as the signed-in person; the browser shapes' table store in IndexedDB; and a table store in memory, the reference for
 * the commit rule.
 */
export { backendLakeCatalog, lakeBase64, lakeUnbase64 } from "./backend.js";

export { indexedDbTableStore } from "./indexeddb.js";
export { memoryTableStore } from "./memory.js";
export { postgresLakeCatalog } from "./postgres.js";
