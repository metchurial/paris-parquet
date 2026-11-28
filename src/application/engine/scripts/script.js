// Scripts, statements and the session catalog (P5, decisions 8, 10
// and 11). A `.sql` text is split into statements and each is modelled by
// the front-end in one call (`buildModels`): its kind, its DDL (CREATE TABLE /
// VIEW, DECLARE GLOBAL TEMPORARY TABLE, DROP, TRUNCATE) and its inline VALUES
// all come from the model; names resolve against the session (open
// files, temp tables, views); writes go to session objects, to shared tables
// (P10, P11), and to a connected database's tables, which PostgreSQL runs
// whole (P12); a run stops at the first refused or failed statement and
// says which ones did not run.

import { foldName, PROFILE_POSTGRES, sqlPlanOf, sqlPlanTree } from "../../../domain/sql/index.js";
import { typeSpec } from "../../../infrastructure/parquet/types.js";
import { traceFor, traceHead, traceText } from "../../ports/index.js";
import { dbAskOf, dbColumnTypeOf, dbIdent, dbMetastoreRefusal, dbProblemOf, dbWriteLine, pushTargetOf } from "../../use-cases/index.js";
import { bindStatement, evalQuery, runStatement } from "../executor/index.js";
import { bindExpr, castFn, dateOf, decimalType, EX_AGGS, lockingIgnored, lockingText, modelTypeToType, newCol, newScope, relationBytes, relationOf, SqlError, SqlRefusal, specToType, sqlType, T_NUMERIC, T_STRING, timeOfDay, typeToSpec, valueKey } from "../expressions/index.js";


/** Every `range` in a model shifted by `delta` (in place). */
export function scShiftRanges(node, delta) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) { for (const x of node) scShiftRanges(x, delta); return node; }
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (k === "range" && Array.isArray(v) && v.length === 2 && typeof v[0] === "number") node.range = [v[0] + delta, v[1] + delta];
    else if (v && typeof v === "object") scShiftRanges(v, delta);
  }
  return node;
}

/** Collects the unrepresentable nodes of a model as refusals. */
export function scUnsupportedOf(model, fallbackRange) {
  const out = [];
  const walk = (node, where) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const x of node) walk(x, where); return; }
    if (node.kind === "unrepresentable") {
      out.push({ construct: node.construct || where || "construct", range: node.range || fallbackRange, why: "the front-end could not model this " + (where || "construct") + (node.text ? ": " + String(node.text).slice(0, 60) : "") });
      return;
    }
    for (const k of Object.keys(node)) if (k !== "origin") walk(node[k], k === "tail" ? "trailing text" : k === "from" ? "relation" : k === "body" ? "statement" : where);
  };
  walk(model, null);
  return out;
}

const SC_OTHER = /^(SET|USE|COMMIT|ROLLBACK|CACHE|UNCACHE|ANALYZE|REFRESH|GRANT|REVOKE|CALL|EXPLAIN|DESCRIBE|DESC|SHOW|BEGIN|END|LOCK|ALTER|COMMENT|RUNSTATS|REORG|TERMINATE|CONNECT|MSCK|OPTIMIZE|VACUUM|ADD|LIST|RESET|START|ABORT|SAVEPOINT|RELEASE)$/;

/** The statement's first word, past comments: all that is read from the text of a statement the front-end does not model. */
function scFirstWord(text) {
  const m = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))*([A-Za-z_][\w$#@]*|\()/.exec(text);
  return m ? m[1].toUpperCase() : "";
}

/**
 * The kind and head of a statement from its model (the front-end's `kind`: query, insert, createTable, drop, ...).
 * A statement it does not model (COMMIT, SHOW, a typo) is named by its first word: skipped, or pointed at.
 */
export function scHeadOf(model, text) {
  const k = model ? model.kind : "";
  switch (k) {
    case "query": {
      const body = model.body || {};
      if (body.kind === "unrepresentable" && body.construct === "empty statement") return { kind: "empty", head: "empty" };
      /* a statement the front-end could not read at all: named by its first word, unless it is a query that went wrong */
      if (body.kind === "unrepresentable" && !/^(SELECT|WITH|VALUES|\()$/.test(scFirstWord(text))) break;
      return { kind: "query", head: model.ctes && model.ctes.length ? "with" : body.kind === "values" ? "values" : "select" };
    }
    case "insert": case "update": case "delete": case "merge": return { kind: "write", head: k };
    case "createTable": return { kind: "ddl", head: model.query ? "ctas" : "create-table" };
    case "createView": return { kind: "ddl", head: "create-view" };
    case "drop": case "truncate": return { kind: "ddl", head: k };
    case "use": case "set": case "cache": case "uncache": return { kind: "other", head: scFirstWord(text).toLowerCase() || k };
    default: break;
  }
  const first = scFirstWord(text);
  if (!first) return { kind: "empty", head: "empty" };
  if (first === "CREATE" || first === "DECLARE" || first === "DROP") return { kind: "ddl", head: first.toLowerCase() };
  if (SC_OTHER.test(first)) return { kind: "other", head: first.toLowerCase() };
  /* a word no statement starts with (ELECT for SELECT): not something to skip, a mistake to point at */
  return { kind: "unknown", head: first.toLowerCase() };
}

/** The keywords a statement starts with, for a "did you mean" on a mistyped first word. */
const SC_STARTS = ["SELECT", "WITH", "VALUES", "INSERT", "UPDATE", "DELETE", "MERGE", "CREATE", "DROP", "DECLARE", "TRUNCATE"];
function scNear(word) {
  const a = String(word).toUpperCase();
  let best = null, bestD = 3;
  for (const k of SC_STARTS) {
    const m = a.length, n = k.length;
    if (Math.abs(m - n) > 2) continue;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === k[j - 1] ? 0 : 1));
      prev = cur;
    }
    if (prev[n] < bestD) { bestD = prev[n]; best = k; }
  }
  return best;
}
/** A statement that starts with no statement word: the parser's error, positioned, with a did-you-mean on the first word. */
function scDiagnoseUnknown(st, text, at, _dialect, lib) {
  const first = st.head.toUpperCase();
  /* a statement word the front-end has a model for, in a form it did not model (INSERT ... DEFAULT VALUES): refused by
     name, not called a typo */
  if (SC_STARTS.includes(first)) {
    const start = text.search(/\S/);
    st.unsupported.push({ construct: first + " (this form)", range: [at + Math.max(0, start), at + text.length], why: "this form of " + first + " is not read by the SQL front-end" });
    return;
  }
  const near = scNear(first);
  let err = null;
  try {
    const p = lib && lib.parse ? lib.parse(text, { dialect: SC_DIALECT }) : null;
    err = p && p.errors && p.errors[0];
  } catch (_e) { err = null; }
  const start = text.search(/\S/), range = err && err.range ? [err.range[0] + at, err.range[1] + at] : [at + Math.max(0, start), at + Math.max(0, start) + first.length];
  const message = near ? "no statement starts with " + first + "; did you mean " + near + "?" : err ? err.message : "no statement starts with " + first;
  st.diagnostics.push({ severity: "error", message, code: "syntax", range });
}

const scPart = (p) => (typeof p === "string" ? { name: p, quoted: false } : { name: p.name, quoted: !!p.quoted, ...(p.range ? { range: p.range } : {}) });
const scParts = (parts) => Array.from(parts || [], scPart);

/**
 * A column type from the words it is written with (`DOUBLE PRECISION`, `CLOB`, `TINYINT`, `VARCHAR(20)`): what the
 * front-end types structurally (its `dataType`) is taken from there; this reads only the type names it leaves as text.
 */
export function scTypeOfText(text, range) {
  const m = /^\s*([A-Za-z_][\w]*(?:\s+(?:PRECISION|VARYING|WITHOUT\s+TIME\s+ZONE|WITH\s+TIME\s+ZONE))?)\s*(?:\(\s*([^)]*)\))?/i.exec(String(text || ""));
  if (!m) throw new SqlRefusal("type " + text, range, "the column type " + text + " is not run here");
  const name = m[1].toUpperCase().replace(/\s+/g, " ");
  const args = (m[2] || "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => (/^[+-]?\d+$/.test(x) ? +x : x));
  switch (name) {
    case "INT": case "INTEGER": case "INT4": return { type: sqlType("int") };
    case "SMALLINT": case "INT2": return { type: sqlType("smallint") };
    case "BIGINT": case "INT8": return { type: sqlType("bigint") };
    /* numeric(p, s), s possibly negative or past p (PostgreSQL 15 and later); numeric alone is free */
    case "DECIMAL": case "DEC": case "NUMERIC": return { type: typeof args[0] === "number" ? decimalType(args[0], typeof args[1] === "number" ? args[1] : 0) : T_NUMERIC };
    case "DOUBLE PRECISION": case "FLOAT8": return { type: sqlType("double") };
    case "FLOAT": return { type: args.length && args[0] <= 24 ? sqlType("float") : sqlType("double") };
    case "REAL": case "FLOAT4": return { type: sqlType("float") };
    case "VARCHAR": case "CHARACTER VARYING": case "CHAR VARYING": case "TEXT": case "NAME":
      return { type: sqlType("string"), n: typeof args[0] === "number" ? args[0] : null, char: false };
    case "CHAR": case "CHARACTER": case "BPCHAR": return { type: sqlType("string"), n: typeof args[0] === "number" ? args[0] : 1, char: true };
    case "BOOLEAN": case "BOOL": return { type: sqlType("boolean") };
    case "DATE": return { type: sqlType("date") };
    case "TIME": case "TIME WITHOUT TIME ZONE": return { type: sqlType("time") };
    case "TIMESTAMP": case "TIMESTAMP WITHOUT TIME ZONE": return { type: sqlType("timestamp") };
    case "TIMESTAMPTZ": case "TIMESTAMP WITH TIME ZONE": return { type: { t: "timestamp", utc: true } };
    case "INTERVAL": return { type: sqlType("interval") };
    case "BYTEA": return { type: sqlType("binary") };
    default: throw new SqlRefusal("type " + m[1], range, "the column type " + m[1] + " is not run here");
  }
}
/** A column definition of the model as the session holds it: its type, NOT NULL, PRIMARY KEY, UNIQUE. */
function scColumnOf(def, range, notes) {
  let ty = null;
  if (def.dataType) {
    const t = modelTypeToType(def.dataType);
    if (t) ty = { type: t, n: def.dataType.length ?? null, char: t.t === "string" && !!def.dataType.fixed };
  }
  if (!ty) ty = scTypeOfText(def.type, range);
  for (const [k, word] of [["default", "DEFAULT"], ["comment", "COMMENT"], ["references", "REFERENCES"]]) if (def[k] !== undefined) notes.push("the column option " + word + " on " + def.name + " is accepted and ignored");
  /* a string column's declared length travels with its type: assignment fits a value to it */
  const type = ty.type.t === "string" && ty.n ? { ...ty.type, n: ty.n, fixed: !!ty.char } : ty.type;
  return { name: def.name, quoted: !!def.quoted, type, n: ty.n || null, char: !!ty.char, nullable: !(def.notNull || def.primaryKey), primaryKey: !!def.primaryKey, unique: !!def.unique };
}

/**
 * The DDL a statement's model stands for, in the shape the session runs (`scRunDdl`): { op, name, columns | columnNames |
 * like | query, withData, onCommit, replace, orReplace, ifNotExists, ifExists, what, notes }. Clauses the front-end keeps
 * as written (storage parameters, tablespaces) are accepted with a note.
 */
export function scDdlOf(model, range) {
  const notes = [];
  /* storage clauses (USING, WITH (...), TABLESPACE) shape how a server keeps a table, not what it holds */
  const noteClauses = () => {
    if (model.using) notes.push("USING " + model.using + " is accepted and ignored: a session table has no storage");
    if (model.storage && model.storage.length) notes.push("WITH (" + model.storage.map((x) => x.name).join(", ") + ") is accepted and ignored: a session table has no storage");
    for (const c of model.clauses || []) {
      const rest = String(c.text).replace(/\bWITH\s+(?:NO\s+)?DATA\b/gi, " ").replace(/\s+/g, " ").trim();
      if (rest) notes.push(rest + " is accepted and ignored: a session table has no storage");
    }
  };
  switch (model.kind) {
    case "drop":
      if (model.object !== "table" && model.object !== "view") throw new SqlRefusal("DROP " + String(model.object || "").toUpperCase(), range, "only DROP TABLE and DROP VIEW apply to a session");
      return { op: "drop", what: model.object, ifExists: !!model.ifExists, name: scParts(model.name), notes };
    case "truncate":
      return { op: "truncate", name: scParts(model.table), notes };
    case "createView": {
      noteClauses();
      return { op: "create-view", orReplace: !!model.orReplace, temporary: !!(model.temporary || model.global), ifNotExists: !!model.ifNotExists, name: scParts(model.name), ...(model.columns && model.columns.length ? { columnNames: Array.from(model.columns) } : {}), query: model.query || null, notes };
    }
    case "createTable": {
      noteClauses();
      if (model.external) notes.push("EXTERNAL is accepted and ignored");
      const ddl = { op: model.query ? "ctas" : "create-table", name: scParts(model.name), temporary: true, orReplace: !!model.orReplace, ifNotExists: !!model.ifNotExists, notes };
      /* each statement of a run commits on its own, as psql runs a script: a table dropped on commit is gone at once */
      if (model.onCommit === "drop") throw new SqlRefusal("ON COMMIT DROP", range, "ON COMMIT DROP is not run yet");
      if (model.onCommit) ddl.onCommit = model.onCommit === "delete rows" ? "delete" : "preserve";
      const defs = model.columns || [];
      if (defs.length && defs.every((c) => !c.type && !c.dataType)) ddl.columnNames = Array.from(defs, (c) => c.name);
      else if (defs.length) {
        ddl.columns = Array.from(defs, (c) => scColumnOf(c, range, notes));
        for (const k of model.constraints || []) {
          if (k.kind !== "primaryKey" && k.kind !== "unique") { notes.push("a constraint other than PRIMARY KEY or UNIQUE is accepted and not checked"); continue; }
          const names = k.columns || [];
          /* a key over several columns is one key: the tuple is unique, not each column */
          if (names.length > 1) {
            if (!ddl.keys) ddl.keys = [];
            ddl.keys.push({ kind: k.kind === "primaryKey" ? "primary key" : "unique", names: names.map((n) => (ddl.columns.find((c) => c.name.toLowerCase() === n.toLowerCase()) || { name: n }).name) });
            if (k.kind === "primaryKey") for (const c of ddl.columns) if (names.some((n) => n.toLowerCase() === c.name.toLowerCase())) c.nullable = false;
            continue;
          }
          for (const c of ddl.columns) if (names.some((n) => n.toLowerCase() === c.name.toLowerCase())) { if (k.kind === "primaryKey") { c.primaryKey = true; c.nullable = false; } else c.unique = true; }
        }
      }
      if (model.like) ddl.like = scParts(model.like);
      /* a shared table's CREATE reads its own storage (USING iceberg, WITH (partitioning = …)) where a session table
         ignores it */
      ddl.using = model.using || null;
      ddl.storage = Array.from(model.storage || [], (x) => ({ name: x.name, ...(x.value !== undefined ? { value: x.value } : {}) }));
      ddl.clauses = Array.from(model.clauses || [], (c) => String(c.text));
      if (model.query) {
        ddl.query = model.query;
        /* CREATE TABLE ... AS (query) is filled unless WITH NO DATA */
        ddl.withData = model.withData !== false;
      }
      if (!ddl.columns && !ddl.columnNames && !ddl.like && !ddl.query) throw new SqlRefusal("table without columns", range, "a table with no columns is not run");
      return ddl;
    }
    default: throw new SqlRefusal(String(model.kind), range, "the statement " + String(model.kind).toUpperCase() + " is not run here");
  }
}

