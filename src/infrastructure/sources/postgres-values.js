/**
 * What a connected database says about a column's values, for the SQL box's suggestions, cheapest
 * first and every read bounded:
 *
 * - `pgsColumnStats`: the planner's statistics (`pg_stats`: the most common values and their frequencies, the
 *   number of distinct values, the histogram's bounds, the null fraction), which ANALYZE has sampled already, with
 *   whether the session may read each column (`has_column_privilege`). One statement per table and snapshot.
 * - `pgsPrefixValues`: the values starting with a typed prefix, most frequent first, by one grouped query under a
 *   statement timeout of its own, over a TABLESAMPLE past a size, with the conditions already written (the values in
 *   scope) added. Only for a column the session may read.
 * - `pgsDistinctValues`: a column's distinct values, for a table small enough to have them all (a join's evidence).
 * - `pgsForeignKeys`: the foreign keys the catalog declares, for a join's ON.
 *
 * Each reads through `PgDatabase.assistRead`: in the shared snapshot, read-only, and cancelled by the next keystroke.
 */

import { pgsIdent, pgsLiteral, pgsTableName } from "./postgres-sql.js";

/** A prefix query past this many estimated rows reads a sample of the table's blocks, about this many rows' worth. */
export const PGS_SAMPLE_ROWS = 1000000;
/** How long a prefix query may run before the server stops it, ms: the suggestion is dropped rather than late. */
export const PGS_PREFIX_MS = 150;
/** A table with at most this many rows has its key column's distinct values read whole for a join's evidence. */
export const PGS_DISTINCT_ROWS = 50000;

/**
 * The elements of an array's text form (`{Paris,"New York",NULL}`) as strings (null for NULL); one level, as pg_stats'
 * anyarray columns are.
 * @param {string | null} text
 * @returns {(string | null)[]}
 */
export function pgsArrayText(text) {
  if (text === null || text === undefined) return [];
  const s = String(text);
  if (s[0] !== "{" || s[s.length - 1] !== "}") return [];
  const out = [];
  let i = 1;
  while (i < s.length - 1) {
    if (s[i] === '"') {
      let v = "";
      i++;
      while (i < s.length && s[i] !== '"') { if (s[i] === "\\") i++; v += s[i++]; }
      i++;
      out.push(v);
    } else {
      let j = i;
      while (j < s.length - 1 && s[j] !== ",") j++;
      const v = s.slice(i, j);
      out.push(v === "NULL" ? null : v);
      i = j;
    }
    if (s[i] === ",") i++;
  }
  return out;
}

/**
 * The planner's statistics of a table's columns, by name: `nullFrac`, `nDistinct` (negative: a fraction of the rows),
 * `mcv` [{ value, freq }] (values as text), `histogram` [value] (text, ascending), and `readable`, whether the session
 * may read the column. A column ANALYZE has not seen has no statistics but still says whether it is readable.
 * @param {import("./postgres-database.js").PgDatabase} db
 * @param {{ oid: number | string, schema: string, name: string }} relation
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<Map<string, { readable: boolean, nullFrac: number | null, nDistinct: number | null, mcv: { value: string | null, freq: number }[], histogram: (string | null)[] }> | null>}
 */
export async function pgsColumnStats(db, relation, options = {}) {
  const oid = Number(relation.oid);
  if (!Number.isInteger(oid) || oid <= 0) return null;
  const got = await db.assistRead(`SELECT a.attname, has_column_privilege(${oid}::oid, a.attnum, 'SELECT'), s.null_frac::float8, s.n_distinct::float8,
  s.most_common_vals::text, s.most_common_freqs::text, s.histogram_bounds::text
FROM pg_attribute a LEFT JOIN pg_stats s ON s.schemaname = ${pgsLiteral(relation.schema)} AND s.tablename = ${pgsLiteral(relation.name)} AND s.attname = a.attname
WHERE a.attrelid = ${oid}::oid AND a.attnum > 0 AND NOT a.attisdropped`, { timeoutMs: 2000, signal: options.signal });
  if (!got) return null;
  const [names, readable, nullFrac, nDistinct, mcv, freqs, hist] = got.columns;
  const out = new Map();
  for (let i = 0; i < got.n; i++) {
    const vals = pgsArrayText(mcv[i]), fs = pgsArrayText(freqs[i]).map(Number);
    out.set(String(names[i]), {
      readable: readable[i] === true || readable[i] === "t",
      nullFrac: nullFrac[i] === null ? null : Number(nullFrac[i]),
      nDistinct: nDistinct[i] === null ? null : Number(nDistinct[i]),
      mcv: vals.map((value, k) => ({ value, freq: fs[k] || 0 })),
      histogram: pgsArrayText(hist[i]),
    });
  }
  return out;
}

/** `text` with LIKE's own characters escaped, for a pattern that starts with it. */
const pgsLikePrefix = (text) => String(text).replace(/[\\%_]/g, "\\$&") + "%";

/** A condition already written, as SQL over the table's own columns: `col = 'v'` or `col = 3`; null when it cannot be one. */
function pgsCondition(columns, c) {
  const col = columns.find((x) => x.name === c.column) || columns.find((x) => x.name.toLowerCase() === String(c.column).toLowerCase());
  if (!col) return null;
  if (typeof c.value === "number") return Number.isFinite(c.value) ? pgsIdent(col.name) + "::text = " + pgsLiteral(String(c.value)) : null;
  return pgsIdent(col.name) + "::text = " + pgsLiteral(c.value);
}

