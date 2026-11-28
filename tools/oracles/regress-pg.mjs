#!/usr/bin/env node
/**
 * Ports a first set of cases from PostgreSQL's own regression suite (src/test/regress/sql at REL_18_6) into
 * tests/conformance/regress-pg, and records PostgreSQL's answers to them:
 *
 *   node tools/oracles/regress-pg.mjs [--src <dir>] [--no-record]
 *
 * The upstream files are fetched from GitHub at the tag into --src (default: a folder in the system's temporary
 * directory) unless they are there already. Only statements that read data are kept: SELECT, WITH, VALUES and TABLE,
 * with the CREATE TABLE (made a temporary table), INSERT and DROP TABLE they need; a COPY of inline or file data
 * becomes an INSERT of the same rows. Everything else is dropped by name: catalogs and pg_* functions, EXPLAIN,
 * DDL beyond temporary tables, writes other than INSERT, locking, cursors, prepared statements, transaction control,
 * server settings, psql's own commands and variables, and what cannot give the same answer twice (random(), now()).
 * The kept statements then run in PostgreSQL 18.6 (tools/oracles/oracle-engines.mjs pgRun), and a statement is dropped too when
 * it fails only because a dropped statement made what it needs, when its answer cannot be written in the golden format
 * (a value with a tab or a line break, a result without columns), when it returns more than ROW_CAP rows, or when it
 * runs past the timeout; this repeats until nothing more is dropped.
 *
 * The tables test_setup.sql makes for every test (onek, tenk1, int4_tbl, ...) are written once, as temporary tables,
 * to regress-pg/setup/tables.sql.inc, which each file imports (`--IMPORT setup/tables.sql.inc`): the recorder and the
 * runner run it first in the file's session, and it is not recorded. Its `name` columns are `text` here. The tables of
 * test_setup.sql that need inheritance or geometric types (person, emp, student, stud_emp, road, point_tbl) are not
 * ported, and neither are its types and functions; statements that need them are dropped.
 *
 * Writes regress-pg/<name>.sql, regress-pg/dropped.tsv (every dropped statement: file, line, reason, its start), the
 * counts in regress-pg/README.md between its two `counts` marker lines, then records results/<name>.sql.out with
 * tools/oracles/record-oracle.mjs --postgres.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pgRun } from "./oracle-engines.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TAG = "REL_18_6";
const FILES = ["select", "aggregates", "join", "window", "numeric", "strings", "case", "union", "subselect", "select_distinct", "limit", "with"];
const DATA = ["onek.data", "tenk.data", "agg.data"];
const ROW_CAP = 1000;
const TIMEOUT_S = 30;
const SETUP_NAME = "setup/tables.sql.inc";
const OUT = path.join(root, "tests", "conformance", "regress-pg");

const args = process.argv.slice(2);
const srcAt = args.indexOf("--src");
const SRC = srcAt >= 0 ? args[srcAt + 1] : path.join(tmpdir(), "paris-regress-" + TAG);

async function fetchUpstream() {
  mkdirSync(path.join(SRC, "data"), { recursive: true });
  const want = [...FILES, "test_setup"].map((f) => ["src/test/regress/sql/" + f + ".sql", f + ".sql"]).concat(DATA.map((d) => ["src/test/regress/data/" + d, "data/" + d]), [["COPYRIGHT", "COPYRIGHT"]]);
  for (const [remote, local] of want) {
    const at = path.join(SRC, local);
    if (existsSync(at)) continue;
    const res = await fetch(`https://raw.githubusercontent.com/postgres/postgres/${TAG}/${remote}`);
    if (!res.ok) throw new Error(remote + ": HTTP " + res.status);
    writeFileSync(at, await res.text());
  }
}

/**
 * The items of a psql script, in order: { kind: "sql", text, line, end } where `end` is ";" or the psql command that
 * ran it (\gset, \gexec, ...), with `copyData` (its lines) for COPY ... FROM STDIN; { kind: "meta", text, line } for a
 * psql command on its own.
 */