/* the page reads and runs PostgreSQL only (P6): every script is read as PostgreSQL by the front-end */
const SC_DIALECT = "postgres";

/**
 * Splits `text` into statements and models each one, in one call to the front-end (`buildModels`): each statement has
 * its kind and head from its model, its DDL read from the model, and every range absolute in the script.
 */
export function readScript(text, opts) {
  const o = opts || {};
  const dialect = SC_DIALECT;
  const lib = o.lib;
  if (!lib) throw new Error("readScript needs the front-end library (options.lib)");
  const built = lib.buildModels(text, { dialect, diagnostics: false });
  const statements = [];
  built.statements.forEach((one, index) => {
    const [a, b] = one.range;
    const stmtText = text.slice(a, b);
    const model = one.model;
    /* `read`: the front-end's model of the statement whatever its kind (a DDL's too), for the SQL event log's facts */
    const st = { index, range: [a, b], text: stmtText, kind: "empty", head: "empty", model: null, read: model || null, ddl: null, diagnostics: [], unsupported: [], notes: [] };
    const cls = scHeadOf(model, stmtText);
    st.kind = cls.kind; st.head = cls.head;
    /* a refusal that holds for the page's own tables only: a write to a database's table runs in PostgreSQL, which runs
       these (P12, decision 3), so the run drops them for such a target (scDatabaseTarget) */
    const sessionOnly = (construct, why) => {
      st.unsupported.push({ construct, range: [a, b], why, sessionOnly: true });
      st.writeModel = model;
    };
    let inDdl = false;
    try {
      if (st.kind === "query" || st.kind === "write") {
        if (st.head === "merge") sessionOnly("MERGE", "MERGE is not run yet");
        /* the front-end models Spark's INSERT OVERWRITE while it reports it as an error: PostgreSQL has no such statement */
        else if (model && model.kind === "insert" && model.overwrite) st.unsupported.push({ construct: "INSERT OVERWRITE", range: [a, b], why: "INSERT OVERWRITE is not PostgreSQL: DELETE FROM the table (TRUNCATE a session table), then INSERT INTO it" });
        else if (model && model.returning) sessionOnly("RETURNING", "RETURNING is not run yet");
        else if (model && model.onConflict) sessionOnly("ON CONFLICT", "INSERT ... ON CONFLICT is not run yet");
        else if (model && model.kind === "delete" && model.using && model.using.length) sessionOnly("DELETE ... USING", "DELETE ... USING is not run yet");
        else {
          scRefuseParseError(stmtText, a, lib, model);
          st.model = model;
          if (!one.complete) for (const u of scUnsupportedOf(model, [a, b])) st.unsupported.push(u);
          for (const t of model.trailers || []) st.notes.push((t.construct || t.text) + " accepted and ignored");
          /* FOR UPDATE / SHARE: nothing to lock in a file; where PostgreSQL refuses one, the run says so */
          for (const l of model.locking || []) st.notes.push(lockingIgnored(lockingText(l)));
        }
      } else if (st.kind === "ddl") {
        if (!model || model.kind === "query") {
          /* a CREATE / DECLARE / DROP the front-end does not model: its own reason when it stopped on a mistake (a
             grammar reports errors on DDL it reads fine, so the model's word is taken, not the parser's), else a kind
             of statement that does not apply to a session */
          const why = model && model.body && model.body.construct;
          if (why && why !== "not a query") throw new SqlError(why, "syntax", [a, b]);
          throw new SqlRefusal(stmtText.trim().split(/\s+/).slice(0, 3).join(" "), [a, b], "this kind of " + st.head.toUpperCase() + " does not apply to a session");
        }
        scRefuseParseError(stmtText, a, lib, model);
        /* the table a DDL names, kept even when the page could not hold it as a session table (a type of its own, DROP
           INDEX): on a database's table it runs in PostgreSQL */
        const named = model.name || model.table;
        if (Array.isArray(named)) st.ddlTarget = scParts(named);
        inDdl = true;
        st.ddl = scDdlOf(model, [a, b]);
        inDdl = false;
        for (const n of st.ddl.notes) st.notes.push(n);
        if (!one.complete) for (const u of scUnsupportedOf(model, [a, b])) st.unsupported.push(u);
      } else if (st.kind === "other") {
        st.notes.push(scOtherNote(st.head));
      } else if (st.kind === "unknown") {
        scDiagnoseUnknown(st, stmtText, a, dialect, lib);
      }
    } catch (e) {
      if (e instanceof SqlRefusal) st.unsupported.push({ construct: e.construct, range: e.range || [a, b], why: e.why, ...(inDdl && st.ddlTarget ? { sessionOnly: true } : {}) });
      else if (e instanceof SqlError) st.diagnostics.push({ severity: "error", message: e.message, code: e.code, range: e.range || [a, b] });
      else throw e;
    }
    statements.push(st);
  });
  return { text, dialect, statements };
}
/**
 * The front-end's parser is the authority on whether a statement is valid; its model is built to be total, so it also
 * models text the parser rejected. A statement whose parse reported an error is not run: the parser's first error,
 * at its position, as PostgreSQL stops on it. Where the error opens a clause the model kept as written (Spark's
 * PARTITIONED BY), the clause is refused by name with the PostgreSQL spelling.
 */
function scRefuseParseError(text, at, lib, model) {
  const p = lib.parse(text, { dialect: SC_DIALECT });
  if (p.clean) return;
  const err = p.errors[0];
  const from = err.range[0];
  const clause = ((model && model.clauses) || []).find((c) => text.startsWith(c.text, from));
  if (clause) throw scForeignClause(clause.text, [from + at, from + at + clause.text.length]);
  throw new SqlError(err.message, "syntax", [from + at, err.range[1] + at]);
}
/** A CREATE TABLE clause PostgreSQL does not have, refused by name; a shared table's partitions are a storage parameter. */
function scForeignClause(text, range) {
  const words = text.trim();
  const partitions = /^PARTITION/i.test(words) ? "; a shared table's partitions are a storage parameter: WITH (partitioning = 'bucket(16, id), day(ts)')" : "";
  return new SqlRefusal(words.split(/[\s(]+/).slice(0, 2).join(" ").toUpperCase(), range, words + " is not PostgreSQL" + partitions);
}
function scOtherNote(head) {
  switch (head) {
    case "set": case "use": return "skipped: session settings (" + head.toUpperCase() + ") do not apply here";
    case "begin": case "start": case "commit": case "end": case "rollback": case "abort": case "savepoint": case "release":
      return "skipped: a script run has no transaction of its own; one runs on a connected database";
    case "cache": case "uncache": case "analyze": case "refresh": case "runstats": case "reorg": case "msck": case "optimize": case "vacuum": return "skipped: " + head.toUpperCase() + " maintains storage this page does not have";
    case "connect": case "terminate": return "skipped: the session is this page";
    case "explain": case "describe": case "desc": case "show": case "list": return "skipped: " + head.toUpperCase() + " is not run here";
    case "grant": case "revoke": return "skipped: there are no privileges here";
    default: return "skipped: " + head.toUpperCase() + " is not run here";
  }
}

function scColumnsOf(rel) {
  return rel.cols.map((c) => ({ name: c.name, type: c.type || specToType(c.spec, c.leaf), nullable: c.nullable !== false }));
}
/** Columns of an open file: from the table's columns (spec + leaf) or the dataset's leaves. */
export function scSourceColumns(source) {
  if (source.columns && source.columns.length) return source.columns;
  const cols = source.table && source.table.cols && source.table.cols.length ? source.table.cols : null;
  if (cols) return cols.map((c) => ({ name: c.name, type: specToType(c.spec, c.leaf), nullable: !c.leaf || c.leaf.rep !== "REQUIRED" }));
  if (source.dataset && source.dataset.columns) return source.dataset.columns.map((c) => ({ name: c.name, type: specToType(typeSpec(c.leaf), c.leaf), nullable: true })).concat((source.dataset.partitionCols || []).map((c) => ({ name: c.name, type: c.spec ? specToType(c.spec) : T_STRING, nullable: true })));
  if (source.relation) return scColumnsOf(source.relation);
  return [];
}

const scStem = (name) => String(name || "table").replace(/\.[^.]*$/, "");

/** A quoted table name that is a file's location rather than a name: it has a folder in it, or it ends the way a file this page reads does. */
export const scIsPath = (name) => /[\\/]/.test(name) || /\.(parquet|parq|pq|csv|tsv|psv)(\.gz)?$/i.test(name);
/** A location's folders and file name, without case, whichever way its slashes lean; the drive letter is not one of them. */
const scPathSegs = (p) => String(p).replace(/\\/g, "/").replace(/^[A-Za-z]:/, "").split("/").filter(Boolean).map((x) => x.toLowerCase());
/**
 * The open files a location names. The page knows a file by its name and by the folders under the one that was opened,
 * never by where that is on the disk, so the two are compared from the file name backwards for as far as both go:
 * `C:\data\sales\orders.tsv` is the open orders.tsv, and the open sales/orders.tsv, and not the open returns/orders.tsv.
 * More than one answer is a location that does not say enough.
 */
function scByPath(files, name) {
  const want = scPathSegs(name);
  let best = 0, hits = [];
  for (const f of files) {
    const have = scPathSegs(f.path);
    const n = Math.min(want.length, have.length);
    let same = 0;
    while (same < n && want[want.length - 1 - same] === have[have.length - 1 - same]) same++;
    if (!n || same < n || same < best) continue;
    if (same > best) { best = same; hits = []; }
    hits.push(f);
  }
  return hits;
}

/** Catalog entries of database tables, one per dataset, so a session finds the same entry for a name every time. */
const scDatabaseEntries = new WeakMap();
/** A database table a name means, as a session's source entry, or null; the first database that has it wins. */
function scDatabaseTable(databases, parts) {
  for (const db of databases || []) {
    const hit = db.lookup(parts);
    if (!hit) continue;
    let entry = scDatabaseEntries.get(hit.dataset);
    if (!entry) {
      const columns = hit.dataset.columns.map((c) => ({ name: c.name, type: specToType(c.spec), nullable: c.nullable !== false }));
      entry = { kind: "source", name: hit.name, columns, dataset: hit.dataset, table: null, relation: null, file: hit.label, path: null, database: hit.database };
      scDatabaseEntries.set(hit.dataset, entry);
    }
    return entry;
  }
  return null;
}

/**
 * Sends a query whose every table is in one database to it whole (P8, decision 5), printed by the front-end from the
 * model, and gives its first rows as the statement's result: the rest stay behind the result's `more` (the grid's Load
 * more) in the database's snapshot. Null when the query reads anything else, or the front-end cannot print it, and the
 * engine runs it. A database error is the statement's error, with PostgreSQL's SQLSTATE.
 */
async function scPushWhole(st, session, env) {
  if (!env.lib || typeof env.lib.printModel !== "function" || env.capture || !session.databases.length) return null;
  const refs = scTableRefs(st.model);
  if (!refs.length) return null;
  const db = pushTargetOf(refs.map((r) => session.catalog.resolve(r.parts, { quiet: true })));
  if (!db) return null;
  const t0 = (typeof performance !== "undefined" ? performance : Date).now();
  let r;
  try {
    r = await db.pushQuery(st.model, (parts) => session.catalog.resolve(parts, { quiet: true }), { lib: env.lib, firstRows: env.pushRows, budget: typeof env.budget === "function" ? env.budget() : env.budget, signal: env.signal || null });
  } catch (e) {
    if (e && e.name === "PgError") throw new SqlError(dbProblemOf(e).text, "postgres-" + e.code, st.range);
    throw e;
  }
  if (!r) return null;
  const result = relationOf(r.columns.map((c) => newCol(c.name, specToType(c.spec), c.rows)), r.n);
  if (r.more) result.more = r.more;
  result.pushed = { database: db, sql: r.sql };
  const ms = Math.round(((typeof performance !== "undefined" ? performance : Date).now() - t0) * 10) / 10;
  const kb = r.bytes >= 1048576 ? Math.round(r.bytes / 1048576) + " MB" : Math.max(1, Math.round(r.bytes / 1024)) + " kB";
  const where = "sent whole to the database " + r.database + "; " + r.n.toLocaleString("en-US") + " rows and " + kb + " came back" + (r.more ? ", the rest on Load more" : "");
  const report = {
    steps: [{ op: "database", rows: r.n, ms, where, database: { name: r.database, sql: [r.sql], statements: 1, pushed: ["the whole query"], access: "whole query", rows: r.n, bytes: r.bytes } }],
    pushed: { database: r.database, sql: r.sql, rows: r.n, bytes: r.bytes, complete: !r.more },
    intermediates: [], estimatedBytes: 0, peakBytes: relationBytes(result), outputs: result.cols.map((c) => ({ name: c.name, type: c.type })), notes: r.notes,
  };
  for (const note of r.notes) if (!session.report.notes.includes(note)) session.report.notes.push(note);
  return { result, report };
}

/**
 * newSession({ dialect, sources: [{ name, dataset, table, columns?, relation? }], databases?: [DatabaseSource] }) -> a
 * session with a catalog. Sources are read-only; temps and views are the session's own objects. A connected database's
 * tables are found by name too (PostgreSQL's folding, its search_path for a name without a schema), after the session's
 * own objects and the open files; a name with a schema is the database's table of that schema.
 */
export function newSession(opts) {
  const o = opts || {};
  const dialect = SC_DIALECT, profile = PROFILE_POSTGRES;
  const session = { dialect, profile, sources: new Map(), files: [], temps: new Map(), views: new Map(), bindings: new Map(), parts: new Map(), lake: new Map(), databases: (o.databases || []).slice(), report: { notes: [] }, catalog: null };
  /* names are found as PostgreSQL finds them: an unquoted name folded to lower case, a quoted one as written, each then
     compared exactly. A file's own name (Orders.parquet) is the one exception: an unquoted name also finds it
     without regard to case, as the page has always found it, since no CREATE named it */
  const key = (n, quoted) => String(foldName(n, quoted, profile));
  const fileAt = (map, k, quoted) => {
    const hit = map.get(k);
    if (hit || quoted) return hit || null;
    const lower = k.toLowerCase();
    for (const [name, e] of map) if (name.toLowerCase() === lower) return e;
    return null;
  };
  session.fileAt = (k, quoted) => fileAt(session.sources, k, quoted);
  for (const s of o.sources || []) {
    const name = scStem(s.name || String(s.path).split("/").pop());
    const entry = { kind: "source", name, columns: scSourceColumns(s), dataset: s.dataset || null, table: s.table || null, relation: s.relation || null, file: s.name || s.path, path: s.path || null };
    if (entry.path) session.files.push(entry);
    /* a file whose name is no SQL name (2024-orders.tsv) is read by its location only */
    if (!s.name) continue;
    session.sources.set(name, entry);
    /* a part of a derived table is also read by two names: derived_1.weekly */
    if (s.qualifier && s.part) session.parts.set(key(s.qualifier, false) + "." + key(s.part, false), entry);
  }
  const noteOnce = (text) => { if (!session.report.notes.includes(text)) session.report.notes.push(text); };
  /** nameParts: [{name, quoted}] or strings. Returns an entry of `maps` (the session's, or a snapshot of them) or null. */
  const resolveIn = (maps, note) => (nameParts, opts2) => {
    const parts = (Array.isArray(nameParts) ? nameParts : [nameParts]).map((p) => (typeof p === "string" ? { name: p, quoted: false } : p));
    if (!parts.length) return null;
    const last = parts[parts.length - 1];
    const k = key(last.name, last.quoted);
    const qualifier = parts.length > 1 ? parts[parts.length - 2] : null;
    const qualName = qualifier ? qualifier.name.toUpperCase() : null;
    /* pg_temp.t names a temporary table (or view) and nothing else */
    const isSession = qualName === "PG_TEMP";
    /* catalog.namespace.table is a shared table the run opened for the statement reading it (scOpenLakeTables) */
    if (parts.length === 3 && maps.lake) { const hit = maps.lake.get(parts.map((p) => key(p.name, p.quoted)).join(".")); if (hit) return hit; }
    /* schema.table names a database's table and nothing of the session's own */
    if (qualifier && !isSession) { const hit = scDatabaseTable(maps.databases, parts); if (hit) return hit; }
    const temp = maps.temps.get(k);
    const view = maps.views.get(k);
    const bound = fileAt(maps.bindings, k, last.quoted);
    const source = fileAt(maps.sources, k, last.quoted) || bound || null;
    if (isSession) {
      if (temp) return temp;
      if (view) return view;
      return null;
    }
    const part = qualifier && maps.parts ? fileAt(maps.parts, key(qualifier.name, qualifier.quoted) + "." + k, last.quoted || qualifier.quoted) : null;
    if (part) return part;
    if (qualifier && !isSession && (temp || view || source) && !(opts2 && opts2.quiet)) note("the qualifier " + parts.slice(0, -1).map((p) => p.name).join(".") + " on " + last.name + " was ignored: names resolve to what this session has open");
    if (temp) { if (source && !(opts2 && opts2.quiet)) note("the temp table " + temp.name + " shadows the open file " + source.name); return temp; }
    if (view) return view;
    if (source) return source;
    /* a quoted name that is a file's location is the open file it names */
    const named = last.quoted && scIsPath(last.name) ? scByPath(maps.files || [], last.name) : [];
    if (named.length === 1) return named[0];
    return qualifier ? null : scDatabaseTable(maps.databases, parts);
  };
  /** Why a file's location did not resolve, in a sentence; null for any other name. */
  const whyIn = (maps) => (nameParts) => {
    const parts = Array.isArray(nameParts) ? nameParts : [nameParts];
    const last = parts[parts.length - 1];
    if (!last || typeof last === "string" || !last.quoted || !scIsPath(last.name)) return null;
    const named = scByPath(maps.files || [], last.name);
    if (named.length > 1) return last.name + " could be any of " + named.length + " open files (" + named.map((f) => f.path).join(", ") + "); write enough of its folders to say which";
    return "the file " + last.name + " has not been opened in this page, and a page cannot read a file by its location alone; open or drop it (or its folder), then run again";
  };
  const listIn = (maps) => () => [...maps.sources.values(), ...maps.temps.values(), ...maps.views.values()].filter((e) => !e.hidden);
  session.catalog = { resolve: resolveIn(session, noteOnce), list: listIn(session), why: whyIn(session) };
  /**
   * The catalog as it is now, kept: what a statement read, for running it again later (a part's click) whatever the
   * script did after it. A temp table's rows are never changed in place (a write gives the table a new relation), so
   * holding the entries as they are now holds their rows.
   */
  session.snapshot = () => {
    const maps = { temps: new Map([...session.temps].map(([k, e]) => [k, { ...e }])), views: new Map(session.views), sources: new Map(session.sources), files: session.files.slice(), bindings: new Map(session.bindings), parts: new Map(session.parts), lake: new Map(session.lake), databases: session.databases };
    return { resolve: resolveIn(maps, () => {}), list: listIn(maps), why: whyIn(maps), snapshot: true };
  };
  session.bind = (name, sourceEntry) => {
    const entry = sourceEntry.kind ? sourceEntry : { kind: "source", name: scStem(sourceEntry.name), columns: scSourceColumns(sourceEntry), dataset: sourceEntry.dataset || null, table: sourceEntry.table || null, relation: sourceEntry.relation || null, file: sourceEntry.name };
    session.bindings.set(key(name, false), entry);
    session.report.notes.push("the name " + name + " is bound to " + (entry.file || entry.name));
    return entry;
  };
  session.key = key;
  return session;
}

/** Every table name a model refers to (FROM, JOIN, subqueries, CTE bodies), minus the CTE names in scope. */
export function scTableRefs(model) {
  const refs = [];
  const walk = (node, ctes) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const x of node) walk(x, ctes); return; }
    if (node.kind === "query") {
      const inner = new Set(ctes);
      /* a CTE's own name is in scope inside its body too: a recursive CTE reads itself (the executor decides whether it may) */
      for (const c of node.ctes || []) { inner.add(String(c.name).toLowerCase()); walk(c.query, inner); }
      for (const k of Object.keys(node)) if (k !== "ctes") walk(node[k], inner);
      return;
    }
    if (node.kind === "table" && Array.isArray(node.name)) {
      const parts = node.name.map((p) => (typeof p === "string" ? { name: p, quoted: false } : p));
      const last = parts[parts.length - 1];
      if (!(parts.length === 1 && ctes.has(String(last.name).toLowerCase()))) refs.push({ parts, name: parts.map((p) => p.name).join("."), range: node.range || null });
      return;
    }
    for (const k of Object.keys(node)) if (k !== "origin") walk(node[k], ctes);
  };
  walk(model, new Set());
  return refs;
}
function scUnbound(model, session) {
  const out = [];
  for (const r of scTableRefs(model)) if (!session.catalog.resolve(r.parts, { quiet: true })) out.push({ name: r.name, range: r.range, why: session.catalog.why(r.parts) });
  return out;
}

