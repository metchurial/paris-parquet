/**
 * A PostgreSQL connection over any byte transport: startup (protocol 3.2, accepting 3.0), authentication, the simple
 * and extended query protocols with binary results decoded into columnar batches, binary COPY out, and cancel.
 *
 * Messages are handled synchronously as they are framed: the operation in progress installs a handler, and one
 * operation runs at a time. Every operation sends exactly one Sync (or one simple Query) and finishes at the one
 * ReadyForQuery that answers it, which is also where an error is reported: after an ErrorResponse the server skips
 * everything up to the Sync, so waiting for ReadyForQuery is all the recovery the protocol needs.
 */

import { PgBatchBuilder } from "./batch.js";
import { PgCopyBinaryReader } from "./copy.js";
import { pgErrorOf, pgNoticeFields } from "./errors.js";
import { pgMd5Password } from "./md5.js";
import { PgScramClient } from "./scram.js";
import { pgIsBinaryType } from "./types.js";
import { PG_CODES, PgMessageReader, PgMessageWriter, pgEncode, pgInt16, pgInt32, pgStrings, pgText } from "./wire.js";

/**
 * The transport port: bytes in both directions over something that reaches the server (a WebSocket through the relay
 * in the page, a TCP socket in Node tests). `onData` and `onClose` each take one callback; data that arrives before
 * `onData` is called is kept for it.
 *
 * @typedef {{
 *   send(bytes: Uint8Array): void,
 *   onData(callback: (chunk: Uint8Array) => void): void,
 *   onClose(callback: (info: { code?: number, reason?: string, error?: Error }) => void): void,
 *   close(): void
 * }} PgTransport
 */

/**
 * Opens a fresh transport to the same server; called once for the session and once per cancel.
 * @typedef {() => Promise<PgTransport>} PgOpenTransport
 */

/**
 * @typedef {{
 *   user: string,
 *   database?: string,
 *   password?: string | (() => string | Promise<string>),
 *   allowCleartext?: boolean,
 *   allowMd5?: boolean,
 *   protocol?: "3.0" | "3.2",
 *   applicationName?: string,
 *   parameters?: Record<string, string>,
 *   onNotice?: (fields: Record<string, string>) => void,
 *   onNotification?: (note: { pid: number, channel: string, payload: string }) => void,
 *   trace?: PgTrace
 * }} PgConnectOptions
 * `trace` is where the connection says what it does: the page hands it its `db` tracer; the server, which shares
 * this client, hands none, and nothing is said.
 */

/**
 * A tracer as the page's trace port makes one (application/ports/trace.js), as far as the client uses it. A call site
 * reads `t && t.on && t.info(...)`, so nothing is built while it is off; never a password, a nonce, a salt, a proof or
 * the cancel key, and never a row.
 * @typedef {{ on: boolean, debug: (...a: unknown[]) => void, info: (...a: unknown[]) => void, warn: (...a: unknown[]) => void }} PgTrace
 */

/**
 * @typedef {{
 *   params?: (string | number | bigint | boolean | Uint8Array | null | undefined)[],
 *   maxRows?: number,
 *   batchRows?: number,
 *   batchBytes?: number
 * }} PgQueryOptions
 */

/**
 * One statement's result from the simple query protocol, as text: for session commands, not for data.
 * @typedef {{ command: string, fields: string[], rows: (string | null)[][] }} PgSimpleResult
 */

/** A queue of batches between the message handler, which fills it, and an async generator, which drains it. */
class PgBatchQueue {
  constructor() {
    /** @type {import("./batch.js").PgBatch[]} */
    this.items = [];
    this.waiter = null;
    this.done = false;
    this.error = null;
  }

  push(batch) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(batch);
    } else this.items.push(batch);
  }

  end(error) {
    this.done = true;
    this.error = error ?? null;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      if (error) w.reject(error);
      else w.resolve(null);
    }
  }

  /** The next batch, or null once the queue has ended. */
  next() {
    if (this.items.length) return Promise.resolve(this.items.shift());
    if (this.done) return this.error ? Promise.reject(this.error) : Promise.resolve(null);
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }
}

