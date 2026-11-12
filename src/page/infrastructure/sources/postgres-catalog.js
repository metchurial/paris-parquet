/**
 * What a connected database holds, read once from its catalog when the connection opens: every table, view and
 * materialized view the session can see outside the system schemas, its columns with their types (a domain by its base
 * type), its single-column primary key (what its keyset pages go by) and the columns an index leads with (what makes
 * a large key set worth reading by `= ANY`). Row counts and widths are pg_class's and pg_stats' estimates: they plan
 * page sizes and choices, and never decide which rows are read.
 */

import { pgsColumnWidth } from "./postgres-dataset.js";
import { pgSourceSpec } from "./postgres-types.js";

/* a partitioned table keeps no row estimate or size of its own (its partitions do): its rows and size are its leaves',
   the rows -1 (not known) while no leaf has been analyzed, and 0 for one with no partitions at all */
const PGS_TABLES = `SELECT c.oid, n.nspname, c.relname, c.relkind,
  CASE WHEN c.relkind = 'p' THEN (SELECT CASE WHEN count(*) = 0 THEN 0 WHEN count(*) FILTER (WHERE l.reltuples >= 0) = 0 THEN -1
      ELSE sum(l.reltuples) FILTER (WHERE l.reltuples >= 0) END FROM pg_partition_tree(c.oid) t JOIN pg_class l ON l.oid = t.relid WHERE t.isleaf)
    ELSE c.reltuples END::float8, c.relpages::bigint,
  CASE WHEN c.relkind IN ('r', 'm') THEN pg_total_relation_size(c.oid)
    WHEN c.relkind = 'p' THEN COALESCE((SELECT sum(pg_total_relation_size(t.relid)) FROM pg_partition_tree(c.oid) t WHERE t.isleaf), 0) ELSE 0 END,
  c.relkind IN ('r', 'p') AND has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE')
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
  AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
ORDER BY n.nspname, c.relname`;

const PGS_COLUMNS = `SELECT a.attrelid, a.attnum, a.attname,
  CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE a.atttypid END,
  CASE WHEN t.typtype = 'd' THEN t.typtypmod ELSE a.atttypmod END,
  format_type(CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE a.atttypid END, CASE WHEN t.typtype = 'd' THEN t.typtypmod ELSE a.atttypmod END),
  a.attnotnull, s.avg_width
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid
LEFT JOIN pg_stats s ON s.schemaname = n.nspname AND s.tablename = c.relname AND s.attname = a.attname
WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
  AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
ORDER BY a.attrelid, a.attnum`;

const PGS_KEYS = "SELECT conrelid, conkey::text FROM pg_constraint WHERE contype = 'p'";
const PGS_INDEXED = "SELECT indrelid, indkey[0] FROM pg_index WHERE indisvalid AND indkey[0] > 0";
const PGS_SEARCH_PATH = "SELECT current_database(), array_to_json(current_schemas(false))::text";
/* every schema outside the system's, an empty one too: a write may create the first table of one (P12, decision 2) */
const PGS_SCHEMAS = "SELECT nspname FROM pg_namespace WHERE nspname <> 'information_schema' AND nspname NOT LIKE 'pg\\_%' ORDER BY 1";

/** Types the client reads as text in the engine compare as written (unlike char(n), json and the rest). */
const PGS_PLAIN_TEXT = new Set(["text", "character varying", "name"]);

/**
 * Reads the catalog through a connection in the database's snapshot.
 *
 * @param {import("../postgres/connection.js").PgConnection} conn
 * @returns {Promise<{ tables: object[], searchPath: string[], database: string, schemas: string[] }>}
 */
export async function pgsLoadCatalog(conn) {
  const [schemas] = await conn.simpleQuery(PGS_SCHEMAS);
  const [tables] = await conn.simpleQuery(PGS_TABLES);
  const [columns] = await conn.simpleQuery(PGS_COLUMNS);
  const [keys] = await conn.simpleQuery(PGS_KEYS);
  const [indexed] = await conn.simpleQuery(PGS_INDEXED);
  const [path] = await conn.simpleQuery(PGS_SEARCH_PATH);
  const byOid = new Map();
  const out = [];
  for (const r of tables.rows) {
    const t = {
      oid: r[0], schema: r[1], name: r[2], kind: r[3], reltuples: Number(r[4]), relpages: Number(r[5]), bytes: Number(r[6]), writable: r[7] === "t",
      columns: [], key: null, indexed: new Set(), attnums: new Map(),
    };
    byOid.set(t.oid, t);
    out.push(t);
  }
  for (const r of columns.rows) {
    const t = byOid.get(r[0]);
    if (!t) continue;
    const oid = Number(r[3]), typmod = Number(r[4]), typeName = r[5];
    const spec = pgSourceSpec(oid, typmod, typeName);
    const base = typeName.replace(/\(.*$/, "");
    const col = { name: r[2], attnum: Number(r[1]), oid, typmod, typeName, notNull: r[6] === "t", spec, plainText: spec.kind === "string" && PGS_PLAIN_TEXT.has(base), width: pgsColumnWidth(spec, Number(r[7] || 0)) };
    t.columns.push(col);
    t.attnums.set(col.attnum, col);
  }
  for (const r of keys.rows) {
    const t = byOid.get(r[0]);
    const nums = String(r[1]).replace(/[{}]/g, "").split(",").filter(Boolean).map(Number);
    if (!t || nums.length !== 1) continue;
    const col = t.attnums.get(nums[0]);
    if (col) t.key = { name: col.name, type: col.typeName };
  }
  for (const r of indexed.rows) {
    const t = byOid.get(r[0]);
    const col = t ? t.attnums.get(Number(r[1])) : null;
    if (col) t.indexed.add(col.name);
  }
  for (const t of out) delete t.attnums;
  return { tables: out, searchPath: JSON.parse(path.rows[0][1]), database: path.rows[0][0], schemas: schemas.rows.map((r) => String(r[0])) };
}
