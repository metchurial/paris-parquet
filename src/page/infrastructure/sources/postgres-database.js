/**
 * A connected PostgreSQL database as a source of the engine (P8, decisions 4 and 5): the `DatabaseSource` port
 * (src/page/application/ports/source-reader.js) over the protocol client.
 *
 * One snapshot. The first connection opens `BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ`, exports its snapshot and
 * reads the catalog; it then only holds the snapshot open. Every read runs on another connection that imported that
 * snapshot, so every pass of a query (slices, a key pass then a payload pass, a page read again) sees the same rows,
 * even while one connection keeps a result's cursor open for Load more and another reads a page. A statement that
 * fails aborts its connection's transaction; that connection is closed, and the next read imports the snapshot on a
 * fresh one. Only when the first connection itself is lost (the server's idle-in-transaction timeout), or a write has
 * committed, does the database take a new snapshot, and a table opened in the old one says so when read.
 *
 * Writes (P12). One more connection, the write session, is opened on the first write and kept: read-write, each
 * statement committing on its own unless a script's BEGIN opened a transaction there. The snapshot is never a write
 * transaction. After a commit the database is `stale`: the next read takes a new snapshot and reads the catalog again
 * (one for a script of many writes, not one per write), so later statements, the Databases section and a table opened
 * again see what was written.
 *
 * Row counts. What a table's row count shows (postgres-row-count.js): `countSchema` counts a schema's tables exactly in
 * the snapshot, on the session `readNow` reads in, in a transaction that imports the snapshot and ends after the
 * statement (so no table stays locked), under a statement timeout; a table whose pages were planned is counted by them.
 * A new snapshot starts with no counts.
 */

import { traceFor } from "../../application/ports/index.js";
import { PgCopyBinaryWriter, pgBeginReadOnly, pgCommandRows, pgConnect, pgExportSnapshot, pgNoticeText, pgSessionLimits } from "../postgres/index.js";
import { pgsLoadCatalog } from "./postgres-catalog.js";
import { PGS_READER, pgsBatchValues, pgsPlanPages, pgsTableDataset } from "./postgres-dataset.js";
import { PGS_PAGE_ROWS } from "./postgres-pages.js";
import { PGS_ROW_COUNT, pgsCountStatements, pgsCountsExactly, pgsRowEstimate, pgsRowsShown } from "./postgres-row-count.js";
import { pgsFold, pgsIdent, pgsKeyArray, pgsLiteral, pgsPageSelect, pgsPushablePredicates, pgsSelect } from "./postgres-sql.js";
import { pgSourceSpec } from "./postgres-types.js";

/** Rows per protocol fetch of a read: each Execute asks for this many, and the next only when the engine wants more. */
const PGS_SCAN_ROWS = 65536;
/** Rows per fetch of a query sent whole, while a screenful or a Load more is what is wanted. */
const PGS_PUSH_ROWS = 4096;
/** Cursors of queries sent whole kept open for Load more at once; an older one is closed for a new one. */
const PGS_CURSORS = 2;

let pgsDatabaseSeq = 0;

/** Bytes per value of a column held by the engine, roughly, as relationBytes (src/page/application/engine/expressions/core.js) prices it. */
const pgsHeldBytes = (spec) => (spec.kind === "number" && !spec.decimal) || spec.kind === "bool" || spec.kind === "temporal" ? 8 : 40;

/*
 * The trace: the database client's producer, `db`. One line per connection (connection.js says it), per
 * statement and per Load more, never per batch or row; a NOTICE or WARNING the server sends is a `warn` whatever the
 * switch, since it is the server telling the person something.
 */
const pgsTrace = traceFor("db");

/**
 * What every connection the page opens is given: the `db` tracer, a NOTICE as a `warn` with its SQLSTATE, and a
 * NOTIFY as an `info`. The connection dialog's test and the lake's catalog connections take the same.
 * @returns {{ trace: import("../postgres/connection.js").PgTrace, onNotice: (fields: Record<string, string>) => void, onNotification: (note: { pid: number, channel: string, payload: string }) => void }}
 */
export function pgsTraceOptions() {
  return {
    trace: pgsTrace,
    onNotice: (fields) => pgsTrace.warn(pgNoticeText(fields)),
    onNotification: (note) => pgsTrace.on && pgsTrace.info("NOTIFY " + note.channel + " from pid " + note.pid + (note.payload ? ": " + note.payload : "")),
  };
}

/** A statement as one line of the trace: its first 200 characters, whitespace folded. @param {string} sql */
const pgsSqlHead = (sql) => {
  const one = String(sql).replace(/\s+/g, " ").trim();
  return one.length > 200 ? one.slice(0, 200) + "…" : one;
};

/**
 * The line for one statement, written once it has finished (or failed): the SQL's head, rows, bytes back, fetches
 * (an Execute each, or a page of a COPY) and the time.
 * @param {string} sql
 * @param {{ rows: number, bytes: number, fetches?: number, pages?: number, began: number, error?: unknown, open?: boolean, stopped?: boolean }} r
 *   `open`: the cursor stays open for Load more; `stopped`: the engine had what it needed before the end
 */
function pgsSayStatement(sql, r) {
  const parts = [r.rows.toLocaleString("en-US") + (r.rows === 1 ? " row" : " rows"), r.bytes.toLocaleString("en-US") + " bytes"];
  if (r.pages !== undefined) parts.push(r.pages + (r.pages === 1 ? " page" : " pages"));
  if (r.fetches !== undefined) parts.push(r.fetches + (r.fetches === 1 ? " fetch" : " fetches"));
  parts.push(Math.round(performance.now() - r.began) + " ms");
  const end = r.error ? "; failed: " + (/** @type {any} */ (r.error).message ?? String(r.error))
    : r.stopped ? "; stopped early, the engine had what it needed" : r.open ? "; the cursor stays open for Load more" : "";
  pgsTrace.info(pgsSqlHead(sql) + " | " + parts.join(", ") + end);
}

/** A transport that counts the bytes it receives, so a read can say how many came back. */
function pgsCounted(openTransport) {
  return async () => {
    const t = await openTransport();
    const counter = { in: 0 };
    return {
      /* the relay's address, for the connect line (never the token, which the transport sent and forgot) */
      address: /** @type {any} */ (t).address,
      counter,
      send: (bytes) => t.send(bytes),
      drained: () => (typeof (/** @type {any} */ (t).drained) === "function" ? /** @type {any} */ (t).drained() : Promise.resolve()),
      onData: (cb) => t.onData((chunk) => {
        counter.in += chunk.length;
        cb(chunk);
      }),
      onClose: (cb) => t.onClose(cb),
      close: () => t.close(),
    };
  };
}

/** Bytes a connection has received so far. */
const pgsBytesIn = (conn) => (conn.transport && conn.transport.counter ? conn.transport.counter.in : 0);

