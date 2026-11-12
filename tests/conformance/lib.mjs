/**
 * The conformance harness's shared pieces: loading the vendored SQL
 * front-end in node, reading golden files in Spark's `.sql.out` format,
 * comparing a result with a golden under the rules of docs/sql-conformance.md,
 * attributing a statement to the constructs and functions it uses, and the
 * Wilson interval the scoreboard reports.
 *
 * Nothing here knows the engine: run.mjs hands it `runScript`'s output.
 */

import { valueText } from "../../src/page/application/engine/expressions/core.js";
import { arrayShape } from "../../src/page/domain/values/index.js";
import { evaluateFrontend, frontendText } from "../../tools/build/library-facts.mjs";

// front-end in node

let metchurial = null;
/**
 * The front-end exactly as the SQL edition carries it, evaluated once in a context of its own.
 */
export function loadMetchurial() {
  if (metchurial) return metchurial;
  metchurial = evaluateFrontend(frontendText());
  return metchurial;
}

// golden files

/* PostgreSQL's goldens (tools/oracles/record-oracle.mjs --postgres) write an error as psql's verbose form, `ERROR:  22012: division by zero` */
const ERROR_LINE = /^(org\.apache\.|java\.|scala\.|py4j\.|\[[A-Z][A-Z0-9_.]*\]|[A-Za-z.]*Exception\b|SQL[0-9]{4,5}[NWC]\b|Error:|ERROR: {2}[0-9A-Z]{5}: |Binder Error|Parser Error|Catalog Error|Conversion Error)/;

/**
 * Reads Spark's golden format:
 *   -- !query \n <sql> \n -- !query schema \n struct<...> \n -- !query output \n <rows or an error>
 * The header lines before the first `-- !query` are kept as `provenance`.
 * Each case: { sql, schema (the struct string, "" for none), columns [{name, type}], rows (string[][] with null),
 *              error (the first line of the error block, or null), raw (the output text) }.
 */
export function parseGolden(text) {
  const lines = text.split(/\r?\n/);
  const cases = [];
  const provenance = [];
  let i = 0;
  while (i < lines.length && lines[i] !== "-- !query") { if (lines[i].trim()) provenance.push(lines[i]); i++; }
  while (i < lines.length) {
    if (lines[i] !== "-- !query") { i++; continue; }
    i++;
    const sql = [];
    while (i < lines.length && lines[i] !== "-- !query schema") sql.push(lines[i++]);
    i++;
    const schema = [];
    while (i < lines.length && lines[i] !== "-- !query output") schema.push(lines[i++]);
    i++;
    const out = [];
    while (i < lines.length && lines[i] !== "-- !query") out.push(lines[i++]);
    /* the output block ends with two blank lines before the next case; keep interior blank lines (an empty string cell) */
    while (out.length && out[out.length - 1] === "") out.pop();
    const raw = out.join("\n");
    const schemaText = schema.join("").trim();
    const columns = parseStructSchema(schemaText);
    const error = out.length && ERROR_LINE.test(out[0]) ? out[0] : null;
    /* the format cannot tell "no rows" from "one row whose only cell is the empty string" (both print nothing):
       with one column and a blank output the case is marked ambiguous and either answer is accepted */
    const ambiguousEmpty = !error && !out.length && columns.length === 1;
    cases.push({
      sql: sql.join("\n").trim(), schema: schemaText, columns,
      rows: error ? [] : out.map((l) => l.split("\t").map((c) => (c === "NULL" ? null : c))),
      error, raw, ambiguousEmpty,
    });
  }
  return { provenance, cases };
}

/** `struct<a:int,b:decimal(10,2),f(x, y):string>` -> [{ name, type }]; `struct<>` or "" -> []. */
export function parseStructSchema(s) {
  const m = /^struct<(.*)>$/s.exec(s.trim());
  if (!m || !m[1].trim()) return [];
  /* names are the expressions as written, so a quote may be unbalanced (`select '\''` names a column `'`):
     quote-aware first, and when a field then has no type, again with quotes read as plain characters */
  const parse = (quotes) => splitTop(m[1], ",", quotes).map((f) => {
    const at = lastTopColon(f, quotes);
    return at < 0 ? null : { name: f.slice(0, at).trim(), type: f.slice(at + 1).trim() };
  });
  const first = parse(true);
  if (first.every(Boolean)) return first;
  const second = parse(false);
  return second.every(Boolean) ? second : first.map((f, i) => f || second[i] || { name: "", type: "" });
}
const isQuote = (c) => c === "'" || c === '"' || c === "`";
/* an angle bracket nests only as a type's (struct<, array<, map<): in a column named by its expression, `a >= 0` and
   `a < b` are comparisons, and must not end a field */
