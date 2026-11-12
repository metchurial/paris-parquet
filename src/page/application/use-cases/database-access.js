/**
 * How a query reads a database table (P8, decision 5; docs/engine/key-first-execution.md §5 "The database source"): the
 * decisions, kept apart from the SQL that carries them out so each is a fact a test can name.
 *
 * - A query whose every table is in one database is sent there whole.
 * - A database table joined with a file is read through the file side's keys: a small key set as `= ANY($1)`, a larger
 *   one in batches when an index leads with the key column, else the range the keys span, else the whole table, which
 *   only a read that holds nothing of it (an aggregate folding rows as they arrive, or a join dropping rows without a
 *   partner) or that fits the budget may do.
 */

/** Keys per `= ANY($1)` statement: one array parameter of this many values stays a few hundred kB on the wire. */
export const DB_ANY_KEYS = 10000;

/** At most this many `= ANY($1)` statements for one key set; past it the keys are read as the range they span. */
export const DB_ANY_STATEMENTS = 100;

/**
 * The database every table of a query is in, when they all are in the same one; null when one of them is a file, a
 * session table or another database's, and the query runs here.
 *
 * @param {({ database?: object | null } | null)[]} entries what each table name of the query resolved to
 * @returns {object | null}
 */
export function pushTargetOf(entries) {
  if (!entries.length) return null;
  const db = entries[0] && entries[0].database;
  if (!db) return null;
  return entries.every((e) => e && e.database === db) ? db : null;
}

/**
 * How to read a database table through a join's keys from the other side.
 *
 * @param {{ keys: number, indexed: boolean, tableRows: number, range?: { lo: unknown, hi: unknown } | null }} facts
 *   `keys` distinct key values; `indexed` whether an index leads with the key column; `tableRows` the table's estimated
 *   rows (pg_class.reltuples: an estimate, good for this choice and never for skipping data)
 * @returns {{ mode: "none" } | { mode: "any", statements: number, perStatement: number } | { mode: "range", lo: unknown, hi: unknown } | { mode: "scan" }}
 */
export function chooseKeyAccess(facts) {
  const { keys, indexed, tableRows } = facts;
  if (keys <= 0) return { mode: "none" };
  if (keys <= DB_ANY_KEYS) return { mode: "any", statements: 1, perStatement: keys };
  const statements = Math.ceil(keys / DB_ANY_KEYS);
  /* without an index every statement is a scan of the table, and with one a lookup per key: batches pay off only while
     the keys are a small share of the rows, where the index skips most of them */
  if (indexed && statements <= DB_ANY_STATEMENTS && keys * 4 <= Math.max(1, tableRows)) return { mode: "any", statements, perStatement: DB_ANY_KEYS };
  if (facts.range) return { mode: "range", lo: facts.range.lo, hi: facts.range.hi };
  return { mode: "scan" };
}

/**
 * Why reading every row of a table would break the budget, with the numbers, or null when it fits.
 *
 * @param {{ name: string, rows: number, rowBytes: number, budget: number }} facts
 * @returns {string | null}
 */
export function wholeReadRefusal(facts) {
  const bytes = facts.rows * facts.rowBytes;
  if (bytes <= facts.budget) return null;
  return "reading every row of " + facts.name + " (about " + Math.round(facts.rows).toLocaleString("en-US") + " rows) would hold about " +
    dbBytesText(bytes) + " once decoded, over this page's " + dbBytesText(facts.budget) + " memory budget; add a WHERE, a join to a file, or an aggregate";
}

/** A byte count as kB, MB or GB, the way the run report writes sizes. */
export function dbBytesText(n) {
  const mb = 1024 * 1024;
  return n >= 1024 * mb ? (n / (1024 * mb)).toFixed(1) + " GB" : n >= mb ? Math.round(n / mb) + " MB" : Math.max(1, Math.round(n / 1024)) + " kB";
}
