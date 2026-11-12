/**
 * The decisions about writing a connected database (P12): which targets the page refuses before sending, which
 * statements ask first, how a transaction of a script moves, and what a write's line under the editor says. Pure: the
 * write itself runs in PostgreSQL (sources/postgres-database.js).
 */

/**
 * The schema of the shared tables' catalog, the metastore (P10, decision 2). It is written only by the shared-tables engine
 * (P12, decision 9); the Databases section does not list it, since its tables are shown under Shared data.
 */
export const DB_METASTORE_SCHEMA = "iceberg";

/**
 * Why the general write path refuses a target, before sending it, or null when it does not. PostgreSQL is the real
 * guard (deploy/catalog/writes.sql); this says the reason plainly, for every role, the master role too.
 *
 * @param {string} schema the target's schema, as PostgreSQL folds it
 * @param {string} table
 * @returns {string | null}
 */
export function dbMetastoreRefusal(schema, table) {
  if (schema !== DB_METASTORE_SCHEMA) return null;
  return "the schema " + DB_METASTORE_SCHEMA + " is the shared tables' catalog: it is written only by the shared-tables engine, never by a statement" +
    ". Write to a shared table by its name, lake.<namespace>.<table>" + (table ? "; " + table + " is one of the catalog's own tables" : "");
}

/**
 * The line under the editor for a write PostgreSQL ran (P12, decision 10): the command and its row count, the table, and
 * whether it committed. `UPDATE 12 in sales.orders (committed)`; a CREATE TABLE … AS says the rows it made.
 *
 * @param {{ command: string, rows: number | null, table: string, committed: boolean, inTransaction: boolean, returned?: number, dropped?: number }} w
 * @returns {string}
 */
export function dbWriteLine(w) {
  const tag = String(w.command || "").trim();
  const verb = tag.replace(/\s+\d+(\s+\d+)?$/, "");
  const rows = w.rows === null || w.rows === undefined ? "" : " " + w.rows.toLocaleString("en-US");
  const what = verb === "SELECT" ? "CREATE TABLE AS" + rows + (w.rows === 1 ? " row" : " rows") + " in " : verb === "INSERT" || verb === "UPDATE" || verb === "DELETE" || verb === "MERGE" || verb === "COPY" ? verb + rows + " in " : verb + " ";
  const when = w.committed ? "committed" : w.inTransaction ? "in the open transaction, not committed yet" : "not committed";
  const back = w.returned !== undefined ? "; " + w.returned.toLocaleString("en-US") + " row" + (w.returned === 1 ? "" : "s") + " returned" + (w.dropped ? ", " + w.dropped.toLocaleString("en-US") + " more not kept" : "") : "";
  return what + w.table + " (" + when + ")" + back;
}

/** A name as PostgreSQL reads it quoted: `"Order Lines"`. @param {string} name */
export const dbIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';

/**
 * The PostgreSQL column type a page column becomes when its rows are loaded into a database (P12, decision 3): the
 * type a CREATE TABLE … AS declares (`sql`), and the binary form COPY sends it in (`copy`). The reverse of
 * sources/postgres-types.js: integers keep their width, a decimal its precision and scale, text its declared length,
 * a timestamp whether it is in UTC. Null for a type with no column type here (an array), which the load refuses by
 * name.
 *
 * @param {{ t: string, p?: number | null, s?: number | null, n?: number | null, fixed?: boolean, utc?: boolean }} type
 * @returns {{ sql: string, copy: string } | null}
 */
export function dbColumnTypeOf(type) {
  switch (type && type.t) {
    case "boolean": return { sql: "boolean", copy: "bool" };
    case "smallint": return { sql: "smallint", copy: "int2" };
    case "int": return { sql: "integer", copy: "int4" };
    case "bigint": return { sql: "bigint", copy: "int8" };
    case "float": return { sql: "real", copy: "float4" };
    case "double": return { sql: "double precision", copy: "float8" };
    case "decimal": return { sql: type.p ? "numeric(" + type.p + "," + (type.s ?? 0) + ")" : "numeric", copy: "numeric" };
    case "string": return { sql: type.n ? (type.fixed ? "character(" : "character varying(") + type.n + ")" : "text", copy: "text" };
    case "null": return { sql: "text", copy: "text" };
    case "date": return { sql: "date", copy: "date" };
    case "time": return { sql: "time", copy: "time" };
    case "timestamp": return type.utc ? { sql: "timestamp with time zone", copy: "timestamptz" } : { sql: "timestamp", copy: "timestamp" };
    case "interval": return { sql: "interval", copy: "interval" };
    case "binary": return { sql: "bytea", copy: "bytea" };
    default: return null;
  }
}

/**
 * Which of a script's statements ask before they run (P12, decision 7): an UPDATE or DELETE with no WHERE, a DROP TABLE, a
 * TRUNCATE. Nothing else asks. Answers what the ask says, or null.
 *
 * @param {{ kind: string, head: string, where: boolean }} st the statement's kind and head (script.js), and whether it has a WHERE
 * @param {{ table: string, rows: number | null }} target the table, and its row estimate when the catalog has one
 * @returns {{ kind: "unbounded" | "destructive", text: string } | null}
 */
export function dbAskOf(st, target) {
  const about = target.rows !== null && target.rows !== undefined && target.rows >= 0 ? " It holds about " + Math.round(target.rows).toLocaleString("en-US") + " rows." : "";
  const noUndo = " A committed write cannot be undone.";
  if ((st.head === "update" || st.head === "delete") && !st.where) {
    return { kind: "unbounded", text: st.head.toUpperCase() + " with no WHERE changes every row of " + target.table + "." + about + noUndo };
  }
  if (st.head === "drop") return { kind: "destructive", text: "DROP removes " + target.table + " and its rows." + about + noUndo };
  if (st.head === "truncate") return { kind: "destructive", text: "TRUNCATE empties " + target.table + "." + about + noUndo };
  return null;
}