const isNullValue = (v) => v === null || v === undefined;
/**
 * A check of a temp table's PRIMARY KEY and UNIQUE keys, row by row: `check(row, r, existing)` remembers the row's key and
 * raises PostgreSQL's error when another row has it. A key with a NULL in it is never a duplicate.
 */
function scKeyCheck(entry, cols, range) {
  const keys = (entry.constraints || []).map((k) => ({ ...k, cis: k.names.map((n) => cols.findIndex((c) => c.name === n)).filter((i) => i >= 0), seen: new Set() }));
  return (row, r, existing) => {
    for (const k of keys) {
      if (!k.cis.length || k.cis.some((ci) => row[ci] === null || row[ci] === undefined)) continue;
      const key = k.cis.map((ci) => valueKey(row[ci], cols[ci].type)).join("\u0001");
      if (k.seen.has(key) && !existing) throw new SqlError("row " + (r + 1) + ": duplicate key value violates the " + k.kind + " (" + k.names.join(", ") + ")", "duplicate-key", range);
      k.seen.add(key);
    }
  };
}
const scWriteRefusal = (entry, verb) => new SqlRefusal("write to " + entry.name, null, "`" + (entry.file || entry.name) + "` is an open file and read-only; " + verb + " a temp table instead, then Save it");

function scEmptyRelation(columns) {
  return relationOf(columns.map((c) => newCol(c.name, c.type, [], { nullable: c.nullable !== false })), 0);
}
function scTempEntry(name, rel, ddl, columns) {
  const cols = columns || scColumnsOf(rel);
  return { kind: "temp", name, columns: cols, relation: rel, onCommit: ddl && ddl.onCommit === "delete" ? "delete" : "preserve", constraints: cols.filter((c) => c.primaryKey || c.unique).map((c) => ({ names: [c.name], kind: c.primaryKey ? "primary key" : "unique" })).concat((ddl && ddl.keys) || []), notNull: cols.filter((c) => c.nullable === false).map((c) => c.name) };
}
/**
 * Puts a temp table back into a session under the key it had (a workspace on the backend kept it, P14, and
 * interface/sql-editor/script.js `restoreTables` hands it here): its rows as they were, and its columns as they were
 * declared when it was kept, else as the rows say.
 */
export function scAdoptTemp(session, key, name, rel, columns) {
  const cols = columns && columns.length === rel.cols.length ? columns : null;
  if (cols) rel.cols.forEach((c, i) => { c.type = cols[i].type; });
  session.temps.set(key, scTempEntry(name, rel, null, cols));
}
function scCopyRelation(rel) { return relationOf(rel.cols.map((c) => ({ ...c, rows: Array.from(c.rows) })), rel.n); }

/** Assignment to a char(n) / varchar(n) column, n in characters (PostgreSQL): blanks past n are dropped, anything
    else past n is an error; a char(n) value is padded with blanks to n. Null for other columns. */
function scFitFn(c, _profile, range) {
  if (!c.n || !c.type || c.type.t !== "string") return null;
  return (v) => {
    let cps = Array.from(String(v));
    if (cps.length > c.n) {
      if (cps.slice(c.n).some((ch) => ch !== " ")) throw new SqlError("value too long for type " + (c.char ? "character" : "character varying") + "(" + c.n + ")", "too-long", range);
      cps = cps.slice(0, c.n);
    }
    return c.char && cps.length < c.n ? cps.join("") + " ".repeat(c.n - cps.length) : cps.join("");
  };
}

/** Assigns a relation's rows into a temp table's columns with implicit casts and constraint checks; returns the new relation. */
function scAssign(entry, incoming, targetNames, profile, range, replace) {
  const target = entry.relation;
  const cols = entry.columns;
  /* with no column list, the values fill the first columns and the rest take their default, NULL (PostgreSQL) */
  const names = targetNames && targetNames.length ? targetNames : cols.slice(0, Math.min(cols.length, incoming.cols.length)).map((c) => c.name);
  if (incoming.cols.length > cols.length && !(targetNames && targetNames.length)) throw new SqlError("INSERT has more expressions than target columns", "insert", range);
  if (incoming.cols.length !== names.length) throw new SqlError("INSERT has " + (incoming.cols.length > names.length ? "more expressions than target columns" : "more target columns than expressions"), "insert", range);
  const idx = names.map((n) => { const i = cols.findIndex((c) => c.name.toLowerCase() === String(n).toLowerCase()); if (i < 0) throw new SqlError("no column named " + n + " in " + entry.name, "unknown-column", range); return i; });
  const base = replace ? scEmptyRelation(cols) : scCopyRelation(target);
  /* the cast is to the column's type without its length: an assignment does not cut text, it fits it (below) */
  const casts = idx.map((ci, k) => {
    const from = incoming.cols[k].type || T_STRING, to0 = cols[ci].type, to = to0.t === "string" && to0.n ? { t: "string", ...(to0.fixed ? { fixed: true } : {}) } : to0;
    return from.t === to.t && (to.t !== "decimal" || (from.p === to.p && from.s === to.s)) && !(from.fixed && !to.fixed) ? null : from.t === "null" ? () => null : castFn(from, to, profile, range);
  });
  /* assignment to char(n) / varchar(n), n in characters: blanks past n are dropped, anything else past n is an error;
     a char(n) value is padded with blanks to n */
  const fits = idx.map((ci) => scFitFn(cols[ci], profile, range));
  const keyed = scKeyCheck(entry, cols, range);
  for (let r = 0; r < base.n; r++) keyed(base.cols.map((c) => c.rows[r]), r, true);
  for (let r = 0; r < incoming.n; r++) {
    const row = new Array(cols.length).fill(null);
    for (let k = 0; k < idx.length; k++) {
      const raw = incoming.cols[k].rows[r];
      let v = raw === undefined ? null : raw;
      if (v !== null && casts[k]) {
        try { v = casts[k](v); } catch (e) {
          if (e instanceof SqlRefusal) throw e;
          throw new SqlError("row " + (r + 1) + ", column " + cols[idx[k]].name + ": " + e.message, "assignment", range);
        }
      }
      if (v !== null && fits[k]) v = fits[k](v);
      row[idx[k]] = v;
    }
    for (let c = 0; c < cols.length; c++) if (cols[c].nullable === false && (row[c] === null || row[c] === undefined)) throw new SqlError("row " + (r + 1) + ": column " + cols[c].name + " is NOT NULL and the value is null", "not-null", range);
    keyed(row, r, false);
    for (let c = 0; c < cols.length; c++) base.cols[c].rows.push(row[c]);
  }
  base.n = base.n + incoming.n;
  return base;
}