/**
 * Connects and authenticates. Resolves once the server is ready for the first query.
 *
 * @param {PgOpenTransport} openTransport
 * @param {PgConnectOptions} options
 * @returns {Promise<PgConnection>}
 */
export async function pgConnect(openTransport, options) {
  const conn = new PgConnection(openTransport, options);
  await conn.start(await openTransport());
  return conn;
}

/** An open PostgreSQL session. Make one with `pgConnect`. */
export class PgConnection {
  /**
   * @param {PgOpenTransport} openTransport
   * @param {PgConnectOptions} options
   */
  constructor(openTransport, options) {
    this.openTransport = openTransport;
    this.options = options;
    /** the protocol version in use, after any negotiation */
    this.protocol = { major: 3, minor: options.protocol === "3.0" ? 0 : 2 };
    /** what NegotiateProtocolVersion said, when the server sent it */
    this.negotiation = null;
    /** @type {Record<string, string>} ParameterStatus values: server_version, TimeZone, ... */
    this.parameters = {};
    this.processId = 0;
    /** the cancel key: 4 bytes in protocol 3.0, up to 256 (PostgreSQL 18 sends 32) in 3.2 */
    this.secretKey = new Uint8Array(0);
    /** how the server authenticated us: "trust" (it asked for nothing), "SCRAM-SHA-256", "md5" or "cleartext" */
    this.authentication = "trust";
    /** "I" idle, "T" in a transaction, "E" in a failed transaction */
    this.transactionStatus = "I";
    /** the last CommandComplete tag, such as "SELECT 10" */
    this.lastCommand = "";
    /** Syncs (and simple Queries) sent, ReadyForQuery messages received: equal whenever no operation runs */
    this.counters = { syncs: 0, ready: 0 };
    /** @type {Error | null} set once the connection can no longer be used */
    this.broken = null;
    this.handler = null;
    this.pending = null;
    this.tail = Promise.resolve();
    this.writer = new PgMessageWriter();
    this.reader = new PgMessageReader((type, body) => this.message(type, body));
  }