const opensAngle = (s, i) => /(?:struct|array|map)$/i.test(s.slice(Math.max(0, i - 6), i));
function splitTop(s, sep, quotes) {
  const out = [];
  let depth = 0, angle = 0, start = 0, quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (quotes && isQuote(c)) { quote = c; continue; }
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "<" && opensAngle(s, i)) angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === sep && depth === 0 && angle === 0) { out.push(s.slice(start, i)); start = i + 1; }
  }
  out.push(s.slice(start));
  return out;
}
function lastTopColon(s, quotes) {
  let depth = 0, angle = 0, quote = null, at = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (quotes && isQuote(c)) { quote = c; continue; }
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "<" && opensAngle(s, i)) angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === ":" && depth === 0 && angle === 0) at = i;
  }
  return at;
}

/* window functions whose answer depends on the order of rows the window's ORDER BY calls peers (or of a partition with
   no ORDER BY): PostgreSQL's sort leaves that order to its algorithm, so a different answer is indeterminate */
const ORDER_SENSITIVE_WINDOWS = new Set(["row_number", "ntile", "lag", "lead", "first_value", "last_value", "nth_value"]);
/**
 * True when a window function of the statement answers by the order of peer rows (ROW_NUMBER, NTILE, LAG, LEAD,
 * FIRST_VALUE, LAST_VALUE, NTH_VALUE, or any aggregate over a ROWS frame), or the statement keeps rows with a LIMIT and
 * no ORDER BY: which rows or which values come out depends on an order the SQL does not fix. The runner calls a
 * different answer to such a statement indeterminate, and the scoreboard lists it as that, never as a match.
 */
export function orderDependentRows(model) {
  let found = false;
  const walk = (node, top) => {
    if (found || !node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const x of node) walk(x, false); return; }
    if (node.kind === "query" && top && node.limit && node.limit.count && !(node.orderBy && node.orderBy.length)) { found = true; return; }
    if (node.kind === "call" && node.over && (ORDER_SENSITIVE_WINDOWS.has(String(node.name).toLowerCase()) || (node.over.frameSpec && node.over.frameSpec.unit === "rows"))) { found = true; return; }
    for (const k in node) if (k !== "range" && node[k] && typeof node[k] === "object") walk(node[k], false);
  };
  walk(model, true);
  return found;
}

/**
 * True when some subquery or derived table of the statement has LIMIT / OFFSET / FETCH without an ORDER BY of its own:
 * which rows it keeps depends on an order the SQL does not fix (Spark's file splits, Db2's access path), so a different
 * answer is indeterminate, not wrong (docs/sql-conformance.md).
 */
export function orderDependentLimit(model) {
  let found = false;
  const walk = (node, top) => {
    if (found || !node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const x of node) walk(x, false); return; }
    if (node.kind === "query" && !top && node.limit && !(node.orderBy && node.orderBy.length)) { found = true; return; }
    for (const k in node) if (k !== "range" && node[k] && typeof node[k] === "object") walk(node[k], false);
  };
  walk(model, true);
  return found;
}

// type classes