/** Runs one INSERT / UPDATE / DELETE model against the session. Returns rows affected. */
async function scRunWrite(st, session, profile, env, exec) {
  const m = st.model;
  const range = st.range;
  const target = m.kind === "insert" ? m.table : m.table && m.table.name ? m.table.name : m.table;
  if (env.lake && target && env.lake.owns(target)) return scRunLakeWrite(st, session, profile, env, exec);
  if (m.kind === "insert") {
    const entry = session.catalog.resolve(m.table);
    if (!entry) throw new SqlRefusal("table " + m.table.map((p) => p.name).join("."), range, "table " + m.table.map((p) => p.name).join(".") + " is not open; open a file named " + m.table[m.table.length - 1].name + " or bind it");
    if (entry.kind !== "temp") throw entry.kind === "view" ? new SqlRefusal("write to a view", range, entry.name + " is a view; insert into a temp table instead") : scWriteRefusal(entry, "insert into");
    let incoming;
    if (m.source.kind === "values") {
      const scope = newScope(relationOf([], 0), profile);
      const width = m.source.rows[0] ? m.source.rows[0].length : 0;
      const bound = m.source.rows.map((row) => { if (row.length !== width) throw new SqlError("every VALUES row must have " + width + " values", "values", range); return row.map((x) => bindExpr(x, scope, { ...env, mode: "scalar" })); });
      /* with no column list, the values fill the first columns and the rest take their default, NULL (PostgreSQL) */
      const listed = m.columns && m.columns.length;
      if (!listed && width > entry.columns.length) throw new SqlError("INSERT has more expressions than target columns", "insert", range);
      const targetNames = listed ? m.columns : entry.columns.slice(0, width).map((c) => c.name);
      if (width !== targetNames.length) throw new SqlError("INSERT has " + (width > targetNames.length ? "more expressions than target columns" : "more target columns than expressions"), "insert", range);
      /* read as the column's type without its length: the assignment fits the text to it (scAssign), it does not cut it */
      const unbounded = (ty) => (ty.t === "string" && ty.n ? { t: "string", ...(ty.fixed ? { fixed: true } : {}) } : ty);
      const cols = targetNames.map((n) => { const target = entry.columns.find((x) => x.name.toLowerCase() === String(n).toLowerCase()); if (!target) throw new SqlError("no column named " + n + " in " + entry.name, "unknown-column", range); return newCol(n, unbounded(target.type), []); });
      for (let r = 0; r < bound.length; r++) for (let c = 0; c < width; c++) {
        const b = bound[r][c];
        let v = b.fn(0);
        if (v !== null && v !== undefined && !(b.type.t === cols[c].type.t && (cols[c].type.t !== "decimal" || (b.type.p === cols[c].type.p && b.type.s === cols[c].type.s)))) {
          try { v = castFn(b.type, cols[c].type, profile, m.source.rows[r][c].range || range)(v); } catch (e) { if (e instanceof SqlRefusal) throw e; throw new SqlError("row " + (r + 1) + ", column " + cols[c].name + ": " + e.message, "assignment", m.source.rows[r][c].range || range); }
        }
        cols[c].rows.push(v === undefined ? null : v);
      }
      incoming = relationOf(cols, bound.length);
      entry.relation = scAssign(entry, incoming, targetNames, profile, range, !!m.overwrite);
      return incoming.n;
    }
    const unbound = scUnbound(m.source, session);
    if (unbound.length) throw new SqlRefusal("table " + unbound[0].name, unbound[0].range || range, unbound[0].why || "table " + unbound[0].name + " is not open; open a file named " + unbound[0].name + " or bind it");
    incoming = await exec.evalQuery(m.source, session.catalog, profile, env);
    entry.relation = scAssign(entry, incoming, m.columns, profile, range, !!m.overwrite);
    return incoming.n;
  }
  if (m.kind === "update" || m.kind === "delete") {
    const nameParts = m.table && m.table.name ? m.table.name : m.table;
    const entry = session.catalog.resolve(nameParts);
    const nameText = nameParts.map((p) => p.name).join(".");
    if (!entry) throw new SqlRefusal("table " + nameText, range, "table " + nameText + " is not open; open a file named " + nameParts[nameParts.length - 1].name + " or bind it");
    if (entry.kind !== "temp") throw entry.kind === "view" ? new SqlRefusal("write to a view", range, entry.name + " is a view") : scWriteRefusal(entry, m.kind + " rows of");
    if (m.kind === "update" && m.from) throw new SqlRefusal("UPDATE ... FROM", range, "UPDATE with a FROM clause is not run yet");
    const rel = entry.relation;
    const alias = m.table && m.table.alias ? m.table.alias : null;
    /* the WHERE and the SET values run as a query over the table's rows, so subqueries (correlated ones too) work as in a
       SELECT; a row the WHERE leaves out is never evaluated. A hidden row number maps the answers back. */
    const rowid = newCol("__paris_rowid", sqlType("int"), Array.from({ length: rel.n }, (_v, i) => i), { hidden: true });
    const scoped = relationOf(rel.cols.map((c) => ({ ...c, qualifiers: alias ? [alias, entry.name] : [entry.name] })).concat([rowid]), rel.n);
    const sets = m.kind === "update" ? m.set.map((st2) => {
      const colName = st2.column[st2.column.length - 1].name;
      const ci = rel.cols.findIndex((c) => c.name.toLowerCase() === colName.toLowerCase());
      if (ci < 0) throw new SqlError("no column named " + colName + " in " + entry.name, "unknown-column", st2.value.range || range);
      return { ci, value: st2.value, name: colName };
    }) : [];
    const items = [{ expr: { kind: "column", name: "__paris_rowid" }, alias: "__paris_rowid" }, ...sets.map((x, i) => ({ expr: x.value, alias: "__paris_set" + i }))];
    const query = { kind: "query", ctes: [], body: { kind: "select", items, from: [{ kind: "hostRel", rel: scoped }], where: m.where || null, groupBy: [], having: null, distinct: false }, orderBy: [], limit: null };
    const answer = await exec.evalQuery(query, session.catalog, profile, env);
    const ids = answer.cols[0].rows;
    if (m.kind === "delete") {
      const gone = new Set(ids);
      const keep = [];
      for (let r = 0; r < rel.n; r++) if (!gone.has(r)) keep.push(r);
      entry.relation = relationOf(rel.cols.map((c) => ({ ...c, rows: keep.map((r) => c.rows[r]) })), keep.length);
      return rel.n - keep.length;
    }
    const plans = sets.map((x, k) => {
      const from = answer.cols[k + 1].type || T_STRING, to = entry.columns[x.ci].type;
      const cast = from.t === to.t && (to.t !== "decimal" || (from.p === to.p && from.s === to.s)) ? null : from.t === "null" ? () => null : castFn(from, to, profile, x.value.range || range);
      return { ci: x.ci, rows: answer.cols[k + 1].rows, cast, fit: scFitFn(entry.columns[x.ci], profile, range), notNull: entry.columns[x.ci].nullable === false, name: x.name };
    });
    const out = rel.cols.map((c) => ({ ...c, rows: Array.from(c.rows) }));
    for (let a = 0; a < ids.length; a++) {
      const r = ids[a];
      const vals = plans.map((p) => {
        let v = p.rows[a];
        if (v !== null && v !== undefined && p.cast) v = p.cast(v);
        if (v !== null && v !== undefined && p.fit) v = p.fit(v);
        if (p.notNull && (v === null || v === undefined)) throw new SqlError("row " + (r + 1) + ": column " + p.name + " is NOT NULL and the value is null", "not-null", range);
        return v === undefined ? null : v;
      });
      plans.forEach((p, k) => { out[p.ci].rows[r] = vals[k]; });
    }
    /* a key is checked row by row, in the table's order, as PostgreSQL checks a key that is not deferred: SET id = id + 1
       over 1, 2, 3 meets 2 while it is still there, and is an error */
    for (const k of entry.constraints || []) {
      const cis = k.names.map((n) => entry.columns.findIndex((c) => c.name === n)).filter((i) => i >= 0);
      const keyOf = (cols, r) => (cis.some((ci) => isNullValue(cols[ci].rows[r])) ? null : cis.map((ci) => valueKey(cols[ci].rows[r], entry.columns[ci].type)).join("\u0001"));
      const live = new Map();
      for (let r = 0; r < rel.n; r++) { const key = keyOf(rel.cols, r); if (key !== null) live.set(key, (live.get(key) || 0) + 1); }
      for (const r of ids) {
        const was = keyOf(rel.cols, r), now = keyOf(out, r);
        if (was !== null) live.set(was, live.get(was) - 1);
        if (now !== null && live.get(now) > 0) throw new SqlError("row " + (r + 1) + ": duplicate key value violates the " + k.kind + " (" + k.names.join(", ") + ")", "duplicate-key", range);
        if (now !== null) live.set(now, (live.get(now) || 0) + 1);
      }
    }
    entry.relation = relationOf(out, rel.n);
    return ids.length;
  }
  throw new SqlRefusal(m.kind, range, "the statement " + String(m.kind).toUpperCase() + " is not run yet");
}

/*
 * A name the lake owns (`lake.sales.orders`, its first part a configured catalog) is a shared Iceberg table, and its
 * writes go to `env.lake` (the page's, from PARIS.lake.configure): each statement is one commit there. The engine's
 * part stays here: it evaluates the source query, and for DELETE and UPDATE answers which rows of one data file its
 * WHERE selects (and an UPDATE's new rows), file by file, so the predicate is the engine's own whatever it says. The
 * table's inline rows are read as one more file (P11).
 */

/** The rows of `rel` (one data file's, all of them) where `where` is TRUE, by position. */
async function scMatchRows(rel, name, alias, where, session, profile, env, exec) {
  const rowid = newCol("__paris_rowid", sqlType("int"), Array.from({ length: rel.n }, (_v, i) => i), { hidden: true });
  const scoped = relationOf(rel.cols.map((c) => ({ ...c, qualifiers: alias ? [alias, name] : [name] })).concat([rowid]), rel.n);
  const query = { kind: "query", ctes: [], body: { kind: "select", items: [{ expr: { kind: "column", name: "__paris_rowid" }, alias: "__paris_rowid" }], from: [{ kind: "hostRel", rel: scoped }], where, groupBy: [], having: null, distinct: false }, orderBy: [], limit: null };
  const answer = await exec.evalQuery(query, session.catalog, profile, env);
  return answer.cols[0].rows;
}

/**
 * An UPDATE's rows of `rel` (one data file's, all of them): the positions its WHERE selects, and those rows with the
 * SET columns given their new values, cast to the columns' types, as a relation of every column in the table's order.
 * The WHERE and the SET values run as one query over the rows, as an UPDATE of a temp table does.
 */
async function scUpdateRows(rel, name, alias, m, session, profile, env, exec, range) {
  const rowid = newCol("__paris_rowid", sqlType("int"), Array.from({ length: rel.n }, (_v, i) => i), { hidden: true });
  const scoped = relationOf(rel.cols.map((c) => ({ ...c, qualifiers: alias ? [alias, name] : [name] })).concat([rowid]), rel.n);
  const sets = m.set.map((x) => {
    const colName = x.column[x.column.length - 1].name;
    const ci = rel.cols.findIndex((c) => c.name.toLowerCase() === colName.toLowerCase());
    if (ci < 0) throw new SqlError("no column named " + colName + " in " + name, "unknown-column", x.value.range || range);
    return { ci, value: x.value };
  });
  const items = [{ expr: { kind: "column", name: "__paris_rowid" }, alias: "__paris_rowid" }, ...sets.map((x, i) => ({ expr: x.value, alias: "__paris_set" + i }))];
  const query = { kind: "query", ctes: [], body: { kind: "select", items, from: [{ kind: "hostRel", rel: scoped }], where: m.where || null, groupBy: [], having: null, distinct: false }, orderBy: [], limit: null };
  const answer = await exec.evalQuery(query, session.catalog, profile, env);
  const ids = answer.cols[0].rows;
  const cols = rel.cols.map((c) => ({ name: c.name, type: c.type, rows: ids.map((r) => c.rows[r]) }));
  sets.forEach((x, k) => {
    const from = answer.cols[k + 1].type || T_STRING, to = rel.cols[x.ci].type;
    const cast = from.t === to.t && (to.t !== "decimal" || (from.p === to.p && from.s === to.s)) ? null : from.t === "null" ? () => null : castFn(from, to, profile, x.value.range || range);
    cols[x.ci].rows = answer.cols[k + 1].rows.map((v) => (v === null || v === undefined ? null : cast ? cast(v) : v));
  });
  return { positions: ids, rows: relationOf(cols, ids.length) };
}

/** INSERT, DELETE and UPDATE on a shared table. Returns rows affected. */
async function scRunLakeWrite(st, session, profile, env, exec) {
  const m = st.model;
  const range = st.range;
  const refuseUnbound = (model) => {
    const unbound = scUnbound(model, session);
    if (unbound.length) throw new SqlRefusal("table " + unbound[0].name, unbound[0].range || range, unbound[0].why || "table " + unbound[0].name + " is not open; open a file named " + unbound[0].name + " or bind it");
  };
  if (m.kind === "insert") {
    const query = m.source.kind === "values" ? { kind: "query", ctes: [], body: m.source, orderBy: [], limit: null } : m.source;
    refuseUnbound(query);
    const incoming = await exec.evalQuery(query, session.catalog, profile, env);
    const r = await env.lake.insert({ name: m.table, relation: incoming, columns: m.columns && m.columns.length ? Array.from(m.columns, String) : null, range });
    st.lake = r;
    return r.rows;
  }
  if (m.kind === "delete") {
    if (m.where) refuseUnbound(m.where);
    const parts = m.table.name;
    const name = parts[parts.length - 1].name;
    const alias = m.table.alias || null;
    const r = await env.lake.delete({
      name: parts, range, all: !m.where,
      match: async (rel) => (m.where ? scMatchRows(rel, name, alias, m.where, session, profile, env, exec) : Array.from({ length: rel.n }, (_v, i) => i)),
    });
    st.lake = r;
    return r.rows;
  }
  if (m.kind === "update") {
    if (m.from) throw new SqlRefusal("UPDATE ... FROM", range, "UPDATE with a FROM clause is not run yet");
    refuseUnbound([m.where, m.set]);
    const parts = m.table.name;
    const name = parts[parts.length - 1].name;
    const alias = m.table.alias || null;
    const r = await env.lake.update({ name: parts, range, match: (rel) => scUpdateRows(rel, name, alias, m, session, profile, env, exec, range) });
    st.lake = r;
    return r.rows;
  }
  throw new SqlRefusal(String(m.kind).toUpperCase() + " on a shared table", range, String(m.kind).toUpperCase() + " of a shared table is not run yet; INSERT, UPDATE and DELETE are");
}

/**
 * CREATE TABLE … AS on a shared table. Returns { rows, note }. Its storage is said the PostgreSQL way (P10, decision 7):
 * `USING iceberg` (or nothing) and `WITH (partitioning = 'bucket(16, id), day(ts)')`; the lake reads them.
 */