  /** @private @param {PgTransport} transport */
  start(transport) {
    this.transport = transport;
    transport.onData((chunk) => {
      try {
        this.reader.push(chunk);
      } catch (e) {
        this.fail(e);
      }
    });
    transport.onClose((info) => {
      const why = info.error?.message ?? (info.code === 4401 ? "the relay refused the token" : info.reason || (info.code ? "code " + info.code : ""));
      /* the relay's close code says which side ended it (a token refused, a sign-in ended, TLS to the server), which the
         reason text alone would only hint at */
      const err = new Error("the connection to PostgreSQL closed" + (why ? ": " + why : ""));
      if (info.code) /** @type {any} */ (err).closeCode = info.code;
      this.fail(err);
    });
    const opts = this.options;
    const trace = opts.trace;
    const began = performance.now();
    return new Promise((resolve, reject) => {
      this.pending = (e) => {
        trace && trace.on && trace.info("connect to " + this.where() + " failed after " + Math.round(performance.now() - began) + " ms: " + (e && e.message ? e.message : String(e)));
        reject(e);
      };
      let scram = null, verified = false;
      const password = async () => {
        const p = typeof opts.password === "function" ? await opts.password() : opts.password;
        if (p === undefined || p === null) throw new Error("the server asks for a password and none was given");
        return p;
      };
      /* an answer to the server sent once a password promise or SCRAM's key derivation resolves: by then the relay may
         have closed (a sign-out, a backend restart), and the throw would reach no one; `write` breaks the connection, so
         it rejects the connect instead */
      const send = (build) => {
        if (!this.broken) this.write(build(this.writer).take());
      };
      const refuse = (method) => {
        this.fail(new Error("the server asks for a " + method + " password; it is refused unless allowed, since it " +
          (method === "cleartext" ? "would cross the relay as plain text" : "is a weak, replayable hash")));
      };
      this.handler = (t, body) => {
        if (t === "R") {
          const code = pgInt32(body, 0);
          if (code === 0) {
            /* a server that skips SCRAM's last step would never have proven it knows the password */
            if (scram && !verified) return this.fail(new Error("SCRAM: the server accepted us without proving itself"));
            return;
          }
          if (code === 3) {
            if (!opts.allowCleartext) return refuse("cleartext");
            this.authentication = "cleartext";
            password().then((p) => send((w) => w.begin("p").cstr(p).end())).catch((e) => this.fail(e));
            return;
          }
          if (code === 5) {
            if (!opts.allowMd5) return refuse("MD5");
            this.authentication = "md5";
            const salt = body.slice(4, 8);
            password().then((p) => send((w) => w.begin("p").cstr(pgMd5Password(opts.user, p, salt)).end())).catch((e) => this.fail(e));
            return;
          }
          if (code === 10) {
            const mechanisms = pgStrings(body, 4).strings;
            if (!mechanisms.includes("SCRAM-SHA-256")) {
              return this.fail(new Error("the server offers only " + mechanisms.join(", ") + "; this client speaks SCRAM-SHA-256 without channel binding"));
            }
            this.authentication = "SCRAM-SHA-256";
            password().then((p) => {
              scram = new PgScramClient(p);
              const first = pgEncode(scram.first());
              send((w) => w.begin("p").cstr("SCRAM-SHA-256").i32(first.length).bytes(first).end());
              /* the steps by name: what the messages carry (the nonces, the salt, the proof) is never traced */
              trace && trace.on && trace.debug("SCRAM-SHA-256: client-first sent");
            }).catch((e) => this.fail(e));
            return;
          }
          if (code === 11) {
            if (!scram) return this.fail(new Error("SCRAM continue without a SCRAM start"));
            scram.final(pgText(body, 4)).then((final) => {
              send((w) => w.begin("p").bytes(pgEncode(final)).end());
              trace && trace.on && trace.debug("SCRAM-SHA-256: server-first received, " + /** @type {PgScramClient} */ (scram).iterations + " iterations; client-final sent");
            }).catch((e) => this.fail(e));
            return;
          }
          if (code === 12) {
            try {
              /** @type {PgScramClient} */ (scram).verify(pgText(body, 4));
              verified = true;
              trace && trace.on && trace.debug("SCRAM-SHA-256: the server's signature verified");
            } catch (e) {
              this.fail(e);
            }
            return;
          }
          return this.fail(new Error("unsupported authentication method (code " + code + "): only SCRAM-SHA-256, and MD5 or cleartext when allowed"));
        }
        if (t === "v") {
          /* PostgreSQL sends its newest version whole (major << 16 | minor) though the docs name only the minor: take either */
          const version = pgInt32(body, 0), count = pgInt32(body, 4);
          const major = version >>> 16, minor = version & 0xffff;
          if (major !== 3 && major !== 0) return this.fail(new Error("the server answered with protocol " + major + "." + minor));
          this.negotiation = { minor, unsupported: pgStrings(body, 8, count).strings };
          this.protocol = { major: 3, minor: Math.min(minor, this.protocol.minor) };
          return;
        }
        if (t === "K") {
          this.processId = pgInt32(body, 0);
          this.secretKey = body.slice(4);
          return;
        }
        if (t === "E") return this.fail(pgErrorOf(body));
        if (t === "Z") {
          this.counters.ready++;
          this.transactionStatus = String.fromCharCode(body[0]);
          this.handler = null;
          this.pending = null;
          /* every value in text form is taken as UTF-8: a server that will not send UTF-8 cannot be read correctly */
          if (this.parameters.client_encoding && this.parameters.client_encoding !== "UTF8") {
            return reject(this.fail(new Error("the server sends " + this.parameters.client_encoding + ", not UTF8")));
          }
          trace && trace.on && trace.info(this.connectedText(Math.round(performance.now() - began)));
          resolve(undefined);
          return;
        }
        this.fail(new Error("unexpected message '" + t + "' during startup"));
      };
      const params = {
        user: opts.user, ...(opts.database ? { database: opts.database } : {}), client_encoding: "UTF8",
        application_name: opts.applicationName ?? "paris-parquet", ...(opts.parameters ?? {}),
      };
      const w = this.writer.begin(null).i32((3 << 16) | this.protocol.minor);
      for (const [k, v] of Object.entries(params)) w.cstr(k).cstr(String(v));
      w.u8(0).end();
      this.counters.syncs++;
      this.write(w.take());
    });
  }