/**
 * A key set as array parameters of `per` values each, without the values the column can never equal; null when a
 * value's kind does not fit the column at all, and the keys cannot go to the database as they are.
 */
function pgsKeyChunks(values, col, per) {
  const out = [];
  for (let i = 0; i < values.length; i += per) {
    const arr = pgsKeyArray(values.slice(i, i + per), col);
    if (!arr) return null;
    if (arr.count) out.push(arr);
  }
  return out;
}

/** All rows of a batch stream as one set of columns. */
async function pgsCollect(batches) {
  let n = 0, columns = null;
  for await (const b of batches) {
    const v = pgsBatchValues(b);
    if (!columns) columns = v.columns;
    else for (let i = 0; i < columns.length; i++) for (const x of v.columns[i]) columns[i].push(x);
    n += v.n;
  }
  return { n, columns: columns || [] };
}

/**
 * A connected database. Make one with `pgsConnectDatabase`.
 * @implements {import("../../application/ports/source-reader.js").DatabaseSource}
 */
export class PgDatabase {
  /**
   * @param {{ openTransport: import("../postgres/connection.js").PgOpenTransport, user: string, database?: string,
   *   password?: string | (() => string | Promise<string>), label?: string, maxConnections?: number,
   *   statementTimeoutMs?: number, idleInTransactionTimeoutMs?: number, applicationName?: string, pageRows?: number,
   *   allowCleartext?: boolean, allowMd5?: boolean }} options
   *   `pageRows` fixes the rows per page of a table (by default from its rows' width); `allowCleartext` and `allowMd5`
   *   let a server that asks for those weaker methods in, which the client otherwise refuses
   */
  constructor(options) {
    this.options = options;
    this.id = "pg" + ++pgsDatabaseSeq;
    this.label = options.label || (options.database || options.user);
    this.openTransport = pgsCounted(options.openTransport);
    this.maxConnections = Math.max(2, options.maxConnections || 4);
    this.generation = 0;
    this.primary = null;
    /** @type {import("../postgres/connection.js").PgConnection[]} the connections reads run on */
    this.readers = [];
    this.waiters = [];
    this.cursors = [];
    this.snapshot = "";
    this.serverVersion = "";
    this.databaseName = "";
    this.searchPath = [];
    this.byName = new Map();
    this.datasets = new Map();
    this.closed = false;
    this.renewing = null;
    /** what every read and query sent so far took: statements, rows and bytes back */
    this.totals = { statements: 0, rows: 0, bytes: 0 };
    /** @type {import("../postgres/connection.js").PgConnection | null} the write session, opened on the first write */
    this.writer = null;
    this.opening = null;
    /** a write committed since the snapshot was taken: the next read takes a new one */
    this.stale = false;
    /** what the page has written: statements sent to the write session, and commits */
    this.wrote = { statements: 0, commits: 0 };
    /** exact row counts in the current snapshot, by "schema\u0000name" */
    this.counts = new Map();
    /** the count of each schema asked for in the current snapshot, by schema */
    this.countRuns = new Map();
    /** tables to count in the next snapshot whatever their size, by "schema\u0000name": ones the page wrote to */
    this.countAgain = new Set();
  }

  /** @private A session as the page opens one: UTF8, UTC, read-only repeatable read, optionally in the shared snapshot. */
  async connectOne(snapshot) {
    const o = this.options;
    const conn = await pgConnect(this.openTransport, {
      user: o.user, database: o.database, password: o.password, applicationName: o.applicationName || "paris-parquet",
      allowCleartext: !!o.allowCleartext, allowMd5: !!o.allowMd5, parameters: { TimeZone: "UTC" }, ...pgsTraceOptions(),
    });
    try {
      await pgBeginReadOnly(conn, { statementTimeoutMs: o.statementTimeoutMs, idleInTransactionTimeoutMs: o.idleInTransactionTimeoutMs, snapshot });
    } catch (e) {
      conn.close();
      throw e;
    }
    /* two passes of a query read the same rows because they import the same snapshot: the id shows it */
    if (snapshot) pgsTrace.on && pgsTrace.debug("snapshot " + snapshot + " imported by pid " + conn.processId + " (" + this.label + ")");
    return conn;
  }

  /**
   * Writes each open connection's counters to the trace (`-- @paris::system::trace::db` asks for them): Syncs sent and
   * ReadyForQuery received, equal whenever nothing runs, and where its transaction is.
   */
  traceCounters() {
    if (!pgsTrace.on) return;
    const conns = [...(this.primary ? [this.primary] : []), ...this.readers];
    pgsTrace.info(this.label + ": " + this.totals.statements + " statements, " + this.totals.rows.toLocaleString("en-US") + " rows, " + this.totals.bytes.toLocaleString("en-US") + " bytes so far; " +
      conns.length + " connection" + (conns.length === 1 ? "" : "s") + (this.snapshot ? " in snapshot " + this.snapshot : ""));
    for (const c of conns) {
      pgsTrace.info("pid " + c.processId + (c === this.primary ? " (holds the snapshot)" : c.pgsBusy ? " (busy)" : " (free)") + ": protocol " + c.protocol.major + "." + c.protocol.minor +
        ", syncs " + c.counters.syncs + ", ready " + c.counters.ready + ", transaction " + c.transactionStatus + (c.broken ? ", broken" : ""));
    }
  }

  /** @private Opens (or opens again) the snapshot every read shares, and reads the catalog in it. */
  async renew() {
    for (const c of this.readers) c.close();
    this.readers = [];
    if (this.primary) this.primary.close();
    for (const cur of this.cursors.splice(0)) cur.lost = true;
    this.primary = await this.connectOne();
    this.snapshot = await pgExportSnapshot(this.primary);
    pgsTrace.on && pgsTrace.debug("snapshot " + this.snapshot + " exported by pid " + this.primary.processId + " (" + this.label + "): every read imports it");
    this.serverVersion = this.primary.parameters.server_version || "";
    const began = performance.now();
    const catalog = await pgsLoadCatalog(this.primary);
    pgsTrace.on && pgsTrace.info("catalog of " + catalog.database + ": " + catalog.tables.length + " tables, search_path " + catalog.searchPath.join(", ") + ", " + Math.round(performance.now() - began) + " ms");
    this.databaseName = catalog.database;
    this.searchPath = catalog.searchPath;
    this.byName = new Map(catalog.tables.map((t) => [t.schema + "\u0000" + t.name, t]));
    this.schemas = new Set(catalog.schemas || []);
    this.datasets = new Map();
    this.counts = new Map();
    this.countRuns = new Map();
    this.generation++;
  }

  /** Connects: the shared snapshot and the catalog. */
  async open() {
    await this.renew();
    return this;
  }