async function scRunLakeDdl(st, session, profile, env, exec) {
  const ddl = st.ddl;
  const range = st.range;
  if (ddl.op === "truncate") throw new SqlRefusal("TRUNCATE of a shared table", range, "TRUNCATE is not run on a shared table; DELETE FROM it removes every row in one commit");
  if (ddl.op !== "ctas") throw new SqlRefusal(ddl.op.toUpperCase().replace(/-/g, " ") + " of a shared table", range, "a shared table is made by CREATE TABLE … AS; " + (ddl.op === "drop" ? "dropping one is maintenance, not run here" : "this statement is not run on one"));
  if (ddl.orReplace || ddl.replace) throw new SqlRefusal("CREATE OR REPLACE of a shared table", range, "replacing a shared table is not run here; DELETE FROM it, then INSERT INTO it");
  if (ddl.withData === false) throw new SqlRefusal("CREATE TABLE … WITH NO DATA", range, "a shared table is made with its rows");
  /* a clause that is not PostgreSQL (Spark's PARTITIONED BY) was refused as the script was read; one that is (TABLESPACE)
     says nothing a shared table keeps */
  const other = (ddl.clauses || [])[0];
  if (other) throw new SqlRefusal(other.trim().split(/[\s(]+/).slice(0, 2).join(" ").toUpperCase(), range, other.trim() + " does not apply to a shared table; its storage is USING iceberg and WITH (partitioning = 'bucket(16, id), day(ts)')");
  const unbound = scUnbound(ddl.query, session);
  if (unbound.length) throw new SqlRefusal("table " + unbound[0].name, unbound[0].range || range, unbound[0].why || "table " + unbound[0].name + " is not open; open a file named " + unbound[0].name + " or bind it");
  const rel = await exec.evalQuery(ddl.query, session.catalog, profile, env);
  const columns = scColumnsOf(rel);
  const names = ddl.columnNames && ddl.columnNames.length ? ddl.columnNames : columns.map((c) => c.name);
  if (names.length !== columns.length) throw new SqlError("the table lists " + names.length + " column name(s) but its query returns " + columns.length, "ctas", range);
  const relation = relationOf(rel.cols.map((c, i) => ({ ...c, name: names[i], type: columns[i].type, qualifiers: undefined })), rel.n);
  /* the clauses a session table ignores are this table's: what is said about them is the lake's to say */
  st.notes = st.notes.filter((n) => !/^(USING|WITH)\b/i.test(n));
  const r = await env.lake.createTableAs({ name: ddl.name, relation, ifNotExists: !!ddl.ifNotExists, using: ddl.using || null, storage: ddl.storage || [], range });
  st.lake = r;
  return { rows: r.rows, note: r.note };
}

/** Runs one DDL statement against the session. Returns { rows, note }. */
async function scRunDdl(st, session, profile, env, exec) {
  const ddl = st.ddl;
  const range = st.range;
  if (env.lake && ddl.name && env.lake.owns(ddl.name)) return scRunLakeDdl(st, session, profile, env, exec);
  const nameOf = (parts) => parts[parts.length - 1].name;
  const key = (parts) => session.key(nameOf(parts), parts[parts.length - 1].quoted);
  if (ddl.op === "drop") {
    const k = key(ddl.name);
    const entry = session.temps.get(k) || session.views.get(k);
    if (!entry) {
      const src = session.fileAt(k, ddl.name[ddl.name.length - 1].quoted);
      if (src) throw scWriteRefusal(src, "drop");
      if (ddl.ifExists) return { rows: 0, note: nameOf(ddl.name) + " did not exist" };
      throw new SqlError(nameOf(ddl.name) + " does not exist in this session", "unknown-table", ddl.name[ddl.name.length - 1].range || range);
    }
    if (entry.kind === "temp") session.temps.delete(k); else session.views.delete(k);
    return { rows: entry.relation ? entry.relation.n : 0, note: "dropped " + entry.kind + " " + entry.name };
  }
  if (ddl.op === "truncate") {
    const entry = session.catalog.resolve(ddl.name);
    if (!entry) throw new SqlError(nameOf(ddl.name) + " does not exist in this session", "unknown-table", range);
    if (entry.kind !== "temp") throw scWriteRefusal(entry, "truncate");
    const n = entry.relation.n;
    entry.relation = scEmptyRelation(entry.columns);
    return { rows: n, note: "emptied " + entry.name };
  }
  if (ddl.op === "create-view") {
    const k = key(ddl.name);
    if ((session.views.has(k) || session.temps.has(k)) && !ddl.orReplace) throw new SqlError(nameOf(ddl.name) + " already exists in this session; use CREATE OR REPLACE", "exists", range);
    if (session.fileAt(k, false)) session.report.notes.push("the view " + nameOf(ddl.name) + " shadows the open file " + nameOf(ddl.name));
    if (!ddl.query) throw new SqlRefusal("CREATE VIEW", range, "the view's query could not be modelled");
    const unbound = scUnbound(ddl.query, session);
    if (unbound.length) throw new SqlRefusal("table " + unbound[0].name, unbound[0].range || range, unbound[0].why || "table " + unbound[0].name + " is not open; open a file named " + unbound[0].name + " or bind it");
    let columns = [];
    try { const b = exec.bindStatement(ddl.query, session.catalog, profile, env); if (b.unsupported && b.unsupported.length) throw new SqlRefusal(b.unsupported[0].construct, b.unsupported[0].range, b.unsupported[0].why); columns = (b.outputs || []).map((o2) => ({ name: o2.name, type: o2.type, nullable: true })); } catch (e) { if (e instanceof SqlRefusal || e instanceof SqlError) throw e; columns = []; }
    if (ddl.columnNames && ddl.columnNames.length) {
      if (columns.length && columns.length !== ddl.columnNames.length) throw new SqlError("the view lists " + ddl.columnNames.length + " column name(s) but its query returns " + columns.length, "view", range);
      columns = ddl.columnNames.map((n, i) => ({ name: n, type: columns[i] ? columns[i].type : T_STRING, nullable: true }));
    }
    session.temps.delete(k);
    /* `range` is the statement that defined it: a view read by a query is a part of that query, and this is its text */
    session.views.set(k, { kind: "view", name: nameOf(ddl.name), columns, query: ddl.query, columnNames: ddl.columnNames || null, range });
    return { rows: 0, note: "view " + nameOf(ddl.name) + " defined" };
  }
  if (ddl.op === "ctas" || ddl.op === "create-table") {
    const k = key(ddl.name);
    const exists = session.temps.get(k) || session.views.get(k);
    if (exists) {
      if (ddl.orReplace) { session.temps.delete(k); session.views.delete(k); }
      else if (ddl.ifNotExists) return { rows: 0, note: nameOf(ddl.name) + " already existed" };
      else throw new SqlError("relation \"" + nameOf(ddl.name) + "\" already exists", "exists", range);
    }
    if (session.fileAt(k, false)) session.report.notes.push("the temp table " + nameOf(ddl.name) + " shadows the open file " + nameOf(ddl.name));
    let rel, columns;
    if (ddl.columns) {
      columns = ddl.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, primaryKey: c.primaryKey, unique: c.unique, n: c.n, char: c.char }));
      rel = scEmptyRelation(columns);
    } else if (ddl.like) {
      const other = session.catalog.resolve(ddl.like);
      if (!other) throw new SqlError(nameOf(ddl.like) + " does not exist in this session", "unknown-table", range);
      columns = other.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable !== false, n: c.n, char: c.char }));
      rel = scEmptyRelation(columns);
    } else if (ddl.query) {
      const unbound = scUnbound(ddl.query, session);
      if (unbound.length) throw new SqlRefusal("table " + unbound[0].name, unbound[0].range || range, unbound[0].why || "table " + unbound[0].name + " is not open; open a file named " + unbound[0].name + " or bind it");
      if (ddl.withData === false) {
        const b = exec.bindStatement(ddl.query, session.catalog, profile, env);
        if (b.unsupported && b.unsupported.length) throw new SqlRefusal(b.unsupported[0].construct, b.unsupported[0].range, b.unsupported[0].why);
        columns = (b.outputs || []).map((o2) => ({ name: o2.name, type: o2.type, nullable: true }));
        rel = scEmptyRelation(columns);
      } else {
        rel = await exec.evalQuery(ddl.query, session.catalog, profile, env);
        columns = scColumnsOf(rel);
        rel = relationOf(rel.cols.map((c, i) => ({ ...c, name: columns[i].name, type: columns[i].type, spec: c.spec || typeToSpec(columns[i].type), qualifiers: undefined })), rel.n);
      }
      if (ddl.columnNames && ddl.columnNames.length) {
        if (ddl.columnNames.length !== columns.length) throw new SqlError("the table lists " + ddl.columnNames.length + " column name(s) but its query returns " + columns.length, "ctas", range);
        columns = columns.map((c, i) => ({ ...c, name: ddl.columnNames[i] }));
        rel.cols.forEach((c, i) => { c.name = ddl.columnNames[i]; });
      }
    } else throw new SqlError("the table needs a column list, LIKE or AS <query>", "syntax", range);
    session.temps.set(k, scTempEntry(nameOf(ddl.name), rel, ddl, columns));
    return { rows: rel.n, note: "table " + nameOf(ddl.name) + " created" + (rel.n ? " with " + rel.n + " row(s)" : "") };
  }
  throw new SqlRefusal(ddl.op, range, "the statement " + ddl.op + " is not run here");
}

/*
 * A write or DDL whose target is a connected database's table runs in PostgreSQL itself, sent whole as the person wrote
 * it, on the database's write session (sources/postgres-database.js). Each commits on its own unless the script's BEGIN
 * opened a transaction there; BEGIN, COMMIT, ROLLBACK, SAVEPOINT and RELEASE run on that session, and a transaction is
 * never left open after a run. The run keeps what it wrote (`env.wrote`) for the network line and the Databases section.
 */

/** The statement words that run on a database's write session as transaction control. */
const SC_TX_HEADS = new Set(["begin", "start", "commit", "end", "rollback", "abort", "savepoint", "release"]);
/** `ROLLBACK TO [SAVEPOINT] x` ends no transaction: it goes back to a savepoint in it. */
const SC_ROLLBACK_TO = /^ROLLBACK\s+(?:WORK\s+|TRANSACTION\s+)?TO\b/i;
/** A statement's text past its leading comments and blanks, without a trailing semicolon: what is sent. */
function scSendText(st) {
  const m = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/.exec(st.text);
  return st.text.slice(m ? m[0].length : 0).replace(/[\s;]+$/, "");
}
/** Name parts written as an identifier chain (`"Sales".orders`), for the target of a statement the front-end does not model. */
function scChainParts(text) {
  const parts = [];
  const re = /\s*(?:"((?:[^"]|"")*)"|([A-Za-z_][\w$]*))\s*(\.)?/y;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    parts.push(m[1] !== undefined ? { name: m[1].replace(/""/g, '"'), quoted: true } : { name: m[2], quoted: false });
    if (!m[3]) break;
  }
  return parts;
}

/** The name a write, a DDL or an ALTER TABLE targets, as name parts, or null. */
function scWriteTargetParts(st) {
  const m = st.model || st.writeModel;
  if (st.kind === "write" && m) {
    if (m.kind === "insert") return scParts(m.table);
    if (m.kind === "merge") return m.target && m.target.name ? scParts(m.target.name) : null;
    return m.table ? scParts(m.table.name || m.table) : null;
  }
  if (st.kind === "ddl") {
    if (st.ddl && st.ddl.op === "create-view") return null;
    return st.ddl ? st.ddl.name : st.ddlTarget || null;
  }
  if (st.kind === "other" && st.head === "alter") {
    const t = scSendText(st);
    const head = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?/i.exec(t);
    return head ? scChainParts(t.slice(head[0].length)) : null;
  }
  return null;
}

/**
 * The connected database's table a statement writes (P12, decision 2), or null when its target is the page's own: a temp
 * table or view, an open file, a shared table, an unqualified CREATE TABLE, a name under pg_temp. A name with a schema
 * is the database's when the database has that table, or that schema (a table the statement makes); a name without one
 * is the database's when it finds a table of the database along its search_path and nothing of the session's.
 */
function scDatabaseTarget(st, session, env) {
  if (!session.databases.length) return null;
  const parts = scWriteTargetParts(st);
  if (!parts || !parts.length) return null;
  if (env.lake && env.lake.owns(parts)) return null;
  const creates = st.kind === "ddl" && (st.ddl ? st.ddl.op === "ctas" || st.ddl.op === "create-table" : st.model && st.model.kind === "createTable");
  if (parts.length > 1 && String(parts[parts.length - 2].name).toUpperCase() === "PG_TEMP") return null;
  if (parts.length === 1) {
    if (creates) return null;
    const entry = session.catalog.resolve(parts, { quiet: true });
    if (!entry || !entry.database) return null;
  }
  for (const db of session.databases) {
    const t = typeof db.writeTarget === "function" ? db.writeTarget(parts) : null;
    if (t) return { db, ...t, label: t.schema + "." + t.name };
  }
  return null;
}

/** What a database write reads: its source query, its WHERE and SET, the tables of UPDATE … FROM and DELETE … USING. */
function scWriteReads(st) {
  const m = st.model || st.writeModel;
  if (st.kind === "ddl") return st.ddl && st.ddl.query ? [st.ddl.query] : [];
  if (!m) return [];
  if (m.kind === "insert") return [m.source];
  if (m.kind === "merge") return [m.source, m.on, m.when, m.clauses];
  return [m.where, m.set, m.from, m.using];
}

/** Whether the write's WHERE is there: an UPDATE or DELETE without one changes every row (P12, decision 7). */
const scHasWhere = (st) => {
  const m = st.model || st.writeModel;
  return !!(m && m.where);
};

/** The action a refusal names (`INSERT into demo.orders`), from the statement's head. */
function scActionOf(st, label) {
  const verb = st.kind === "other" ? "ALTER" : st.head === "ctas" || st.head === "create-table" ? "CREATE" : String(st.head).toUpperCase();
  const into = verb === "INSERT" || verb === "MERGE" ? " into " : verb === "DELETE" ? " from " : verb === "CREATE" ? " a table " : " ";
  return verb + into + label;
}

/** The transaction a run has open, joined by `db`: a BEGIN not sent yet (several databases connected) goes to it now. */
async function scTxJoin(env, db, range) {
  const tx = env.tx;
  if (!tx) return;
  if (tx.db && tx.db !== db) throw new SqlRefusal("a transaction over two databases", range, "the transaction BEGIN opened is on " + (tx.db.databaseName || tx.db.label) + "; a transaction spans one database: COMMIT it before writing to " + (db.databaseName || db.label));
  if (tx.db) return;
  tx.db = db;
  for (const text of tx.pending.splice(0)) await db.transaction(text);
}

