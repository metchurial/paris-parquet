/**
 * The table store port (P11, decision 5): where a shared table's pointer and its inline part live together, in one
 * transactional store, so that one transaction commits both and one read sees both. It is the lake catalog
 * (lake-catalog.js) plus two operations:
 *
 * - `read` gives the table's pointer and its whole inline part, read in one transaction, so the pair is consistent.
 *   The inline part is kept small by flushing, so reading it whole is one round trip. A store may give back the read
 *   it made before while the table's pointer and version have not moved, without reading the rows again; that read
 *   is then shared, so no caller changes it.
 * - `commit` applies one change in one transaction, by the commit rule of domain/lake (`applyTableChange`): it adds
 *   or removes inline rows and deletes, and may move the pointer. A change that does not apply because another
 *   transaction got there first answers `committed: false` with the reason, and changes nothing; the writer reads
 *   the table again and makes its change anew.
 *
 * - `history` gives the table's commit log: each commit's version and id, oldest first. Every commit, inline or a
 *   pointer swap, takes the next version, so the log is the order of the table's commits; a commit sent again after
 *   its answer was lost is found there by its id, and answered without being applied twice.
 * - `pruneLog(namespace, table, windowMs)` removes the log's entries committed more than `windowMs` ago, except the
 *   newest (domain/lake `commitLogExpired`), and answers how many went; maintenance runs it with `expire`. A commit is
 *   sent again within seconds of losing its answer, so a window of minutes keeps every one it can be asked about. The
 *   log then holds the retry window, not the table's whole history: a reader that wants every entry (the ACID
 *   harness) reads it more often than the window.
 *
 * The catalog's own `swap(namespace, table, expected, next)` is `commit` with only `expected` and `next`.
 *
 * Two operations a store may offer, for the sessions that share it on one device:
 * - `exclusive(namespace, table, work)` runs `work` while no other session runs work on that table under it. Flushes
 *   and maintenance take it so that two tabs do not write the same files twice; a commit that lost its race changes
 *   nothing, so correctness never rests on it.
 * - `watch(listener)` calls `listener` after another session's commit changed the catalog, and returns how to stop.
 *
 * Adapters (infrastructure/lake-catalog): the in-memory one, for tests; PostgreSQL, whose inline tables sit beside
 * the JDBC catalog's tables under the same row-level security; and IndexedDB, the browser shapes' store, which offers
 * both. A session without the right to write a namespace is refused (`LakeCatalogError` `refused`), and a table the
 * catalog does not have is `missing`.
 */

/**
 * @typedef {import("./lake-catalog.js").LakeCatalog} LakeCatalog
 * @typedef {import("./lake-catalog.js").LakeTableRef} LakeTableRef
 * @typedef {import("../../domain/lake/inline-part.js").InlinePart} InlinePart
 * @typedef {import("../../domain/lake/inline-part.js").TableChange} TableChange
 * @typedef {import("../../domain/lake/inline-part.js").TableChangeRefusal} TableChangeRefusal
 */

/**
 * A table as one read sees it: the catalog row, the inline part and the version (the last commit's), from the same
 * transaction.
 *
 * @typedef {{ pointer: LakeTableRef, inline: InlinePart, version: number }} TableRead
 */

/**
 * What a commit did: the version it took and the ids of the rows it added (none when it had been applied before, under
 * the same id: `again`), or why it did not apply.
 *
 * @typedef {{ committed: true, rowIds: string[], version: number, again?: boolean } | { committed: false, reason: TableChangeRefusal, detail: string }} TableCommit
 */

/**
 * The port.
 *
 * @typedef {LakeCatalog & {
 *   read(namespace: string, table: string): Promise<TableRead | null>,
 *   commit(namespace: string, table: string, change: TableChange): Promise<TableCommit>,
 *   history(namespace: string, table: string): Promise<{ version: number, commitId: string }[]>,
 *   pruneLog(namespace: string, table: string, windowMs: number): Promise<number>,
 *   exclusive?: <T>(namespace: string, table: string, work: () => Promise<T>) => Promise<T>,
 *   watch?: (listener: () => void) => () => void,
 * }} TableStore
 */

export {};