  /** @private The snapshot is still held, or a new one is taken (the first connection was lost, or a write committed). */
  async ensure() {
    if (this.closed) throw new Error("the database " + this.label + " was disconnected");
    if (this.renewing) return this.renewing;
    if (this.primary && !this.primary.broken && !this.stale) return;
    if (this.stale) pgsTrace.on && pgsTrace.info(this.label + ": a write committed since snapshot " + this.snapshot + "; taking a new one and reading the catalog again");
    this.stale = false;
    this.renewing = this.renew().finally(() => {
      this.renewing = null;
    });
    return this.renewing;
  }

  /**
   * A connection in the shared snapshot, for one read; give it back with `release`. Waits while every connection the
   * database may open is busy.
   * @returns {Promise<import("../postgres/connection.js").PgConnection>}
   */
  async acquire() {
    await this.ensure();
    this.readers = this.readers.filter((c) => !c.broken);
    const free = this.readers.find((c) => !c.pgsBusy);
    if (free) {
      free.pgsBusy = true;
      return free;
    }
    if (this.readers.length + 1 >= this.maxConnections) {
      await new Promise((resolve) => this.waiters.push(resolve));
      return this.acquire();
    }
    const generation = this.generation;
    const conn = await this.connectOne(this.snapshot);
    if (generation !== this.generation) {
      conn.close();
      return this.acquire();
    }
    conn.pgsBusy = true;
    this.readers.push(conn);
    return conn;
  }

  /**
   * Gives a connection back. One whose statement failed has an aborted transaction, and so no snapshot: it is closed.
   * @param {import("../postgres/connection.js").PgConnection} conn
   * @param {boolean} [failed]
   */
  release(conn, failed) {
    conn.pgsBusy = false;
    if (failed || conn.broken || conn.transactionStatus !== "T") {
      this.readers = this.readers.filter((c) => c !== conn);
      conn.close();
    }
    const next = this.waiters.shift();
    if (next) next();
  }

  /**
   * Runs one statement in the snapshot and returns all its rows as the engine's values, by column. For reads whose
   * size is already bounded: a page, the page plan, a catalog question.
   * @param {string} sql
   * @param {unknown[]} [params]
   * @returns {Promise<{ n: number, columns: unknown[][] }>}
   */
  async readStatement(sql, params) {
    const conn = await this.acquire();
    let failed = true, error = null, rows = 0;
    const before = pgsBytesIn(conn), began = performance.now();
    try {
      const got = await pgsCollect(conn.query(sql, { params, maxRows: 0 }));
      this.totals.statements++;
      this.totals.rows += got.n;
      rows = got.n;
      failed = false;
      return got;
    } catch (e) {
      error = e;
      throw e;
    } finally {
      const bytes = pgsBytesIn(conn) - before;
      this.totals.bytes += bytes;
      pgsTrace.on && pgsSayStatement(sql, { rows, bytes, began, error });
      this.release(conn, failed);
    }
  }

  /**
   * A small read for the SQL box's suggestions: one statement in the shared snapshot (read-only, as every read
   * is), under a statement timeout of its own (`timeoutMs`, set for that statement and put back after it), cancelled
   * on the server when `signal` aborts (the next keystroke). At most one runs at a time, so suggestions never take the
   * connections a query needs; one asked while another runs waits, and is dropped if its signal aborts meanwhile.
   * @param {string} sql
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ n: number, columns: unknown[][] } | null>} null when it was cancelled
   */
  assistRead(sql, options = {}) {
    const timeoutMs = Math.max(1, Math.round(options.timeoutMs ?? 1000)), signal = options.signal;
    const run = async () => {
      if (signal && signal.aborted) return null;
      const conn = await this.acquire();
      let failed = true, rows = 0, error = null;
      const before = pgsBytesIn(conn), began = performance.now();
      const cancel = () => { conn.cancel().catch(() => {}); };
      try {
        await conn.simpleQuery("SET LOCAL statement_timeout = " + timeoutMs);
        if (signal) signal.addEventListener("abort", cancel, { once: true });
        const got = await pgsCollect(conn.query(sql, { maxRows: 0 }));
        if (signal) signal.removeEventListener("abort", cancel);
        await conn.simpleQuery("SET LOCAL statement_timeout = " + (this.options.statementTimeoutMs ?? 300000));
        this.totals.statements++;
        rows = got.n;
        failed = false;
        return got;
      } catch (e) {
        error = e;
        if (signal && signal.aborted) return null;
        throw e;
      } finally {
        if (signal) signal.removeEventListener("abort", cancel);
        this.totals.bytes += pgsBytesIn(conn) - before;
        pgsTrace.on && pgsSayStatement(sql, { rows, bytes: pgsBytesIn(conn) - before, began, error });
        /* a cancelled or timed-out statement aborted the transaction: that connection goes, the next imports the snapshot */
        this.release(conn, failed);
      }
    };
    const next = (this.assistChain || Promise.resolve()).then(run, run);
    this.assistChain = next.catch(() => {});
    return next;
  }