/** The coarse class a golden type string belongs to (docs/sql-conformance.md, "Types"). */
export function classOfTypeName(t) {
  const s = String(t || "").toLowerCase().trim();
  if (!s) return "unknown";
  /* an array first: `text[]` is not text */
  const arr0 = s.match(/^array<(.+)>$/) || s.match(/^(.+)\[\]$/);
  if (arr0) return "array:" + classOfTypeName(arr0[1]);
  if (/^(tinyint|smallint|int|integer|bigint|byte|short|long)$/.test(s)) return "integer";
  if (/^(decimal|numeric|dec)\b/.test(s)) return "decimal";
  if (/^(double|float|real|double precision)$/.test(s)) return "float";
  if (/^(string|varchar|char|varchar\(|char\(|text|clob|graphic|vargraphic)/.test(s)) return "string";
  if (s === "boolean" || s === "bool") return "bool";
  if (s === "date") return "date";
  /* PostgreSQL spells it `time without time zone`, `time(3) with time zone` */
  if (/^time(\(|$| with)/.test(s)) return "time";
  if (/^timestamp/.test(s)) return "timestamp";
  if (/^(binary|varbinary|blob|bytea)/.test(s)) return "binary";
  if (/^interval/.test(s)) return "interval";
  if (s === "void" || s === "null") return "null";
  const arr = s.match(/^array<(.+)>$/) || s.match(/^(.+)\[\]$/);
  if (arr) return "array:" + classOfTypeName(arr[1]);
  return "other";
}

/** The class of an engine column: its SQL `type` first, then the reader `spec`. */
export function classOfColumn(col) {
  const t = col.type && col.type.t;
  if (t) {
    if (/^(tinyint|smallint|int|bigint)$/.test(t)) return "integer";
    if (t === "decimal") return "decimal";
    if (t === "float" || t === "double") return "float";
    if (t === "string" || t === "char" || t === "varchar") return "string";
    if (t === "boolean") return "bool";
    if (t === "date" || t === "time" || t === "timestamp" || t === "interval" || t === "binary") return t;
    if (t === "null") return "null";
    if (t === "array") return "array:" + (col.type.elem ? classOfColumn({ type: col.type.elem }) : "other");
    return "other";
  }
  const spec = col.spec || {};
  if (spec.kind === "number") {
    if (spec.decimal) return "decimal";
    return /^(u?int|count)/.test(spec.label || "") ? "integer" : "float";
  }
  if (spec.kind === "string") return spec.label === "interval" ? "interval" : "string";
  if (spec.kind === "bool") return "bool";
  if (spec.kind === "temporal") return spec.sub || "timestamp";
  if (spec.kind === "binary") return "binary";
  return "other";
}

// rendering and comparing values

const pad = (n, w) => String(n).padStart(w, "0");
/** Epoch milliseconds (fractional micros kept) -> `yyyy-MM-dd HH:mm:ss[.ffffff]`, UTC, trailing zeros trimmed. */
export function renderTimestamp(ms) {
  const micros = Math.round(ms * 1000);
  const whole = Math.floor(micros / 1e6), frac = micros - whole * 1e6;
  const d = new Date(whole * 1000);
  let s = pad(d.getUTCFullYear(), 4) + "-" + pad(d.getUTCMonth() + 1, 2) + "-" + pad(d.getUTCDate(), 2) + " " +
    pad(d.getUTCHours(), 2) + ":" + pad(d.getUTCMinutes(), 2) + ":" + pad(d.getUTCSeconds(), 2);
  if (frac) s += "." + pad(frac, 6).replace(/0+$/, "");
  return s;
}
export function renderDate(ms) {
  const d = new Date(ms);
  return pad(d.getUTCFullYear(), 4) + "-" + pad(d.getUTCMonth() + 1, 2) + "-" + pad(d.getUTCDate(), 2);
}
export function renderTime(ms) {
  const micros = Math.round(ms * 1000);
  const whole = Math.floor(micros / 1e6), frac = micros - whole * 1e6;
  let s = pad(Math.floor(whole / 3600), 2) + ":" + pad(Math.floor(whole / 60) % 60, 2) + ":" + pad(whole % 60, 2);
  if (frac) s += "." + pad(frac, 6).replace(/0+$/, "");
  return s;
}
/** `yyyy-MM-dd HH:mm:ss[.f][+00]` (PostgreSQL's timestamptz in the session's UTC) -> micros since the epoch, or NaN. */
export function parseTimestampText(s) {
  const m = /^(-?\d{1,6})-(\d{2})-(\d{2})[ T-](\d{2})[:.](\d{2})[:.](\d{2})(?:\.(\d{1,9}))?(?:\+00)?$/.exec(String(s).trim());
  if (!m) return NaN;
  /* Date.UTC reads years 0 to 99 as 1900 to 1999: the year is set on its own */
  const d = new Date(Date.UTC(2000, +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  d.setUTCFullYear(+m[1]);
  const ms = d.getTime();
  const frac = m[7] ? Math.round(+("0." + m[7]) * 1e6) : 0;
  return Math.round(ms) * 1000 + frac;
}
/** A decimal string in canonical form: no leading zeros, no trailing fraction zeros, no `-0`, no `+`. */
export function canonDecimal(s) {
  let t = String(s).trim().replace(/^\+/, "");
  /* Db2 writes a DECFLOAT with an exponent where its coefficient does not reach the units (1.00E+4, 0E-8): as a plain number */
  const ex = /^(-?)(\d+)(?:\.(\d*))?[eE]([-+]?\d+)$/.exec(t);
  if (ex) {
    const digits = ex[2] + (ex[3] || ""), point = ex[2].length + Number(ex[4]);
    const whole = point <= 0 ? "0" : point >= digits.length ? digits + "0".repeat(point - digits.length) : digits.slice(0, point);
    const frac = point <= 0 ? "0".repeat(-point) + digits : point >= digits.length ? "" : digits.slice(point);
    t = ex[1] + whole + (frac ? "." + frac : "");
  }
  const neg = t.startsWith("-");
  if (neg) t = t.slice(1);
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return String(s).trim();
  let [i, f = ""] = t.split(".");
  i = i.replace(/^0+(?=\d)/, "") || "0";
  f = f.replace(/0+$/, "");
  const out = f ? i + "." + f : i;
  return neg && out !== "0" ? "-" + out : out;
}

/** Renders one engine value the way the goldens spell it, by class. */
export function renderValue(v, cls) {
  if (v === null || v === undefined) return null;
  const elemClass = typeof cls === "string" && cls.startsWith("array:") ? cls.slice(6) : "other";
  switch (cls) {
    case "bool": return v ? "true" : "false";
    case "integer": return typeof v === "bigint" ? v.toString() : String(Math.trunc(Number(v)));
    case "decimal": return canonDecimal(v);
    case "float": return String(Number(v));
    case "date": return typeof v === "number" ? renderDate(v) : String(v);
    case "time": return typeof v === "number" ? renderTime(v) : String(v);
    case "timestamp": return typeof v === "number" ? renderTimestamp(v) : String(v);
    /* bytea as PostgreSQL prints it: \x and hex digits */
    case "binary": return v instanceof Uint8Array ? "\\x" + [...v].map((b) => b.toString(16).padStart(2, "0")).join("") : String(v);
    default:
      /* the engine's structured values print as PostgreSQL prints them: an interval `1 day 02:00:00`, an array `{a,b,NULL}`
         with an element quoted where array_out quotes it */
      if (v && typeof v === "object" && !Array.isArray(v) && "months" in v && "ms" in v) return valueText(v, { t: "interval" });
      if (Array.isArray(v)) {
        const element = (x) => {
          if (x === null || x === undefined) return "NULL";
          /* an element as its type's output function writes it: a boolean t or f, a numeric with its scale */
          const t = elemClass === "bool" ? (x ? "t" : "f") : elemClass === "decimal" ? String(x) : String(renderValue(x, elemClass));
          return t === "" || /^null$/i.test(t) || /[{},"\\\s]/.test(t) ? '"' + t.replace(/["\\]/g, "\\$&") + '"' : t;
        };
        /* braces per dimension, and the bounds first where one is not 1 ([0:1]={a,b}) */
        const { dims, lbs } = arrayShape(v);
        if (!dims.length) return "{}";
        let at = 0;
        const level = (d) => "{" + Array.from({ length: dims[d] }, () => (d === dims.length - 1 ? element(v[at++]) : level(d + 1))).join(",") + "}";
        return (lbs.some((lb) => lb !== 1) ? dims.map((n, k) => "[" + lbs[k] + ":" + (lbs[k] + n - 1) + "]").join("") + "=" : "") + level(0);
      }
      return typeof v === "object" ? JSON.stringify(v) : String(v);
  }
}

export const FLOAT_TOLERANCE = 1e-12;

/** Compares one cell: the engine value against the golden text, by class. Returns null when equal, else a reason. */
export function compareCell(ours, golden, cls) {
  const oursNull = ours === null || ours === undefined, goldenNull = golden === null;
  if (oursNull || goldenNull) return oursNull && goldenNull ? null : oursNull ? "NULL where " + JSON.stringify(golden) + " expected" : JSON.stringify(renderValue(ours, cls)) + " where NULL expected";
  switch (cls) {
    case "float": {
      const a = typeof ours === "string" ? parseFloat(ours) : Number(ours), b = parseFloat(golden);
      if (Number.isNaN(a) && Number.isNaN(b)) return null;
      if (Number.isNaN(a) || Number.isNaN(b)) return a + " vs " + golden;
      if (a === b) return null;
      const scale = Math.max(Math.abs(a), Math.abs(b));
      return Math.abs(a - b) <= FLOAT_TOLERANCE * scale ? null : a + " vs " + golden + " (beyond 1e-12 relative)";
    }
    case "real": {
      const a = typeof ours === "string" ? parseFloat(ours) : Number(ours), b = parseFloat(golden);
      if (Number.isNaN(a) && Number.isNaN(b)) return null;
      if (Math.fround(a) === Math.fround(b)) return null;
      /* Db2's EXPORT prints a REAL with 6 significant digits (1.12346): equal when ours prints the same at that precision */
      const digits = String(golden).replace(/^[-+]?0*\.?0*/, "").replace(/[eE].*$/, "").replace(".", "").length;
      return digits > 0 && digits <= 7 && Number(a.toPrecision(digits)) === b ? null : a + " vs " + golden + " (not the same single-precision value)";
    }
    /* a numeric is compared as written, scale and all: PostgreSQL's numeric carries its scale (1.50, 0.33333333333333333333) */
    case "decimal": {
      const a = typeof ours === "string" ? ours : String(ours);
      return a === golden.trim() ? null : a + " vs " + golden;
    }
    case "integer": {
      const a = renderValue(ours, cls), b = canonDecimal(golden);
      return a === b ? null : a + " vs " + golden;
    }
    case "timestamp": {
      const a = typeof ours === "number" ? Math.round(ours * 1000) : parseTimestampText(ours), b = parseTimestampText(golden);
      if (Number.isNaN(a) || Number.isNaN(b)) return renderValue(ours, cls) === golden.trim() ? null : renderValue(ours, cls) + " vs " + golden;
      return a === b ? null : renderValue(ours, cls) + " vs " + golden;
    }
    case "date": case "time": {
      const a = renderValue(ours, cls);
      return a === golden.trim() ? null : a + " vs " + golden;
    }
    case "bool": {
      const a = renderValue(ours, cls);
      return a === golden.trim().toLowerCase() ? null : a + " vs " + golden;
    }
    default: {
      const a = renderValue(ours, cls);
      if (a === golden) return null;
      return JSON.stringify(a) + " vs " + JSON.stringify(golden);
    }
  }
}

const normName = (s) => String(s).toLowerCase().replace(/\s+/g, "");

/**
 * Compares a relation `{ cols, n }` with a golden case. `ordered` is an `orderMode` ("ordered", "sorted",
 * "multiset"; `true` reads as "ordered"); `aliases` (one
 * entry per output column, the explicit alias or null) says which column names are compared: an auto-generated
 * name (`sum(v)`, `(a + b)`, Db2's numbered columns) is never compared, only position, class and values.
 * Returns { ok, reasons: [...] } with the first few differences named.
 */
/** A cell's text for sorting both sides the same way: canonical per class, so a rendering difference cannot reorder. */
function sortText(v, cls, isGolden) {
  if (v === null || v === undefined) return "\u0000";
  if (cls === "float" || cls === "real") { const n = isGolden ? parseFloat(v) : Number(v); return Number.isNaN(n) ? "NaN" : String(n); }
  if (cls === "decimal" || cls === "integer") return canonDecimal(isGolden ? v : typeof v === "string" ? v : String(v));
  if (cls === "timestamp") { const m = isGolden ? parseTimestampText(v) : typeof v === "number" ? Math.round(v * 1000) : parseTimestampText(v); return Number.isNaN(m) ? String(v) : String(m); }
  return isGolden ? String(v) : String(renderValue(v, cls));
}
const rowOrder = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * How rows are ordered for comparison: "ordered" when the statement has a top-level ORDER BY whose key columns
 * (mapped to output columns by alias, name or ordinal) hold no equal tuples in the oracle's rows; "sorted" when
 * it has an ORDER BY that is not total or whose keys cannot be mapped (both sides are sorted by full row text);
 * "multiset" when there is no ORDER BY.
 */
export function orderMode(sql, model, golden) {
  if (!hasTopLevelOrderBy(sql)) return "multiset";
  const keys = model && model.kind === "query" && Array.isArray(model.orderBy) ? model.orderBy : null;
  if (!keys || !keys.length) return "sorted";
  const aliases = selectAliases(model);
  const names = golden.columns.map((c) => normName(c.name));
  const idx = [];
  for (const k of keys) {
    const e = k.expr || {};
    let i = -1;
    if (e.kind === "literal" && e.type === "number") i = +e.value - 1;
    else if (e.kind === "column") {
      const n = normName(e.name);
      if (aliases) i = aliases.findIndex((a) => a && normName(a) === n);
      if (i < 0) i = names.indexOf(n);
    }
    if (i < 0 || i >= golden.columns.length) return "sorted";
    idx.push(i);
  }
  const seen = new Set();
  for (const r of golden.rows) {
    const t = idx.map((i) => (r[i] === null ? "\u0000" : r[i])).join("\u0001");
    if (seen.has(t)) return "sorted";
    seen.add(t);
  }
  return "ordered";
}

export function compareResult(result, golden, ordered, aliases) {
  const reasons = [];
  const cols = result.cols || [];
  if (cols.length !== golden.columns.length) {
    return { ok: false, reasons: ["column count " + cols.length + " vs " + golden.columns.length + " (" + golden.columns.map((c) => c.name).join(", ") + ")"] };
  }
  const classes = golden.columns.map((c, i) => {
    const want = classOfTypeName(c.type), have = classOfColumn(cols[i]);
    const alias = aliases && aliases[i];
    if (alias && normName(cols[i].name) !== normName(c.name)) reasons.push("column " + (i + 1) + " named " + JSON.stringify(cols[i].name) + ", expected " + JSON.stringify(c.name));
    /* a column with no non-null value has no observable type: the classes are not compared (Spark types it void) */
    const typeless = want === "null" || have === "null" || allNull(cols[i]);
    if (want !== "unknown" && !typeless && want !== have && !(want === "integer" && have === "decimal" && isIntegral(cols[i]))) {
      reasons.push("column " + JSON.stringify(c.name) + " is " + have + ", expected " + want);
    }
    /* a single-precision golden (REAL, Spark's FLOAT) is compared at single precision: the engines print it with its own
       6-9 digits (123.45) while the value is the float32 nearest to that (123.44999694824219) */
    if (want === "float" && /^(float|real)$/i.test(String(c.type).trim())) return "real";
    return want === "unknown" ? have : want;
  });
  if (reasons.length) return { ok: false, reasons };
  const n = result.n ?? (cols[0] ? cols[0].rows.length : 0);
  if (golden.ambiguousEmpty) {
    if (n === 0) return { ok: true, reasons: [] };
    if (n === 1 && cols[0].rows[0] === "") return { ok: true, reasons: [] };
    return { ok: false, reasons: [n + " rows, expected none or one empty string"] };
  }
  if (n !== golden.rows.length) return { ok: false, reasons: [n + " rows, expected " + golden.rows.length] };
  let ours = [];
  /* a record (and an array of records) is compared as PostgreSQL prints it, (1,a): its fields by their own types */
  const holdsRecord = (t) => !!t && (t.t === "record" || (t.t === "array" && holdsRecord(t.elem)));
  const cell = cols.map((c) => (holdsRecord(c.type) ? (v) => valueText(v, c.type) : (v) => v));
  for (let r = 0; r < n; r++) ours.push(cols.map((c, k) => cell[k](c.rows[r])));
  let theirs = golden.rows;
  if (ordered === "sorted") {
    const key = (row, isGolden) => row.map((v, c) => sortText(v, classes[c], isGolden)).join("\u0001");
    ours = ours.map((row) => ({ row, key: key(row, false) })).sort(rowOrder).map((x) => x.row);
    theirs = theirs.map((row) => ({ row, key: key(row, true) })).sort(rowOrder).map((x) => x.row);
  }
  if (ordered === true || ordered === "ordered" || ordered === "sorted") {
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < cols.length; c++) {
        const why = compareCell(ours[r][c], theirs[r][c], classes[c]);
        if (why) { reasons.push("row " + (r + 1) + ", " + golden.columns[c].name + ": " + why); if (reasons.length >= 3) return { ok: false, reasons }; }
      }
    }
    return { ok: !reasons.length, reasons };
  }
  /* multiset: match every golden row to an unused engine row */
  const used = new Uint8Array(n);
  outer: for (let g = 0; g < n; g++) {
    for (let r = 0; r < n; r++) {
      if (used[r]) continue;
      let same = true;
      for (let c = 0; c < cols.length && same; c++) if (compareCell(ours[r][c], golden.rows[g][c], classes[c])) same = false;
      if (same) { used[r] = 1; continue outer; }
    }
    reasons.push("no row equals golden row " + (g + 1) + " [" + golden.rows[g].map((v) => (v === null ? "NULL" : v)).join("\t") + "]");
    if (reasons.length >= 3) break;
  }
  return { ok: !reasons.length, reasons };
}
function allNull(col) {
  return (col.rows || []).every((v) => v === null || v === undefined);
}
function isIntegral(col) {
  return (col.rows || []).every((v) => v === null || v === undefined || /^-?\d+(\.0*)?$/.test(String(v)));
}

// statement text

/**
 * Statements of a file with their `[start, end)` ranges: split at `;` outside quotes, comments and parentheses;
 * a statement made only of comments or blanks is dropped. `text` is the statement without comment-only lines.
 * A backslash inside a quoted string escapes the next character (Spark's form; a Db2 string ending in a
 * backslash is not written in this corpus). With `dialect` "postgres" the text is read as PostgreSQL's: a
 * backslash escapes only inside E'...', `$tag$ ... $tag$` quotes, block comments nest, and a backtick is a character.
 */
export function splitSqlRanges(text, dialect) {
  const out = [];
  let quote = null, depth = 0, start = 0;
  const push = (a, b) => {
    const raw = text.slice(a, b);
    const body = raw.split("\n").filter((l) => l.trim() && !/^\s*--/.test(l)).join("\n").trim();
    if (body) out.push({ range: [a, b], text: body });
  };
  if (dialect === "postgres") {
    for (const end of postgresStatementEnds(text)) { push(start, end); start = end + 1; }
    push(start, text.length);
    return out;
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === "\\" && quote !== "`") i++; else if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === "`") { quote = c; continue; }
    if (c === "-" && text[i + 1] === "-") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === ";" && depth === 0) { push(start, i); start = i + 1; }
  }
  push(start, text.length);
  return out;
}
/** The statements' texts only (the recorder's form). */
export const splitSql = (text, dialect) => splitSqlRanges(text, dialect).map((s) => s.text);

/** The offsets of the `;` that end PostgreSQL statements: outside quotes, dollar quotes, comments and parentheses. */
export function postgresStatementEnds(text) {
  const ends = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "-" && text[i + 1] === "-") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && text[i + 1] === "*") {
      let nest = 1;
      for (i += 2; i < text.length && nest; i++) {
        if (text[i] === "/" && text[i + 1] === "*") { nest++; i++; } else if (text[i] === "*" && text[i + 1] === "/") { nest--; i++; }
      }
      i--;
      continue;
    }
    if (c === "'") {
      /* E'...' (and e'...') reads backslash escapes; a plain string only doubles its quote */
      const escapes = /[eE]/.test(text[i - 1] || "") && !/[\w$]/.test(text[i - 2] || "");
      for (i++; i < text.length; i++) {
        if (escapes && text[i] === "\\") { i++; continue; }
        if (text[i] === "'") { if (text[i + 1] === "'") { i++; continue; } break; }
      }
      continue;
    }
    if (c === '"') { for (i++; i < text.length && !(text[i] === '"' && text[i + 1] !== '"'); i++) if (text[i] === '"') i++; continue; }
    if (c === "$" && !/[\w$]/.test(text[i - 1] || "")) {
      const tag = /^\$(?:[A-Za-z_][\w]*)?\$/.exec(text.slice(i, i + 64));
      if (tag) { const close = text.indexOf(tag[0], i + tag[0].length); i = close < 0 ? text.length : close + tag[0].length - 1; continue; }
    }
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) ends.push(i);
  }
  return ends;
}