  /** @private Where the connection goes, as the trace says it: the transport's address (never its token) or "the server". */
  where() {
    const a = this.transport && /** @type {any} */ (this.transport).address;
    return typeof a === "string" && a ? a : "the server";
  }

  /**
   * @private The connect line: where, who, the protocol as negotiated, how the server authenticated us, the
   * ParameterStatus values that decide how text and times read, and the time to the first ReadyForQuery.
   * @param {number} ms
   */
  connectedText(ms) {
    const o = this.options, p = this.parameters;
    const protocol = this.protocol.major + "." + this.protocol.minor +
      (this.negotiation && this.protocol.minor < 2 ? " (the server offered 3." + this.negotiation.minor + " for 3.2)" : "");
    const params = ["server_version", "client_encoding", "DateStyle", "TimeZone"].filter((k) => p[k] !== undefined).map((k) => k + " " + p[k]).join(", ");
    return "connected to " + this.where() + ", database " + (o.database || o.user) + " as " + o.user + ": protocol " + protocol + ", " +
      this.authentication + (params ? ", " + params : "") + ", pid " + this.processId + ", ready in " + ms + " ms";
  }

  /** @private Routes one framed message: asynchronous ones here, the rest to the running operation. */
  message(type, body) {
    const t = String.fromCharCode(type);
    if (t === "N") {
      this.options.onNotice?.(pgNoticeFields(body));
      return;
    }
    if (t === "S") {
      const [name, value] = pgStrings(body, 0, 2).strings;
      this.parameters[name] = value;
      return;
    }
    if (t === "A") {
      const [channel, payload] = pgStrings(body, 4, 2).strings;
      this.options.onNotification?.({ pid: pgInt32(body, 0), channel, payload });
      return;
    }
    if (this.handler) return this.handler(t, body);
    /* between operations only a FATAL can come (an idle-in-transaction timeout, a shutdown); the close follows */
    if (t === "E") return this.fail(pgErrorOf(body));
    this.fail(new Error("unexpected message '" + t + "' with no operation running"));
  }

  /** @private Marks the connection unusable, ends what is running, and closes the transport. Returns the error. */
  fail(error) {
    if (!this.broken) {
      this.broken = error;
      const pending = this.pending;
      this.pending = null;
      this.handler = null;
      pending?.(error);
      try {
        this.transport?.close();
      } catch {
        /* already closed */
      }
    }
    return error;
  }

  /**
   * @private Sends bytes to the server. A transport that cannot send (the page's WebSocket throws once its socket is
   * closing, before the close event says so) breaks the connection here, so what is running rejects with that error and
   * every later request is refused at once, instead of the throw escaping where nothing awaits it.
   * @param {Uint8Array} bytes
   */
  write(bytes) {
    if (this.broken) throw this.broken;
    try {
      this.transport.send(bytes);
    } catch (e) {
      /* said as a close the transport reports is said, so the person reads one sentence for both */
      throw this.fail(new Error("the connection to PostgreSQL closed: " + (/** @type {any} */ (e)?.message ?? String(e)), { cause: e }));
    }
  }

  /** @private Waits for the operation before this one, then holds the connection until `release` is called. */
  async lock() {
    const before = this.tail;
    let release = () => {};
    this.tail = new Promise((r) => {
      release = r;
    });
    await before;
    if (this.broken) {
      release();
      throw this.broken;
    }
    return release;
  }