function psqlItems(text) {
  const items = [];
  /* under standard_conforming_strings = off a backslash escapes inside every string, as psql reads it too */
  let buf = "", bufLine = 0, i = 0, line = 1, depth = 0, bind = false, scsOff = false;
  const add = (s) => { if (!buf) bufLine = line; buf += s; };
  /* the comment lines before a statement are upstream's notes between statements, not part of it */
  const finish = (end) => {
    const lines = buf.split("\n");
    let skip = 0;
    while (skip < lines.length && (!lines[skip].trim() || /^\s*--/.test(lines[skip]))) skip++;
    const body = lines.slice(skip).join("\n").trim();
    if (body) items.push({ kind: "sql", text: body, line: bufLine + skip, end, bind, scsOff });
    const scs = /^\s*(SET|RESET)\s+standard_conforming_strings\b(?:\s*(?:=|TO)\s*'?(\w+)'?)?/i.exec(body);
    if (scs) scsOff = /^SET$/i.test(scs[1]) && /^(off|false|0)$/i.test(scs[2] || "");
    buf = ""; bind = false; depth = 0;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "\n") { add(c); line++; i++; continue; }
    if (c === "-" && text[i + 1] === "-") { const e = text.indexOf("\n", i); const stop = e < 0 ? text.length : e; add(text.slice(i, stop)); i = stop; continue; }
    if (c === "/" && text[i + 1] === "*") {
      let nest = 1, j = i + 2;
      while (j < text.length && nest) { if (text[j] === "/" && text[j + 1] === "*") { nest++; j += 2; } else if (text[j] === "*" && text[j + 1] === "/") { nest--; j += 2; } else j++; }
      const s = text.slice(i, j); add(s); line += (s.match(/\n/g) || []).length; i = j; continue;
    }
    if (c === "'" || c === '"') {
      const unicode = text[i - 1] === "&" && /[uU]/.test(text[i - 2] || "");
      const escapes = c === "'" && !unicode && (scsOff || (/[eE]/.test(text[i - 1] || "") && !/[\w$]/.test(text[i - 2] || "")));
      let j = i + 1;
      while (j < text.length) {
        if (escapes && text[j] === "\\") { j += 2; continue; }
        if (text[j] === c) { if (text[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      const s = text.slice(i, j + 1); add(s); line += (s.match(/\n/g) || []).length; i = j + 1; continue;
    }
    if (c === "$" && !/[\w$]/.test(text[i - 1] || "")) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 64));
      if (tag) {
        const close = text.indexOf(tag[0], i + tag[0].length);
        const j = close < 0 ? text.length : close + tag[0].length;
        const s = text.slice(i, j); add(s); line += (s.match(/\n/g) || []).length; i = j; continue;
      }
    }
    if (c === "\\") {
      const e = text.indexOf("\n", i), stop = e < 0 ? text.length : e;
      const meta = text.slice(i, stop).trim();
      const name = meta.split(/\s+/)[0];
      if (/^\\(g|gx|gset|gexec|gdesc|crosstabview|watch)$/.test(name) && buf.trim()) finish(name);
      else if (name === "\\bind") bind = true;
      else items.push({ kind: "meta", text: meta, line });
      i = stop; continue;
    }
    if (c === "(") depth++;
    if (c === ")") depth = Math.max(0, depth - 1);
    if (c === ";" && depth === 0) {
      finish(";");
      i++;
      const last = items[items.length - 1];
      if (last && /^\s*COPY\b[\s\S]*\bFROM\s+STDIN\b/i.test(stripCode(last.text))) {
        /* the rows that follow, up to \. */
        const rest = text.slice(i).split("\n");
        rest.shift();
        const data = [];
        let k = 0;
        while (k < rest.length && rest[k] !== "\\.") data.push(rest[k++]);
        last.copyData = data;
        const consumed = [text.slice(i).split("\n")[0], ...data, "\\."].join("\n").length + 1;
        line += data.length + 2;
        i += consumed;
      }
      continue;
    }
    add(c);
    i++;
  }
  finish(";");
  return items;
}