/** Strips `--` line comments and collapses whitespace, so a golden's statement and a split statement compare equal. */
export function normalizeSql(sql) {
  let out = "", quote = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) { out += c; if (c === "\\" && quote !== "`" && i + 1 < sql.length) out += sql[++i]; else if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === "`") { quote = c; out += c; continue; }
    if (c === "-" && sql[i + 1] === "-") { while (i < sql.length && sql[i] !== "\n") i++; out += " "; continue; }
    out += c;
  }
  return out.replace(/\s+/g, " ").replace(/\s*;\s*$/, "").trim();
}

/** True when the statement has an ORDER BY at its top level (outside every parenthesis), so row order is part of the answer. */
export function hasTopLevelOrderBy(sql) {
  const s = normalizeSql(sql);
  let depth = 0, quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === "`") { quote = c; continue; }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && /order/i.test(s.slice(i, i + 5)) && /\bORDER\s+BY\b/i.test(s.slice(i, i + 12)) && (i === 0 || /\W/.test(s[i - 1]))) return true;
  }
  return false;
}

// constructs and functions of a statement

/**
 * Walks a front-end model and lists the constructs and functions the statement uses, so an outcome can be
 * attributed to each: "cte", "join:left", "setop:union", "distinct", "having", "window", "subquery",
 * "in-subquery", "exists", "case", "cast", "limit", "offset", "groupBy", "orderBy", "values", and
 * "fn:UPPER" for every call.
 */