  /**
   * A read of what the database holds now, outside the snapshot every other read shares: what the Datasets page lists
   * and the search asks of the catalog, which may be newer than the page's snapshot. A session of its own,
   * read-only, each statement its own transaction, one at a time.
   * `timeoutMs` bounds this one statement (a README's table reference): the session's statement_timeout is set
   * for it and put back after.
   * @param {string} sql
   * @param {unknown[]} [params]
   * @param {{ timeoutMs?: number }} [o]
   * @returns {Promise<{ n: number, columns: unknown[][] }>}
   */
  readNow(sql, params, o = {}) {
    const limit = Number.isInteger(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 0;
    const run = async () => {
      const conn = await this.nowSession();
      try {
        if (!limit) return await pgsCollect(conn.query(sql, { params, maxRows: 0 }));
        await conn.simpleQuery("SET statement_timeout = " + limit);
        try {
          return await pgsCollect(conn.query(sql, { params, maxRows: 0 }));
        } finally {
          await conn.simpleQuery("SET statement_timeout = " + (this.options.statementTimeoutMs ?? 300000)).catch(() => { if (this.now === conn) this.now = null; conn.close(); });
        }
      } finally {
        pgsTrace.on && pgsTrace.debug(this.label + " (catalog now): " + String(sql).replace(/\s+/g, " ").slice(0, 120));
      }
    };
    const next = (this.nowChain || Promise.resolve()).then(run, run);
    this.nowChain = next.catch(() => {});
    return next;
  }

  /** @private The session `readNow` reads in: opened on the first read, kept, opened again if it broke. */
  async nowSession() {
    if (this.closed) throw new Error("the database " + this.label + " was disconnected");
    if (this.now && !this.now.broken) return this.now;
    const o = this.options;
    const conn = await pgConnect(this.openTransport, {
      user: o.user, database: o.database, password: o.password, applicationName: (o.applicationName || "paris-parquet") + " (catalog)",
      allowCleartext: !!o.allowCleartext, allowMd5: !!o.allowMd5, parameters: { TimeZone: "UTC" }, ...pgsTraceOptions(),
    });
    try {
      await pgSessionLimits(conn, { statementTimeoutMs: o.statementTimeoutMs, idleInTransactionTimeoutMs: o.idleInTransactionTimeoutMs });
      await conn.simpleQuery("SET default_transaction_read_only = on");
    } catch (e) {
      conn.close();
      throw e;
    }
    if (this.closed) { conn.close(); throw new Error("the database " + this.label + " was disconnected"); }
    this.now = conn;
    return conn;
  }

  /**
   * The catalog's tables, for a list of what the database holds: names, kinds, rows (rowCount: `rows` null when not
   * known, `exact` whether they were counted), columns and types.
   */
  tables() {
    return [...this.byName.values()].map((t) => {
      const shown = this.rowCount(t.schema, t.name);
      return {
        schema: t.schema, name: t.name, kind: t.kind, rows: shown ? shown.rows : null, exact: !!shown && shown.exact,
        key: t.key ? t.key.name : null, writable: !!t.writable, columns: t.columns.map((c) => ({ name: c.name, type: c.typeName, nullable: !c.notNull })),
      };
    });
  }

  /**
   * The rows a table shows (postgres-row-count.js): its count in the snapshot when the page has one, else PostgreSQL's
   * estimate; null for a table the snapshot's catalog does not have, or one neither knows.
   * @param {string} schema
   * @param {string} name
   * @returns {{ rows: number, exact: boolean } | null}
   */
  rowCount(schema, name) {
    const key = schema + "\u0000" + name;
    const t = this.byName.get(key);
    if (!t || t.kind === "v" || t.kind === "f") return null;
    return pgsRowsShown(this.counts.get(key), t.rowFacts ? pgsRowEstimate(t.rowFacts) : t.reltuples >= 0 ? Math.round(t.reltuples) : null);
  }

  /** @private Whether a catalog table is to be counted exactly in this snapshot. */
  countsExactly(t) {
    return !!t.rowFacts && pgsCountsExactly(t.rowFacts, this.countAgain.has(t.schema + "\u0000" + t.name));
  }

  /**
   * Whether the tables of a schema were asked to be counted in the current snapshot.
   * @param {string} schema
   * @returns {boolean}
   */
  countAsked(schema) {
    return this.countRuns.has(schema);
  }

  /**
   * Marks a table to be counted in the next snapshot whatever its size: the page wrote to it.
   * @param {string} schema
   * @param {string} name
   */
  recount(schema, name) {
    this.countAgain.add(schema + "\u0000" + name);
  }

  /**
   * Counts a schema's tables exactly in the current snapshot, once a snapshot: those `rowCount` counts (postgres-row-count.js)
   * and not counted yet. A statement that fails or outlasts PGS_ROW_COUNT.TIMEOUT_MS leaves its tables' estimates.
   * @param {string} schema
   * @returns {Promise<number>} how many tables it counted
   */
  countSchema(schema) {
    const had = this.countRuns.get(schema);
    if (had) return had;
    const generation = this.generation;
    const run = (async () => {
      /* the snapshot was let go or lost: the counts are taken in the next one, which the next read takes */
      if (!this.primary || this.primary.broken || this.stale) return 0;
      const snapshot = this.snapshot;
      const tables = [...this.byName.values()].filter((t) => t.schema === schema && this.countsExactly(t) && !this.counts.has(t.schema + "\u0000" + t.name));
      let counted = 0;
      for (const st of pgsCountStatements(schema, tables.map((t) => ({ name: t.name, heap: t.rowFacts.heap })))) {
        if (this.closed || generation !== this.generation) break;
        let got;
        try {
          got = await this.countRead(st.sql, snapshot);
        } catch (e) {
          if (generation !== this.generation) break;
          pgsTrace.on && pgsTrace.info(this.label + ": " + st.names.length + " table" + (st.names.length === 1 ? "" : "s") + " of " + pgsIdent(schema) + " not counted (" + (e && e.message ? e.message : String(e)) + "); they show PostgreSQL's estimate");
          for (const name of st.names) this.countAgain.delete(schema + "\u0000" + name);
          continue;
        }
        if (generation !== this.generation) break;
        for (let i = 0; i < got.n; i++) {
          const name = st.names[Number(got.columns[0][i])];
          if (name === undefined) continue;
          this.counts.set(schema + "\u0000" + name, Number(got.columns[1][i]));
          this.countAgain.delete(schema + "\u0000" + name);
          counted++;
        }
      }
      return counted;
    })();
    this.countRuns.set(schema, run);
    return run;
  }

  /**
   * @private One count statement in the snapshot `snapshot`, on the session `readNow` reads in: a read-only transaction
   * that imports the snapshot, PGS_ROW_COUNT.TIMEOUT_MS for the statement, and ends after it, so the tables it read are
   * not left locked.
   */
  countRead(sql, snapshot) {
    const run = async () => {
      const conn = await this.nowSession();
      const began = performance.now(), before = pgsBytesIn(conn);
      let rows = 0, error = null;
      try {
        await conn.simpleQuery("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ; SET TRANSACTION SNAPSHOT " + pgsLiteral(snapshot) + "; SET LOCAL statement_timeout = " + PGS_ROW_COUNT.TIMEOUT_MS);
        const got = await pgsCollect(conn.query(sql, { maxRows: 0 }));
        this.totals.statements++;
        rows = got.n;
        return got;
      } catch (e) {
        error = e;
        throw e;
      } finally {
        this.totals.bytes += pgsBytesIn(conn) - before;
        pgsTrace.on && pgsSayStatement(sql, { rows, bytes: pgsBytesIn(conn) - before, began, error });
        await conn.simpleQuery("ROLLBACK").catch(() => { if (this.now === conn) this.now = null; conn.close(); });
      }
    };
    const next = (this.nowChain || Promise.resolve()).then(run, run);
    this.nowChain = next.catch(() => {});
    return next;
  }

  /**
   * The dataset of a catalog table in the current snapshot (one per table and snapshot, so pages planned once serve
   * every query in it).
   * @param {object} table
   */
  dataset(table) {
    const key = table.schema + "\u0000" + table.name;
    let d = this.datasets.get(key);
    if (!d || d.generation !== this.generation) {
      d = pgsTableDataset(this, table, PGS_READER);
      this.datasets.set(key, d);
    }
    return d;
  }

  /**
   * The table a name means, by PostgreSQL's rules: an unquoted part is folded to lower case, a quoted one is exact; a
   * name without a schema is looked for along the session's search_path. Null for a name the database does not have.
   * @param {({ name: string, quoted?: boolean } | string)[]} nameParts
   * @returns {{ name: string, label: string, dataset: object, database: PgDatabase } | null}
   */
  lookup(nameParts) {
    const table = this.findTable(nameParts);
    if (!table) return null;
    return { name: table.name, label: this.label + ": " + table.schema + "." + table.name, dataset: this.dataset(table), database: this };
  }

  /** @private The catalog's table a name means (see `lookup`), or null; `parts` without the database's own name. */
  findTable(nameParts) {
    const parts = this.ownParts(nameParts);
    if (!parts) return null;
    let table = null;
    if (parts.length === 2) table = this.byName.get(pgsFold(parts[0]) + "\u0000" + pgsFold(parts[1])) || null;
    else if (parts.length === 1) {
      const name = pgsFold(parts[0]);
      for (const s of this.searchPath) {
        table = this.byName.get(s + "\u0000" + name) || null;
        if (table) break;
      }
    }
    return table;
  }

  /** @private Name parts as strings or { name, quoted }, without a leading database name that is this one's; null for another's. */
  ownParts(nameParts) {
    const parts = nameParts.map((p) => (typeof p === "string" ? { name: p, quoted: false } : p));
    if (parts.length !== 3) return parts;
    return pgsFold(parts[0]) === this.databaseName ? parts.slice(1) : null;
  }

  /**
   * The table a write names (P12, decision 2): one the catalog has, or a new one in a schema of this database
   * (`CREATE TABLE demo.t …`). Its schema and name as PostgreSQL folds them, whether it exists, and its rows as
   * `rowCount` has them. Null for a name that is not this database's.
   * @param {({ name: string, quoted?: boolean } | string)[]} nameParts
   * @returns {{ schema: string, name: string, exists: boolean, rows: number | null } | null}
   */
  writeTarget(nameParts) {
    const table = this.findTable(nameParts);
    if (table) {
      const shown = this.rowCount(table.schema, table.name);
      return { schema: table.schema, name: table.name, exists: true, rows: shown ? shown.rows : null };
    }
    const parts = this.ownParts(nameParts);
    if (!parts || parts.length !== 2 || !this.schemas || !this.schemas.has(pgsFold(parts[0]))) return null;
    return { schema: pgsFold(parts[0]), name: pgsFold(parts[1]), exists: false, rows: null };
  }

  /** Plans a table dataset's pages in the snapshot, once. */
  async plan(dataset) {
    if (dataset.generation !== this.generation) throw new Error(dataset.parts[0].path + " was opened in an earlier snapshot of the database, which has ended; open it again");
    if (!dataset.planning) {
      /* the pages counted every row of the table in the snapshot: that is its count */
      dataset.planning = pgsPlanPages(dataset, { query: (sql) => this.readStatement(sql) }, this.options.pageRows).then((d) => {
        if (d.generation === this.generation) this.counts.set(d.relation.schema + "\u0000" + d.relation.name, d.numRows);
        return d;
      });
    }
    return dataset.planning;
  }

  /**
   * Reads one table for a query that also reads files: the columns asked for, the pushable conjuncts of its WHERE, and
   * the join keys as the engine chose to send them (request.access, from chooseKeyAccess), in batches fetched one
   * Execute at a time so only what the engine is working on is held.
   *
   * @param {import("../../application/ports/source-reader.js").DatabaseScanRequest & { access?: { mode: string, perStatement?: number } }} request
   */
  scan(request) {
    const db = this;
    /** @type {import("../../application/ports/source-reader.js").DatabaseReadReport} */
    const report = { statements: 0, sql: [], pushed: [], access: "every row", rows: 0, bytes: 0 };
    const run = async function* () {
      const table = request.dataset.relation;
      const columns = table.columns;
      const conds = pgsPushablePredicates(request.where, columns);
      report.pushed = conds.slice();
      const access = request.access || { mode: "scan" };
      if (access.mode === "none") {
        report.access = "nothing: no key to look up";
        return;
      }
      const statements = [];
      if (access.mode === "any" && request.keys) {
        const col = columns.find((c) => c.name === request.keys.column);
        const chunks = col ? pgsKeyChunks(request.keys.values, col, access.perStatement || request.keys.values.length || 1) : null;
        if (chunks && !chunks.length) {
          report.access = "nothing: no key can equal a value of " + col.name;
          return;
        }
        if (chunks) {
          const cond = pgsIdent(col.name) + " = ANY($1::" + col.typeName + "[])";
          for (const c of chunks) statements.push({ sql: pgsSelect(table, request.columns, conds.concat(cond), request.limit), params: [c.text] });
          report.access = request.keys.values.length.toLocaleString("en-US") + " keys of " + col.name + " as = ANY($1), " + chunks.length + " statement" + (chunks.length === 1 ? "" : "s");
        }
      }
      if (!statements.length && request.range && (access.mode === "range" || access.mode === "any")) {
        const col = columns.find((c) => c.name === request.range.column);
        const lo = String(request.range.lo), hi = String(request.range.hi);
        if (col && col.spec.kind === "number" && /^-?[\d.e+-]+$/i.test(lo) && /^-?[\d.e+-]+$/i.test(hi)) {
          const cond = pgsIdent(col.name) + " BETWEEN " + lo + " AND " + hi;
          statements.push({ sql: pgsSelect(table, request.columns, conds.concat(cond), request.limit), params: [] });
          report.access = "the keys' range of " + col.name + ", " + lo + " to " + hi;
        }
      }
      if (!statements.length) {
        statements.push({ sql: pgsSelect(table, request.columns, conds, request.limit), params: [] });
        report.access = conds.length ? "the rows the pushed conditions keep" : "every row";
      }
      const conn = await db.acquire();
      let failed = true, error = null;
      const before = pgsBytesIn(conn);
      /* the statement running, for its trace line: written when it ends, or in `finally` when it failed or the engine
         stopped reading early */
      let current = null;
      try {
        for (const st of statements) {
          report.statements++;
          report.sql.push(st.sql);
          db.totals.statements++;
          const rows = request.batchRows || PGS_SCAN_ROWS;
          current = { sql: st.sql, rows: 0, fetches: 0, from: pgsBytesIn(conn), began: performance.now() };
          for await (const b of conn.query(st.sql, { params: st.params, maxRows: rows, batchRows: rows })) {
            const v = pgsBatchValues(b);
            report.rows += v.n;
            db.totals.rows += v.n;
            current.rows += v.n;
            current.fetches++;
            report.bytes = pgsBytesIn(conn) - before;
            if (v.n) yield v;
          }
          pgsTrace.on && pgsSayStatement(current.sql, { rows: current.rows, bytes: pgsBytesIn(conn) - current.from, fetches: current.fetches, began: current.began });
          current = null;
        }
        failed = false;
      } catch (e) {
        error = e;
        throw e;
      } finally {
        const bytes = pgsBytesIn(conn) - before;
        db.totals.bytes += bytes;
        report.bytes = bytes;
        if (current && pgsTrace.on) {
          pgsSayStatement(current.sql, { rows: current.rows, bytes: pgsBytesIn(conn) - current.from, fetches: current.fetches, began: current.began, error, stopped: !error });
        }
        db.release(conn, failed);
      }
    };
    const it = run();
    return Object.assign(it, { report });
  }

  /**
   * Sends a query whose every table is in this database to it whole, printed by the front-end from the model (so what
   * runs is what the page understood), and fetches its first rows: up to `firstRows`, or fewer once they would hold
   * half the budget. The cursor stays open in the snapshot for `more.fetch`. Null when the front-end cannot print the
   * query as PostgreSQL, and the engine runs it instead.
   *
   * @param {object} model the statement's model
   * @param {(nameParts: object[]) => object | null} _resolve how the query's names resolved (every one to this database)
   * @param {{ lib: { printModel(model: object, dialect: string, options?: object): { text: string, unprintable: object[] } },
   *   firstRows?: number, budget?: number, signal?: AbortSignal | null }} options (`signal`: the run let go, the statement cancelled while its first rows come)
   * @returns {Promise<import("../../application/ports/source-reader.js").DatabasePushResult | null>}
   */
  async pushQuery(model, _resolve, options) {
    const printed = options.lib.printModel(model, "postgres", { pretty: false });
    if (!printed || (printed.unprintable && printed.unprintable.length)) return null;
    const sql = printed.text;
    while (this.cursors.length >= PGS_CURSORS) await this.cursors[0].close("a newer query sent to the database took its connection");
    const conn = await this.acquire();
    this.totals.statements++;
    const before = pgsBytesIn(conn);
    const it = conn.query(sql, { maxRows: PGS_PUSH_ROWS, batchRows: PGS_PUSH_ROWS })[Symbol.asyncIterator]();
    let specs = null, names = null, done = false, released = false;
    const cursor = {
      lost: false,
      endedBy: null,
      async close(why) {
        if (done) return;
        done = true;
        cursor.endedBy = why || "closed";
        try { await it.return(); } catch { /* the connection is closed below */ }
        finish(false);
      },
    };
    /* the run let go while its first rows come (an embedded result past its time): the statement is cancelled on
       the server, while the connection is still this one's */
    const signal = options.signal || null;
    const cancel = () => { if (!released) conn.cancel().catch(() => {}); };
    if (signal) signal.addEventListener("abort", cancel, { once: true });
    const finish = (failed) => {
      if (released) return;
      if (signal) signal.removeEventListener("abort", cancel);
      released = true;
      done = true;
      this.totals.bytes += pgsBytesIn(conn) - before;
      this.cursors = this.cursors.filter((c) => c !== cursor);
      this.release(conn, failed);
    };
    /* rows until `maxRows` more or `maxBytes` more held, or the end of the result */
    const pull = async (maxRows, maxBytes) => {
      let cols = null, n = 0, held = 0;
      const from = pgsBytesIn(conn);
      try {
        while (!done && n < maxRows && held < maxBytes) {
          if (cursor.lost) throw new Error("the database's snapshot ended while this result was open; run the query again");
          const step = await it.next();
          if (step.done) {
            finish(false);
            break;
          }
          const b = step.value;
          if (!specs) {
            specs = b.columns.map((c) => pgSourceSpec(c.oid, c.typmod, c.name));
            names = b.columns.map((c) => c.name);
          }
          const v = pgsBatchValues(b);
          if (!cols) cols = v.columns;
          else for (let i = 0; i < cols.length; i++) for (const x of v.columns[i]) cols[i].push(x);
          n += v.n;
          this.totals.rows += v.n;
          held += v.n * specs.reduce((s, sp) => s + pgsHeldBytes(sp), 0);
        }
      } catch (e) {
        finish(true);
        throw e;
      }
      return { n, columns: cols || (names ? names.map(() => []) : []), bytes: pgsBytesIn(conn) - from };
    };
    const began = performance.now();
    let first;
    try {
      first = await pull(Math.max(1, options.firstRows || 10000), (options.budget || 512 * 1024 * 1024) / 2);
    } catch (e) {
      pgsTrace.on && pgsSayStatement(sql, { rows: 0, bytes: pgsBytesIn(conn) - before, began, error: e });
      throw e;
    } finally {
      /* the run's signal is the first rows' only: Load more is the result's own, later */
      if (signal) signal.removeEventListener("abort", cancel);
    }
    pgsTrace.on && pgsSayStatement(sql, { rows: first.n, bytes: first.bytes, began, open: !done });
    /* Load more: a line each, as chatter, with the cursor's page (the first rows were its first) */
    let page = 1;
    const more = async (/** @type {number} */ maxRows, /** @type {number} */ maxBytes) => {
      const at = performance.now();
      const got = await pull(maxRows, maxBytes);
      page++;
      pgsTrace.on && pgsTrace.debug("Load more, page " + page + " of the cursor of " + this.label + ": " + got.n.toLocaleString("en-US") + " rows, " + got.bytes.toLocaleString("en-US") + " bytes, " +
        Math.round(performance.now() - at) + " ms" + (done ? "; the result's end" : ""));
      return got;
    };
    if (!done) this.cursors.push(cursor);
    return {
      sql,
      database: this.label,
      columns: (names || []).map((name, i) => ({ name, spec: specs[i], rows: first.columns[i] || [] })),
      n: first.n,
      bytes: pgsBytesIn(conn) - before,
      more: done ? null : {
        done: () => done,
        endedBy: () => cursor.endedBy,
        fetch: async (maxRows, maxBytes) => (done ? { n: 0, columns: names.map(() => []), bytes: 0 } : more(maxRows, maxBytes || Infinity)),
        close: () => cursor.close("closed"),
      },
      notes: ["sent whole to PostgreSQL (" + this.label + "): text in it compares and sorts by the database's collation, not by code point"],
    };
  }

  /**
   * Writes a whole table to a parquet writer (`pwStream` of src/page/infrastructure/parquet/write.js), page by page: each page goes out of
   * the server by `COPY (page) TO STDOUT (FORMAT binary)` and into the writer as one row group before the next page is
   * asked for, so what is held is one page whatever the table's size.
   *
   * @param {object} dataset a table dataset of this database
   * @param {{ write(relation: object): Promise<void>, close(): Promise<object> }} writer
   * @param {{ onProgress?: (p: { pages: number, of: number, rows: number }) => unknown }} [options]
   */
  async materialize(dataset, writer, options = {}) {
    await this.plan(dataset);
    const table = dataset.relation, names = table.columns.map((c) => c.name), specs = table.columns.map((c) => c.spec);
    const groups = dataset.parts[0].meta.rowGroups;
    const conn = await this.acquire();
    let failed = true, rows = 0, copied = 0, error = null;
    const before = pgsBytesIn(conn), began = performance.now();
    try {
      for (let gi = 0; gi < groups.length; gi++) {
        const rg = groups[gi];
        let n = 0;
        this.totals.statements++;
        for await (const b of conn.copyOut(pgsPageSelect(table, names, rg.page), { batchRows: PGS_PAGE_ROWS })) {
          const v = pgsBatchValues(b);
          n += v.n;
          if (v.n) await writer.write({ cols: names.map((name, i) => ({ name, spec: specs[i], rows: v.columns[i] })), n: v.n });
        }
        if (n !== rg.numRows) throw new Error("page " + (gi + 1) + " of " + dataset.parts[0].path + " copied " + n + " rows where its snapshot has " + rg.numRows);
        rows += n;
        copied = gi + 1;
        if (options.onProgress) await options.onProgress({ pages: gi + 1, of: groups.length, rows });
      }
      if (!groups.length) await writer.write({ cols: names.map((name, i) => ({ name, spec: specs[i], rows: [] })), n: 0 });
      failed = false;
    } catch (e) {
      error = e;
      throw e;
    } finally {
      this.totals.rows += rows;
      this.totals.bytes += pgsBytesIn(conn) - before;
      /* one line for the whole COPY, not one per page: the pages and the bytes at the end */
      pgsTrace.on && pgsSayStatement("COPY (" + dataset.parts[0].path + ", page by page) TO STDOUT (FORMAT binary)", { rows, bytes: pgsBytesIn(conn) - before, pages: copied, began, error });
      this.release(conn, failed);
    }
    const out = await writer.close();
    return { ...out, pages: groups.length, sourceBytes: pgsBytesIn(conn) - before };
  }

  /**
   * Writes a query's result to a parquet writer as it is fetched, one Execute of `PGS_PAGE_ROWS` rows at a time: the
   * next rows are asked for only once the writer has the last ones, so what is held stays one fetch.
   *
   * @param {string} sql
   * @param {{ write(relation: object): Promise<void>, close(): Promise<object> }} writer
   */
  async materializeQuery(sql, writer) {
    const conn = await this.acquire();
    let failed = true, rows = 0, wrote = false, fetches = 0, error = null;
    const before = pgsBytesIn(conn), began = performance.now();
    try {
      this.totals.statements++;
      for await (const b of conn.query(sql, { maxRows: PGS_PAGE_ROWS, batchRows: PGS_PAGE_ROWS })) {
        const specs = b.columns.map((c) => pgSourceSpec(c.oid, c.typmod, c.name));
        const v = pgsBatchValues(b);
        if (v.n || !wrote) await writer.write({ cols: b.columns.map((c, i) => ({ name: c.name, spec: specs[i], rows: v.columns[i] })), n: v.n });
        wrote = true;
        rows += v.n;
        fetches++;
      }
      failed = false;
    } catch (e) {
      error = e;
      throw e;
    } finally {
      this.totals.rows += rows;
      pgsTrace.on && pgsSayStatement(sql, { rows, bytes: pgsBytesIn(conn) - before, fetches, began, error });
      this.release(conn, failed);
    }
    return writer.close();
  }

  /**
   * Takes the new snapshot now when a write has committed since the last one, so the catalog (the Databases section,
   * names in SQL) shows tables a script created or dropped. Nothing happens when nothing was written.
   */
  async freshen() {
    if (this.stale) await this.ensure();
  }

  /**
   * Lets the snapshot go before a statement that needs an exclusive lock (ALTER, DROP, TRUNCATE; P12, decision 5): every
   * table a read touched stays share-locked until the snapshot's transaction ends, so the write session would wait on
   * this page's own reads. A result still open for Load more says the snapshot ended; the next read takes a new one.
   */
  releaseSnapshot() {
    if (!this.primary) return;
    for (const cur of this.cursors.splice(0)) cur.lost = true;
    for (const c of this.readers) c.close();
    this.readers = [];
    this.primary.close();
    this.primary = null;
    this.stale = true;
    pgsTrace.on && pgsTrace.info(this.label + ": snapshot " + this.snapshot + " let go before a statement that locks a table; the next read takes a new one");
  }

  /** Whether the write session is inside a transaction a script opened (BEGIN), or one that failed. */
  inTransaction() {
    return !!this.writer && !this.writer.broken && this.writer.transactionStatus !== "I";
  }

  /** @private The write session: opened on the first write, kept, opened again if it broke outside a transaction. */
  async writeSession() {
    if (this.closed) throw new Error("the database " + this.label + " was disconnected");
    if (this.writer && !this.writer.broken) return this.writer;
    if (this.opening) return this.opening;
    const o = this.options;
    this.opening = (async () => {
      const conn = await pgConnect(this.openTransport, {
        user: o.user, database: o.database, password: o.password, applicationName: (o.applicationName || "paris-parquet") + " (write)",
        allowCleartext: !!o.allowCleartext, allowMd5: !!o.allowMd5, parameters: { TimeZone: "UTC" }, ...pgsTraceOptions(),
      });
      try {
        await pgSessionLimits(conn, { statementTimeoutMs: o.statementTimeoutMs, idleInTransactionTimeoutMs: o.idleInTransactionTimeoutMs });
      } catch (e) {
        conn.close();
        throw e;
      }
      pgsTrace.on && pgsTrace.info(this.label + ": write session opened, pid " + conn.processId + "; the snapshot stays read-only");
      this.writer = conn;
      return conn;
    })().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  /**
   * @private After a statement on the write session: a commit marks the snapshot stale; a statement that failed inside
   * a transaction leaves it aborted, and it is rolled back at once (P12, decision 4), so the session is never left open.
   * @returns {Promise<{ committed: boolean, inTransaction: boolean, rolledBack: boolean }>}
   */
  async afterWrite(conn, before, failed) {
    const now = conn.broken ? "I" : conn.transactionStatus;
    let rolledBack = false;
    if (failed && now === "E") {
      await conn.simpleQuery("ROLLBACK").catch(() => {});
      rolledBack = true;
    }
    const committed = !failed && now === "I";
    if (committed) {
      this.stale = true;
      this.wrote.commits++;
    }
    return { committed, inTransaction: !rolledBack && now !== "I", rolledBack: rolledBack || (failed && before !== "I") };
  }

  /**
   * Runs one write on the write session (P12, decisions 2 and 3): a statement sent whole, as the person wrote it. Rows it returns
   * (RETURNING) are kept up to `keepRows` or `keepBytes` and counted past them, so a large RETURNING holds a screenful.
   * A cancel (`signal`) sends PostgreSQL a CancelRequest for it. A failure keeps its PgError, with `rolledBack` set when
   * it ended a transaction the script had open.
   *
   * @param {string} sql
   * @param {{ keepRows?: number, keepBytes?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ command: string, rows: number | null, committed: boolean, inTransaction: boolean,
   *   result: { names: string[], specs: object[], columns: unknown[][], n: number, dropped: number } | null }>}
   */
  async write(sql, options = {}) {
    const conn = await this.writeSession();
    const before = conn.transactionStatus;
    const keepRows = options.keepRows ?? 10000, keepBytes = options.keepBytes ?? 64 * 1024 * 1024;
    const from = pgsBytesIn(conn), began = performance.now();
    const onAbort = () => conn.cancel().catch(() => {});
    if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
    let result = null, kept = 0, held = 0, failed = true, error = null;
    this.wrote.statements++;
    this.totals.statements++;
    try {
      for await (const b of conn.query(sql, { maxRows: 0 })) {
        if (!b.columns.length) continue;
        if (!result) {
          const specs = b.columns.map((c) => pgSourceSpec(c.oid, c.typmod, c.name));
          result = { names: b.columns.map((c) => c.name), specs, columns: b.columns.map(() => []), n: 0, dropped: 0 };
        }
        const v = pgsBatchValues(b);
        const room = held < keepBytes ? Math.max(0, keepRows - kept) : 0;
        const take = Math.min(room, v.n);
        for (let i = 0; i < result.columns.length; i++) for (let r = 0; r < take; r++) result.columns[i].push(v.columns[i][r]);
        kept += take;
        held += take * result.specs.reduce((s, sp) => s + pgsHeldBytes(sp), 0);
        result.dropped += v.n - take;
      }
      if (result) result.n = kept;
      failed = false;
    } catch (e) {
      error = e;
    } finally {
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
    }
    const after = await this.afterWrite(conn, before, failed);
    const command = conn.lastCommand;
    pgsTrace.on && pgsSayStatement(sql, { rows: kept, bytes: pgsBytesIn(conn) - from, began, error });
    pgsTrace.on && !error && pgsTrace.info(this.label + ": " + command + (after.committed ? ", committed" : after.inTransaction ? ", in the transaction BEGIN opened" : ""));
    if (error) {
      if (after.rolledBack) /** @type {any} */ (error).rolledBack = true;
      throw error;
    }
    return { command, rows: pgCommandRows(command), committed: after.committed, inTransaction: after.inTransaction, result };
  }

  /**
   * Runs a transaction statement of a script on the write session (P12, decision 4): BEGIN or START TRANSACTION, COMMIT or
   * END, ROLLBACK or ABORT, SAVEPOINT, RELEASE, ROLLBACK TO. Answers its command tag (a COMMIT of a failed transaction
   * answers ROLLBACK) and whether it committed.
   *
   * @param {string} sql
   * @returns {Promise<{ command: string, committed: boolean, inTransaction: boolean }>}
   */
  async transaction(sql) {
    const conn = await this.writeSession();
    const before = conn.transactionStatus;
    let failed = true;
    try {
      const results = await conn.simpleQuery(sql);
      failed = false;
      const command = results.length ? results[results.length - 1].command : "";
      const committed = before !== "I" && conn.transactionStatus === "I" && command === "COMMIT";
      if (committed) {
        this.stale = true;
        this.wrote.commits++;
      }
      pgsTrace.on && pgsTrace.info(this.label + ": " + command + " on the write session (pid " + conn.processId + ")");
      return { command, committed, inTransaction: conn.transactionStatus !== "I" };
    } finally {
      if (failed) await this.afterWrite(conn, before, true);
    }
  }

  /**
   * Loads rows into a table by `COPY … FROM STDIN (FORMAT binary)` on the write session (P12, decision 3): each batch the
   * engine yields is written as binary COPY data and sent before the next is asked for, so what is held is one batch.
   * A cancel (`signal`) fails the COPY, and PostgreSQL keeps none of it. Answers the rows copied.
   *
   * @param {string} sql `COPY table (columns) FROM STDIN (FORMAT binary)`
   * @param {string[]} types each column's COPY type (PG_COPY_TYPES)
   * @param {string[]} names the columns' names, for errors
   * @param {AsyncIterable<{ columns: unknown[][], n: number }>} batches
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ command: string, rows: number }>}
   */
  async copyIn(sql, types, names, batches, options = {}) {
    const conn = await this.writeSession();
    const before = conn.transactionStatus;
    const writer = new PgCopyBinaryWriter(types, names);
    const signal = options.signal;
    const from = pgsBytesIn(conn), began = performance.now();
    let sent = 0, error = null, command = "";
    this.wrote.statements++;
    this.totals.statements++;
    const data = async function* () {
      for await (const b of batches) {
        if (signal && signal.aborted) throw new Error("cancelled: the load stopped before its end, and PostgreSQL keeps none of it");
        if (!b.n) continue;
        const bytes = writer.rowsOf(b.columns, b.n);
        sent += bytes.length;
        yield bytes;
      }
      if (signal && signal.aborted) throw new Error("cancelled: the load stopped before its end, and PostgreSQL keeps none of it");
      yield writer.end();
    };
    try {
      command = await conn.copyIn(sql, data());
    } catch (e) {
      error = e;
    }
    const after = await this.afterWrite(conn, before, !!error);
    pgsTrace.on && pgsTrace.info(pgsSqlHead(sql) + " | " + writer.rows.toLocaleString("en-US") + " rows, " + sent.toLocaleString("en-US") + " bytes out, " +
      (pgsBytesIn(conn) - from) + " in, " + Math.round(performance.now() - began) + " ms" + (error ? "; failed: " + (/** @type {any} */ (error).message ?? String(error)) : ""));
    if (error) {
      if (after.rolledBack) /** @type {any} */ (error).rolledBack = true;
      throw error;
    }
    return { command, rows: pgCommandRows(command) ?? writer.rows };
  }

  /** Ends a transaction a script left open: rolled back, so nothing it did is kept. Answers whether there was one. */
  async rollbackOpen() {
    if (!this.inTransaction()) return false;
    await /** @type {any} */ (this.writer).simpleQuery("ROLLBACK");
    pgsTrace.on && pgsTrace.info(this.label + ": a script ended inside a transaction; it was rolled back");
    return true;
  }

  /** Asks PostgreSQL to cancel what the write session is running (CancelRequest), as a read's cancel does. */
  async cancelWrite() {
    if (this.writer && !this.writer.broken) await this.writer.cancel();
  }

  /** Ends every session: the snapshot is let go, and a transaction left open on the write session ends unkept. */
  close() {
    this.closed = true;
    if (this.writer) this.writer.close();
    this.writer = null;
    if (this.now) this.now.close();
    this.now = null;
    for (const cur of this.cursors.splice(0)) cur.lost = true;
    for (const c of this.readers) c.close();
    this.readers = [];
    if (this.primary) this.primary.close();
    for (const w of this.waiters.splice(0)) w();
  }
}

/**
 * Connects to a database through `openTransport` (the relay's WebSocket in the page, TCP in Node tests), takes the
 * snapshot every read will share, and reads the catalog.
 *
 * @param {ConstructorParameters<typeof PgDatabase>[0]} options
 * @returns {Promise<PgDatabase>}
 */
export function pgsConnectDatabase(options) {
  return new PgDatabase(options).open();
}