/** The statement with its comments removed and every quoted string or identifier emptied: what keywords are looked for in. */
function stripCode(s) {
  return s.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/g, "''").replace(/[eE]'(?:\\.|''|[^'\\])*'/g, "''").replace(/'(?:''|[^'])*'/g, "''").replace(/"(?:""|[^"])*"/g, '""');
}

/** COPY's text format, one line, into SQL literals; `nullAs` is its NULL string. */
function copyRow(lineText, nullAs, numeric) {
  return lineText.split("\t").map((f, c) => {
    if (f === nullAs) return "NULL";
    const v = f.replace(/\\(.)/g, (_m, ch) => ({ b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" })[ch] || ch);
    if (numeric[c] && /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(v.trim())) return v.trim();
    return "'" + v.replace(/'/g, "''") + "'";
  });
}

/** The column names and types a CREATE TABLE statement lists, or null. */
function tableColumns(sql) {
  const m = /^\s*CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP|TEMPORARY|UNLOGGED\s+)?\s*TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)\s*\(([\s\S]*)\)\s*$/i.exec(stripCode(sql));
  if (!m) return null;
  const cols = m[2].split(/,(?![^(]*\))/).map((c) => c.trim().split(/\s+/)).filter((p) => p.length >= 2 && !/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)$/i.test(p[0]));
  return { name: m[1].replace(/"/g, "").toLowerCase(), cols: cols.map((p) => ({ name: p[0].replace(/"/g, "").toLowerCase(), type: p.slice(1).join(" ").toLowerCase() })) };
}
const isNumericType = (t) => /^(int[248]?|integer|smallint|bigint|numeric|decimal|float[48]?|real|double precision)\b/.test(t);