  /**
   * @private Sends messages that end in one Sync (or one Query) and resolves at the ReadyForQuery that answers them.
   * `onMessage` sees every other message; an ErrorResponse, or an exception from `onMessage`, rejects at that
   * ReadyForQuery, after the server has skipped to the Sync.
   */
  run(bytes, onMessage) {
    return new Promise((resolve, reject) => {
      if (this.broken) return reject(this.broken);
      let error = null;
      this.pending = reject;
      this.handler = (t, body) => {
        if (t === "Z") {
          this.counters.ready++;
          this.transactionStatus = String.fromCharCode(body[0]);
          this.handler = null;
          this.pending = null;
          if (error) reject(error);
          else resolve(undefined);
          return;
        }
        if (t === "E") {
          error ??= pgErrorOf(body);
          return;
        }
        if (error) return;
        try {
          onMessage(t, body);
        } catch (e) {
          error = e;
        }
      };
      this.counters.syncs++;
      this.write(bytes);
    });
  }

  /**
   * Runs SQL through the simple query protocol and returns every statement's result as text. Meant for session
   * commands (BEGIN, SET, pg_export_snapshot()); data goes through `query`, which decodes into batches.
   *
   * @param {string} sql
   * @returns {Promise<PgSimpleResult[]>}
   */
  async simpleQuery(sql) {
    const release = await this.lock();
    try {
      /** @type {PgSimpleResult[]} */
      const results = [];
      let current = { command: "", fields: [], rows: [] };
      await this.run(this.writer.begin("Q").cstr(sql).end().take(), (t, body) => {
        if (t === "T") current.fields = pgFields(body).map((f) => f.name);
        else if (t === "D") {
          const n = pgInt16(body, 0), row = [];
          for (let c = 0, p = 2; c < n; c++) {
            const len = pgInt32(body, p);
            p += 4;
            row.push(len < 0 ? null : pgText(body, p, p + len));
            if (len > 0) p += len;
          }
          current.rows.push(row);
        } else if (t === "C" || t === "I") {
          current.command = t === "C" ? pgText(body, 0, body.length - 1) : "";
          results.push(current);
          current = { command: "", fields: [], rows: [] };
        } else if (t === "G") {
          /* COPY FROM STDIN has no data to read here: refuse it so the server ends the statement */
          this.write(this.writer.begin("f").cstr("COPY FROM STDIN is not supported here").end().take());
        } else if (t === "H" || t === "W") {
          throw new Error("COPY TO STDOUT goes through copyOut, not simpleQuery");
        }
      });
      if (results.length) this.lastCommand = results[results.length - 1].command;
      return results;
    } finally {
      release();
    }
  }

  /**
   * Parses a statement and describes its parameters and result columns, without running it.
   *
   * @param {string} sql
   * @returns {Promise<{ params: number[], fields: import("./batch.js").PgField[] }>}
   */
  async describe(sql) {
    const release = await this.lock();
    try {
      return await this.describeLocked(sql);
    } finally {
      release();
    }
  }

  /** @private */
  async describeLocked(sql) {
    let params = [], fields = [];
    const w = this.writer;
    w.begin("P").cstr("").cstr(sql).i16(0).end();
    w.begin("D").u8(83).cstr("").end();
    w.begin("S").end();
    await this.run(w.take(), (t, body) => {
      if (t === "t") {
        const n = pgInt16(body, 0);
        params = Array.from({ length: n }, (_x, i) => pgInt32(body, 2 + 4 * i) >>> 0);
      } else if (t === "T") fields = pgFields(body);
    });
    return { params, fields };
  }

