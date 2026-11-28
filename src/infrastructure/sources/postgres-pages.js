/**
 * A database table's "row groups" (P8, decision 5): keyset pages by its primary key, or block-range pages by `ctid` for a
 * table without a single-column one. A page's row count is exact, found in one pass in the snapshot every later read
 * runs in, so a row's position inside its page is the same on every read: the engine can read a page in part, come
 * back for another column of the same rows, and read it again in a later pass. Statistics are exact where they come
 * from the page's own rows (its key bounds, the values of a page once read whole), and never from pg_stats, which is
 * sampled and only plans (page sizes).
 */

/** Rows per page at most: a parquet writer's default row group, so a Materialize writes one row group per page. */
export const PGS_PAGE_ROWS = 131072;
/** Bytes per page at most, decoded, so a page is a bounded read whatever the width of the table's rows. */
export const PGS_PAGE_BYTES = 64 * 1024 * 1024;

/**
 * Rows per page for rows of about `rowBytes` each: under PGS_PAGE_BYTES, never fewer than a screenful worth a round trip.
 * @param {number} rowBytes
 * @returns {number}
 */
export function pgsPageRowsFor(rowBytes) {
  const byBytes = Math.floor(PGS_PAGE_BYTES / Math.max(1, rowBytes));
  return Math.max(4096, Math.min(PGS_PAGE_ROWS, byBytes));
}

/**
 * Splits rows 1..total into pages of `pageRows`, from the key of each page's first and last row (what one pass over
 * the key in order reports: the rows numbered n with n % pageRows of 1 or 0, and the last row). Each page's row count
 * is exact, and so are its least and greatest key in the database's order.
 *
 * @param {{ n: number, key: unknown }[]} marks rows by their 1-based number in key order, ascending
 * @param {number} pageRows
 * @returns {{ rows: number, first: number, lo: unknown, hi: unknown }[]}
 */
export function pgsKeysetPages(marks, pageRows) {
  const pages = [];
  for (const m of marks) {
    const at = Math.floor((m.n - 1) / pageRows);
    if (!pages[at]) pages[at] = { first: at * pageRows + 1, last: 0, lo: undefined, hi: undefined };
    const page = pages[at];
    if (m.n === page.first) page.lo = m.key;
    if (m.n >= page.last) {
      page.last = m.n;
      page.hi = m.key;
    }
  }
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    if (!p || p.lo === undefined) throw new Error("keyset page " + (i + 1) + " has no first key: the marks do not cover every page");
    out.push({ rows: p.last - p.first + 1, first: p.first, lo: p.lo, hi: p.hi });
  }
  return out;
}

/**
 * Block-range pages from per-range row counts: range p covers blocks [p * blocks, (p + 1) * blocks); a range with no
 * rows is no page.
 *
 * @param {{ p: number, n: number }[]} counts
 * @param {number} blocks
 * @returns {{ rows: number, blockFrom: number, blockTo: number }[]}
 */
export function pgsBlockPages(counts, blocks) {
  return counts.filter((c) => c.n > 0).map((c) => ({ rows: c.n, blockFrom: c.p * blocks, blockTo: (c.p + 1) * blocks }));
}

/**
 * Blocks per block-range page, so a page holds about `pageRows` rows by the table's own estimates (pg_class: relpages
 * and reltuples, estimates that size the pages and never decide which rows are read).
 * @param {number} relpages
 * @param {number} reltuples
 * @param {number} pageRows
 */
export function pgsBlocksPerPage(relpages, reltuples, pageRows) {
  if (!(relpages > 0) || !(reltuples > 0)) return 1024;
  return Math.max(1, Math.ceil((pageRows * relpages) / reltuples));
}

/**
 * Exact statistics of one column of one page, from the values the page's own read returned, in the engine's value
 * space; null for a kind whose order the engine's pruning does not use (decimals, intervals, bytes, booleans).
 *
 * @param {unknown[]} values
 * @param {{ kind: string, decimal?: boolean, interval?: boolean }} spec
 * @returns {{ min: unknown, max: unknown, nullCount: number } | null}
 */
export function pgsValueStats(values, spec) {
  const usable = (spec.kind === "number" && !spec.decimal) || spec.kind === "temporal" || (spec.kind === "string" && !spec.interval);
  if (!usable) return null;
  let min = null, max = null, nulls = 0;
  for (const v of values) {
    if (v === null || v === undefined) { nulls++; continue; }
    if (typeof v === "number" && v !== v) return null;
    if (min === null || v < min) min = v;
    if (max === null || v > max) max = v;
  }
  return { min, max, nullCount: nulls };
}
