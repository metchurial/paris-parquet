/**
 * The real engine the goldens are recorded from, PostgreSQL 18.6, as functions (tools/oracles/record-oracle.mjs,
 * tools/generators/function-notes.mjs, tools/oracles/regress-pg.mjs, tools/generators/tpcds-pg.mjs and tests/integration/derived-tree/run.mjs use them):
 *
 *   pgRun(groups, { database }) the container named by PG_CONTAINER (default `metchurial-pg18`, PostgreSQL 18.6), user
 *                                 postgres, through its own psql; each group in a psql session of its own (a temporary
 *                                 table lives across the statements of its group and no further). A query is recorded
 *                                 through \gdesc (its column names and types) and COPY (...) TO STDOUT (its rows).
 *   pgLoadTables(database, tables)  tables made and filled (COPY ... FROM STDIN) in a database pgRecreate made, for the
 *                                 groups pgRun then runs there (tests/integration/derived-tree loads data/*.parquet this way).
 *
 * The runners return { version, results: [[{ schema, cols: [{ name, type }], rows: [[text | null]] } | { error }]] }: one list
 * per group, one entry per statement; a value is its text as the goldens spell it, a SQL NULL is null.
 */
import { spawnSync } from "node:child_process";

export const PG_CONTAINER = process.env.PG_CONTAINER || "metchurial-pg18", PG_DB = process.env.PG_DB || "paris_conformance";
/* The databases the goldens are recorded in are made alike: UTF8 with the builtin provider's C.UTF-8 locale, so text
   sorts by code point exactly as COLLATE "C" does (the page's rule, P6, decision 3) while upper() and lower() still know
   the letters beyond ASCII. */
export const PG_CREATE = "TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' LC_COLLATE 'C' LC_CTYPE 'C.UTF-8'";
/* every session starts with these, so the goldens do not depend on the server's defaults; extra_float_digits 1 prints
   the shortest text that reads back as the same double; work_mem and the parallel workers change plans only, never
   answers: a NOT IN over a large subquery is hashed instead of scanned once per row, and no parallel hash asks the
   container's small /dev/shm for its memory */