/** A PostgreSQL error of a database statement as the statement's error, in its own words, the transaction ended with it. */
function scDatabaseError(e, st, env, db, label) {
  if (!e || e.name !== "PgError") return e;
  if (env.tx && env.tx.db === db && !db.inTransaction()) env.tx = null;
  if (e.rolledBack) st.rolledBack = true;
  const user = db.options && db.options.user ? db.options.user : undefined;
  return new SqlError(dbProblemOf(e, { user, action: label ? scActionOf(st, label) : undefined }).text, "postgres-" + e.code, st.range);
}

/** A write's returned rows (RETURNING), or a query's rows read inside a transaction, as a relation. */
function scWriteRelation(r) {
  const rel = relationOf(r.names.map((name, i) => newCol(name, specToType(r.specs[i]), r.columns[i] || [])), r.n);
  return rel;
}

/**
 * Runs a write or DDL on a connected database's table (P12, decisions 2 and 3). The target in the schema `iceberg` is refused
 * before anything is sent. A write that reads the page's own data (a file, a session table, a shared table) is
 * refused until the bulk load runs it. An UPDATE or DELETE without WHERE, a DROP and a TRUNCATE ask first
 * (`env.confirm`), and one the person declines does not run.
 */
async function scRunDatabaseWrite(st, session, profile, env, exec) {
  const t = st.dbTarget, db = t.db, range = st.range;
  const refusal = dbMetastoreRefusal(t.schema, t.name);
  if (refusal) throw new SqlRefusal("write to " + t.label, range, refusal);
  const pageSide = [];
  for (const r of scTableRefs(scWriteReads(st))) {
    const e = session.catalog.resolve(r.parts, { quiet: true });
    if (e ? e.database === db : r.parts.length === 1 || db.writeTarget(r.parts)) continue;
    pageSide.push(r);
  }
  if (pageSide.length) return scRunDatabaseLoad(st, session, profile, env, exec, pageSide[0]);
  await scTxJoin(env, db, range);
  const ask = dbAskOf({ kind: st.kind, head: st.kind === "other" ? "alter" : st.head, where: scHasWhere(st) }, { table: t.label, rows: t.rows });
  if (ask && typeof env.confirm === "function") {
    const yes = await env.confirm({ ...ask, table: t.label, database: db.databaseName || db.label, rows: t.rows, statement: st.index + 1 });
    if (!yes) {
      st.declined = true;
      throw new SqlRefusal(String(st.head).toUpperCase() + " of " + t.label, range, "not run: you said no to it (" + ask.kind + ")");
    }
  }
  /* ALTER, DROP and TRUNCATE take an exclusive lock, which the snapshot's share locks on what it read would hold up */
  const locks = st.kind === "other" || (st.kind === "ddl" && !(st.head === "ctas" || st.head === "create-table"));
  if (locks && typeof db.releaseSnapshot === "function") db.releaseSnapshot();
  const budget = typeof env.budget === "function" ? env.budget() : env.budget;
  let w;
  try {
    w = await db.write(scSendText(st), { signal: env.signal, keepRows: env.pushRows || 10000, keepBytes: (budget || 512 * 1024 * 1024) / 2 });
  } catch (e) {
    throw scDatabaseError(e, st, env, db, t.label);
  }
  if (env.tx && env.tx.db === db) env.tx.statements++;
  const returned = w.result ? w.result.n + w.result.dropped : undefined;
  st.database = { name: db.databaseName || db.label, table: t.label, command: w.command, rows: w.rows, committed: w.committed, inTransaction: w.inTransaction };
  env.wrote.push({ db, statement: st.index, committed: w.committed, table: { schema: t.schema, name: t.name } });
  st.rows = w.rows === null ? 0 : w.rows;
  st.note = dbWriteLine({ command: w.command, rows: w.rows, table: t.label, committed: w.committed, inTransaction: w.inTransaction, returned, dropped: w.result ? w.result.dropped : 0 });
  if (w.result) {
    st.result = scWriteRelation(w.result);
    st.rows = returned;
  }
}

let scLoadSeq = 0;

/** Whether an expression (not its subqueries) calls an aggregate or a window function. */
function scFolds(node) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(scFolds);
  if (node.kind === "query" || node.kind === "subquery" || node.kind === "exists") return false;
  if (node.kind === "call" && (node.over || Object.hasOwn(EX_AGGS, String(node.name).toUpperCase()))) return true;
  for (const k of Object.keys(node)) if (k !== "range" && k !== "origin" && scFolds(node[k])) return true;
  return false;
}

/**
 * The row groups to read a query in, one at a time, when each one's answer is that part of the whole answer: a SELECT
 * of one Parquet file (or folder) with no aggregate, window, DISTINCT, GROUP BY, ORDER BY or LIMIT. Null for any other
 * query, which is read whole, within the memory budget.
 */
function scLoadSlices(query, session) {
  if (!query || query.kind !== "query" || (query.ctes && query.ctes.length) || (query.orderBy && query.orderBy.length) || query.limit || query.offset) return null;
  const b = query.body;
  if (!b || b.kind !== "select" || b.distinct || (b.groupBy && b.groupBy.length) || b.having || (b.windows && b.windows.length)) return null;
  if (!b.from || b.from.length !== 1 || b.from[0].kind !== "table" || scFolds(b.items) || scFolds(b.where)) return null;
  const entry = session.catalog.resolve(scParts(b.from[0].name), { quiet: true });
  const ds = entry && entry.kind === "source" && !entry.relation && !entry.database && !entry.lake ? entry.dataset : null;
  if (!ds || !ds.parts || ds.kind === "delimited" || ds.parts.some((p) => p.kind || !p.meta || !p.meta.rowGroups)) return null;
  const groups = [];
  ds.parts.forEach((p, pi) => {
    for (let gi = 0; gi < p.meta.rowGroups.length; gi++) groups.push({ pi, gi });
  });
  return groups.length > 1 ? { entry, groups } : null;
}

/**
 * The rows of a query, in relations: a row group's answer at a time where the query allows (scLoadSlices), so what is
 * held is one row group's, else the whole answer at once, which the engine prices against the memory budget.
 */
async function* scLoadBatches(query, session, profile, env, exec) {
  const slices = scLoadSlices(query, session);
  if (!slices) {
    yield await exec.evalQuery(query, session.catalog, profile, env);
    return;
  }
  const ds = slices.entry.dataset;
  for (const g of slices.groups) {
    if (env.signal && env.signal.aborted) throw new SqlError("cancelled", "cancelled", null);
    const part = ds.parts[g.pi], rg = part.meta.rowGroups[g.gi];
    const one = { ...ds, parts: [{ ...part, meta: { ...part.meta, rowGroups: [rg], numRows: rg.numRows } }], numRows: rg.numRows, numGroups: 1 };
    const entry = { ...slices.entry, dataset: one, table: null, relation: null };
    const catalog = { ...session.catalog, resolve: (parts, o) => { const e = session.catalog.resolve(parts, o); return e === slices.entry ? entry : e; } };
    yield await exec.evalQuery(query, catalog, profile, env);
  }
}

/** A column name as PostgreSQL reads it in a column list: unquoted-looking names folded, others quoted. */
const scColumnIdent = (name) => (/^[a-z_][a-z0-9_$]*$/i.test(String(name)) ? String(name).toLowerCase() : dbIdent(name));

/**
 * INSERT INTO a database table … SELECT, and CREATE TABLE … AS, that read the page's own rows (a file, a session
 * table, a shared table): the page runs the query and streams its rows to PostgreSQL by `COPY … FROM STDIN (FORMAT
 * binary)`, a batch at a time, in one transaction, so the load commits whole or not at all (P12, decision 3).
 *
 * CREATE TABLE … AS declares the columns with the page's types mapped to PostgreSQL's (dbColumnTypeOf) and copies into
 * the new table. INSERT copies into a temporary table of the same columns, then runs `INSERT INTO target SELECT * FROM`
 * it, so PostgreSQL itself fits each value to its column (its assignment casts, defaults, constraints and triggers).
 */
async function scRunDatabaseLoad(st, session, profile, env, exec, read) {
  const t = st.dbTarget, db = t.db, range = st.range;
  const m = st.model || st.writeModel;
  const ctas = st.kind === "ddl";
  const what = read.name + " into " + t.label;
  if (ctas ? st.ddl.op !== "ctas" : !m || m.kind !== "insert") {
    throw new SqlRefusal("reading " + what, read.range || range, read.name + " is not a table of " + (db.databaseName || db.label) + ": the page's own rows go into a database table by INSERT INTO … SELECT or CREATE TABLE … AS; load them first, then " + String(st.head).toUpperCase() + " with them there");
  }
  if (!ctas && (m.returning || m.onConflict)) throw new SqlRefusal((m.returning ? "RETURNING" : "ON CONFLICT") + " with the page's rows", range, "an INSERT of the page's own rows runs without RETURNING and ON CONFLICT; load them into a table of the database first, then INSERT … SELECT from it there");
  const query = ctas ? st.ddl.query : m.source.kind === "values" ? { kind: "query", ctes: [], body: m.source, orderBy: [], limit: null } : m.source;
  const unbound = scUnbound(query, session);
  if (unbound.length) throw new SqlRefusal("table " + unbound[0].name, unbound[0].range || range, unbound[0].why || "table " + unbound[0].name + " is not open; open a file named " + unbound[0].name + " or bind it");
  if (ctas && t.exists) {
    if (st.ddl.ifNotExists) { st.note = t.label + " already existed"; st.rows = 0; return; }
    throw new SqlError("relation \"" + t.name + "\" already exists", "postgres-42P07", range);
  }
  await scTxJoin(env, db, range);
  const target = dbIdent(t.schema) + "." + dbIdent(t.name);
  const own = !(env.tx && env.tx.db === db);
  const batches = scLoadBatches(query, session, profile, env, exec)[Symbol.asyncIterator]();
  const first = await batches.next();
  const rel0 = first.done ? relationOf([], 0) : first.value;
  const columns = scColumnsOf(rel0);
  const names = ctas && st.ddl.columnNames && st.ddl.columnNames.length ? st.ddl.columnNames : columns.map((c) => c.name);
  if (names.length !== columns.length) throw new SqlError("the table lists " + names.length + " column name(s) but its query returns " + columns.length, "ctas", range);
  const types = columns.map((c, i) => {
    const pg = dbColumnTypeOf(c.type);
    if (!pg) throw new SqlRefusal("column " + names[i], range, "the column " + names[i] + " is of the page's type " + (c.type && c.type.t) + ", which has no PostgreSQL column type here; cast it (to text, say) in the query");
    return pg;
  });
  const copyTypes = types.map((x) => x.copy);
  /* every batch after the first must come in the first one's types, or COPY would send them as something else */
  const rows = async function* () {
    let rel = rel0;
    for (;;) {
      if (rel) {
        scColumnsOf(rel).forEach((c, i) => {
          const pg = dbColumnTypeOf(c.type);
          if (rel.n && c.type.t !== "null" && (!pg || pg.copy !== copyTypes[i])) throw new SqlError("the column " + names[i] + " came as " + (pg ? pg.sql : c.type.t) + " in a later part of " + read.name + ", after " + types[i].sql, "load", range);
        });
        yield { columns: rel.cols.map((c) => c.rows), n: rel.n };
      }
      const next = await batches.next();
      if (next.done) return;
      rel = next.value;
    }
  };
  const declare = names.map((n, i) => dbIdent(n) + " " + types[i].sql).join(", ");
  const staging = "paris_load_" + ++scLoadSeq;
  let copied = 0, w = null, committed = false;
  try {
    if (own) await db.transaction("BEGIN");
    if (ctas) await db.write("CREATE TABLE " + target + " (" + declare + ")");
    else await db.write("CREATE TEMPORARY TABLE " + staging + " (" + declare + ") ON COMMIT DROP");
    if (!ctas || st.ddl.withData !== false) {
      const into = ctas ? target : "pg_temp." + staging;
      const r = await db.copyIn("COPY " + into + " (" + names.map(dbIdent).join(", ") + ") FROM STDIN (FORMAT binary)", copyTypes, names.map(String), rows(), { signal: env.signal });
      copied = r.rows;
    }
    if (!ctas) {
      const listed = m.columns && m.columns.length ? " (" + Array.from(m.columns, (c) => scColumnIdent(typeof c === "string" ? c : c.name)).join(", ") + ")" : "";
      w = await db.write("INSERT INTO " + target + listed + " SELECT * FROM pg_temp." + staging);
      await db.write("DROP TABLE pg_temp." + staging);
    }
    if (own) committed = (await db.transaction("COMMIT")).committed;
  } catch (e) {
    if (own && db.inTransaction()) await db.transaction("ROLLBACK").catch(() => {});
    if (env.tx && env.tx.db === db && !db.inTransaction()) env.tx = null;
    if (e && e.name === "PgError") throw scDatabaseError(e, st, env, db, t.label);
    if (e instanceof SqlRefusal || (e instanceof SqlError && e.code !== "internal")) throw e;
    throw new SqlError("the load into " + t.label + " stopped: " + (e && e.message ? e.message : String(e)) + "; nothing of it is kept", "load", range);
  }
  if (env.tx && env.tx.db === db) env.tx.statements++;
  const n = w ? w.rows : copied;
  const inTransaction = !own;
  st.rows = n === null ? copied : n;
  st.database = { name: db.databaseName || db.label, table: t.label, command: ctas ? "SELECT " + copied : w.command, rows: st.rows, committed, inTransaction, loaded: copied };
  env.wrote.push({ db, statement: st.index, committed, table: { schema: t.schema, name: t.name } });
  st.note = dbWriteLine({ command: st.database.command, rows: st.rows, table: t.label, committed, inTransaction }) + "; " + copied.toLocaleString("en-US") + (copied === 1 ? " row" : " rows") + " from the page by COPY";
}

/**
 * BEGIN, COMMIT, ROLLBACK, SAVEPOINT, RELEASE (and START TRANSACTION, END, ABORT, ROLLBACK TO) on a database's write
 * session (P12, decision 4). With one database connected, BEGIN opens there at once; with several, it opens on the
 * database the next write goes to.
 */