  /**
   * Runs a query through the extended protocol and yields its rows as columnar batches. Every column whose type has a
   * binary decoder is asked for in binary; the others come as text. At least one batch is yielded, empty when the
   * query returns no rows, so the columns are always known.
   *
   * With `maxRows`, rows come a page at a time: each page is one Execute and one Sync, and the next is asked for only
   * when the consumer wants more. The portal survives a Sync only inside a transaction block, so paging needs one
   * (`pgBeginReadOnly` opens it).
   *
   * @param {string} sql
   * @param {PgQueryOptions} [options]
   * @returns {AsyncGenerator<import("./batch.js").PgBatch>}
   */
  async *query(sql, options = {}) {
    const release = await this.lock();
    const maxRows = options.maxRows ?? 0;
    let inFlight = null, portalOpen = false, discard = false;
    try {
      const { fields } = await this.describeLocked(sql);
      if (maxRows > 0 && this.transactionStatus !== "T") {
        throw new Error("paging with maxRows needs an open transaction: outside one, the portal ends at the first Sync");
      }
      /** @type {(0 | 1)[]} */
      const formats = fields.map((f) => (pgIsBinaryType(f.oid) ? 1 : 0));
      const builder = new PgBatchBuilder(fields, formats, options);
      let yielded = false;
      for (let page = 0; ; page++) {
        const w = this.writer;
        if (page === 0) pgWriteBind(w, options.params ?? [], formats);
        w.begin("E").cstr("").i32(maxRows).end();
        w.begin("S").end();
        const queue = new PgBatchQueue();
        portalOpen = false;
        inFlight = this.run(w.take(), (t, body) => {
          if (t === "D") {
            if (discard) return;
            builder.dataRow(body);
            if (builder.full()) queue.push(builder.take());
          } else if (t === "s") portalOpen = true;
          else if (t === "C") this.lastCommand = pgText(body, 0, body.length - 1);
        });
        inFlight.then(() => {
          if (builder.rowCount) queue.push(builder.take());
          queue.end();
        }, (e) => queue.end(e));
        for (let batch = await queue.next(); batch; batch = await queue.next()) {
          yielded = true;
          yield batch;
        }
        inFlight = null;
        if (!portalOpen) break;
      }
      if (!yielded) yield builder.take();
    } finally {
      /* the consumer may stop early: let the running Execute finish unread, then close a suspended portal */
      discard = true;
      if (inFlight) await inFlight.catch(() => {});
      if (portalOpen && !this.broken) {
        await this.run(this.writer.begin("C").u8(80).cstr("").end().begin("S").end().take(), () => {}).catch(() => {});
      }
      release();
    }
  }

  /**
   * Runs statements sent together as one message, answered at the one ReadyForQuery that ends it: one round trip for
   * all of them (the protocol's pipelining: Parse, Bind, Describe and Execute for each, then a single Sync). The server
   * runs them in order and, after an error, skips the rest, so the answer is the results of the statements that ran,
   * in order, and the error if one failed. Outside a transaction block they run in one implicit transaction.
   *
   * Results are asked for in binary before their columns are known, so a statement may return only types the client
   * decodes from binary (types.js); a column of any other type is an error, to be cast to text in the SQL.
   *
   * @param {{ sql: string, params?: PgQueryOptions["params"] }[]} statements
   * @returns {Promise<{ results: { command: string, batch: import("./batch.js").PgBatch }[], error: Error | null }>}
   */
  async pipeline(statements) {
    const release = await this.lock();
    try {
      const w = this.writer;
      for (const s of statements) {
        w.begin("P").cstr("").cstr(s.sql).i16(0).end();
        pgWriteBind(w, s.params ?? [], [1]);
        w.begin("D").u8(80).cstr("").end();
        w.begin("E").cstr("").i32(0).end();
      }
      w.begin("S").end();
      /** @type {{ command: string, batch: import("./batch.js").PgBatch }[]} */
      const results = [];
      /* each statement's rows are one batch: the buffers a take leaves for a next batch are never used, so kept tiny */
      const one = { batchRows: 1 };
      let builder = new PgBatchBuilder([], [], one);
      try {
        await this.run(w.take(), (t, body) => {
          if (t === "T") {
            const fields = pgFields(body);
            const other = fields.find((f) => !pgIsBinaryType(f.oid));
            if (other) throw new Error(`column ${other.name} is of type ${other.oid}, which a pipelined statement cannot return: cast it to text`);
            builder = new PgBatchBuilder(fields, fields.map(() => /** @type {1} */ (1)), one);
          } else if (t === "D") builder.dataRow(body);
          else if (t === "C" || t === "I") {
            this.lastCommand = t === "C" ? pgText(body, 0, body.length - 1) : "";
            results.push({ command: this.lastCommand, batch: builder.take() });
            builder = new PgBatchBuilder([], [], one);
          }
        });
        return { results, error: null };
      } catch (e) {
        if (this.broken) throw e;
        return { results, error: /** @type {Error} */ (e) };
      }
    } finally {
      release();
    }
  }

