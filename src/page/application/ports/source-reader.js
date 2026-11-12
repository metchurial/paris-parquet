/**
 * What the engine needs from a source of rows that is not a file it decodes itself (docs/architecture.md, P8
 * §5). Parquet and delimited parts are read by the engine's own decoders; any other part carries a `SourceReader`, and a
 * dataset that is a database table carries the `DatabaseSource` it belongs to. The engine reads both through these
 * shapes only, so it never imports an adapter: bootstrap builds the adapter and hands its objects in.
 */

/**
 * Reads the rows of one column of one row group of a part, as the engine's values (numbers, BigInts past 2^53, decimal
 * strings, milliseconds for dates and times, strings, byte arrays, { months, days, ms } intervals). `sel` is null for
 * the whole row group, or row ranges inside it; `took` is how many rows that is. `ctx` is shared by every column read
 * from the same row group at once, so a reader can fetch them together (`ctx.keys` names them).
 *
 * @typedef {{
 *   kind: string,
 *   readColumnRows(dataset: object, part: object, rg: object, col: object, sel: number[][] | null, took: number, ctx: object | null): Promise<unknown[]>
 * }} SourceReader
 */

/**
 * A read of one database table for a query that also reads files (P8, decision 5): the columns it needs, the WHERE it
 * runs under (the adapter pushes the parts the database can run exactly as the engine would, and the engine applies the
 * whole WHERE again), the join keys from the other side (a key set, or the range they span), and a row limit when
 * nothing above the scan needs more.
 *
 * @typedef {{
 *   dataset: object,
 *   columns: string[],
 *   where?: object | null,
 *   keys?: { column: string, values: unknown[] } | null,
 *   range?: { column: string, lo: number | bigint, hi: number | bigint } | null,
 *   limit?: number | null,
 *   batchRows?: number
 * }} DatabaseScanRequest
 */

/**
 * One batch of a database read: `columns[i]` holds the values of the request's `columns[i]`.
 * @typedef {{ n: number, columns: unknown[][] }} DatabaseBatch
 */

/**
 * What a database read did, for the run report: the statements sent, what the database was given to filter by, and
 * how many rows and protocol bytes came back.
 *
 * @typedef {{ statements: number, sql: string[], pushed: string[], access: string, rows: number, bytes: number }} DatabaseReadReport
 */

/**
 * A query sent whole to the database: its columns (each with the engine's reader spec), the rows fetched so far, and,
 * while the database has more, `more` to fetch the next rows from the same open cursor in the same snapshot.
 *
 * @typedef {{
 *   sql: string,
 *   columns: { name: string, spec: object }[],
 *   rows: unknown[][],
 *   n: number,
 *   bytes: number,
 *   more: { fetch(maxRows: number): Promise<{ n: number, rows: unknown[][], bytes: number }>, done(): boolean, close(): Promise<void> } | null,
 *   notes: string[]
 * }} DatabasePushResult
 */

/**
 * A connected database as the engine sees it: its tables by name (PostgreSQL's folding rules), reads of one table
 * with what can be pushed, and whole queries sent to it. Every read runs in the one snapshot the database was opened
 * in, so every pass of a query sees the same rows.
 *
 * Writes (P12) run on a write session beside the snapshot: `write` sends one statement whole, `transaction` a
 * script's BEGIN, COMMIT, ROLLBACK or SAVEPOINT; a commit makes the database `stale`, and `freshen` takes the new
 * snapshot. `writeTarget` says whether a name is the database's table, or a new one in one of its schemas.
 *
 * @typedef {{
 *   id: string,
 *   label: string,
 *   lookup(nameParts: { name: string, quoted: boolean }[]): object | null,
 *   tables(): object[],
 *   scan(request: DatabaseScanRequest): AsyncIterable<DatabaseBatch> & { report: DatabaseReadReport },
 *   pushQuery(model: object, resolve: (nameParts: object[]) => object | null, options: object): Promise<DatabasePushResult | null>,
 *   writeTarget?(nameParts: object[]): { schema: string, name: string, exists: boolean, rows: number | null } | null,
 *   write?(sql: string, options?: object): Promise<{ command: string, rows: number | null, committed: boolean, inTransaction: boolean, result: object | null }>,
 *   transaction?(sql: string): Promise<{ command: string, committed: boolean, inTransaction: boolean }>,
 *   inTransaction?(): boolean,
 *   rollbackOpen?(): Promise<boolean>,
 *   releaseSnapshot?(): void,
 *   freshen?(): Promise<void>,
 *   stale?: boolean
 * }} DatabaseSource
 */

/**
 * The reader a dataset part carries, or null for a parquet or delimited part, which the engine decodes itself.
 * @param {object | null | undefined} part
 * @returns {SourceReader | null}
 */
export function sourceReaderOf(part) {
  return part && part.reader ? part.reader : null;
}

/**
 * The database a dataset is a table of, or null for files.
 * @param {object | null | undefined} dataset
 * @returns {DatabaseSource | null}
 */
export function databaseOf(dataset) {
  return dataset && dataset.database ? dataset.database : null;
}
