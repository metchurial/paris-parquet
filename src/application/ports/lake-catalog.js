/**
 * The lake catalog port (P10, decision 2): where each shared table's current metadata file is, and the one operation that
 * changes it, a compare-and-swap of that pointer. Nothing here knows PostgreSQL; the adapter that does is
 * `infrastructure/lake-catalog`, and the unit tests use an in-memory one.
 *
 * A namespace is one name (`sales`); a table is named by its namespace and its own name. Locations are what the
 * table's metadata calls them (`s3://lake/warehouse/sales/orders/metadata/00001-….metadata.json`), not store keys.
 */

/**
 * A table's row in the catalog.
 *
 * @typedef {{ namespace: string, table: string, metadataLocation: string, previousMetadataLocation: string | null }} LakeTableRef
 */

/**
 * The port.
 *
 * - `swap` is the commit: it moves the pointer from `expected` to `next` only while it still says `expected`, and
 *   answers whether it did. False means another writer committed first, or that this session may not write the
 *   namespace (a row-level policy hides the row from the update); `loadTable` tells the two apart.
 * - `createTable` adds the row with its first metadata file; a table of that name already there is `exists`.
 * - `createNamespace` and `createTable` may be refused (`refused`) when the session's role may not create there.
 * - `may`, when the catalog keeps rights, answers whether the session's role holds a privilege on a namespace
 *   (`read`, `write`, `create`, `maintain`); a catalog without rights answers null. Maintenance asks it for `maintain`
 *   before it starts, so a person without the right is told so before anything is written.
 *
 * @typedef {{
 *   name: string,
 *   listNamespaces(): Promise<string[]>,
 *   namespaceProperties(namespace: string): Promise<Record<string, string> | null>,
 *   listTables(namespace: string): Promise<string[]>,
 *   loadTable(namespace: string, table: string): Promise<LakeTableRef | null>,
 *   createNamespace(namespace: string, properties?: Record<string, string>): Promise<void>,
 *   createTable(namespace: string, table: string, metadataLocation: string): Promise<void>,
 *   swap(namespace: string, table: string, expected: string, next: string): Promise<boolean>,
 *   may?(namespace: string, privilege: "read" | "write" | "create" | "maintain"): Promise<boolean | null>,
 * }} LakeCatalog
 */

/**
 * Why a catalog operation failed, in words the engine can act on:
 * - `missing`: no such namespace or table;
 * - `exists`: a table or namespace of that name is already there;
 * - `refused`: the session's role may not do this (insufficient privilege, or a namespace it has no grant on);
 * - `conflict`: another writer committed first, and this change no longer applies (`winner` says which snapshot);
 * - `unknown`: the answer to a commit was lost with its connection, and it could not be found out afterwards whether
 *   the commit happened (the table, reloaded, says);
 * - `failed`: anything else.
 *
 * `lost` is set on an error that came from a connection that broke while the statement ran: the server may or may not
 * have applied it, which a commit must then find out rather than assume (commit.js).
 */
export class LakeCatalogError extends Error {
  /**
   * @param {"missing" | "exists" | "refused" | "conflict" | "unknown" | "failed"} code
   * @param {string} message
   * @param {{ winner?: object | null, cause?: unknown, lost?: boolean }} [detail]
   */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "LakeCatalogError";
    this.code = code;
    this.winner = detail.winner ?? null;
    this.lost = !!detail.lost;
    if (detail.cause !== undefined) this.cause = detail.cause;
  }
}