export const PG_SESSION = ["SET client_encoding = 'UTF8'", "SET TimeZone = 'UTC'", "SET DateStyle = 'ISO, YMD'", "SET IntervalStyle = 'postgres'", "SET extra_float_digits = 1", "SET client_min_messages = warning", "SET work_mem = '256MB'", "SET max_parallel_workers_per_gather = 0"];
export const isPgQuery = (s) => /^[\s(]*(SELECT|WITH|VALUES|TABLE)\b/i.test(s.replace(/^\s*--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, " "));
const pgIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';

/** Runs a psql script in the container against `database`; ON_ERROR_STOP when `stop`. */
export function psql(database, script, stop) {
  return spawnSync("docker", ["exec", "-i", PG_CONTAINER, "psql", "-U", "postgres", "-d", database, "-X", "-q", "-v", "ON_ERROR_STOP=" + (stop ? 1 : 0), "-f", "-"], { input: script, encoding: "utf-8", maxBuffer: 1 << 30 });
}

/** Drops `database` (closing its sessions) and makes it again, empty, with PG_CREATE's locale. */
export function pgRecreate(database) {
  const res = psql("postgres", `DROP DATABASE IF EXISTS ${pgIdent(database)} WITH (FORCE);\nCREATE DATABASE ${pgIdent(database)} ${PG_CREATE};\n`, true);
  if (res.status !== 0) throw new Error("could not make the database " + database + ": " + res.stderr.trim());
}

export function pgDrop(database) {
  const res = psql("postgres", `DROP DATABASE IF EXISTS ${pgIdent(database)} WITH (FORCE);\n`, true);
  if (res.status !== 0) throw new Error("could not drop the database " + database + ": " + res.stderr.trim());
}

export function pgVersion() {
  const res = psql("postgres", "\\pset tuples_only on\n\\pset format unaligned\nSHOW server_version;\n", true);
  if (res.status !== 0) throw new Error("psql in " + PG_CONTAINER + " failed: " + res.stderr.trim());
  return res.stdout.trim();
}

/** A value in COPY's text form: \N for NULL, backslash escapes for itself and the control characters COPY reads. */
function copyText(v) {
  if (v === null || v === undefined) return "\\N";
  return String(v).replace(/[\\\t\n\r]/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" })[c]);
}

/**
 * Makes tables in `database` and fills them with COPY ... FROM STDIN, in one psql session that stops at the first error:
 * `tables` is [{ name, columns: [{ name, type }], rows: [[value | null]] }], a type in PostgreSQL's spelling and a value
 * as PostgreSQL's input reads it (`2024-01-02 09:00:00`, `true`, `12.50`). A table of that name is dropped first.
 */
export function pgLoadTables(database, tables) {
  const lines = ["SET client_encoding = 'UTF8';", "SET client_min_messages = warning;"];
  for (const t of tables) {
    lines.push(`DROP TABLE IF EXISTS ${pgIdent(t.name)};`);
    lines.push(`CREATE TABLE ${pgIdent(t.name)} (${t.columns.map((c) => pgIdent(c.name) + " " + c.type).join(", ")});`);
    lines.push(`COPY ${pgIdent(t.name)} FROM STDIN;`);
    for (const r of t.rows) lines.push(r.map(copyText).join("\t"));
    lines.push("\\.");
  }
  const res = psql(database, lines.join("\n") + "\n", true);
  if (res.status !== 0) throw new Error("loading tables into " + database + " failed: " + res.stderr.trim().slice(-2000));
}

/* the line psql writes between the parts of the answer; no row of COPY's text output can be it (a row has no space before a tab) */
const PG_MARK = "@@paris-record@@";

/** COPY's text form: tab between fields, \N for NULL, backslash escapes for the control characters and itself. */
function copyField(f) {
  if (f === "\\N") return null;
  const esc = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  return f.replace(/\\(.)/g, (_m, c) => esc[c] || c);
}

function pgScript(setup, statements, opts) {
  const lines = ["\\pset format unaligned", "\\pset tuples_only on", "\\pset fieldsep_zero", "\\pset pager off", ...PG_SESSION.map((s) => s + ";")];
  if (opts.timeoutMs) lines.push("SET statement_timeout = " + Math.round(opts.timeoutMs) + ";");
  for (const [name, value] of Object.entries(opts.settings || {})) lines.push(`SET ${name} = '${String(value).replace(/'/g, "''")}';`);
  for (const s of setup) lines.push(s + "\n;");
  lines.push(`\\echo ${PG_MARK} go`);
  const outcome = (tag) => [`\\echo ${PG_MARK} ${tag} :ERROR :SQLSTATE`, "\\if :ERROR", `\\echo ${PG_MARK} M :LAST_ERROR_MESSAGE`, "\\endif"];
  statements.forEach((s, i) => {
    lines.push(`\\echo ${PG_MARK} S ${i}`);
    if (isPgQuery(s)) {
      /* the statement once described (its columns' names and types, nothing run), then run inside COPY for its rows; psql
         does not keep the SQLSTATE and message of an error raised while COPY runs, so a failed COPY runs the statement
         once more alone, its rows thrown away, for them */
      lines.push(s, "\\gdesc", ...outcome("D"), "\\if :ERROR", "\\else", "COPY (" + s + "\n) TO STDOUT;", `\\echo ${PG_MARK} R :ERROR :SQLSTATE`,
        "\\if :ERROR", s, "\\g /dev/null", ...outcome("E"), "\\endif", "\\endif");
    } else {
      lines.push(s + "\n;", ...outcome("R"));
    }
  });
  lines.push(`\\echo ${PG_MARK} end`);
  return lines.join("\n") + "\n";
}

function pgParse(stdout, statements) {
  const lines = stdout.split("\n");
  const at = lines.indexOf(PG_MARK + " go");
  const results = statements.map(() => ({ error: "PostgreSQL recorder: no answer (the session ended before this statement)" }));
  let cur = -1, mode = null, desc = [], rows = [], err = null;
  const finish = () => {
    if (cur < 0) return;
    if (err) { results[cur] = { error: "ERROR:  " + err.state + ": " + err.message.replace(/\s*\n\s*/g, " ").trim(), sqlstate: err.state }; return; }
    if (!isPgQuery(statements[cur])) { results[cur] = { schema: "struct<>", cols: [], rows: [] }; return; }
    const cols = desc.filter((l) => l.includes("\0")).map((l) => { const [name, type] = l.split("\0"); return { name, type }; });
    if (!cols.length) { results[cur] = { schema: "struct<>", cols: [], rows: rows.map(() => []), noColumns: true }; return; }
    const parsed = rows.map((l) => l.split("\t").map(copyField).map((v, c) => (cols[c] && cols[c].type === "boolean" && v !== null ? (v === "t" ? "true" : v === "f" ? "false" : v) : v)));
    results[cur] = { schema: "struct<" + cols.map((c) => c.name + ":" + c.type).join(",") + ">", cols, rows: parsed };
  };
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith(PG_MARK + " ")) {
      const [tag, ...rest] = l.slice(PG_MARK.length + 1).split(" ");
      if (tag === "S") { finish(); cur = +rest[0]; mode = "desc"; desc = []; rows = []; err = null; }
      else if (tag === "D") { if (rest[0] === "true") err = { state: rest[1], message: "" }; mode = "rows"; }
      else if (tag === "R") { if (rest[0] === "true") err = { state: rest[1], message: "" }; mode = null; }
      else if (tag === "E") { if (err) err.state = rest[0] === "true" ? rest[1] : "XX000"; if (err && rest[0] !== "true") err.message = "failed inside COPY, ran alone"; mode = null; }
      else if (tag === "M") { if (err) err.message = rest.join(" "); mode = "message"; }
      else if (tag === "end") { finish(); cur = -1; break; }
      continue;
    }
    if (mode === "desc") desc.push(l);
    else if (mode === "rows") rows.push(l);
    else if (mode === "message" && err) err.message += "\n" + l;
  }
  return results;
}

/**
 * Runs groups of statements in PostgreSQL, each group in a psql session of its own; a statement is text without its `;`.
 * A group is a list of statements, or { setup, statements }: the setup runs first in the same session and is not
 * recorded. `database` (default PG_DB) is made again, empty, first when `fresh` (the default for PG_DB); `timeoutMs` sets
 * statement_timeout; `settings` ({ name: value }) are more SETs for every session (planner switches, which change no answer).
 */
export function pgRun(groups, opts) {
  const o = opts || {};
  const database = o.database || PG_DB;
  if (o.fresh ?? database === PG_DB) pgRecreate(database);
  const version = pgVersion();
  const results = groups.map((g) => {
    const setup = Array.isArray(g) ? [] : g.setup || [], statements = Array.isArray(g) ? g : g.statements;
    const res = psql(database, pgScript(setup, statements, o), false);
    if (res.status !== 0 && !res.stdout.includes(PG_MARK + " go")) throw new Error("psql failed: " + res.stderr.trim().slice(-2000));
    return pgParse(res.stdout, statements);
  });
  return { version, results };
}
