/**
 * How the page's sessions start (P8, decision 4): read-only, repeatable read, with time limits, and able to share one
 * snapshot across connections so every pass of a query sees the same data. Read-only guards against accidents; it is
 * not a security boundary, which is why the connection dialog recommends a read-only role.
 *
 * A database's write session (P12, decision 1) has the same time limits and no transaction of its own: each statement
 * commits on its own (autocommit) unless a script's BEGIN opened one, at READ COMMITTED, PostgreSQL's default.
 */

/** A snapshot id as pg_export_snapshot() returns it, such as 00000003-0000001B-1. */
const PG_SNAPSHOT_ID = /^[0-9A-F]+-[0-9A-F]+(-[0-9]+)?$/i;

/**
 * Sets the session's time limits and opens `BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ`, optionally importing a
 * snapshot exported by another session (`SET TRANSACTION SNAPSHOT`, which must come first in the transaction).
 *
 * @param {import("./connection.js").PgConnection} conn
 * @param {{ statementTimeoutMs?: number, idleInTransactionTimeoutMs?: number, snapshot?: string }} [options]
 *   timeouts in milliseconds, 0 for none; defaults 5 minutes per statement and 10 minutes idle in a transaction
 */
export async function pgBeginReadOnly(conn, options = {}) {
  await pgSessionLimits(conn, options);
  let begin = "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ";
  if (options.snapshot !== undefined) {
    /* the id goes into SQL text, so it must be exactly the server's format and nothing more */
    if (!PG_SNAPSHOT_ID.test(options.snapshot)) throw new Error("not a snapshot id: " + options.snapshot);
    begin += "; SET TRANSACTION SNAPSHOT '" + options.snapshot + "'";
  }
  await conn.simpleQuery(begin);
}

/**
 * Sets a session's time limits: `statement_timeout` and `idle_in_transaction_session_timeout`, so neither a statement
 * nor a transaction left open holds the server for long. What a write session is given, and every read session.
 *
 * @param {import("./connection.js").PgConnection} conn
 * @param {{ statementTimeoutMs?: number, idleInTransactionTimeoutMs?: number }} [options]
 *   timeouts in milliseconds, 0 for none; defaults 5 minutes per statement and 10 minutes idle in a transaction
 */
export async function pgSessionLimits(conn, options = {}) {
  const statement = options.statementTimeoutMs ?? 300000;
  const idle = options.idleInTransactionTimeoutMs ?? 600000;
  if (!Number.isInteger(statement) || statement < 0 || !Number.isInteger(idle) || idle < 0) throw new Error("timeouts are whole milliseconds, 0 for none");
  await conn.simpleQuery("SET statement_timeout = " + statement + "; SET idle_in_transaction_session_timeout = " + idle);
}

/**
 * The row count a command tag reports (`INSERT 0 3`, `UPDATE 12`, `SELECT 5` of a CREATE TABLE AS, `COPY 10`), or null
 * for a tag without one (`CREATE TABLE`, `DROP TABLE`, `TRUNCATE TABLE`).
 *
 * @param {string} tag
 * @returns {number | null}
 */
export function pgCommandRows(tag) {
  const m = /^(?:INSERT \d+|UPDATE|DELETE|MERGE|SELECT|COPY|MOVE|FETCH) (\d+)$/.exec(String(tag || ""));
  return m ? Number(m[1]) : null;
}

/**
 * Exports the current transaction's snapshot, for other sessions to import with `pgBeginReadOnly({ snapshot })`. It
 * stays importable while this transaction is open.
 *
 * @param {import("./connection.js").PgConnection} conn
 * @returns {Promise<string>}
 */
export async function pgExportSnapshot(conn) {
  if (conn.transactionStatus !== "T") throw new Error("a snapshot is exported from inside a transaction");
  const [result] = await conn.simpleQuery("SELECT pg_export_snapshot()");
  return /** @type {string} */ (result.rows[0][0]);
}

/**
 * Ends the transaction `pgBeginReadOnly` opened. Read-only, so there is nothing to keep: it rolls back.
 * @param {import("./connection.js").PgConnection} conn
 */
export async function pgEnd(conn) {
  await conn.simpleQuery("ROLLBACK");
}
