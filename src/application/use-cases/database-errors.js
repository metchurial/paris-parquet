/**
 * What went wrong reaching a database, said so a person can act on it (P8). A connection crosses three
 * things that each fail in their own way: the relay (not running, or the token is not the one it printed), the relay's
 * leg to PostgreSQL (TLS the server insists on), and PostgreSQL itself (the login, the database, a write in a read-only
 * session). Each gets its own words, and a server error keeps its SQLSTATE, which is what a person searches for.
 */

/** Close codes the relay sends (src/server/relay.mjs RELAY_CLOSE), as the transport reports them. */
const DB_RELAY_BAD_TOKEN = 4401, DB_RELAY_SIGNED_OUT = 4403, DB_RELAY_UPSTREAM = 4502;

/**
 * @typedef {{
 *   kind: "token" | "signed-out" | "closed" | "unreachable" | "login" | "tls" | "auth-method" | "no-database" | "refused" | "read-only" | "privilege" | "constraint" | "retry" | "cancelled" | "server" | "other",
 *   sqlstate: string,
 *   text: string
 * }} DbProblem
 */

/** The SQLSTATE of an error, if PostgreSQL gave one (`PgError.code`, or a script's `postgres-` code). */
function dbSqlstate(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (/^[0-9A-Z]{5}$/.test(code)) return code;
  const m = /^postgres-([0-9A-Z]{5})$/.exec(code);
  return m ? m[1] : "";
}

/**
 * Names a failure to connect, test or read: what kind it is and a sentence that says what to do. `where` is the relay
 * address and the database asked for, so the sentence can name them.
 *
 * A write's refusals (P12, decision 6) keep PostgreSQL's own words and add what to do: a read-only role or session (25006),
 * a missing privilege (42501, named from `where.action`, such as "INSERT into demo.orders"), a broken constraint
 * (23xxx, named), a conflict or a deadlock (40001, 40P01: nothing was written; run it again, which the page never does
 * on its own), and a cancel (57014).
 *
 * @param {unknown} error
 * @param {{ relay?: string, database?: string, user?: string, action?: string }} [where]
 * @returns {DbProblem}
 */
export function dbProblemOf(error, where = {}) {
  const e = /** @type {any} */ (error) || {};
  const message = String(e.message || e);
  const sqlstate = dbSqlstate(e);
  const relay = where.relay || "the relay address";
  const with_ = (text) => (sqlstate ? text + " (SQLSTATE " + sqlstate + ")" : text);
  const close = typeof e.closeCode === "number" ? e.closeCode : 0;
  if (close === DB_RELAY_BAD_TOKEN || /relay refused the token/.test(message)) {
    return { kind: "token", sqlstate, text: "The relay at " + relay + " refused the token. Copy the token the relay printed when it started: it is new every time the relay starts." };
  }
  if (close === DB_RELAY_SIGNED_OUT) {
    return { kind: "signed-out", sqlstate, text: "The backend ended this sign-in, so its relay token no longer works. Sign in again." };
  }
  /* the socket closed while the page was using it: a backend restart, a sign-in that ended, the relay stopping */
  if (/relay connection is closed/.test(message)) {
    return { kind: "closed", sqlstate, text: "The connection through the relay at " + relay + " closed while it was in use (the relay stopped, or the backend restarted or ended the sign-in). Connect again." };
  }
  if (/could not reach the relay|did not answer within/.test(message) || e.name === "SyntaxError") {
    return { kind: "unreachable", sqlstate, text: "No relay answers at " + relay + ". Start one (npx paris-parquet-ui relay --target host:port) and copy the address it prints, ws://host:port." };
  }
  if ((close === DB_RELAY_UPSTREAM && /TLS/i.test(message)) || /does not offer TLS|database TLS/.test(message)) {
    return { kind: "tls", sqlstate, text: "The relay was told to reach PostgreSQL over TLS, and that failed: " + message.replace(/^.*?closed: /, "") + "." };
  }
  if (sqlstate === "28P01") {
    return { kind: "login", sqlstate, text: with_("PostgreSQL refused the login: the user name or the password is wrong" + (where.user ? " for " + where.user : "")) };
  }
  if (sqlstate === "28000" && /no encryption|SSL off|hostssl|requires SSL|SSL required/i.test(message)) {
    return { kind: "tls", sqlstate, text: with_("PostgreSQL accepts this login only over TLS. Start the relay with --server-tls, so its leg to the server is encrypted (the page cannot do TLS itself)") };
  }
  if (sqlstate === "28000") {
    return { kind: "refused", sqlstate, text: with_("PostgreSQL has no rule (pg_hba.conf) that lets this user reach this database from the relay: " + message) };
  }
  if (/asks for a (cleartext|MD5) password/.test(message)) {
    return { kind: "auth-method", sqlstate, text: "The server asks for a " + (/cleartext/.test(message) ? "cleartext" : "MD5") + " password. The page refuses it unless you tick “allow cleartext/MD5”; SCRAM-SHA-256 on the server is the better fix." };
  }
  if (sqlstate === "3D000") {
    return { kind: "no-database", sqlstate, text: with_("PostgreSQL has no database " + (where.database ? "named " + where.database : "by that name")) };
  }
  const said = message + (e.detail ? " (" + e.detail + ")" : "");
  const undone = e.rolledBack ? "; the transaction was rolled back, so nothing it wrote is kept" : "";
  if (sqlstate === "25006") {
    return { kind: "read-only", sqlstate, text: with_("PostgreSQL refused the write: this role (or session) is read-only: " + message + undone) };
  }
  if (sqlstate === "42501") {
    const who = where.user ? "the role " + where.user : "this role";
    return { kind: "privilege", sqlstate, text: with_("PostgreSQL refused: " + who + " lacks the privilege" + (where.action ? " to " + where.action : "") + ": " + message + undone) };
  }
  if (/^23/.test(sqlstate)) {
    const name = e.fields && e.fields.constraint ? "the constraint " + e.fields.constraint : "a constraint";
    return { kind: "constraint", sqlstate, text: with_("PostgreSQL refused the write: it breaks " + name + ": " + said + undone) };
  }
  if (sqlstate === "40001" || sqlstate === "40P01") {
    const what = sqlstate === "40P01" ? "a deadlock with another transaction" : "another transaction wrote the same rows first";
    return { kind: "retry", sqlstate, text: with_("PostgreSQL stopped the write: " + what + ", so nothing of it was kept. Run it again: " + message) };
  }
  if (sqlstate === "57014") {
    return { kind: "cancelled", sqlstate, text: with_("The statement was cancelled: " + message + (e.rolledBack ? undone : "; nothing it did was kept")) };
  }
  if (sqlstate) return { kind: "server", sqlstate, text: with_("PostgreSQL: " + said + undone) };
  return { kind: "other", sqlstate: "", text: message };
}