  /**
   * Reads a query's result through `COPY (query) TO STDOUT (FORMAT binary)`, the fastest way out of the server, and
   * yields it as columnar batches like `query`. Columns of types without a binary decoder are cast to text inside the
   * COPY, by position, so their names never matter. COPY takes no parameters.
   *
   * @param {string} sql a query (SELECT, VALUES, TABLE, WITH ...)
   * @param {{ batchRows?: number, batchBytes?: number }} [options]
   * @returns {AsyncGenerator<import("./batch.js").PgBatch>}
   */
  async *copyOut(sql, options = {}) {
    const release = await this.lock();
    let inFlight = null, discard = false;
    try {
      const { fields } = await this.describeLocked(sql);
      const inner = sql.replace(/[\s;]+$/, "");
      /** @type {(0 | 1)[]} */
      const formats = fields.map((f) => (pgIsBinaryType(f.oid) ? 1 : 0));
      /* the source query goes on lines of its own, so a trailing -- comment in it cannot swallow the closing paren */
      const source = formats.every((f) => f === 1)
        ? inner
        : "SELECT " + fields.map((_f, i) => '"c' + i + '"' + (formats[i] ? "" : "::text")).join(", ") +
          " FROM (\n" + inner + "\n) AS pg_copy_source(" + fields.map((_f, i) => '"c' + i + '"').join(", ") + ")";
      const builder = new PgBatchBuilder(fields, formats, options);
      const queue = new PgBatchQueue();
      const copy = new PgCopyBinaryReader(builder, (b) => queue.push(b));
      let yielded = false;
      inFlight = this.run(this.writer.begin("Q").cstr("COPY (\n" + source + "\n) TO STDOUT (FORMAT binary)").end().take(), (t, body) => {
        if (t === "H") {
          if (body[0] !== 1) throw new Error("COPY answered in text format, binary was asked for");
        } else if (t === "d") {
          if (!discard) copy.push(body);
        } else if (t === "c") {
          if (!discard) copy.end();
        }
        else if (t === "C") this.lastCommand = pgText(body, 0, body.length - 1);
      });
      inFlight.then(() => queue.end(), (e) => queue.end(e));
      for (let batch = await queue.next(); batch; batch = await queue.next()) {
        yielded = true;
        yield batch;
      }
      inFlight = null;
      if (!yielded) yield builder.take();
    } finally {
      /* stopping early cannot stop the COPY: its remaining data is read and dropped */
      discard = true;
      if (inFlight) await inFlight.catch(() => {});
      release();
    }
  }

  /**
   * Runs `COPY … FROM STDIN (FORMAT binary)` (P12, decision 3): sends the statement, and once the server is ready for the
   * data, sends each chunk `data` yields as a CopyData message, then CopyDone. The next chunk is asked for only once
   * the transport has sent most of the last one (`transport.drained`, where it has one), so what is held is about one
   * chunk. When `data` throws, CopyFail ends the COPY with its message and the server keeps none of it; when the server
   * reports an error (a constraint, a cancel), the chunks stop. Resolves with the command tag (`COPY 1000`).
   *
   * @param {string} sql `COPY table (columns) FROM STDIN (FORMAT binary)`
   * @param {AsyncIterable<Uint8Array>} data the COPY binary stream, header to trailer, in chunks of any size
   * @returns {Promise<string>}
   */
  async copyIn(sql, data) {
    const release = await this.lock();
    /** @type {(go: boolean) => void} */
    let ready = () => {};
    const started = new Promise((r) => {
      ready = r;
    });
    let ended = false, failed = null;
    try {
      const done = this.run(this.writer.begin("Q").cstr(sql).end().take(), (t, body) => {
        if (t === "G") {
          if (body[0] !== 1) throw new Error("COPY FROM answered in text format, binary was asked for");
          ready(true);
        } else if (t === "C") this.lastCommand = pgText(body, 0, body.length - 1);
        else if (t === "H" || t === "W") throw new Error("COPY FROM STDIN was asked for, the server answered with another COPY");
      });
      /* an error before the data (a missing table, a privilege) ends the statement without asking for any */
      done.then(() => ready(false), () => ready(false));
      done.finally(() => {
        ended = true;
      }).catch(() => {});
      if (await started) {
        const drained = /** @type {any} */ (this.transport).drained;
        try {
          for await (const chunk of data) {
            if (ended || this.broken) break;
            /* the relay takes messages up to 16 MiB: a large chunk goes as several CopyData messages */
            for (let i = 0; i < chunk.length; i += 1 << 20) this.write(this.writer.begin("d").bytes(chunk.subarray(i, i + (1 << 20))).end().take());
            if (typeof drained === "function") await drained();
          }
          if (!ended && !this.broken) this.write(this.writer.begin("c").end().take());
        } catch (e) {
          failed = e;
          try {
            if (!ended && !this.broken) this.write(this.writer.begin("f").cstr(String(/** @type {any} */ (e)?.message ?? e).slice(0, 500)).end().take());
          } catch {
            /* the relay closed under the CopyFail: the COPY ends with the connection, and `failed` says why */
          }
        }
      }
      try {
        await done;
      } catch (e) {
        /* our own CopyFail comes back as the server's error 57014; the reason is ours, not the server's */
        throw failed ?? e;
      }
      if (failed) throw failed;
      return this.lastCommand;
    } finally {
      release();
    }
  }

