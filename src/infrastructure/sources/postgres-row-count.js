/**
 * How many rows a database table shows, in the Databases section, on Datasets and on its repository page: its exact
 * `count(*)` in the page's snapshot when the page has one, else PostgreSQL's estimate, marked as one.
 *
 * The estimate is `pg_stat_all_tables.n_live_tup` when `n_mod_since_analyze` counts a change since the table's last
 * ANALYZE (a change after a later VACUUM is counted there too; n_live_tup moves with every committed insert and delete),
 * else `pg_class.reltuples` (set by the last ANALYZE or VACUUM), and none while neither says (reltuples -1 and no
 * change counted). A partitioned table's are its leaves'.
 *
 * A table is counted when the role may SELECT it and its estimate and its heap are within PGS_ROW_COUNT's bounds: the
 * counts of a schema go in few statements, each under a statement timeout, so a slow server leaves the estimates.
 */

import { pgsTableName } from "./postgres-sql.js";

/**
 * The bounds of an exact count. On PostgreSQL 18 (2 parallel workers, 128 MB shared_buffers) `count(*)` of a 1,000,000
 * row table of 35 MB takes 50 to 280 ms, of one of 117 MB 100 to 260 ms, of one of 412 MB 170 to 610 ms (warm to
 * cold); a statement holds tables up to ROWS rows and HEAP_BYTES of heap in all, a few hundred milliseconds, well
 * under TIMEOUT_MS.
 * @enum {number}
 */
export const PGS_ROW_COUNT = Object.freeze({
  /** a table whose estimate is above this many rows shows the estimate */
  ROWS: 1000000,
  /** a table whose heap is above this many bytes shows the estimate */
  HEAP_BYTES: 128 * 1024 * 1024,
  /** the statement_timeout of one count statement, in milliseconds */
  TIMEOUT_MS: 2000,
  /** tables one count statement reads at most */
  PER_STATEMENT: 100,
});

/**
 * What a relation's rows are judged by, as SQL over `pg_class c` and `pg_namespace n` (with PGS_ROW_FACTS_JOIN in the
 * FROM): reltuples (a partitioned table's leaves', -1 while none was analyzed, 0 with no partitions), n_live_tup,
 * n_mod_since_analyze, the heap's bytes, and whether this role may count it (a table, a partitioned table or a
 * populated materialized view it may SELECT, in a schema it may use). Five columns, as text, read by pgsRowFacts.
 */
export const PGS_ROW_FACTS = `(CASE WHEN c.relkind <> 'p' THEN c.reltuples WHEN rf.leaves = 0 THEN 0 WHEN rf.known = 0 THEN -1 ELSE rf.tuples END)::float8::text,
  rf.live::text, rf.changed::text, rf.heap::text,
  (c.relkind IN ('r', 'p') OR (c.relkind = 'm' AND c.relispopulated)) AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')`;

/**
 * The join PGS_ROW_FACTS reads from, as `rf`: the relation's own statistics, or its leaves' summed for a partitioned
 * table, each by the statistics functions of one relation (no scan of pg_stat_all_tables); `rf.bytes` is their total
 * size with indexes and TOAST. The leaves are found through pg_inherits, which locks nothing (pg_partition_tree would
 * hold a lock on every partition until the transaction ends).
 */
export const PGS_ROW_FACTS_JOIN = `LEFT JOIN LATERAL (WITH RECURSIVE parts(relid) AS (
      SELECT i.inhrelid FROM pg_inherits i WHERE c.relkind = 'p' AND i.inhparent = c.oid
      UNION ALL SELECT i.inhrelid FROM pg_inherits i JOIN parts ON i.inhparent = parts.relid)
    SELECT count(*) AS leaves, count(*) FILTER (WHERE l.reltuples >= 0) AS known, sum(l.reltuples) FILTER (WHERE l.reltuples >= 0) AS tuples,
      sum(pg_stat_get_live_tuples(l.oid)) AS live, sum(pg_stat_get_mod_since_analyze(l.oid)) AS changed, sum(pg_relation_size(l.oid)) AS heap,
      sum(pg_total_relation_size(l.oid)) AS bytes
    FROM (SELECT c.oid AS relid WHERE c.relkind IN ('r', 'm') UNION ALL SELECT parts.relid FROM parts) x JOIN pg_class l ON l.oid = x.relid
    WHERE l.relkind <> 'p') rf ON true`;

