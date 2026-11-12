/**
 * The lake catalog and table store on PostgreSQL (P10, decision 2; P11), over the page's own protocol client: the tables Apache Iceberg's JDBC
 * catalog keeps (`iceberg_tables`, `iceberg_namespace_properties`; deploy/catalog/schema.sql, from JdbcUtil at
 * apache-iceberg-1.12.0), read and written the way JdbcCatalog does, so Spark, PyIceberg or Trino pointed at the same
 * database see the same tables and commit the same way.
 *
 * - A commit is one statement, `UPDATE … SET metadata_location = $new, previous_metadata_location = $old WHERE … AND
 *   metadata_location = $old`: the server's row lock makes it atomic, and the row count says who won.
 * - Every statement runs on its own (autocommit), so the connection must not sit in a transaction: the read-only one a
 *   database source opens (P8, decision 4) would refuse the update, and a long one would hold the row lock. The one
 *   exception is a table store commit, which runs in a read-write transaction of its own (P11): it locks the table's
 *   catalog row, checks and applies the change by the commit rule of domain/lake, and commits the
 *   pointer and the inline part together.
 * - A table's inline part is in `paris_inline_rows` and `paris_inline_deletes` (deploy/catalog/inline.sql), beside the
 *   catalog's tables and under the same rights. `read` takes the pointer and the inline part in one statement, which
 *   PostgreSQL runs on one snapshot; it leaves the inline part out when the pointer and version are those of the read
 *   it made before, and gives that one back (last-reads.js). A catalog without those tables is one of files only: it reads an empty inline
 *   part, and refuses a commit that would write one.
 * - What the session's role may do is the database's business (deploy/catalog/rights.sql: a grant per namespace,
 *   enforced by row-level security). A refusal comes back as `refused`, with the role's name in the message.
 * - Every write goes through the catalog's own functions (deploy/catalog/writes.sql, P12, decision 9): `paris_create_table`,
 *   `paris_swap`, `paris_commit` and `paris_prune_log`, each `SECURITY DEFINER`, checking the grant and doing the whole
 *   operation, since the role may not write the catalog's tables directly. A catalog without them (writes.sql not
 *   applied) is written directly, by the same statements the functions run.
 * - A row with `iceberg_type` NULL is a table, as JdbcCatalog reads catalogs made before views existed (schema V0).
 */
import { LakeCatalogError } from "../../application/ports/index.js";
import { checkTableChange, inlineRow } from "../../domain/lake/index.js";
import { lakeLastReads } from "./last-reads.js";

/**
 * @typedef {import("../../application/ports/lake-catalog.js").LakeCatalog} LakeCatalog
 * @typedef {import("../../application/ports/lake-catalog.js").LakeTableRef} LakeTableRef
 * @typedef {import("../../application/ports/table-store.js").TableStore} TableStore
 * @typedef {import("../../application/ports/table-store.js").TableCommit} TableCommit
 * @typedef {import("../../domain/lake/inline-part.js").TableChange} TableChange
 */

const LAKE_PG_TEXT = new TextDecoder();

/**
 * A cell of a batch column: text, the bytes of a bytea, or null.
 *
 * @param {any} col
 * @param {number} i
 * @returns {any}
 */
function lakePgCell(col, i) {
  if (!(col.validity[i >> 3] & (1 << (i & 7)))) return null;
  if (col.kind === "bytes") return col.bytes.slice(col.offsets[i], col.offsets[i + 1]);
  if (col.offsets) return LAKE_PG_TEXT.decode(col.bytes.subarray(col.offsets[i], col.offsets[i + 1]));
  return String(col.values[i]);
}

/**
 * A text array as PostgreSQL reads one written out (`{"a","b \\"c\\"",NULL}`), every element quoted but a null.
 *
 * @param {(string | number | null)[]} values
 */
