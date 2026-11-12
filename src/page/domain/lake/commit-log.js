// How long a table's commit log keeps its entries. Every commit is logged under its id so that a commit sent
// again after its answer was lost is found there and not applied twice (inline-part.js). That need is short: a writer
// sends a commit again within seconds of losing its answer (infrastructure/iceberg/commit.js gives up after about
// three), and never later. So the log keeps each entry for a retry span, an hour by default, far longer than any
// resend, and maintenance (`expire`) removes what is older. The newest entry always stays: it holds the table's
// version, which the next commit counts on from.

/** How long a log keeps its entries when maintenance is not told otherwise: an hour. */
export const COMMIT_LOG_WINDOW_MS = 60 * 60 * 1000;

/**
 * The entries of one table's log that maintenance removes: those committed more than `windowMs` before `now`, except
 * the newest. The stores keep this rule; PostgreSQL's runs it in SQL, and its tests hold it to this one.
 *
 * @template {{ version: number, at: number }} E
 * @param {E[]} entries the log, in any order; `at` is when each was committed, in milliseconds
 * @param {number} now
 * @param {number} [windowMs]
 * @returns {E[]}
 */
export function commitLogExpired(entries, now, windowMs = COMMIT_LOG_WINDOW_MS) {
  if (!(windowMs >= 0)) throw new Error(`a commit log keeps its entries for a number of milliseconds from 0, not ${windowMs}`);
  const newest = entries.reduce((m, e) => Math.max(m, e.version), 0);
  return entries.filter((e) => e.version < newest && e.at < now - windowMs);
}