/**
 * Reads PGS_ROW_FACTS' five values.
 * @param {unknown[]} values reltuples, live, changed, heap and countable, as text (null where the server sent NULL)
 * @returns {{ reltuples: number, live: number | null, changed: number, heap: number, countable: boolean }}
 */
export function pgsRowFacts(values) {
  const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
  const [reltuples, live, changed, heap, countable] = values;
  return { reltuples: num(reltuples) ?? -1, live: num(live), changed: num(changed) ?? 0, heap: num(heap) ?? 0, countable: countable === "t" || countable === true || countable === "true" };
}

/**
 * Returns PostgreSQL's estimate of a relation's rows: n_live_tup when n_mod_since_analyze counts a change since the
 * last ANALYZE, else reltuples, rounded; null when neither knows (reltuples -1 and no change counted).
 * @param {{ reltuples: number, live: number | null, changed: number }} f
 * @returns {number | null}
 */
export function pgsRowEstimate(f) {
  if (f.changed > 0 && f.live !== null && f.live >= 0) return Math.round(f.live);
  return f.reltuples >= 0 ? Math.round(f.reltuples) : null;
}

/**
 * Returns whether a relation is counted exactly: one this role may count whose estimate (none counts as 0) and heap are
 * within PGS_ROW_COUNT's bounds, or one the page asked to count again (`again`: it wrote to it) whatever its size.
 * @param {{ reltuples: number, live: number | null, changed: number, heap: number, countable: boolean }} f
 * @param {boolean} [again]
 * @returns {boolean}
 */
export function pgsCountsExactly(f, again = false) {
  if (!f.countable) return false;
  if (again) return true;
  return (pgsRowEstimate(f) ?? 0) <= PGS_ROW_COUNT.ROWS && f.heap <= PGS_ROW_COUNT.HEAP_BYTES;
}

/**
 * Returns the rows a relation shows: its exact count when there is one, else its estimate; null with neither.
 * @param {number | null | undefined} exact
 * @param {number | null} estimate
 * @returns {{ rows: number, exact: boolean } | null}
 */
export function pgsRowsShown(exact, estimate) {
  if (typeof exact === "number" && exact >= 0) return { rows: exact, exact: true };
  return estimate === null || estimate === undefined ? null : { rows: estimate, exact: false };
}

/**
 * Returns the statements that count a schema's tables: a few tables each, up to PGS_ROW_COUNT.HEAP_BYTES of heap and
 * PGS_ROW_COUNT.PER_STATEMENT tables, the smallest first; a table larger than that alone. Each statement's rows are
 * `(i, count)`, `i` the table's place in its `names`.
 * @param {string} schema
 * @param {{ name: string, heap: number }[]} tables
 * @returns {{ sql: string, names: string[] }[]}
 */
export function pgsCountStatements(schema, tables) {
  const sorted = tables.slice().sort((a, b) => a.heap - b.heap || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out = [];
  let names = [], heap = 0;
  const flush = () => {
    if (!names.length) return;
    const sql = names.map((name, i) => "SELECT " + i + ", count(*) FROM " + pgsTableName({ schema, name })).join(" UNION ALL ");
    out.push({ sql, names });
    names = [];
    heap = 0;
  };
  for (const t of sorted) {
    if (names.length && (heap + t.heap > PGS_ROW_COUNT.HEAP_BYTES || names.length >= PGS_ROW_COUNT.PER_STATEMENT)) flush();
    names.push(t.name);
    heap += t.heap;
  }
  flush();
  return out;
}