/**
 * The values of a column that start with `prefix` (case-insensitive), most frequent first, with their counts: one
 * read-only grouped query in the snapshot, `scope` (the equality conditions already written on the same table) added,
 * a block sample past PGS_SAMPLE_ROWS estimated rows (counts scaled back up), stopped by the server after
 * `timeoutMs`. Null when it was cancelled, timed out, or the column may not be read.
 * @param {import("./postgres-database.js").PgDatabase} db
 * @param {{ schema: string, name: string, reltuples: number, columns: { name: string }[] }} relation
 * @param {string} column
 * @param {string} prefix
 * @param {{ scope?: { column: string, value: string | number }[], limit?: number, timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ values: { value: string, count: number }[], sampled: number | null, ms: number } | null>}
 */
export async function pgsPrefixValues(db, relation, column, prefix, options = {}) {
  const col = relation.columns.find((c) => c.name === column);
  if (!col) return null;
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));
  const rows = Number(relation.reltuples) || 0;
  const pct = rows > PGS_SAMPLE_ROWS ? Math.max(0.01, Math.min(100, (100 * PGS_SAMPLE_ROWS) / rows)) : null;
  const where = [pgsIdent(col.name) + " IS NOT NULL"];
  const like = prefix ? "::text ILIKE " + pgsLiteral(pgsLikePrefix(prefix)) + " ESCAPE '\\'" : null;
  const scope = (options.scope || []).map((c) => pgsCondition(relation.columns, c)).filter(Boolean);
  const from = pgsTableName(relation) + (pct ? " TABLESAMPLE SYSTEM (" + pct.toFixed(4) + ")" : "");
  /* in scope, the rows the conditions keep are counted too, so a value's share is of them, not of the prefix's matches */
  const sql = scope.length
    ? "SELECT v, n, total FROM (SELECT " + pgsIdent(col.name) + "::text AS v, count(*)::float8 AS n, sum(count(*)) OVER ()::float8 AS total FROM " + from +
      " WHERE " + [...where, ...scope].join(" AND ") + " GROUP BY 1) g" + (like ? " WHERE v" + like : "") + " ORDER BY 2 DESC, 1 LIMIT " + limit
    : "SELECT " + pgsIdent(col.name) + "::text, count(*)::float8 FROM " + from + " WHERE " + [...where, ...(like ? [pgsIdent(col.name) + like] : [])].join(" AND ") + " GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT " + limit;
  const began = performance.now();
  let got;
  try {
    got = await db.assistRead(sql, { timeoutMs: options.timeoutMs ?? PGS_PREFIX_MS, signal: options.signal });
  } catch (_e) {
    return null;                                     /* a timeout (57014) or a refusal: no values rather than late ones */
  }
  if (!got) return null;
  const scale = pct ? 100 / pct : 1;
  const values = [];
  for (let i = 0; i < got.n; i++) values.push({ value: String(got.columns[0][i]), count: Math.round(Number(got.columns[1][i]) * scale) });
  const total = scope.length && got.n ? Math.round(Number(got.columns[2][0]) * scale) : null;
  return { values, sampled: pct, ms: performance.now() - began, total };
}

/**
 * Every distinct value of a column, as text, for a table of at most PGS_DISTINCT_ROWS estimated rows (null past it,
 * or when the read was refused or stopped).
 * @param {import("./postgres-database.js").PgDatabase} db
 * @param {{ schema: string, name: string, reltuples: number }} relation
 * @param {string} column
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<string[] | null>}
 */
export async function pgsDistinctValues(db, relation, column, options = {}) {
  if (!(Number(relation.reltuples) <= PGS_DISTINCT_ROWS)) return null;
  try {
    const got = await db.assistRead("SELECT DISTINCT " + pgsIdent(column) + "::text FROM " + pgsTableName(relation) + " WHERE " + pgsIdent(column) + " IS NOT NULL LIMIT " + (PGS_DISTINCT_ROWS + 1),
      { timeoutMs: options.timeoutMs ?? 2000, signal: options.signal });
    return got ? got.columns[0].map(String) : null;
  } catch (_e) {
    return null;
  }
}

/**
 * The foreign keys the catalog declares, each one table's columns referencing another's, by schema and name.
 * @param {import("./postgres-database.js").PgDatabase} db
 * @returns {Promise<{ schema: string, table: string, columns: string[], refSchema: string, refTable: string, refColumns: string[] }[]>}
 */
export async function pgsForeignKeys(db) {
  const got = await db.assistRead(`SELECT n.nspname, c.relname, rn.nspname, rc.relname,
  (SELECT array_agg(a.attname ORDER BY k.i)::text FROM unnest(f.conkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = k.n),
  (SELECT array_agg(a.attname ORDER BY k.i)::text FROM unnest(f.confkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = f.confrelid AND a.attnum = k.n)
FROM pg_constraint f JOIN pg_class c ON c.oid = f.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_class rc ON rc.oid = f.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
WHERE f.contype = 'f' AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'`, { timeoutMs: 2000 });
  if (!got) return [];
  const out = [];
  for (let i = 0; i < got.n; i++) {
    out.push({ schema: String(got.columns[0][i]), table: String(got.columns[1][i]), refSchema: String(got.columns[2][i]), refTable: String(got.columns[3][i]),
      columns: pgsArrayText(got.columns[4][i]).map(String), refColumns: pgsArrayText(got.columns[5][i]).map(String) });
  }
  return out;
}