export function statementFeatures(model) {
  const set = new Set();
  const seen = new Set();
  (function walk(node, key) {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { for (const x of node) walk(x, key); return; }
    const k = node.kind;
    if (k === "call") { set.add("fn:" + String(node.name).toUpperCase()); if (node.over) set.add("window"); if (node.distinct) set.add("aggregate-distinct"); }
    else if (k === "join") set.add("join:" + (node.joinType || "inner") + (node.using ? ":using" : ""));
    else if (k === "setop") set.add("setop:" + node.op + (node.all ? "-all" : ""));
    else if (k === "case") set.add("case");
    else if (k === "cast") set.add("cast");
    else if (k === "exists") set.add("exists");
    else if (k === "in") set.add(node.query ? "in-subquery" : "in-list");
    else if (k === "subquery") set.add(key === "from" ? "derived-table" : "subquery");
    else if (k === "between") set.add("between");
    else if (k === "like") set.add("like");
    else if (k === "isNull") set.add("is-null");
    else if (k === "register") set.add("register");
    else if (k === "duration") set.add("duration");
    else if (k === "values") set.add("values");
    else if (k === "insert") set.add("insert");
    else if (k === "update") set.add("update");
    else if (k === "delete") set.add("delete");
    else if (k === "unrepresentable") set.add("unrepresentable:" + (node.construct || "?"));
    if (k === "select") {
      if (node.distinct) set.add("distinct");
      if (node.having) set.add("having");
      if (node.groupBy && node.groupBy.length) set.add("groupBy");
    }
    if (k === "query") {
      if (node.ctes && node.ctes.length) set.add("cte");
      if (node.orderBy && node.orderBy.length) set.add("orderBy");
      if (node.limit) { if (node.limit.count) set.add("limit"); if (node.limit.offset) set.add("offset"); }
    }
    for (const [kk, v] of Object.entries(node)) if (kk !== "range" && kk !== "raw" && kk !== "origin" && v && typeof v === "object") walk(v, kk);
  })(model, "");
  return [...set].sort();
}