/** An INSERT of the rows of a COPY (from its inline data or a data file), batches of 500 rows. */
function copyAsInsert(sql, rows, tables) {
  const code = stripCode(sql);
  const m = /^\s*COPY\s+([\w."]+)\s*(\(([^)]*)\))?\s+FROM\b/i.exec(code);
  if (!m) return null;
  const table = m[1].replace(/"/g, "").toLowerCase();
  const nullOpt = /\bNULL\s+'([^']*)'/i.exec(sql);
  const known = tables.get(table);
  const names = m[3] ? m[3].split(",").map((s) => s.trim().toLowerCase()) : known ? known.map((c) => c.name) : null;
  const numeric = (names || []).map((n) => { const col = known && known.find((c) => c.name === n); return !!(col && isNumericType(col.type)); });
  const list = m[3] ? " (" + m[3].trim() + ")" : "";
  const out = [];
  for (let k = 0; k < rows.length; k += 500) {
    out.push("INSERT INTO " + m[1] + list + " VALUES\n" + rows.slice(k, k + 500).map((r) => "  (" + copyRow(r, nullOpt ? nullOpt[1] : "\\N", numeric).join(", ") + ")").join(",\n"));
  }
  return out;
}

const NONDETERMINISTIC = /\b(random|random_normal|setseed|now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|gen_random_uuid|uuidv4|uuidv7|nextval|currval|setval|lastval|txid_\w+)\s*\(|\b(current_timestamp|current_date|current_time|localtime|localtimestamp)\b/i;
const CATALOG = /\bpg_\w+|\binformation_schema\b|::\s*reg\w+|\b(regclass|regtype|regproc|regprocedure|regoper|regoperator|regnamespace|regrole|regconfig|regdictionary|regcollation)\b/i;
const SESSION = /\b(current_setting|set_config|current_schemas?|current_database|current_catalog|version|inet_client_addr|inet_server_addr)\s*\(|\b(current_user|session_user|current_role)\b/i;
const SYSTEM_COLUMN = /\b(ctid|xmin|xmax|cmin|cmax|tableoid)\b/i;

/** Why a query cannot be kept, or null. */
function queryReason(code) {
  const nd = NONDETERMINISTIC.exec(code);
  if (CATALOG.test(code)) return "system catalog or pg_* function";
  if (nd) return "not the same answer twice (" + (nd[1] || nd[2]).toLowerCase() + ")";
  if (SESSION.test(code)) return "server settings or session information";
  if (SYSTEM_COLUMN.test(code)) return "system column";
  if (/\bFOR\s+(UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b/i.test(code)) return "row locking (FOR UPDATE/SHARE)";
  if (/\bTABLESAMPLE\b/i.test(code)) return "TABLESAMPLE";
  if (/^\s*WITH\b/i.test(code) && /\b(INSERT|UPDATE|DELETE|MERGE)\b/i.test(code)) return "data-modifying WITH";
  if (/\bONLY\s+[\w"]/i.test(code) && /\b(FROM|JOIN)\s+ONLY\b/i.test(code)) return "table inheritance (ONLY)";
  if (topLevelInto(code)) return "SELECT INTO (makes a table)";
  return null;
}
function topLevelInto(code) {
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") depth--;
    else if (depth === 0 && /^INTO\b/i.test(code.slice(i, i + 5)) && /\W/.test(code[i - 1] || " ")) return true;
  }
  return false;
}

/** { keep: text } (possibly rewritten) or { drop: reason } for one statement. */
function classify(item, state) {
  if (item.end !== ";") return { drop: "psql command " + item.end };
  if (item.bind) return { drop: "psql command \\bind (parameters)" };
  if (item.scsOff && item.text.includes("\\")) return { drop: "written for standard_conforming_strings = off" };
  const code = stripCode(item.text);
  /* stripCode has emptied the quotes of :'name' and :"name" */
  if (/(^|[^:]):(?:''|""|[A-Za-z_]\w*)/.test(code.replace(/::/g, "  "))) {
    if (/^\s*COPY\b/i.test(code) && state.filename) {
      const ins = copyAsInsert(item.text, readFileSync(path.join(SRC, "data", state.filename), "utf-8").split("\n").filter((l) => l !== "" && l !== "\\."), state.tables);
      if (ins) return { keep: ins, note: "COPY of data/" + state.filename + " as INSERT" };
    }
    return { drop: "psql variable" };
  }
  const kw = (code.match(/^[\s(]*([A-Za-z]+)(?:\s+([A-Za-z]+))?(?:\s+([A-Za-z]+))?/) || []).slice(1).map((w) => (w || "").toUpperCase());
  const [k1, k2] = kw;
  if (["SELECT", "WITH", "VALUES", "TABLE"].includes(k1)) {
    const why = queryReason(code);
    return why ? { drop: why } : { keep: [item.text] };
  }
  if (k1 === "INSERT") {
    if (/\bRETURNING\b/i.test(code)) return { drop: "INSERT ... RETURNING" };
    const why = queryReason(code.replace(/^\s*INSERT\s+INTO/i, ""));
    return why && !/^SELECT INTO/.test(why) ? { drop: why } : { keep: [item.text] };
  }
  if (k1 === "COPY") {
    if (item.copyData) { const ins = copyAsInsert(item.text, item.copyData, state.tables); if (ins) return { keep: ins, note: "inline COPY data as INSERT" }; }
    return { drop: "COPY" };
  }
  if (k1 === "CREATE") {
    const m = /^\s*CREATE\s+((?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP|TEMPORARY)\s+|UNLOGGED\s+)?TABLE\b/i.exec(code);
    if (!m) {
      const what = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP\s+|TEMPORARY\s+|UNLOGGED\s+|MATERIALIZED\s+|RECURSIVE\s+|UNIQUE\s+|TRUSTED\s+|PROCEDURAL\s+|DEFAULT\s+)*([A-Za-z]+)/i.exec(code);
      return { drop: "DDL: CREATE " + (what ? what[1].toUpperCase() : "?") };
    }
    const head = code.split(/\bAS\b/i)[0];
    if (/\b(INHERITS|PARTITION\s+(BY|OF)|TABLESPACE|USING)\b|\bOF\s+[\w"]+\s*($|\()|\(\s*LIKE\b|\bWITH\s*\(/i.test(head)) return { drop: "table inheritance, partitioning or storage options" };
    if (/\bAS\b/i.test(code)) { const why = queryReason(code.slice(head.length)); if (why) return { drop: why }; if (/\bAS\s+EXECUTE\b/i.test(code)) return { drop: "prepared statement" }; }
    const temp = m[1] && /TEMP/i.test(m[1]);
    const text = temp ? item.text : item.text.replace(/^(\s*CREATE\s+)(?:UNLOGGED\s+)?TABLE\b/i, "$1TEMP TABLE");
    const cols = tableColumns(text);
    if (cols) state.tables.set(cols.name, cols.cols);
    return { keep: [text], note: temp ? null : "CREATE TABLE as CREATE TEMP TABLE" };
  }
  if (k1 === "DROP") return k2 === "TABLE" ? { keep: [item.text] } : { drop: "DDL: DROP " + k2 };
  if (k1 === "EXPLAIN") return { drop: "EXPLAIN" };
  if (["SET", "RESET", "SHOW"].includes(k1)) return { drop: "server setting (" + k1 + ")" };
  if (["BEGIN", "START", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "ABORT"].includes(k1)) return { drop: "transaction control" };
  if (["PREPARE", "EXECUTE", "DEALLOCATE"].includes(k1)) return { drop: "prepared statement" };
  if (["DECLARE", "FETCH", "MOVE", "CLOSE"].includes(k1)) return { drop: "cursor" };
  if (k1 === "LOCK") return { drop: "row locking (LOCK)" };
  if (["ANALYZE", "ANALYSE", "VACUUM", "CLUSTER", "REINDEX", "CHECKPOINT"].includes(k1)) return { drop: "maintenance (" + k1 + ")" };
  if (["UPDATE", "DELETE", "MERGE", "TRUNCATE"].includes(k1)) return { drop: "write other than INSERT (" + k1 + ")" };
  if (["ALTER", "COMMENT", "GRANT", "REVOKE", "SECURITY"].includes(k1)) return { drop: "DDL: " + k1 + (k2 && k1 === "ALTER" ? " " + k2 : "") };
  if (["DO", "CALL"].includes(k1)) return { drop: "procedural code (" + k1 + ")" };
  return { drop: "other statement (" + k1 + ")" };
}

/* what test_setup.sql makes that is not ported, so a statement that fails for want of it is dropped */
const NOT_PORTED = ["person", "emp", "student", "stud_emp", "road", "ihighway", "shighway", "point_tbl", "stoplight", "float8range", "textrange", "binary_coercible", "part_hashint4_noop", "part_hashtext_length", "fipshash", "regress_tblspace", "part_test_int4_ops", "part_test_text_ops"];
const createdName = (sql) => {
  const m = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP\s+|TEMPORARY\s+|UNLOGGED\s+|MATERIALIZED\s+|RECURSIVE\s+|UNIQUE\s+)*(?:TABLE|VIEW|FUNCTION|TYPE|SEQUENCE|DOMAIN|AGGREGATE|OPERATOR|PROCEDURE|COLLATION|INDEX|SCHEMA|CAST|RULE|TRIGGER|STATISTICS)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:CLASS\s+|FAMILY\s+)?([\w."]+)/i.exec(stripCode(sql));
  return m ? m[1].replace(/"/g, "").toLowerCase().split(".").pop() : null;
};
/* errors that mean "something this statement needs is not there" */
const MISSING = new Set(["42P01", "42883", "42704", "3F000"]);

function portSetup() {
  const items = psqlItems(readFileSync(path.join(SRC, "test_setup.sql"), "utf-8"));
  const state = { tables: new Map(), filename: null };
  const out = [];
  for (const it of items) {
    if (it.kind === "meta") { const f = /^\\set\s+filename\s+:abs_srcdir\s+'\/data\/([\w.]+)'/.exec(it.text); if (f) state.filename = f[1]; continue; }
    const code = stripCode(it.text);
    const made = /^\s*CREATE\s+TABLE\s+(\w+)/i.exec(code);
    const into = /^\s*(?:INSERT\s+INTO|COPY)\s+(\w+)/i.exec(code);
    const table = (made || into || [])[1];
    if (!table || NOT_PORTED.includes(table.toLowerCase())) continue;
    if (made && /\bAS\s+SELECT\s+\*\s+FROM\s+(\w+)\s*$/i.test(code)) {
      /* CREATE TABLE onek2 AS SELECT * FROM onek: the same columns, then the rows */
      const from = /\bFROM\s+(\w+)\s*$/i.exec(code)[1].toLowerCase();
      const cols = state.tables.get(from);
      state.tables.set(table.toLowerCase(), cols);
      out.push("CREATE TEMP TABLE " + table + " (" + cols.map((c) => c.name + " " + c.type).join(", ") + ")", "INSERT INTO " + table + " SELECT * FROM " + from);
      continue;
    }
    const r = classify(it, state);
    if (!r.keep) continue;
    for (const s of r.keep) {
      const text = made ? s.replace(/(\s)name(\s*[,)\n])/g, "$1text$2") : s;
      if (made) { const c = tableColumns(text); if (c) state.tables.set(c.name, c.cols); }
      out.push(text);
    }
  }
  return out;
}

/* every function name PostgreSQL itself has: a call of an unknown name is a function another regression file made, a
   call of a known name with the wrong arguments is a case of its own */
let builtinFunctions = new Set();
function loadBuiltinFunctions() {
  const { results } = pgRun([["SELECT DISTINCT proname FROM pg_proc"]]);
  builtinFunctions = new Set(results[0][0].rows.map((r) => r[0]));
}

async function main() {
  await fetchUpstream();
  loadBuiltinFunctions();
  mkdirSync(path.join(OUT, "setup"), { recursive: true });
  const setup = portSetup();
  writeFileSync(path.join(OUT, SETUP_NAME), "-- The tables PostgreSQL's src/test/regress/sql/test_setup.sql (" + TAG + ") makes for every regression test, as temporary\n" +
    "-- tables with their rows written out (tools/oracles/regress-pg.mjs; `name` columns are text). Imported by every file of this folder.\n" + setup.map((s) => s + ";\n").join(""));

  const counts = [], dropped = [];
  for (const name of FILES) {
    const items = psqlItems(readFileSync(path.join(SRC, name + ".sql"), "utf-8"));
    const state = { tables: new Map(), filename: null };
    const entries = [];
    let txn = null;
    for (const it of items) {
      if (it.kind === "meta") {
        const f = /^\\set\s+filename\s+:abs_srcdir\s+'\/data\/([\w.]+)'/.exec(it.text);
        if (f) state.filename = f[1];
        if (!/^\\getenv\b/.test(it.text) && !f) entries.push({ line: it.line, text: it.text, drop: "psql command " + it.text.split(/\s+/)[0] });
        continue;
      }
      const r = classify(it, state);
      entries.push({ line: it.line, text: it.text, keep: r.keep, drop: r.drop, note: r.note });
      /* transaction control is dropped, but what a ROLLBACK undid must still go: the tables made since its BEGIN are
         dropped where it stood */
      const code = stripCode(it.text);
      if (/^\s*(BEGIN|START\s+TRANSACTION)\b/i.test(code)) txn = [];
      else if (txn && /^\s*(COMMIT|END)\b/i.test(code)) txn = null;
      else if (txn && /^\s*(ROLLBACK|ABORT)\b(?!\s+(?:WORK\s+|TRANSACTION\s+)?TO\b)/i.test(code)) {
        for (const t of txn) entries.push({ line: it.line, text: "DROP TABLE IF EXISTS " + t, keep: ["DROP TABLE IF EXISTS " + t], note: "the ROLLBACK here undid CREATE TABLE " + t, added: true });
        txn = null;
      } else if (txn && r.keep && /^\s*CREATE\b/i.test(code)) { const n = createdName(it.text); if (n) txn.push(n); }
    }
    /* run what is kept; drop what fails for want of a dropped statement, or cannot be written; again until it holds */
    for (let round = 1; round <= 8; round++) {
      const kept = entries.filter((e) => e.keep);
      const stmts = kept.flatMap((e) => e.keep.map((s) => ({ e, s })));
      const { results } = pgRun([{ setup, statements: stmts.map((x) => x.s) }], { timeoutMs: TIMEOUT_S * 1000 });
      const missing = new Set(NOT_PORTED);
      for (const e of entries) if (e.drop) { const n = createdName(e.text); if (n) missing.add(n); }
      stmts.forEach((x, i) => { const r = results[0][i]; if (r.error) { const n = createdName(x.s); if (n) missing.add(n); } });
      const madeHere = new Set(entries.map((e) => createdName(e.text)).filter(Boolean));
      const droppedOperator = entries.some((e) => e.drop && /^\s*CREATE\s+OPERATOR\b(?!\s+(CLASS|FAMILY))/i.test(stripCode(e.text)));
      /* the tables a dropped write (UPDATE, DELETE, TRUNCATE, MERGE) touched: an INSERT into one may then break a key */
      const rewritten = new Set(entries.filter((e) => e.drop && /^write other than INSERT/.test(e.drop)).map((e) => (/^\s*(?:UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|MERGE\s+INTO)\s+(?:ONLY\s+)?([\w"]+)/i.exec(stripCode(e.text)) || [])[1]).filter(Boolean).map((n) => n.replace(/"/g, "").toLowerCase()));
      let more = 0;
      const dropEntry = (e, why) => { if (e.keep) { e.keep = null; e.drop = why; more++; } };
      /* why a statement that ran is dropped, or null */
      const judge = (x, r) => {
        if (r.error) {
          if (r.sqlstate === "57014") return "runs past the " + TIMEOUT_S + " s timeout";
          if (MISSING.has(r.sqlstate)) {
            const names = [...r.error.matchAll(/"([^"]+)"|\b(?:function|operator|type)\s+([\w.]+)\s*\(/g)].map((m) => (m[1] || m[2]).toLowerCase().split(".").pop());
            const need = names.find((n) => missing.has(n));
            if (need) return "needs " + need + ", made by a statement that is dropped or failed";
            if (droppedOperator && /^ERROR: {2}42883: operator does not exist/.test(r.error)) return "needs an operator made by a dropped CREATE OPERATOR";
            const foreign = (/^ERROR: {2}42P01: relation "/.test(r.error) && names.find((n) => !madeHere.has(n))) ||
              (/^ERROR: {2}42883: function /.test(r.error) && names.find((n) => !madeHere.has(n) && !builtinFunctions.has(n)));
            if (foreign) return "needs " + foreign + ", made by another regression file";
          }
          const target = (/^\s*INSERT\s+INTO\s+([\w"]+)/i.exec(stripCode(x.s)) || [])[1];
          if (/^23/.test(r.sqlstate) && target && rewritten.has(target.replace(/"/g, "").toLowerCase())) return "breaks a key of " + target + ", whose dropped write (UPDATE, DELETE, TRUNCATE) upstream made room";
          return null;
        }
        if (r.noColumns) return "result without columns";
        if (r.rows.length > ROW_CAP) return "more than " + ROW_CAP + " rows";
        if (r.rows.some((row) => row.some((v) => v !== null && /[\t\n\r]/.test(v)))) return "a value with a tab or a line break (the golden format has neither)";
        return null;
      };
      stmts.forEach((x, i) => { const why = judge(x, results[0][i]); if (why) dropEntry(x.e, why); });
      if (!more) break;
    }
    const kept = entries.filter((e) => e.keep);
    const body = kept.map((e) => "-- " + name + ".sql:" + e.line + (e.note ? " (" + e.note + ")" : "") + "\n" + e.keep.map((s) => s + ";").join("\n")).join("\n\n");
    writeFileSync(path.join(OUT, name + ".sql"), "-- Ported from PostgreSQL " + TAG + "'s src/test/regress/sql/" + name + ".sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):\n" +
      "-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.\n" +
      "--IMPORT " + SETUP_NAME + "\n\n" + body + "\n");
    const drops = entries.filter((e) => e.drop);
    for (const e of drops) dropped.push([name + ".sql", e.line, e.drop, e.text.replace(/\s+/g, " ").slice(0, 100)]);
    const upstream = entries.filter((e) => !e.added).length, keptUpstream = kept.filter((e) => !e.added).length;
    counts.push({ name, all: upstream, kept: keptUpstream, added: kept.length - keptUpstream, statements: kept.reduce((n, e) => n + e.keep.length, 0), dropped: drops.length });
    console.log(`${name}.sql: ${upstream} statements, ${keptUpstream} kept, ${drops.length} dropped`);
  }
  writeFileSync(path.join(OUT, "dropped.tsv"), "file\tline\treason\tstatement\n" + dropped.map((r) => r.join("\t")).join("\n") + "\n");
  writeCounts(counts, dropped, setup);
  if (!args.includes("--no-record")) {
    execFileSync(process.execPath, [path.join(root, "tools", "oracles", "record-oracle.mjs"), "--postgres", ...FILES.map((f) => path.relative(root, path.join(OUT, f + ".sql"))), "--timeout", String(TIMEOUT_S)], { stdio: "inherit", cwd: root });
  }
}

/** The counts section of README.md, between its marker lines. */
function writeCounts(counts, dropped, setup) {
  const readme = path.join(OUT, "README.md");
  const total = (k) => counts.reduce((n, c) => n + c[k], 0);
  const byReason = new Map();
  for (const [, , why] of dropped) { const k = why.replace(/\(.*\)$/, "").replace(/^needs \S+,/, "needs an object").trim(); byReason.set(k, (byReason.get(k) || 0) + 1); }
  const lines = ["<!-- counts: written by tools/oracles/regress-pg.mjs -->", "",
    `${total("all")} upstream statements and psql commands in ${counts.length} files: ${total("kept")} kept, ${total("dropped")} dropped. The files hold ${total("statements")} statements: the kept ones (a COPY's rows written as INSERTs of up to 500 rows) and ${total("added")} \`DROP TABLE\` standing where a dropped \`ROLLBACK\` undid a table. The setup file holds ${setup.length} statements.`, "",
    "| file | upstream | kept | dropped |", "|---|---:|---:|---:|", ...counts.map((c) => `| ${c.name}.sql | ${c.all} | ${c.kept} | ${c.dropped} |`), `| all | ${total("all")} | ${total("kept")} | ${total("dropped")} |`, "",
    "| why dropped | statements |", "|---|---:|", ...[...byReason].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `| ${k} | ${n} |`), "",
    "<!-- end of counts -->"];
  const now = existsSync(readme) ? readFileSync(readme, "utf-8") : "<!-- counts: written by tools/oracles/regress-pg.mjs -->\n<!-- end of counts -->\n";
  writeFileSync(readme, now.replace(/<!-- counts: written by tools\/oracles\/regress-pg\.mjs -->[\s\S]*<!-- end of counts -->/, lines.join("\n")));
}

await main();