async function scRunTransaction(st, session, env) {
  const text = scSendText(st), word = st.head, range = st.range;
  const opens = word === "begin" || word === "start";
  const ends = (word === "commit" || word === "end" || word === "rollback" || word === "abort") && !SC_ROLLBACK_TO.test(text);
  const name = (db) => db.databaseName || db.label;
  const send = async (db) => {
    try {
      return await db.transaction(text);
    } catch (e) {
      throw scDatabaseError(e, st, env, db, null);
    }
  };
  if (opens) {
    if (env.tx) {
      if (env.tx.db) await send(env.tx.db);
      st.note = "a transaction is open already (PostgreSQL warns, and goes on in it)";
      return;
    }
    if (session.databases.length === 1) {
      const db = session.databases[0];
      env.tx = { db: null, pending: [], statements: 0 };
      await send(db);
      env.tx.db = db;
      st.note = text.split(/\s+/)[0].toUpperCase() + " on " + name(db) + ": the statements up to COMMIT or ROLLBACK run in one transaction";
      return;
    }
    env.tx = { db: null, pending: [text], statements: 0 };
    st.note = "BEGIN: the transaction opens on the database the next write goes to";
    return;
  }
  if (!env.tx) {
    if (ends) {
      st.status = "skipped";
      st.note = "no transaction is open";
      return;
    }
    throw new SqlError(word.toUpperCase() + " can only be used in transaction blocks", "postgres-25P01", range);
  }
  if (!env.tx.db) {
    if (ends) {
      env.tx = null;
      st.note = "nothing was written since BEGIN";
    } else {
      env.tx.pending.push(text);
      st.note = word.toUpperCase() + " kept for the database the next write goes to";
    }
    return;
  }
  const db = env.tx.db, statements = env.tx.statements;
  const r = await send(db);
  if (ends || !db.inTransaction()) {
    env.tx = null;
    st.database = { name: name(db), command: r.command, committed: r.committed };
    if (r.committed) env.wrote.push({ db, statement: st.index, committed: true });
    st.note = r.command + " on " + name(db) + (r.committed ? ": " + statements + " statement" + (statements === 1 ? "" : "s") + " committed"
      : ": nothing written since BEGIN is kept");
    return;
  }
  st.note = r.command + " on " + name(db);
}

/**
 * A query inside an open transaction over that database's tables only runs on the write session, so it sees the
 * transaction's own writes (P12, decision 4). Null for any other query.
 */
async function scQueryInTransaction(st, session, env) {
  if (!env.tx || !env.tx.db || !env.lib) return null;
  const refs = scTableRefs(st.model);
  if (!refs.length) return null;
  const db = pushTargetOf(refs.map((r) => session.catalog.resolve(r.parts, { quiet: true })));
  if (db !== env.tx.db) return null;
  const budget = typeof env.budget === "function" ? env.budget() : env.budget;
  let w;
  try {
    w = await db.write(scSendText(st), { signal: env.signal, keepRows: env.pushRows || 10000, keepBytes: (budget || 512 * 1024 * 1024) / 2 });
  } catch (e) {
    throw scDatabaseError(e, st, env, db, null);
  }
  const result = w.result ? scWriteRelation(w.result) : relationOf([], 0);
  const note = "read inside the open transaction on " + (db.databaseName || db.label) + ", on its write session, so it sees the transaction's own writes" +
    (w.result && w.result.dropped ? "; " + w.result.dropped.toLocaleString("en-US") + " more rows not kept" : "");
  if (!session.report.notes.includes(note)) session.report.notes.push(note);
  return { result, report: { steps: [], intermediates: [], estimatedBytes: 0, peakBytes: relationBytes(result), outputs: result.cols.map((c) => ({ name: c.name, type: c.type })), notes: [note] } };
}

/**
 * Where a statement runs when databases are connected: "transaction" (BEGIN, COMMIT, …), "write" (a write or DDL on a
 * database's table, `st.dbTarget`), or null (the page's own work). A write committed since a database's snapshot is
 * read in a new one first (P12, decision 5), unless the statement is a write to a table the catalog has already.
 */
async function scRoute(st, session, env) {
  if (!session.databases.length) return null;
  if (st.kind === "other" && SC_TX_HEADS.has(st.head)) return "transaction";
  if (!(st.kind === "query" || st.kind === "write" || st.kind === "ddl" || (st.kind === "other" && st.head === "alter"))) return null;
  let target = st.kind === "query" ? null : scDatabaseTarget(st, session, env);
  if (!(target && target.exists)) {
    let renewed = false;
    for (const db of session.databases) {
      /* not inside the script's transaction: the catalog read would wait on the locks its own writes hold */
      if (db.stale && typeof db.freshen === "function" && !db.inTransaction()) {
        await db.freshen();
        renewed = true;
      }
    }
    if (renewed && st.kind !== "query") target = scDatabaseTarget(st, session, env);
  }
  if (!target) return null;
  st.dbTarget = target;
  st.unsupported = st.unsupported.filter((u) => !u.sessionOnly);
  return "write";
}

/**
 * Opens the shared tables a statement reads (`FROM lake.sales.orders`): each one's current snapshot, again for every
 * statement, so a script reads what its own earlier statements committed, and one statement reads one snapshot of
 * each table from start to end (P10, decision 3). The table a write goes to is not opened here: the write reads it itself.
 */
async function scOpenLakeTables(st, session, env) {
  if (!env.lake || typeof env.lake.open !== "function") return;
  const m = st.model, ddl = st.ddl;
  const reads = st.kind === "query" ? [m] : st.kind === "write" && m ? [m.source, m.where, m.set, m.from] : st.kind === "ddl" && ddl ? [ddl.query] : [];
  const seen = new Set();
  for (const r of scTableRefs(reads)) {
    if (r.parts.length !== 3 || !env.lake.owns(r.parts)) continue;
    const k = r.parts.map((p) => session.key(p.name, p.quoted)).join(".");
    if (seen.has(k)) continue;
    seen.add(k);
    const opened = await env.lake.open(r.parts);
    if (!opened) { session.lake.delete(k); throw new SqlError("relation \"" + r.name + "\" does not exist", "unknown-table", r.range || st.range); }
    const dataset = opened.dataset;
    const columns = scSourceColumns({ dataset });
    const name = r.parts[2].name;
    /* a snapshot with no data files has no row groups to scan: its rows are an empty relation of its columns */
    session.lake.set(k, { kind: "source", name, columns, dataset, table: null, relation: dataset.parts.length ? null : scEmptyRelation(columns), file: r.name, path: null, lake: { snapshotId: opened.snapshotId, location: opened.location, rows: opened.rows || null } });
    /* the run report says where the rows came from: the snapshot's files, and the inline part (P11) */
    if (opened.rows) {
      const n = (x) => x.toLocaleString("en-US");
      const note = r.name + ": " + n(opened.rows.files) + " row" + (opened.rows.files === 1 ? "" : "s") + " from files" + (opened.rows.deletedInline ? " (" + n(opened.rows.deletedInline) + " deleted inline)" : "") + " and " + n(opened.rows.inline) + " from the inline part, snapshot " + (opened.snapshotId || "none");
      if (!session.report.notes.includes(note)) session.report.notes.push(note);
    }
  }
}

/** The frozen registers of a run from `now` (ms, ISO text, Date or `{ timestamp }`); the real clock by default. */
export function scNow(now) {
  let ts;
  if (now === null || now === undefined) ts = Date.now();
  else if (typeof now === "number") ts = now;
  else if (typeof now === "string") ts = Date.parse(now);
  else if (now instanceof Date) ts = now.getTime();
  else if (typeof now === "object" && typeof now.timestamp === "number") return { timestamp: now.timestamp, date: now.date ?? dateOf(now.timestamp), time: now.time ?? timeOfDay(now.timestamp) };
  else ts = Date.now();
  return { timestamp: ts, date: dateOf(ts), time: timeOfDay(ts) };
}

const scRealExec = { runStatement, evalQuery, bindStatement };

/**
 * The start of the SQL in `text` between `from` and `to`, its comment lines left out and its lines joined into one, for
 * a line in the console: at most 80 characters, read no further than that (a script can be megabytes).
 * @param {string} text
 * @param {number} [from]
 * @param {number} [to]
 * @returns {string}
 */
export function scTraceHead(text, from = 0, to = text.length) {
  return traceHead(text, from, to);
}
/** What a statement did, in a line: `statement 3 of 7 done: 1,204 rows inserted (2.5 ms)`, or why it did not run. */
function scTraceSaid(st, n) {
  const at = "statement " + (st.index + 1) + " of " + n;
  const ms = st.ms !== undefined ? " (" + st.ms + " ms)" : "";
  if (st.status === "not-run" || st.status === "skipped") return at + " " + (st.status === "skipped" ? "skipped: " : "") + (st.note || "not run") + ms;
  const why = st.status === "done" ? (st.note ? String(st.note).replace(/^\d+/, (d) => Number(d).toLocaleString("en-US")) : (st.rows || 0).toLocaleString("en-US") + (st.rows === 1 ? " row" : " rows"))
    : st.status === "refused" && st.unsupported[0] ? st.unsupported[0].construct + ": " + st.unsupported[0].why
    : st.error ? st.error.message + (st.error.code ? " (" + st.error.code + ")" : "") : st.note || "";
  return at + " " + st.status + (why ? ": " + why : "") + ms;
}

/**
 * Runs a script (P5, decision 8): statements in order, stop at the first refused or failed one.
 * options: { dialect, lib, tables?, session?, now?, timeZone?, seed?, budget?, signal?, onProgress?, from?, to?, only?, exec?, lake?,
 *   continueOnError? (a conformance corpus runs every statement on its own; a script stops at the first one that did not run) }
 */
export async function runScript(text, options) {
  const o = options || {};
  const dialect = SC_DIALECT, profile = PROFILE_POSTGRES;
  const exec = o.exec || scRealExec;
  const session = o.session || newSession({ dialect, sources: Object.entries(o.tables || {}).map(([name, relation]) => ({ name, relation })) });
  const now = scNow(o.now);
  const timeZone = o.timeZone || profile.timeZone || "UTC";
  /* tx: the transaction a script's BEGIN opened on a database; wrote: what the run wrote to databases; confirm: the
     page's ask before an unbounded or destructive write (P12, decisions 4, 7 and 10) */
  const env = { now, timeZone, seed: o.seed || 1, budget: o.budget || (() => 512 * 1024 * 1024), signal: o.signal, onProgress: o.onProgress, tick: o.tick, lib: o.lib, text, pushRows: o.pushRows, lake: o.lake || null,
    tx: null, wrote: [], confirm: o.confirm || null };
  const script = readScript(text, { dialect, lib: o.lib });
  const from = o.only !== undefined ? o.only : o.from || 0;
  const to = o.only !== undefined ? o.only : o.to !== undefined ? o.to : script.statements.length - 1;
  const steps = [];
  let stopped = null;
  let lastQuery = null;
  const halt = (st) => { if (!o.continueOnError) stopped = st; };
  /* the run in the console: a statement that runs is a collapsed group, its plan and steps inside and its outcome
     last; one that does not is its outcome alone; the notes this run added at the end. The caller's Run is the group around */
  const te = traceFor("engine"), notesBefore = session.report.notes.length;
  const said = (st) => te.on && te.info(scTraceSaid(st, script.statements.length));
  for (const st of script.statements) {
    st.status = "not-run";
    if (st.index < from || st.index > to) { st.note = "not run: outside the selection"; continue; }
    if (te.on && st.kind !== "empty") for (const d of st.diagnostics) te.warn("statement " + (st.index + 1) + " of " + script.statements.length + ": " + (d.severity || "warning") + ", " + d.message + (d.code ? " (" + d.code + ")" : ""));
    if (stopped) { st.note = "not run: statement " + (stopped.index + 1) + " was " + stopped.status; said(st); continue; }
    if (st.kind === "empty") { st.status = "skipped"; st.note = "nothing to run"; continue; }
    let route = null;
    if (!st.diagnostics.some((d) => d.severity === "error")) {
      try {
        route = await scRoute(st, session, env);
      } catch (e) {
        st.status = "failed"; st.error = { message: e && e.message ? (e.name === "PgError" ? dbProblemOf(e).text : e.message) : String(e), code: e && e.code ? "postgres-" + e.code : "database", range: st.range };
        halt(st); said(st); continue;
      }
    }
    if (st.kind === "other" && !route) { st.status = "skipped"; st.note = st.notes[0] || "skipped"; said(st); continue; }
    if (st.diagnostics.some((d) => d.severity === "error")) { st.status = "failed"; const d = st.diagnostics.find((x) => x.severity === "error"); st.error = { message: d.message, code: d.code || "syntax", range: d.range }; halt(st); said(st); continue; }
    if (st.unsupported.length) { st.status = "refused"; halt(st); said(st); continue; }
    if (o.signal && o.signal.aborted) { st.status = "failed"; st.error = { message: "cancelled", code: "cancelled", range: st.range }; halt(st); said(st); continue; }
    const t0 = (typeof performance !== "undefined" ? performance : Date).now();
    const grouped = te.on;
    if (grouped) te.group("statement " + (st.index + 1) + " of " + script.statements.length + ": " + ((Array.isArray(st.range) && scTraceHead(String(text), st.range[0], st.range[1])) || st.head || st.kind));
    try {
      if (o.onProgress) o.onProgress("statement " + (st.index + 1) + " of " + script.statements.length + ": " + st.head, st.index / script.statements.length);
      await scOpenLakeTables(st, session, env);
      if (route === "transaction") {
        await scRunTransaction(st, session, env);
        if (st.status === "not-run") st.status = "done";
      } else if (route === "write") {
        await scRunDatabaseWrite(st, session, profile, env, exec);
        st.status = "done";
        if (st.result) lastQuery = st;
      } else if (st.kind === "ddl") {
        const r = await scRunDdl(st, session, profile, env, exec);
        st.rows = r.rows; st.note = r.note; st.status = "done";
      } else if (st.kind === "write") {
        st.rows = await scRunWrite(st, session, profile, env, exec);
        st.status = "done";
        st.note = st.rows + (st.rows === 1 ? " row " : " rows ") + (st.head === "insert" ? "inserted" : st.head === "update" ? "updated" : "deleted");
      } else {
        const unbound = scUnbound(st.model, session);
        if (unbound.length) {
          st.unbound = unbound;
          throw new SqlRefusal("table " + unbound[0].name, unbound[0].range || st.range, unbound[0].why || "table " + unbound[0].name + " is not open; open a file named " + unbound[0].name.split(".").pop() + " or bind it");
        }
        /* the catalog as this statement reads it, kept: its parts are read again from it, not from what later statements left */
        st.catalog = session.snapshot ? session.snapshot() : session.catalog;
        const r = (await scQueryInTransaction(st, session, env)) || (await scPushWhole(st, session, env)) || (await exec.runStatement(st.model, session.catalog, profile, env));
        st.result = r.result; st.rows = r.result ? r.result.n : 0; st.status = "done";
        st.report = r.report || null;
        if (r.report && r.report.steps) for (const s of r.report.steps) steps.push({ statement: st.index, ...s });
        lastQuery = st;
      }
    } catch (e) {
      /* a query that failed partway: the parts it made before the failure, with the failing one marked */
      if (st.kind === "query" && e && e.report) st.report = e.report;
      if (e instanceof SqlRefusal) { st.status = "refused"; st.unsupported = [{ construct: e.construct, range: e.range || st.range, why: e.why }]; }
      else if (e instanceof SqlError) { st.status = "failed"; st.error = { message: e.message, code: e.code, range: e.range || st.range }; }
      else if (e && e.name === "AbortError") { st.status = "failed"; st.error = { message: "cancelled", code: "cancelled", range: st.range }; }
      else {
        st.status = "failed"; st.error = { message: e && e.message ? e.message : String(e), code: "internal", range: st.range };
        /* the line under the box has the message, the console the stack: always for what can only be a bug in the page
           (a TypeError, a RangeError, a ReferenceError), while the trace is on for the rest (the lake's and the
           catalog's errors answer the statement in their own words) */
        const bug = e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError;
        if (bug || te.on) te.error("statement " + (st.index + 1) + " of " + script.statements.length + " failed: " + traceText(e));
      }
      halt(st);
    } finally {
      st.ms = Math.round(((typeof performance !== "undefined" ? performance : Date).now() - t0) * 10) / 10;
      said(st);
      if (grouped) te.groupEnd();
    }
  }
  /* a transaction is never left open after a run (P12, decision 4): one the script did not end is rolled back */
  let rolledBack = null;
  if (env.tx && env.tx.db && env.tx.db.inTransaction()) {
    const db = env.tx.db, name = db.databaseName || db.label;
    await db.rollbackOpen().catch(() => {});
    rolledBack = { database: name, statements: env.tx.statements };
    session.report.notes.push("the script ended inside the transaction BEGIN opened on " + name + ": it was rolled back, so nothing written since BEGIN is kept");
  }
  if (te.on) for (const note of session.report.notes.slice(notesBefore)) te.info("note: " + note);
  if (lastQuery) lastQuery.final = true;
  /* a kept catalog holds the temp tables as they were: only the final query's, and the last query tried (it may have
     failed partway), are read again; the others let go of theirs */
  const tried = script.statements.filter((s) => s.catalog).pop();
  for (const s of script.statements) if (s.catalog && s !== lastQuery && s !== tried) delete s.catalog;
  /* ON COMMIT DELETE ROWS: a script run is the unit */
  for (const t of session.temps.values()) if (t.onCommit === "delete" && t.relation && t.relation.n) { t.relation = scEmptyRelation(t.columns); }
  return {
    dialect, profile: profile.label, statements: script.statements,
    /* what the run wrote to connected databases, each write's database, its table and whether it committed; a transaction it rolled back */
    wrote: env.wrote, rolledBack,
    report: { registers: { date: now.date, timestamp: now.timestamp, time: now.time }, timeZone, profile: profile.label, collation: profile.collation, steps, notes: ["text compares by code point, as PostgreSQL's \"" + profile.collation + "\" collation"].concat(session.report.notes) },
    session,
    /* what a statement of this run is run again with (a part's click): the same clock, time zone, seed and text */
    env: { dialect, now, timeZone, seed: env.seed, lib: o.lib, text, budget: env.budget, exec },
  };
}