  /**
   * Asks the server to cancel what this session is running, over a second connection (CancelRequest with this
   * session's process id and key). The running query then fails with SQLSTATE 57014; nothing happens if it already
   * finished.
   */
  async cancel() {
    if (!this.processId) throw new Error("the server sent no cancel key");
    const began = performance.now();
    const transport = await this.openTransport();
    const w = new PgMessageWriter();
    w.begin(null).i32(PG_CODES.cancelRequest).i32(this.processId).bytes(this.secretKey).end();
    const answered = await new Promise((resolve) => {
      /* the server closes the connection once it has read the request; the timer only covers a server that does not */
      const timer = setTimeout(() => resolve(false), 5000);
      transport.onData(() => {});
      transport.onClose(() => {
        clearTimeout(timer);
        resolve(true);
      });
      transport.send(w.take());
    });
    transport.close();
    const trace = this.options.trace;
    trace && trace.on && trace.info("cancel of pid " + this.processId + ": " + (answered ? "the server took it in " + Math.round(performance.now() - began) + " ms" : "no answer in 5 s"));
  }

  /** Ends the session (Terminate) and closes the transport. */
  close() {
    if (this.broken) return;
    try {
      this.transport.send(this.writer.begin("X").end().take());
    } catch {
      /* closing anyway */
    }
    this.fail(new Error("the connection was closed"));
  }
}

/** The columns of a RowDescription body. @returns {import("./batch.js").PgField[]} */
function pgFields(body) {
  const n = pgInt16(body, 0), out = [];
  let p = 2;
  for (let i = 0; i < n; i++) {
    const z = body.indexOf(0, p);
    const name = pgText(body, p, z);
    p = z + 1;
    out.push({ name, tableOid: pgInt32(body, p) >>> 0, column: pgInt16(body, p + 4), oid: pgInt32(body, p + 6) >>> 0, size: pgInt16(body, p + 10), typmod: pgInt32(body, p + 12) });
    p += 18;
  }
  return out;
}

/** Writes a Bind of the unnamed statement to the unnamed portal: parameters as text (bytes as binary), results per column. */
function pgWriteBind(w, params, formats) {
  w.begin("B").cstr("").cstr("");
  w.i16(params.length);
  for (const v of params) w.i16(v instanceof Uint8Array ? 1 : 0);
  w.i16(params.length);
  for (const v of params) {
    if (v === null || v === undefined) {
      w.i32(-1);
      continue;
    }
    const bytes = v instanceof Uint8Array ? v : pgEncode(typeof v === "boolean" ? (v ? "t" : "f") : String(v));
    w.i32(bytes.length).bytes(bytes);
  }
  w.i16(formats.length);
  for (const f of formats) w.i16(f);
  w.end();
}