const lakePgTextArray = (values) => "{" + values.map((v) => (v === null ? "NULL" : '"' + String(v).replace(/[\\"]/g, "\\$&") + '"')).join(",") + "}";

/**
 * A bytea array in PostgreSQL's binary form, sent as a binary parameter: one dimension, no nulls, then each element's
 * length and bytes (big-endian, as the protocol is).
 *
 * @param {Uint8Array[]} items
 */
function lakePgByteaArray(items) {
  const size = 20 + items.reduce((n, b) => n + 4 + b.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setInt32(0, 1);
  view.setInt32(4, 0);
  view.setInt32(8, 17);
  view.setInt32(12, items.length);
  view.setInt32(16, 1);
  let at = 20;
  for (const b of items) {
    view.setInt32(at, b.length);
    out.set(b, at + 4);
    at += 4 + b.length;
  }
  return out;
}

/**
 * A batch's rows, each an array of cells (lakePgCell).
 *
 * @param {any} batch
 */
const lakePgRows = (batch) => Array.from({ length: batch.rowCount }, (_r, i) => batch.columns.map((/** @type {any} */ c) => lakePgCell(c, i)));

/** The row count a command tag reports (`DELETE 3`, `INSERT 0 3`), or -1. @param {string} command */
const lakePgCount = (command) => {
  const m = /(\d+)$/.exec(command);
  return m ? Number(m[1]) : -1;
};

/**
 * A SQL identifier, quoted.
 *
 * @param {string} name
 */
const lakePgIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';

/**
 * The catalog adapter.
 *
 * @param {{
 *   connection: () => Promise<any>,
 *   catalogName: string,
 *   schema?: string,
 * }} options `connection` gives the PgConnection to use (opened once by the caller, or again after it broke);
 *   `catalogName` is the JDBC catalog's name (`catalog_name`), `schema` where its tables are (default `iceberg`)
 * @returns {TableStore & { role(): Promise<string> }}
 */
export function postgresLakeCatalog(options) {
  const schema = lakePgIdent(options.schema ?? "iceberg");
  const tables = schema + ".iceberg_tables";
  const namespaces = schema + ".iceberg_namespace_properties";
  const inlineRows = schema + ".paris_inline_rows";
  const inlineDeletes = schema + ".paris_inline_deletes";
  const commits = schema + ".paris_commits";
  const catalogName = options.catalogName;
  const isTable = "(iceberg_type = 'TABLE' OR iceberg_type IS NULL)";
  const ofTable = "catalog_name = $1 AND table_namespace = $2 AND table_name = $3";
  let roleName = /** @type {string | null} */ (null);
  const reads = lakeLastReads();
  /** whether the catalog has the tables of deploy/catalog/inline.sql, and the functions of writes.sql; null until first asked */
  let catalogShape = /** @type {{ oneStore: boolean, functions: boolean } | null} */ (null);
  const shape = async () => {
    if (catalogShape === null) {
      const row = (await run("SELECT (to_regclass($1) IS NOT NULL)::text, (to_regproc($2) IS NOT NULL)::text", [commits, schema + ".paris_commit"])).rows[0];
      catalogShape = { oneStore: row[0] === "true", functions: row[0] === "true" && row[1] === "true" };
    }
    return catalogShape;
  };
  const hasOneStore = async () => (await shape()).oneStore;
  const hasFunctions = async () => (await shape()).functions;

  /**
   * Runs one statement on its own and returns its rows (text, or bytes for a bytea) and the command tag.
   * @param {string} sql
   * @param {(string | Uint8Array | null)[]} params
   */
  const run = async (sql, params) => {
    const conn = await options.connection();
    if (conn.transactionStatus !== "I") {
      throw new LakeCatalogError("failed", "the catalog's connection is inside a transaction; a commit must run on its own");
    }
    return statement(conn, sql, params);
  };

  /**
   * Runs statements on a connection, inside whatever transaction it is in, sent as one message (one round trip). Answers
   * each statement's rows and command tag, for those that ran, and the error that stopped the rest.
   * @param {any} conn
   * @param {{ sql: string, params: (string | Uint8Array | null)[] }[]} list
   */
  const statements = async (conn, list) => {
    try {
      const { results, error } = await conn.pipeline(list);
      return {
        answers: results.map((/** @type {any} */ r) => ({ rows: lakePgRows(r.batch), command: r.command })),
        error: error ? await lakePgError(error) : null,
      };
    } catch (e) {
      /* a connection that broke under the statements leaves their outcome open: the server may have applied them */
      if (conn.broken) throw new LakeCatalogError("failed", `the connection to catalog ${catalogName} broke: ${e && /** @type {any} */ (e).message ? /** @type {any} */ (e).message : String(e)}`, { cause: e, lost: true });
      throw await lakePgError(e);
    }
  };

  /**
   * Runs one statement on a connection, inside whatever transaction it is in.
   * @param {any} conn
   * @param {string} sql
   * @param {(string | Uint8Array | null)[]} params
   */
  const statement = async (conn, sql, params) => {
    const { answers, error } = await statements(conn, [{ sql, params }]);
    if (error) throw error;
    return answers[0];
  };

  /** @param {any} e */
  const lakePgError = async (e) => {
    if (e instanceof LakeCatalogError) return e;
    const code = e && e.code;
    if (code === "42501") {
      return new LakeCatalogError("refused", `the role ${await role().catch(() => "of this session")} may not do this in catalog ${catalogName}: ${e.message}`, { cause: e });
    }
    if (code === "23505") return new LakeCatalogError("exists", e.message, { cause: e });
    if (code === "23503") return new LakeCatalogError("missing", `no such table in catalog ${catalogName}: ${e.message}`, { cause: e });
    if (code === "42P01" && /paris_inline/.test(e.message)) {
      return new LakeCatalogError("failed", `catalog ${catalogName} has no inline tables (deploy/catalog/inline.sql), so it cannot hold rows written since a flush: ${e.message}`, { cause: e });
    }
    if (code === "42P01" || code === "3F000") {
      return new LakeCatalogError("failed", `no Iceberg catalog tables in schema ${options.schema ?? "iceberg"} (deploy/catalog/README.md): ${e.message}`, { cause: e });
    }
    return new LakeCatalogError("failed", e && e.message ? e.message : String(e), { cause: e });
  };

  const role = async () => {
    if (roleName === null) roleName = /** @type {string} */ ((await run("SELECT current_user::text", [])).rows[0][0]);
    return roleName;
  };

  /** @type {TableStore & { role(): Promise<string> }} */
  const store = {
    name: catalogName,
    role,
    async listNamespaces() {
      const { rows } = await run(
        `SELECT table_namespace FROM ${tables} WHERE catalog_name = $1 UNION SELECT namespace FROM ${namespaces} WHERE catalog_name = $1 ORDER BY 1`,
        [catalogName],
      );
      return rows.map((r) => /** @type {string} */ (r[0]));
    },
    async namespaceProperties(namespace) {
      const { rows } = await run(
        `SELECT property_key, property_value FROM ${namespaces} WHERE catalog_name = $1 AND namespace = $2 ORDER BY 1`,
        [catalogName, namespace],
      );
      if (!rows.length) {
        /* JdbcCatalog counts a namespace as there when a table names it, even without a properties row */
        const any = await run(`SELECT 1 FROM ${tables} WHERE catalog_name = $1 AND table_namespace = $2 LIMIT 1`, [catalogName, namespace]);
        return any.rows.length ? {} : null;
      }
      /** @type {Record<string, string>} */
      const out = {};
      for (const [k, v] of rows) if (k !== null) Object.defineProperty(out, k, { value: v ?? "", enumerable: true, writable: true, configurable: true });
      return out;
    },
    async listTables(namespace) {
      const { rows } = await run(
        `SELECT table_name FROM ${tables} WHERE catalog_name = $1 AND table_namespace = $2 AND (iceberg_type = 'TABLE' OR iceberg_type IS NULL) ORDER BY 1`,
        [catalogName, namespace],
      );
      return rows.map((r) => /** @type {string} */ (r[0]));
    },
    async loadTable(namespace, table) {
      const { rows } = await run(
        `SELECT metadata_location, previous_metadata_location FROM ${tables} WHERE catalog_name = $1 AND table_namespace = $2 AND table_name = $3 AND (iceberg_type = 'TABLE' OR iceberg_type IS NULL)`,
        [catalogName, namespace, table],
      );
      if (!rows.length || rows[0][0] === null) return null;
      return { namespace, table, metadataLocation: rows[0][0], previousMetadataLocation: rows[0][1] };
    },
    async createNamespace(namespace, properties = {}) {
      /* JdbcCatalog marks a namespace with the property exists=true, so one with no other properties still has a row */
      const entries = [["exists", "true"], ...Object.entries(properties).filter(([k]) => k !== "exists")];
      const values = entries.map((_e, i) => `($1, $2, $${3 + 2 * i}, $${4 + 2 * i})`).join(", ");
      try {
        await run(`INSERT INTO ${namespaces} (catalog_name, namespace, property_key, property_value) VALUES ${values}`, [catalogName, namespace, ...entries.flat()]);
      } catch (e) {
        if (e instanceof LakeCatalogError && e.code === "exists") throw new LakeCatalogError("exists", `namespace ${namespace} already exists in catalog ${catalogName}`);
        throw e;
      }
    },
    async createTable(namespace, table, metadataLocation) {
      try {
        await run(
          (await hasFunctions())
            ? `SELECT 'created' FROM ${schema}.paris_create_table($1, $2, $3, $4)`
            : `INSERT INTO ${tables} (catalog_name, table_namespace, table_name, metadata_location, iceberg_type) VALUES ($1, $2, $3, $4, 'TABLE')`,
          [catalogName, namespace, table, metadataLocation],
        );
      } catch (e) {
        if (e instanceof LakeCatalogError && e.code === "exists") throw new LakeCatalogError("exists", `table ${namespace}.${table} already exists in catalog ${catalogName}`);
        throw e;
      }
    },
    async may(namespace, privilege) {
      try {
        const { rows } = await run(`SELECT ${schema}.paris_may($1, $2, $3)::text`, [catalogName, namespace, privilege]);
        return rows[0][0] === "true";
      } catch (e) {
        /* a catalog without deploy/catalog/rights.sql keeps no rights: the database's own grants are all there is */
        const code = e instanceof LakeCatalogError && e.cause ? /** @type {any} */ (e.cause).code : null;
        if (code === "42883" || code === "42P01" || code === "3F000") return null;
        throw e;
      }
    },
    async swap(namespace, table, expected, next) {
      if (await hasFunctions()) {
        const { rows } = await run(`SELECT ${schema}.paris_swap($1, $2, $3, $5, $4)::text`, [catalogName, namespace, table, next, expected]);
        const n = Number(rows[0][0]);
        if (n > 1) throw new LakeCatalogError("failed", `the commit updated ${n} rows of ${namespace}.${table}; the catalog's key is broken`);
        return n === 1;
      }
      const { command } = await run(
        `UPDATE ${tables} SET metadata_location = $4, previous_metadata_location = $5 WHERE catalog_name = $1 AND table_namespace = $2 AND table_name = $3 AND metadata_location = $5`,
        [catalogName, namespace, table, next, expected],
      );
      const m = /^UPDATE (\d+)$/.exec(command);
      if (!m) throw new LakeCatalogError("failed", `the commit's UPDATE answered "${command}"`);
      if (Number(m[1]) > 1) throw new LakeCatalogError("failed", `the commit updated ${m[1]} rows of ${namespace}.${table}; the catalog's key is broken`);
      return m[1] === "1";
    },
    async read(namespace, table) {
      /* a catalog of files only (no deploy/catalog/inline.sql): its tables have no inline part and no log */
      if (!(await hasOneStore())) return lakePgNoInline(await store.loadTable(namespace, table));
      /* one statement is one snapshot: the pointer, the inline part and the version are read as of the same moment;
         the inline part is left out when the pointer and version are those of the read kept from before ($4, $5) */
      const kept = reads.get(namespace, table);
      const { rows } = await run(
        `WITH now AS (SELECT (SELECT metadata_location FROM ${tables} WHERE ${ofTable} AND ${isTable}) AS location,
                             (SELECT coalesce(max(version), 0) FROM ${commits} WHERE ${ofTable}) AS version),
              changed AS (SELECT location IS DISTINCT FROM $4 OR version <> $5::bigint AS yes FROM now)
         SELECT 'pointer' AS part, metadata_location AS location, previous_metadata_location AS previous, NULL::bigint AS n, NULL::integer AS schema_id, NULL::bytea AS record, NULL::bigint AS lineage_id
           FROM ${tables} WHERE ${ofTable} AND ${isTable}
         UNION ALL SELECT 'row', NULL, NULL, row_id, schema_id, record, lineage_id FROM ${inlineRows} WHERE ${ofTable} AND (SELECT yes FROM changed)
         UNION ALL SELECT 'delete', file_path, NULL, pos, NULL, NULL, NULL FROM ${inlineDeletes} WHERE ${ofTable} AND (SELECT yes FROM changed)
         UNION ALL SELECT 'version', NULL, NULL, version, NULL, NULL, NULL FROM now
         ORDER BY part, n, location`,
        [catalogName, namespace, table, kept ? kept.pointer.metadataLocation : null, kept ? String(kept.version) : "-1"],
      );
      const pointer = rows.find((r) => r[0] === "pointer");
      if (!pointer || pointer[1] === null) {
        reads.forget(namespace, table);
        return null;
      }
      const version = Number(/** @type {any[]} */ (rows.find((r) => r[0] === "version"))[3]);
      /* the server left the rows out exactly when they are `kept`'s (not whatever another read has kept since) */
      if (kept && kept.pointer.metadataLocation === pointer[1] && kept.version === version) return kept;
      return reads.keep(namespace, table, {
        pointer: { namespace, table, metadataLocation: pointer[1], previousMetadataLocation: pointer[2] },
        inline: {
          rows: rows.filter((r) => r[0] === "row").map((r) => inlineRow(r[3], { schemaId: Number(r[4]), record: r[5], lineageId: r[6] })),
          deletes: rows.filter((r) => r[0] === "delete").map((r) => ({ file: r[1], position: Number(r[3]) })),
        },
        version,
      });
    },
    async history(namespace, table) {
      if (!(await hasOneStore())) return [];
      const { rows } = await run(`SELECT version, commit_id FROM ${commits} WHERE ${ofTable} ORDER BY version`, [catalogName, namespace, table]);
      return rows.map((r) => ({ version: Number(r[0]), commitId: r[1] }));
    },
    async pruneLog(namespace, table, windowMs) {
      if (!(await hasOneStore())) return 0;
      if (!(windowMs >= 0)) throw new LakeCatalogError("failed", `a commit log's retry window is a number of milliseconds from 0: ${windowMs}`);
      /* domain/lake's commitLogExpired, on the server's clock, the one committed_at was read from; a role without the
         maintain grant deletes nothing (the function's check, or row-level security) */
      if (await hasFunctions()) {
        const { rows } = await run(`SELECT ${schema}.paris_prune_log($1, $2, $3, $4::bigint)::text`, [catalogName, namespace, table, String(Math.floor(windowMs))]);
        return Number(rows[0][0]);
      }
      const { command } = await run(
        `DELETE FROM ${commits} WHERE ${ofTable} AND committed_at < now() - $4::bigint * interval '1 millisecond'
           AND version < (SELECT max(version) FROM ${commits} WHERE ${ofTable})`,
        [catalogName, namespace, table, String(Math.floor(windowMs))],
      );
      return lakePgCount(command);
    },
    async commit(namespace, table, change) {
      checkTableChange(change);
      const conn = await options.connection();
      if (conn.transactionStatus !== "I") {
        throw new LakeCatalogError("failed", "the catalog's connection is inside a transaction; a commit runs in a transaction of its own");
      }
      const logged = await hasOneStore();
      const byFunction = await hasFunctions();
      let outcome;
      let ending = false;
      try {
        outcome = byFunction ? await commitByFunction(conn, [catalogName, namespace, table], change) : await commitIn(conn, [catalogName, namespace, table], change, logged);
        ending = true;
        await conn.simpleQuery(outcome && outcome.committed ? "COMMIT" : "ROLLBACK");
      } catch (e) {
        if (conn.broken) {
          /* broken before COMMIT was sent, the server rolled back; broken while it was in flight, nobody knows */
          throw new LakeCatalogError("failed", `the connection to catalog ${catalogName} broke during a commit to ${namespace}.${table}: ${/** @type {any} */ (e)?.message ?? String(e)}`, { cause: e, lost: ending });
        }
        await conn.simpleQuery("ROLLBACK").catch(() => {});
        throw await lakePgError(e);
      }
      if (outcome) {
        /* the read kept for the table moves on with the commit, so the next read of it reads no rows */
        if (outcome.committed && !outcome.again) reads.advance(namespace, table, change, outcome);
        return outcome;
      }
      /* the row could not be locked: a table this role may read but not write, or none at all */
      if (await store.loadTable(namespace, table)) {
        throw new LakeCatalogError("refused", `the role ${await role().catch(() => "of this session")} may not commit to ${namespace}.${table} in catalog ${catalogName} (no write grant on namespace ${namespace})`);
      }
      throw new LakeCatalogError("missing", `no table ${namespace}.${table} in catalog ${catalogName}`);
    },
  };

  /**
   * The commit rule of domain/lake, in SQL, inside the commit's transaction: lock the table's catalog row, so commits
   * to one table follow one another, then check and apply each part of the change in the rule's order. Answers null
   * when the row cannot be locked (the caller says why), or the outcome; the caller commits the transaction when the
   * change applied and rolls it back otherwise.
   *
   * BEGIN and every statement go to the server as one message, one round trip: each part of the change is
   * applied whatever the parts before it found, and the answers are then checked in the rule's order. A check that
   * fails makes the outcome a refusal, and the transaction is rolled back, so what the later statements did is
   * undone with it. An error stops the statements after it (the transaction is then aborted, and rolled back too); the
   * checks before it still decide, as they would have before the failing statement was reached.
   *
   * @param {any} conn
   * @param {string[]} key catalog, namespace and table: $1, $2 and $3 of every statement
   * @param {TableChange} change
   * @param {boolean} logged whether the catalog keeps the commit log (a catalog of files only does not)
   * @returns {Promise<TableCommit | null>}
   */
  const commitIn = async (conn, key, change, logged) => {
    const commitId = change.commitId ?? crypto.randomUUID();
    const files = (/** @type {{ file: string }[]} */ ds) => lakePgTextArray(ds.map((d) => d.file));
    const positions = (/** @type {{ position: number }[]} */ ds) => lakePgTextArray(ds.map((d) => d.position));
    const removeRows = change.removeRows?.length ? [...new Set(change.removeRows)] : [];
    /** @type {{ sql: string, params: (string | Uint8Array | null)[] }[]} */
    const sent = [{ sql: "BEGIN READ WRITE ISOLATION LEVEL READ COMMITTED", params: [] }];
    /** @type {Map<string, number>} where each part's statement is in `sent` */
    const at = new Map();
    const send = (/** @type {string} */ part, /** @type {string} */ sql, /** @type {(string | Uint8Array | null)[]} */ more = []) => {
      at.set(part, sent.length);
      sent.push({ sql, params: [...key, ...more] });
    };
    send("lock", `SELECT metadata_location FROM ${tables} WHERE ${ofTable} AND ${isTable} FOR NO KEY UPDATE`);
    /* a commit sent again after its answer was lost: the log says it was applied, and which version it took */
    if (logged) send("again", `SELECT version FROM ${commits} WHERE ${ofTable} AND commit_id = $4`, [commitId]);
    if (removeRows.length) send("removeRows", `DELETE FROM ${inlineRows} WHERE ${ofTable} AND row_id = ANY($4::bigint[])`, [lakePgTextArray(removeRows)]);
    if (change.removeDeletes?.length) {
      send("removeDeletes", `DELETE FROM ${inlineDeletes} d USING unnest($4::text[], $5::bigint[]) AS x(file_path, pos)
          WHERE d.catalog_name = $1 AND d.table_namespace = $2 AND d.table_name = $3 AND d.file_path = x.file_path AND d.pos = x.pos`,
      [files(change.removeDeletes), positions(change.removeDeletes)]);
    }
    if (change.addDeletes?.length) {
      send("addDeletes", `INSERT INTO ${inlineDeletes} (catalog_name, table_namespace, table_name, file_path, pos)
         SELECT $1, $2, $3, file_path, pos FROM unnest($4::text[], $5::bigint[]) AS x(file_path, pos) ON CONFLICT DO NOTHING`,
      [files(change.addDeletes), positions(change.addDeletes)]);
    }
    if (change.removedFiles?.length) {
      send("dangling", `SELECT file_path, pos FROM ${inlineDeletes} WHERE ${ofTable} AND file_path = ANY($4::text[]) LIMIT 1`, [lakePgTextArray(change.removedFiles)]);
    }
    if (change.addRows?.length) {
      const rs = change.addRows;
      send("addRows", `INSERT INTO ${inlineRows} (catalog_name, table_namespace, table_name, schema_id, record, lineage_id)
         SELECT $1, $2, $3, schema_id, record, lineage_id FROM unnest($4::integer[], $5::bytea[], $6::bigint[]) WITH ORDINALITY AS x(schema_id, record, lineage_id, k) ORDER BY k
         RETURNING row_id`,
      [lakePgTextArray(rs.map((r) => r.schemaId)), lakePgByteaArray(rs.map((r) => r.record)), lakePgTextArray(rs.map((r) => r.lineageId ?? null))]);
    }
    /* the pointer as the lock read it: the statement keeps it as previous_metadata_location */
    if (change.next !== undefined) {
      send("next", `UPDATE ${tables} SET metadata_location = $4, previous_metadata_location = metadata_location WHERE ${ofTable} AND ${isTable}`, [change.next]);
    }
    if (logged) {
      send("log", `INSERT INTO ${commits} (catalog_name, table_namespace, table_name, version, commit_id)
         SELECT $1::varchar, $2::varchar, $3::varchar, coalesce(max(version), 0) + 1, $4::varchar FROM ${commits} WHERE ${ofTable} RETURNING version`,
      [commitId]);
    }
    const { answers, error } = await statements(conn, sent);
    /** The answer of a part's statement; one the server did not reach stopped at the error. @param {string} part */
    const answer = (part) => {
      const a = answers[/** @type {number} */ (at.get(part))];
      if (!a) throw error;
      return a;
    };
    if (!answers.length) throw error;
    const refused = (/** @type {any} */ reason, /** @type {string} */ detail) => ({ committed: /** @type {false} */ (false), reason, detail });
    const locked = answer("lock");
    if (!locked.rows.length) return null;
    const pointer = locked.rows[0][0];
    if (logged) {
      const before = answer("again");
      if (before.rows.length) return { committed: true, rowIds: [], version: Number(before.rows[0][0]), again: true };
    }
    if (change.expected !== undefined && pointer !== change.expected) return refused("moved", `the pointer is ${pointer}, not ${change.expected}`);
    if (removeRows.length) {
      const n = lakePgCount(answer("removeRows").command);
      if (n !== removeRows.length) return refused("gone", `${removeRows.length - n} of the inline rows this removes are no longer there`);
    }
    if (change.removeDeletes?.length) {
      const n = lakePgCount(answer("removeDeletes").command);
      if (n !== change.removeDeletes.length) return refused("gone", `${change.removeDeletes.length - n} of the inline deletes this removes are no longer there`);
    }
    if (change.addDeletes?.length) {
      const n = lakePgCount(answer("addDeletes").command);
      if (n !== change.addDeletes.length) return refused("duplicate", `${change.addDeletes.length - n} of the rows this deletes are already deleted`);
    }
    if (change.removedFiles?.length) {
      const { rows } = answer("dangling");
      if (rows.length) return refused("dangling", `row ${rows[0][1]} of ${rows[0][0]} is deleted inline, and the change removes that file`);
    }
    /* identities are drawn in the order the rows go in, which is the order given */
    const rowIds = change.addRows?.length ? answer("addRows").rows.map((r) => BigInt(r[0])).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(String) : [];
    if (change.next !== undefined) {
      const { command } = answer("next");
      if (lakePgCount(command) !== 1) throw new LakeCatalogError("failed", `the commit's UPDATE answered "${command}"`);
    }
    const version = logged ? Number(answer("log").rows[0][0]) : 0;
    if (error) throw error;
    return { committed: true, rowIds, version };
  };

  /**
   * The same commit through `paris_commit` (deploy/catalog/writes.sql), which runs the commit rule above in the server
   * as the catalog's owner, after checking the role's write grant: one statement in the commit's transaction, sent with
   * BEGIN as one message. Answers as `commitIn` does: null when the row could not be locked, else the outcome.
   *
   * @param {any} conn
   * @param {string[]} key catalog, namespace and table
   * @param {TableChange} change
   * @returns {Promise<TableCommit | null>}
   */
  const commitByFunction = async (conn, key, change) => {
    const commitId = change.commitId ?? crypto.randomUUID();
    const list = (/** @type {any[] | undefined} */ xs, /** @type {(x: any) => any} */ f) => (xs?.length ? lakePgTextArray(xs.map(f)) : null);
    const removeRows = change.removeRows?.length ? [...new Set(change.removeRows)] : [];
    const rows = change.addRows ?? [];
    const params = [
      ...key, commitId, change.expected ?? null, change.next ?? null,
      removeRows.length ? lakePgTextArray(removeRows) : null,
      list(change.removeDeletes, (d) => d.file), list(change.removeDeletes, (d) => d.position),
      list(change.addDeletes, (d) => d.file), list(change.addDeletes, (d) => d.position),
      list(change.removedFiles, (f) => f),
      list(rows, (r) => r.schemaId), rows.length ? lakePgByteaArray(rows.map((r) => r.record)) : null, list(rows, (r) => r.lineageId ?? null),
    ];
    const { answers, error } = await statements(conn, [
      { sql: "BEGIN READ WRITE ISOLATION LEVEL READ COMMITTED", params: [] },
      {
        sql: `SELECT outcome, detail, version::text, array_to_string(row_ids, ',') FROM ${schema}.paris_commit($1, $2, $3, $4, $5, $6, $7::bigint[], $8::text[], $9::bigint[],
          $10::text[], $11::bigint[], $12::text[], $13::integer[], $14::bytea[], $15::bigint[])`,
        params,
      },
    ]);
    if (error) throw error;
    const [outcome, detail, version, ids] = answers[1].rows[0];
    if (outcome === "unlocked") return null;
    if (outcome === "again") return { committed: true, rowIds: [], version: Number(version), again: true };
    if (outcome === "committed") return { committed: true, rowIds: ids ? String(ids).split(",") : [], version: Number(version) };
    return { committed: /** @type {false} */ (false), reason: /** @type {any} */ (outcome), detail: String(detail) };
  };

  return store;
}

/**
 * A table of a catalog without inline tables, as a read sees it: its pointer and nothing inline.
 *
 * @param {LakeTableRef | null} pointer
 */
const lakePgNoInline = (pointer) => (pointer ? { pointer, inline: { rows: [], deletes: [] }, version: 0 } : null);