/** The node of a statement's parts at `path`, or null. */
export function scPartNode(st, path) {
  const find = (nodes) => { for (const n of nodes || []) { if (n.path === path) return n; const hit = find(n.children); if (hit) return hit; } return null; };
  return find(st && st.report ? st.report.intermediates : null);
}

/**
 * Runs a query statement of a run again and hands back one of its parts: the statement stops the moment that
 * part is made (`capture`). It runs against the catalog as the statement read it (`st.catalog`, kept when it ran), with
 * the run's clock, time zone and seed, so the part's rows are the ones the statement consumed, whatever the script did
 * after it. A reference row stands for the part it names. Returns { result, report, node }; a part the run no longer
 * reaches is an error, never the whole result in its place.
 */
export async function scCapturePart(run, st, path, opts) {
  const o = opts || {};
  const e = run.env;
  const node = scPartNode(st, path);
  const at = node ? node.path : path;
  const r = await e.exec.runStatement(st.model, st.catalog || run.session.catalog, PROFILE_POSTGRES, { now: e.now, timeZone: e.timeZone, seed: e.seed, lib: e.lib, text: e.text, capture: at, budget: o.budget || e.budget, signal: o.signal, onProgress: o.onProgress, tick: o.tick });
  if (r.report.captured !== at) throw new SqlError("the part at " + at + " was not reached when the statement ran again", "capture", st.range);
  return { result: r.result, report: r.report, node };
}

/* a statement's plan outline over the text it ran in, kept with the statement (the parts of one run are many) */
const scOutlines = new WeakMap();
function scOutline(text, st, as = st) {
  const kept = scOutlines.get(st);
  if (kept && kept.text === text) return kept.plan;
  const plan = sqlPlanOf([as], text);
  scOutlines.set(st, { text, plan });
  return plan;
}

/**
 * A statement's parts as the workbench's Derive tree lists them: the plan outline's tree (domain/sql/lineage.js
 * sqlPlanTree, the repository page's Plan too) over the text it ran in, each part with the run's own part made from
 * the same model node (its rows, its path, which a click runs the statement again for). A part read twice is under its
 * first reader, `reads` the parts it reads besides those under it; a part the run never made (a CTE nothing reads), and
 * what is under it, is left out. A view the run read is under what read it, with what it is made of as the run made it
 * (its parts are its own statement's). Returns [{ made, node, depth, parent (an index in the list, or -1), reads }].
 * @param {string} text the text the statement ran in
 * @param {any} st the statement, with its report
 */
export function scPartTree(text, st) {
  const made = (st && st.report && st.report.intermediates) || [];
  const plan = scOutline(String(text || ""), st);
  const byId = new Map(plan.nodes.map((x) => [x.id, x]));
  const madeBy = new Map();
  const index = (nodes) => { for (const m of nodes) { const o = m.origin || {}; const k = o.def || o.from || o.holder; if (k) madeBy.set(k, m); index(m.children || []); } };
  index(made);
  const out = [], at = new Map(), ran = (m) => !!m && m.rows !== null && m.rows !== undefined;
  const views = (nodes, parent, depth) => {
    for (const m of nodes) {
      if (!ran(m)) continue;
      out.push({ made: m, node: null, depth, parent, reads: [] });
      views(m.children || [], out.length - 1, depth + 1);
    }
  };
  /* the outline's rows: under each part what it reads; a row whose part did not run hides what is under it */
  const stack = [{ depth: 0, index: -1 }];
  let skip = -1;
  for (const r of sqlPlanTree(plan)) {
    if (skip >= 0 && r.depth > skip) continue;
    skip = -1;
    const x = byId.get(r.id);
    if (r.depth === 0 || r.dup || x.kind === "table" || x.kind === "result") continue;
    const m = madeBy.get(x.origin);
    if (!ran(m)) { skip = r.depth; continue; }
    while (stack.length > 1 && stack[stack.length - 1].depth >= r.depth) stack.pop();
    const parent = stack[stack.length - 1].index;
    out.push({ made: m, node: x, depth: r.depth, parent, reads: [] });
    at.set(x.id, out.length - 1);
    stack.push({ depth: r.depth, index: out.length - 1 });
    views((m.children || []).filter((c) => c.kind === "view"), out.length - 1, r.depth + 1);
  }
  views(made.filter((c) => c.kind === "view"), -1, 1);
  for (const [i, p] of out.entries()) if (p.node) p.reads = p.node.reads.map((r) => at.get(r.id)).filter((j) => j !== undefined && out[j].parent !== i);
  return out;
}

/**
 * Where a part's own SQL is in the script: the plan outline's place for it (domain/sql/lineage.js sqlPlanOf, the
 * repository page's Plan too), found by the model node the part was made from: a CTE's body, the query in a derived
 * table's or a subquery's parentheses. A view's is its query after its CREATE … VIEW … AS (its range is its own
 * statement's). Returns { text, at, mark } (its query as written, `at` its absolute position in the script, `mark`
 * [start, end) of the part as it stands: a derived table's parentheses and alias, a subquery's parentheses, a CTE's
 * body), or null.
 */
export function scPartText(scriptText, st, node) {
  const text = String(scriptText || "");
  if (node.kind === "view") {
    if (!node.range) return null;
    let a = node.range[0];
    let raw = text.slice(a, node.range[1]);
    const lead = (raw.match(/^\s*CREATE\b[\s\S]*?\bVIEW\s+[^\s(]+\s*(?:\([^)]*\)\s*)?(?:COMMENT\s+'(?:[^']|'')*'\s*)?AS\b\s*/i) || [""])[0].length;
    raw = raw.slice(lead).replace(/[\s;]+$/, "");
    a += lead;
    return raw ? { text: raw, at: a, mark: [a, a + raw.length] } : null;
  }
  const o = node.origin || {};
  const from = o.def || o.from || o.holder || null;
  if (!from) return null;
  /* in the statement's own text, or in a view's it read (a part made inside a view is the view's statement's) */
  const outlines = [scOutline(text, st)];
  const views = [];
  const walk = (nodes) => { for (const n of nodes || []) { if (n.kind === "view" && n.origin && n.origin.view) views.push(n.origin.view); walk(n.children); } };
  walk(st.report ? st.report.intermediates : null);
  for (const v of views) if (v.query && Array.isArray(v.range)) outlines.push(scOutline(text, v, { model: v.query, range: v.range }));
  for (const plan of outlines) {
    const hit = plan.nodes.find((n) => n.origin === from);
    if (hit) return hit.body ? { text: text.slice(hit.body[0], hit.body[1]), at: hit.body[0], mark: hit.spans[0] || hit.body } : null;
  }
  return null;
}

/** The compatibility report: what would parse, what would be refused, what is unbound; nothing runs. */
export function scriptReport(text, options) {
  const o = options || {};
  const dialect = SC_DIALECT, profile = PROFILE_POSTGRES;
  const exec = o.exec || scRealExec;
  const session = o.session || newSession({ dialect, sources: Object.entries(o.tables || {}).map(([name, relation]) => ({ name, relation })) });
  const script = readScript(text, { dialect, lib: o.lib });
  const refused = new Map(), unbound = new Map(), writesToSources = [];
  const kinds = { query: 0, write: 0, ddl: 0, other: 0, unknown: 0, empty: 0 };
  let parsed = 0, errors = 0;
  const addRefusal = (u) => { const r = refused.get(u.construct) || { construct: u.construct, count: 0, ranges: [], why: u.why }; r.count++; r.ranges.push(u.range); refused.set(u.construct, r); };
  const addUnbound = (u) => { const r = unbound.get(u.name) || { name: u.name, ranges: [] }; r.ranges.push(u.range); unbound.set(u.name, r); };
  const env = { now: scNow(null), timeZone: profile.timeZone || "UTC", seed: 1, budget: () => 512 * 1024 * 1024 };
  for (const st of script.statements) {
    kinds[st.kind] = (kinds[st.kind] || 0) + 1;
    if (st.diagnostics.some((d) => d.severity === "error")) { errors++; continue; }
    if (st.kind !== "empty") parsed++;
    for (const u of st.unsupported) addRefusal(u);
    const models = [];
    if (st.model) models.push(st.model);
    if (st.ddl && st.ddl.query) models.push(st.ddl.query);
    for (const m of models) {
      for (const u of scUnbound(m.kind === "insert" ? m.source : m, session)) addUnbound(u);
      if (m.kind === "query" && !st.unsupported.length) {
        try { const b = exec.bindStatement(m, session.catalog, profile, env); for (const u of b.unsupported || []) addRefusal(u); } catch (_e) { /* a binding error (unknown column) is reported when it runs */ }
      }
    }
    const target = st.model && st.model.kind === "insert" ? st.model.table : st.model && (st.model.kind === "update" || st.model.kind === "delete") ? (st.model.table.name || st.model.table) : st.ddl && (st.ddl.op === "drop" || st.ddl.op === "truncate") ? st.ddl.name : null;
    if (target) { const e = session.catalog.resolve(target, { quiet: true }); if (e && e.kind === "source") writesToSources.push({ name: e.name, range: st.range, head: st.head }); }
  }
  return { statements: script.statements.length, parsed, errors, refused: [...refused.values()].sort((a, b) => b.count - a.count), unbound: [...unbound.values()], writesToSources, kinds };
}

/** The statement at a caret: the one whose range holds it, else the nearest one before it, else the first. */
export function statementAt(script, caret) {
  const list = script.statements || script;
  if (!list.length) return null;
  let best = null;
  for (const st of list) {
    if (caret >= st.range[0] && caret <= st.range[1]) return st;
    if (st.range[1] < caret && (!best || st.range[1] > best.range[1])) best = st;
  }
  return best || list[0];
}

/** The session's objects for a "session tables" list. */
export function sessionTables(session) {
  const out = [];
  for (const s of session.sources.values()) out.push({ name: s.name, kind: "source", rows: s.relation ? s.relation.n : s.dataset ? s.dataset.numRows : null, columns: s.columns.length, bytes: s.relation ? relationBytes(s.relation) : null });
  for (const t of session.temps.values()) if (!t.hidden) out.push({ name: t.name, kind: "temp", rows: t.relation ? t.relation.n : 0, columns: t.columns.length, bytes: t.relation ? relationBytes(t.relation) : 0 });
  for (const v of session.views.values()) out.push({ name: v.name, kind: "view", rows: null, columns: v.columns.length, bytes: 0 });
  return out;
}

/**
 * The script with its final statement wrapped in the builder's query: `outer` is that query printed over a table named q
 * (its FROM q is where the statement goes, indented, as FROM (...) AS q). What the builder cannot write into the statement
 * itself (a column list, renamed columns, its own grouping) reads this way, over the result's own column names.
 */
export function scWrapQuery(text, stmt, outer, alias) {
  const name = alias || "q";
  const [a, b0] = stmt.range;
  let b = b0;
  while (b > a && /[\s;]/.test(text[b - 1])) b--;
  const inner = text.slice(a, b).split("\n").map((l) => (l ? "  " + l : l)).join("\n");
  const body = String(outer).replace(/;\s*$/, "");
  const mm = new RegExp("\\bFROM\\s+" + name + "\\b", "i").exec(body);
  if (!mm) return null;
  return text.slice(0, a) + body.slice(0, mm.index) + "FROM (\n" + inner + "\n) AS " + name + body.slice(mm.index + mm[0].length) + text.slice(b);
}