/**
 * The explicit alias of each select item of a statement model, or null; null (not an array) when the output
 * columns cannot be mapped to items (a `*`, a set operation whose sides differ, a non-query statement).
 */
export function selectAliases(model) {
  let body = model && model.kind === "query" ? model.body : null;
  while (body && body.kind === "setop") body = body.left;
  if (!body || body.kind !== "select" || !Array.isArray(body.items)) return null;
  if (body.items.some((it) => !it.expr || it.expr.kind === "star")) return null;
  return body.items.map((it) => (it.alias ? String(it.alias) : null));
}

// statistics

/** Wilson 95% score interval for k successes out of n, as [lo, hi] in [0, 1]. */
export function wilson(k, n, z = 1.959964) {
  if (!n) return [0, 1];
  const p = k / n, z2 = z * z;
  const centre = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}
export const pct = (x) => (x * 100).toFixed(x >= 0.999 || x === 0 ? 1 : 1) + "%";

// comparing answers across engines

/* One engine's answer against another's for the same question (a query and its conversion, tools/convert-check.mjs and
   tests/conformance/page-convert.mjs): as values, not types. Numbers as numbers (a DECIMAL at the coarser of the two
   scales, since Db2's AVG keeps 26 places where Spark's keeps 6; doubles to 1e-9), timestamps as instants, strings
   exactly, NULL as NULL; rows as multisets. */

