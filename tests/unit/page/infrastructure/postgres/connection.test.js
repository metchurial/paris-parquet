// The connection's protocol logic against a scripted server: startup and negotiation, which passwords are sent and
// which refused, SCRAM end to end, error recovery and ReadyForQuery accounting, result formats, and cancel.
import assert from "node:assert/strict";
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { PgMessageReader, PgMessageWriter, pgConnect } from "../../../../../src/page/infrastructure/postgres/index.js";

const text = (b) => new TextDecoder().decode(b);
const cstrings = (b) => text(b).split("\0");

/**
 * A pretend PostgreSQL server. `respond(type, body)` returns what to send back, built with a PgMessageWriter; the
 * startup packet arrives as type "startup". Every transport opened (the session, then each cancel) is recorded.
 */
function fakeServer(respond) {
  const server = { received: [], transports: [] };
  server.open = async () => {
    let onData = null, onClose = null, started = false;
    const sent = [];
    const reader = new PgMessageReader((type, body) => {
      const t = String.fromCharCode(type);
      server.received.push([t, body]);
      const w = respond(t, body, new PgMessageWriter());
      if (w) queueMicrotask(() => onData(w.take()));
    });
    const transport = {
      sent,
      send(bytes) {
        sent.push(bytes);
        if (!started) {
          started = true;
          const body = bytes.subarray(4);
          server.received.push(["startup", body]);
          const w = respond("startup", body, new PgMessageWriter());
          if (w) queueMicrotask(() => onData(w.take()));
          return;
        }
        reader.push(bytes);
      },
      onData(cb) {
        onData = cb;
      },
      onClose(cb) {
        onClose = cb;
      },
      close() {
        transport.closed = true;
        queueMicrotask(() => onClose?.({}));
      },
    };
    server.transports.push(transport);
    return transport;
  };
  return server;
}

/** AuthenticationOk, a 32-byte cancel key, client_encoding and ReadyForQuery. */
const ready = (w, key = 32) => w.begin("R").i32(0).end().begin("K").i32(4242).bytes(new Uint8Array(key).fill(7)).end()
  .begin("S").cstr("client_encoding").cstr("UTF8").end().begin("Z").u8(73).end();

describe("postgres connection", () => {
  it("asks for protocol 3.2 with UTF-8 and keeps a 32-byte cancel key", async () => {
    const server = fakeServer((t, _b, w) => (t === "startup" ? ready(w) : null));
    const conn = await pgConnect(server.open, { user: "u", database: "d" });
    const startup = server.received[0][1];
    assert.equal((startup[0] << 24) | (startup[1] << 16) | (startup[2] << 8) | startup[3], (3 << 16) | 2);
    assert.deepEqual(cstrings(startup.subarray(4)).slice(0, 8), ["user", "u", "database", "d", "client_encoding", "UTF8", "application_name", "paris-parquet"]);
    assert.deepEqual(conn.protocol, { major: 3, minor: 2 });
    assert.equal(conn.processId, 4242);
    assert.equal(conn.secretKey.length, 32);
    assert.equal(conn.authentication, "trust");
  });

  it("falls back to 3.0 when the server answers NegotiateProtocolVersion", async () => {
    const server = fakeServer((t, _b, w) => (t === "startup" ? ready(w.begin("v").i32(3 << 16).i32(0).end(), 4) : null));
    const conn = await pgConnect(server.open, { user: "u" });
    assert.deepEqual(conn.protocol, { major: 3, minor: 0 });
    assert.deepEqual(conn.negotiation, { minor: 0, unsupported: [] });
    assert.equal(conn.secretKey.length, 4);
  });

  it("refuses a cleartext password request unless allowed, without sending the password", async () => {
    const respond = (t, b, w) => (t === "startup" ? w.begin("R").i32(3).end() : t === "p" ? (assert.equal(cstrings(b)[0], "hunter2"), ready(w)) : null);
    const refused = fakeServer(respond);
    await assert.rejects(pgConnect(refused.open, { user: "u", password: "hunter2" }), /cleartext/);
    assert.equal(refused.received.filter(([t]) => t === "p").length, 0);
    const allowed = fakeServer(respond);
    const conn = await pgConnect(allowed.open, { user: "u", password: "hunter2", allowCleartext: true });
    assert.equal(conn.authentication, "cleartext");
  });

  it("refuses MD5 unless allowed, and then answers with the salted hash", async () => {
    const salt = Uint8Array.of(9, 8, 7, 6);
    const inner = createHash("md5").update("pw" + "bob").digest("hex");
    const want = "md5" + createHash("md5").update(Buffer.concat([Buffer.from(inner), salt])).digest("hex");
    const respond = (t, b, w) => (t === "startup" ? w.begin("R").i32(5).bytes(salt).end() : t === "p" ? (assert.equal(cstrings(b)[0], want), ready(w)) : null);
    await assert.rejects(pgConnect(fakeServer(respond).open, { user: "bob", password: "pw" }), /MD5/);
    const conn = await pgConnect(fakeServer(respond).open, { user: "bob", password: "pw", allowMd5: true });
    assert.equal(conn.authentication, "md5");
  });

  /** A SCRAM-SHA-256 server for one password; `tamper` changes its final signature. */
  function scramServer(password, { tamper = false, skipFinal = false, mechanisms = ["SCRAM-SHA-256-PLUS", "SCRAM-SHA-256"] } = {}) {
    const salt = randomBytes(16), iterations = 4096;
    const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
    const hmac = (k, m) => createHmac("sha256", k).update(m).digest();
    const storedKey = createHash("sha256").update(hmac(salted, "Client Key")).digest();
    let clientFirstBare = "", serverFirst = "";
    return fakeServer((t, b, w) => {
      if (t === "startup") {
        w.begin("R").i32(10);
        for (const m of mechanisms) w.cstr(m);
        return w.u8(0).end();
      }
      if (t !== "p") return null;
      if (!clientFirstBare) {
        const [mechanism] = cstrings(b);
        assert.equal(mechanism, "SCRAM-SHA-256", "never the channel-binding variant");
        const first = text(b.subarray(mechanism.length + 5));
        assert.ok(first.startsWith("n,,"), "gs2 header without channel binding");
        clientFirstBare = first.slice(3);
        const nonce = clientFirstBare.split(",r=")[1] + randomBytes(12).toString("base64");
        serverFirst = `r=${nonce},s=${salt.toString("base64")},i=${iterations}`;
        return w.begin("R").i32(11).bytes(Buffer.from(serverFirst)).end();
      }
      const final = text(b);
      const withoutProof = final.slice(0, final.indexOf(",p="));
      const proof = Buffer.from(final.slice(final.indexOf(",p=") + 3), "base64");
      const auth = clientFirstBare + "," + serverFirst + "," + withoutProof;
      const clientKey = proof.map((x, i) => x ^ hmac(storedKey, auth)[i]);
      if (!createHash("sha256").update(clientKey).digest().equals(storedKey)) {
        return w.begin("E").u8(83).cstr("FATAL").u8(67).cstr("28P01").u8(77).cstr("password authentication failed").u8(0).end();
      }
      const signature = hmac(hmac(salted, "Server Key"), auth);
      if (tamper) signature[0] ^= 1;
      if (skipFinal) return ready(w);
      return ready(w.begin("R").i32(12).bytes(Buffer.from("v=" + signature.toString("base64"))).end());
    });
  }

  it("authenticates with SCRAM-SHA-256, proving the password and checking the server's proof", async () => {
    const conn = await pgConnect(scramServer("correct horse").open, { user: "u", password: "correct horse" });
    assert.equal(conn.authentication, "SCRAM-SHA-256");
    await assert.rejects(pgConnect(scramServer("correct horse").open, { user: "u", password: "wrong" }), (e) => e.code === "28P01");
  });

  it("drops a server whose SCRAM signature is wrong, or that skips proving itself", async () => {
    await assert.rejects(pgConnect(scramServer("pw", { tamper: true }).open, { user: "u", password: "pw" }), /signature is wrong/);
    await assert.rejects(pgConnect(scramServer("pw", { skipFinal: true }).open, { user: "u", password: "pw" }), /without proving itself/);
    await assert.rejects(pgConnect(scramServer("pw", { mechanisms: ["SCRAM-SHA-256-PLUS"] }).open, { user: "u", password: "pw" }), /without channel binding/);
  });

  /**
   * The server's transport as a relay that closes: once `n` chunks have reached the client, sending throws as the
   * page's WebSocket transport does when its socket is no longer open, and, with `event`, the close is reported too
   * (without it, the socket is still closing: a send throws before the close event comes).
   */
  const closingAfter = (server, n, event) => async () => {
    const t = await server.open();
    let delivered = 0, closed = false, onClose = null;
    return {
      send(bytes) {
        if (closed) throw new Error("the relay connection is closed");
        t.send(bytes);
      },
      onData(cb) {
        t.onData((chunk) => {
          cb(chunk);
          if (++delivered !== n) return;
          closed = true;
          if (event) queueMicrotask(() => onClose?.({ code: 4403, reason: "the sign-in ended" }));
        });
      },
      onClose(cb) {
        onClose = cb;
      },
      close() {
        closed = true;
      },
    };
  };
  /** What `work` left as unhandled rejections, a moment after it settled. */
  async function unhandledAfter(work) {
    const seen = [];
    const note = (e) => seen.push(String(e));
    process.on("unhandledRejection", note);
    try {
      await work();
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off("unhandledRejection", note);
    }
    return seen;
  }

  it("rejects the connect, and leaves nothing unhandled, when the relay closes while SCRAM computes its proof", async () => {
    for (const event of [true, false]) {
      /* the second chunk is the server-first message: the relay closes while the client derives its key from it */
      const left = await unhandledAfter(() => assert.rejects(pgConnect(closingAfter(scramServer("pw"), 2, event), { user: "u", password: "pw" }),
        event ? /the connection to PostgreSQL closed: the sign-in ended|the relay connection is closed/ : /the relay connection is closed/));
      assert.deepEqual(left, [], event ? "closed" : "still closing");
    }
    /* the same for the first SCRAM message and for MD5's answer, each sent once a password promise resolves */
    const left = await unhandledAfter(async () => {
      await assert.rejects(pgConnect(closingAfter(scramServer("pw"), 1, false), { user: "u", password: async () => "pw" }), /the relay connection is closed/);
      const md5 = fakeServer((t, _b, w) => (t === "startup" ? w.begin("R").i32(5).bytes(Uint8Array.of(1, 2, 3, 4)).end() : null));
      await assert.rejects(pgConnect(closingAfter(md5, 1, false), { user: "u", password: "pw", allowMd5: true }), /the relay connection is closed/);
    });
    assert.deepEqual(left, []);
  });

  it("breaks the connection when a send finds the relay closed, so every later request is refused at once", async () => {
    const conn = await pgConnect(closingAfter(fakeServer((t, _b, w) => (t === "startup" ? ready(w) : null)), 1, false), { user: "u" });
    await assert.rejects(conn.simpleQuery("SELECT 1"), /the relay connection is closed/);
    assert.match(String(conn.broken), /the relay connection is closed/);
    await assert.rejects(conn.pipeline([{ sql: "SELECT 1" }]), /the relay connection is closed/);
    conn.close();
  });

  it("refuses a server that will not send UTF-8", async () => {
    const server = fakeServer((t, _b, w) => (t === "startup" ? w.begin("R").i32(0).end().begin("S").cstr("client_encoding").cstr("LATIN1").end().begin("Z").u8(73).end() : null));
    await assert.rejects(pgConnect(server.open, { user: "u" }), /LATIN1/);
  });

  /** A server for queries: Describe says one int4 column "a" and one int4[] column "arr"; the first Execute fails. */
  function queryServer() {
    let executes = 0;
    return fakeServer((t, _b, w) => {
      if (t === "startup") return ready(w);
      if (t === "D") {
        w.begin("t").i16(0).end().begin("T").i16(2);
        w.cstr("a").i32(0).i16(0).i32(23).i16(4).i32(-1).i16(0);
        w.cstr("arr").i32(0).i16(0).i32(1007).i16(-1).i32(-1).i16(0);
        return w.end();
      }
      if (t === "E") {
        executes++;
        if (executes === 1) {
          /* after an error the server skips everything up to Sync; the client must not see these rows */
          return w.begin("E").u8(83).cstr("ERROR").u8(67).cstr("22012").u8(77).cstr("division by zero").u8(80).cstr("8").u8(0).end();
        }
        w.begin("2").end();
        for (let i = 0; i < 5; i++) w.begin("D").i16(2).i32(4).i32(i).i32(5).bytes(new TextEncoder().encode("{" + i + "}")).end();
        return w.begin("C").cstr("SELECT 5").end();
      }
      if (t === "S") return w.begin("Z").u8(73).end();
      return null;
    });
  }

  it("reports an ErrorResponse at its ReadyForQuery, then keeps working, with one ReadyForQuery per Sync", async () => {
    const server = queryServer();
    const conn = await pgConnect(server.open, { user: "u" });
    const batches = [];
    await assert.rejects(async () => {
      for await (const b of conn.query("SELECT 1/0")) batches.push(b);
    }, (e) => e.name === "PgError" && e.code === "22012" && e.position === 8);
    assert.equal(batches.length, 0);
    for await (const b of conn.query("SELECT a, arr", { batchRows: 2 })) batches.push(b);
    assert.deepEqual(batches.map((b) => b.rowCount), [2, 2, 1]);
    assert.deepEqual(Array.from(batches[2].columns[0].values), [4]);
    assert.equal(conn.counters.syncs, conn.counters.ready);
    assert.equal(conn.counters.ready, 5, "startup, two Describes and two Executes");
  });

  it("asks for binary results where it has a decoder and text for the rest", async () => {
    const server = queryServer();
    const conn = await pgConnect(server.open, { user: "u" });
    await assert.rejects(async () => {
      for await (const _b of conn.query("SELECT a, arr")) void _b;
    });
    const bind = server.received.find(([t]) => t === "B")[1];
    /* portal "", statement "", no parameter formats, no parameters, then two result formats: binary, text */
    assert.deepEqual(Array.from(bind.subarray(bind.length - 6)), [0, 2, 0, 1, 0, 0]);
  });

  it("pipelines statements in one message with one Sync, and stops at the first error with the results before it", async () => {
    /* a server that runs what it is sent in order: SELECT n gives one int8 row n, BEGIN no rows, FAIL an error, after
       which everything up to the Sync is skipped */
    let sql = "", failed = false;
    const server = fakeServer((t, body, w) => {
      if (t === "startup") return ready(w);
      if (t === "S") {
        failed = false;
        return w.begin("Z").u8(84).end();
      }
      if (failed) return null;
      if (t === "P") {
        sql = cstrings(body)[1];
        return w.begin("1").end();
      }
      if (t === "B") return w.begin("2").end();
      if (t === "D") return sql.startsWith("SELECT") ? w.begin("T").i16(1).cstr("n").i32(0).i16(0).i32(20).i16(8).i32(-1).i16(1).end() : w.begin("n").end();
      if (t === "E") {
        if (sql === "FAIL") {
          failed = true;
          return w.begin("E").u8(83).cstr("ERROR").u8(67).cstr("23505").u8(77).cstr("duplicate key").u8(0).end();
        }
        if (sql === "BEGIN") return w.begin("C").cstr("BEGIN").end();
        const n = BigInt(sql.split(" ")[1]);
        const v = new Uint8Array(8);
        new DataView(v.buffer).setBigInt64(0, n);
        return w.begin("D").i16(1).i32(8).bytes(v).end().begin("C").cstr("SELECT 1").end();
      }
      return null;
    });
    const conn = await pgConnect(server.open, { user: "u" });
    const syncs = conn.counters.syncs;
    const { results, error } = await conn.pipeline([{ sql: "BEGIN" }, { sql: "SELECT 7" }, { sql: "FAIL" }, { sql: "SELECT 8" }]);
    assert.equal(conn.counters.syncs - syncs, 1, "one Sync, one round trip");
    assert.deepEqual(results.map((r) => r.command), ["BEGIN", "SELECT 1"]);
    assert.equal(results[0].batch.rowCount, 0);
    assert.deepEqual(Array.from(results[1].batch.columns[0].values.subarray(0, 1)), [7n]);
    assert.equal(error.code, "23505");
    assert.equal(conn.transactionStatus, "T");
    /* every result is asked for in binary: Bind's one result format code, 1 */
    const bind = server.received.find(([t]) => t === "B")[1];
    assert.deepEqual(Array.from(bind.subarray(bind.length - 4)), [0, 1, 0, 1]);
  });

  it("refuses to page outside a transaction, where the portal would end at the Sync", async () => {
    const conn = await pgConnect(queryServer().open, { user: "u" });
    await assert.rejects(async () => {
      for await (const _b of conn.query("SELECT a, arr", { maxRows: 10 })) void _b;
    }, /open transaction/);
  });

  it("cancels on a second connection with the process id and the whole variable-length key", async () => {
    const server = fakeServer((t, _b, w) => (t === "startup" ? ready(w) : null));
    const conn = await pgConnect(server.open, { user: "u" });
    const done = conn.cancel();
    await new Promise((r) => setTimeout(r, 10));
    const cancel = server.transports[1];
    cancel.close();
    await done;
    const packet = cancel.sent[0];
    assert.equal(packet.length, 12 + 32);
    assert.deepEqual(Array.from(packet.subarray(0, 12)), [0, 0, 0, 44, 4, 210, 22, 46, 0, 0, 16, 146]);
    assert.ok(packet.subarray(12).every((x) => x === 7));
  });
});