const NUM = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const scaleOf = (t) => (/[eE]/.test(t) ? null : (t.split(".")[1] || "").length);
function roundTo(t, s) {
  /* a decimal's text rounded half up to s places, as text, exactly */
  const neg = t.startsWith("-"), body = t.replace(/^[-+]/, "");
  const [i, f = ""] = body.split(".");
  if (f.length <= s) return (neg ? "-" : "") + (i || "0") + (s ? "." + f.padEnd(s, "0") : "");
  const keep = (i || "0") + f.slice(0, s), up = +f[s] >= 5;
  const digits = up ? (BigInt(keep) + 1n).toString().padStart(keep.length, "0") : keep;
  const ip = digits.slice(0, digits.length - s) || "0", fp = s ? digits.slice(digits.length - s) : "";
  const out = ip.replace(/^0+(?=\d)/, "") + (s ? "." + fp : "");
  return /^[0.]+$/.test(out) ? out : (neg ? "-" : "") + out;
}
function sameCell(a, b) {
  if (a === null || b === null) return a === b;
  const x = a.trim(), y = b.trim();
  if (NUM.test(x) && NUM.test(y)) {
    const sx = scaleOf(x), sy = scaleOf(y);
    if (sx !== null && sy !== null) {
      const s = Math.min(sx, sy);
      if (roundTo(x, s) === roundTo(y, s)) return true;
    }
    const p = parseFloat(x), q = parseFloat(y);
    return p === q || Math.abs(p - q) <= 1e-9 * Math.max(1, Math.abs(p), Math.abs(q));
  }
  const tx = parseTimestampText(x), ty = parseTimestampText(y);
  if (!Number.isNaN(tx) && !Number.isNaN(ty)) return tx === ty;
  return x === y;
}
/* a row's sort key: numbers at 2 places, so the two sides sort alike whatever their scales */
const keyOf = (row) => row.map((v) => (v === null ? "\u0000" : NUM.test(v.trim()) ? (Math.round(parseFloat(v) * 100) / 100).toFixed(2) : v.trim())).join("\u0001");
export function compareAcross(src, dst) {
  if (src.error && dst.error) return { outcome: "both-raise" };
  if (src.error) return { outcome: "source-raised" };
  if (dst.error) return { outcome: "raised", why: dst.error.slice(0, 160) };
  if (src.columns.length !== dst.columns.length) return { outcome: "differ", why: "columns " + src.columns.length + " vs " + dst.columns.length };
  if (src.rows.length !== dst.rows.length) return { outcome: "differ", why: "rows " + src.rows.length + " vs " + dst.rows.length };
  const a = src.rows.map((r) => ({ r, k: keyOf(r) })).sort((p, q) => (p.k < q.k ? -1 : p.k > q.k ? 1 : 0));
  const b = dst.rows.map((r) => ({ r, k: keyOf(r) })).sort((p, q) => (p.k < q.k ? -1 : p.k > q.k ? 1 : 0));
  for (let i = 0; i < a.length; i++) {
    for (let c = 0; c < a[i].r.length; c++) {
      if (!sameCell(a[i].r[c], b[i].r[c])) return { outcome: "differ", why: "row " + (i + 1) + " col " + (c + 1) + ": " + a[i].r[c] + " vs " + b[i].r[c] };
    }
  }
  return { outcome: "same" };
}
