// Typed expressions (P5, decision 5): a front-end expression node is bound against a scope (the columns of one relation)
// and the profile into `{ type, fn, nullable, refs, isConst }`, where `fn(r)` reads row `r` of the scope's relation.
// Three-valued logic throughout, exact numerics, and PostgreSQL's operator and cast rules (P6): a string literal
// is `unknown` until an operator or a cast reads it as a type, numbers widen as PostgreSQL's operators resolve, text
// compares by code point. Functions live in application/engine/expressions/funcs.js (`EX_FUNCS` scalar, `EX_AGGS` aggregate, `EX_WINDOWS`); a
// name that is not there is refused with its range, never approximated.

import { isAsciiText, likeTokens, predAnd, predCompile, predLeaf, predNot, predOr, specNumberTransform, textExact } from "../../../domain/predicates/index.js";
import { foldName } from "../../../domain/sql/index.js";
import { ARRAY_MAXDIM, arrayShape, rowsReader, shapedArray, withShape } from "../../../domain/values/index.js";
import { decimalString } from "../../../infrastructure/parquet/types.js";
import {
  addInterval, and3, argTypeText, asBig, booleanInput, compareDecimal, compareText, compareValues, DAY_MS, dateOf, decimalDigits, decimalToNumber,
  floatInput, integerInput, interval, intResult, isFreeNumeric, isIntegerType, isNull, isNumericType, isTemporalType, keyTypeOf, likeOperator, modelTypeToType,
  not3, numericChecked, numericDivide, numericInput, numericSpecialInput, numericSpecialOf, or3, parseDateText, parseDecimal, parseTimestampText, parseTimeText, pow10, rescale, SqlError, SqlRefusal, sqlType,
  T_BIGINT, T_BOOL, T_DATE, T_DOUBLE, T_INT, T_INTERVAL, T_NULL, T_NUMERIC, T_STRING, T_TIME, T_TIMESTAMP, typeText, valueKey, valueText,
} from "./core.js";
import { EX_AGGS, EX_FUNCS, EX_WINDOWS } from "./funcs.js";
import { pgRegExp, RegexInvalid, RegexUnsupported, similarToRegExp } from "./regex.js";

/** A structural signature of a node, ranges dropped: two nodes with one signature are the same expression. */
export function nodeSig(node) {
  return JSON.stringify(node, (k, v) => (k === "range" || k === "raw" ? undefined : typeof v === "string" && k === "name" ? v.toUpperCase() : v));
}

/* the names PostgreSQL gives a cast's column when what is cast has none of its own (`1::int` is int4) */
const PG_CAST_NAMES = { int: "int4", smallint: "int2", bigint: "int8", double: "float8", float: "float4", boolean: "bool", string: "text", decimal: "numeric", binary: "bytea", date: "date", time: "time", timestamp: "timestamp", interval: "interval" };
/* functions PostgreSQL rewrites into another call, named by that call (TRIM(x) is btrim) */
const PG_CALL_NAMES = { TRIM: "btrim" };
/** The name PostgreSQL gives an unaliased select item (FigureColname): a column's, a call's, a cast's, else `?column?`. */
export function exprName(node) {
  const n = pgColname(node);
  return (n && n.name) || "?column?";
}
/* PostgreSQL's FigureColnameInternal: a name and its strength (2 for a column's or a call's, 1 for a type's), so a cast
   of a cast is named by the outer type */
function pgColname(node) {
  if (!node) return null;
  const strong = (name) => ({ name, strength: 2 }), weak = (name) => ({ name, strength: 1 });
  switch (node.kind) {
    case "column": return strong(node.name);
    case "star": return strong("*");
    case "call": return strong(PG_CALL_NAMES[String(node.name).toUpperCase()] || String(node.name).toLowerCase());
    case "register": return strong(String(node.name).toLowerCase().replace(/\s+/g, "_"));
    case "extract": return strong("extract");
    case "position": return strong("position");
    case "trim": return strong(String(node.side || "both").toLowerCase() === "leading" ? "ltrim" : String(node.side || "both").toLowerCase() === "trailing" ? "rtrim" : "btrim");
    case "cast": {
      const inner = pgColname(node.expr);
      if (inner && inner.strength > 1) return inner;
      const ty = modelTypeToType(node.type);
      if (ty && ty.t === "string" && (ty.n || ty.fixed)) return weak(ty.fixed ? "bpchar" : "varchar");
      if (ty && ty.t === "timestamp" && ty.utc) return weak("timestamptz");
      const t = ty ? PG_CAST_NAMES[ty.t] : null;
      return t ? weak(t) : inner;
    }
    case "literal": return node.type === "date" || node.type === "time" || node.type === "timestamp" ? weak(node.type) : null;
    case "duration": case "interval": return weak("interval");
    case "case": return strong("case");
    case "exists": return strong("exists");
    case "array": return strong("array");
    case "subscript": return pgColname(node.expr);
    case "subquery": {
      const body = node.query && node.query.body;
      const first = body && body.kind === "select" && body.items && body.items[0];
      const name = first ? first.alias || (first.expr && first.expr.kind === "column" ? first.expr.name : null) : null;
      return name ? strong(name) : null;
    }
    default: return null;
  }
}
/** A short text of an expression for messages and hidden working columns. */
export function exprPretty(node) {
  switch (node.kind) {
    case "column": return node.name;
    case "literal": return node.type === "string" ? node.value : node.type === "null" ? "NULL" : String(node.value);
    case "star": return "*";
    case "call": return node.name.toLowerCase() + "(" + (node.distinct ? "DISTINCT " : "") + (node.star ? "*" : node.args.map(exprPretty).join(", ")) + ")" + (node.over ? " OVER (...)" : "");
    case "binary": return "(" + exprPretty(node.left) + " " + node.op.toUpperCase() + " " + exprPretty(node.right) + ")";
    case "unary": return node.op === "not" ? "(NOT " + exprPretty(node.operand) + ")" : "(" + node.op + " " + exprPretty(node.operand) + ")";
    case "cast": return "CAST(" + exprPretty(node.expr) + " AS " + typeText(modelTypeToType(node.type) || T_STRING) + ")";
    case "case": return "CASE WHEN ... END";
    case "register": return node.name.replace(/\s+/g, "_");
    default: return node.kind;
  }
}

/**
 * A scope binds names to the columns of one relation. `rel` may be swapped
 * by the executor between batches; closures read `scope.rel.cols[ci].rows`.
 *   newScope(rel, profile, { aliases: [{ alias, cis }] , outer })
 */
export function newScope(rel, profile, opts) {
  const o = opts || {};
  const entries = rel.cols.map((c, ci) => ({
    ci, name: c.name, key: c.name, type: c.type || T_STRING, nullable: c.nullable !== false,
    qualifiers: (c.qualifiers || (c.from ? [c.from] : [])).map((q) => foldName(q, false, profile)),
    hidden: !!c.hidden, usingSide: !!c.usingSide, anyCase: !!c.anyCase,
  }));
  return { rel, profile, entries, outer: o.outer || null, label: o.label || "" };
}

/** A whole-row reference as the row of its table's columns, each named exactly with its table (`ROW(t."a", t."b")`). */
export function wholeRowOf(wholeRow, range) {
  return { kind: "row", items: wholeRow.cis.map((ci) => ({ kind: "column", name: wholeRow.scope.entries[ci].name, quoted: true, qualifier: [wholeRow.qualifier], range })), range };
}

/** Finds a column by name (and optional qualifier); throws a positioned problem. */
export function scopeColumn(scope, name, qualifier, quoted, range) {
  const p = scope.profile;
  const key = foldName(name, quoted, p);
  const qual = qualifier && qualifier.length ? foldName(qualifier[qualifier.length - 1], false, p) : null;
  const exact = scope.entries.filter((e) => (quoted ? e.name === name : e.key === key) && (!qual || e.qualifiers.includes(qual)));
  let hits = exact;
  /* an unquoted name folds and is compared exactly, as PostgreSQL has it; a file's own column (CustomerID in a
     parquet or CSV file, a name no SQL gave) is also found by an unquoted name without regard to case (`anyCase`), as
     a file's own name is */
  if (!hits.length && !quoted) hits = scope.entries.filter((e) => e.anyCase && e.name.toLowerCase() === name.toLowerCase() && (!qual || e.qualifiers.includes(qual)));
  /* a row of the items before a parenthesized join (application/engine/executor/exec.js rxLateralJoin) is of the same
     FROM as the items in it: a name both have is ambiguous, as PostgreSQL has it */
  const beside = scope.lateral && scope.outer && scope.outer.lateralFrom ? scope.outer : null;
  if (hits.length && beside && (qual ? beside.entries.some((e) => e.qualifiers.includes(qual)) : beside.entries.some((e) => !e.hidden && e.key === key))) {
    throw new SqlError(qual ? 'table reference "' + qual + '" is ambiguous' : 'column reference "' + name + '" is ambiguous', "ambiguous-column", range);
  }
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    const visible = hits.filter((e) => !e.hidden);
    if (visible.length === 1) return visible[0];
    throw new SqlError("column " + (qual ? qual + "." : "") + name + " is ambiguous: it is in " + hits.map((e) => (e.qualifiers[0] || "?")).join(" and "), "ambiguous-column", range);
  }
  if (scope.outer) {
    let found = null;
    /* a name an outer level has twice is ambiguous there, as it would be here */
    try { found = scopeColumn(scope.outer, name, qualifier, quoted, range); } catch (x) { if (x instanceof SqlError && x.code === "ambiguous-column") throw x; found = null; }
    /* a column of the row a LATERAL item reads (application/engine/executor/exec.js rxLateralJoin): a constant here */
    if (found && (found.lateralOf || scope.outer.lateral)) return found.lateralOf ? found : { ...found, lateralOf: scope.outer };
    /* a scope that reads its outer row itself (a correlated condition checked per row, application/engine/executor/exec.js rxCorrelated) */
    if (found && scope.correlate) return found.outerScope ? found : { ...found, outerScope: scope.outer };
    if (found) throw new SqlRefusal("correlated subquery", range, "the column " + name + " belongs to the outer query; this correlated subquery is not run (#160)");
  }
  /* a table's name used as a value is its whole row (a composite), which the engine has no values for */
  /* a table's name used as a value is its whole row: the binder reads it as the row of its columns (`wholeRow`) */
  if (!qual) for (let sc = scope; sc; sc = sc.outer) if (sc.entries.some((e) => e.qualifiers.includes(key))) {
    throw Object.assign(new SqlRefusal("whole-row reference", range, "the whole row of " + name + " from an outer query is not run"), { wholeRow: { scope: sc, qualifier: key, cis: sc.entries.filter((e) => !e.hidden && e.qualifiers.includes(key)).map((e) => e.ci) } });
  }
  /* a column of a table two or more queries further out than this one */
  if (qual && !scope.entries.some((e) => e.qualifiers.includes(qual)) && scope.outer) throw new SqlRefusal("correlated subquery", range, "a reference to " + qual + "." + name + " from a query nested more than one level inside it is not run yet");
  const known = scope.entries.filter((e) => !e.hidden).map((e) => e.name);
  const near = nearest(name, known);
  throw new SqlError("no column named " + (qual ? qual + "." + name : name) + (near ? "; did you mean " + near + "?" : known.length ? " (columns: " + known.slice(0, 8).join(", ") + (known.length > 8 ? ", ..." : "") + ")" : ""), "unknown-column", range);
}
function nearest(name, names) {
  const a = name.toLowerCase();
  let best = null, bestD = 3;
  for (const n of names) {
    const d = editDistance(a, n.toLowerCase());
    if (d < bestD) { bestD = d; best = n; }
  }
  return best;
}
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** A string literal before PostgreSQL resolves it: `unknown`, read as whatever type the other side of its operator has. */
export const T_UNKNOWN = Object.freeze({ t: "string", unknown: true });
const T_REAL = sqlType("float");
/* the order PostgreSQL widens numbers in: an integer and a numeric make a numeric, anything with a float a float */
const NUM_RANK = { smallint: 1, int: 2, bigint: 3, decimal: 4, float: 5, double: 6 };
const sameDecimal = (a, b) => a.p === b.p && a.s === b.s;
/**
 * The type a CASE, COALESCE, UNION or IN list gives values of two types (PostgreSQL's select_common_type): an unknown
 * literal takes the other's type, numbers widen (two different numerics are a plain numeric, a real with anything but a
 * real is a double precision), a date with a timestamp is a timestamp, and with a timestamptz a timestamptz. Null when
 * there is none (text with integer, boolean with anything else).
 */
export function commonType(a, b, _profile) {
  if (!a || a.t === "null") return b && b.unknown ? T_STRING : b;
  if (!b || b.t === "null") return a.unknown ? T_STRING : a;
  if (a.unknown && b.unknown) return T_STRING;
  if (a.unknown) return b;
  if (b.unknown) return a;
  if (a.t === "string" && b.t === "string") {
    if (a.fixed && b.fixed) return a.n === b.n ? a : { t: "string", fixed: true };
    return a.fixed || b.fixed ? T_STRING : a.n && a.n === b.n ? a : T_STRING;
  }
  if (a.t === b.t) {
    if (a.t === "decimal") return sameDecimal(a, b) ? a : T_NUMERIC;
    if (a.t === "timestamp") return a.utc || b.utc ? { t: "timestamp", utc: true } : a;
    if (a.t === "array") { const elem = commonType(a.elem || T_STRING, b.elem || T_STRING); return elem ? { t: "array", elem } : null; }
    return a;
  }
  if (isNumericType(a) && isNumericType(b)) {
    /* a real with an integer or a numeric stays real (they cast to it implicitly); with a double precision it widens */
    if (a.t === "double" || b.t === "double") return T_DOUBLE;
    if (a.t === "float" || b.t === "float") return T_REAL;
    const hi = NUM_RANK[a.t] > NUM_RANK[b.t] ? a : b;
    return hi.t === "decimal" ? T_NUMERIC : hi;
  }
  if ((a.t === "date" && b.t === "timestamp") || (a.t === "timestamp" && b.t === "date")) return a.t === "timestamp" ? a : b;
  return null;
}

export const err = (msg, code, range) => new SqlError(msg, code, range);
const typeName = (ty) => typeText(ty);

const INT_LIMITS = { smallint: [-32768n, 32767n], int: [-2147483648n, 2147483647n], bigint: [-9223372036854775808n, 9223372036854775807n] };
/** An integer result checked against its type: PostgreSQL raises `smallint out of range`, `integer out of range`, `bigint out of range`. */
function checkIntRange(v, ty, range) {
  const [lo, hi] = INT_LIMITS[ty.t] || INT_LIMITS.bigint;
  if (typeof v === "bigint" ? v < lo || v > hi : v < Number(lo) || v > Number(hi)) throw err(typeName(ty) + " out of range", "overflow", range);
  return typeof v === "bigint" ? intResult(v) : v;
}

/** Integer arithmetic: exact (BigInt past 2^53), `/` truncating toward zero (`intDivision`), and errors as PostgreSQL raises them. */
function intArith(op, ty, profile, range) {
  const check = (v) => checkIntRange(v, ty, range);
  const zero = () => err("division by zero", "divide-by-zero", range);
  switch (op) {
    case "+": return (a, b) => { if (typeof a === "number" && typeof b === "number") { const r = a + b; return Number.isSafeInteger(r) ? check(r) : check(BigInt(a) + BigInt(b)); } return check(asBig(a) + asBig(b)); };
    case "-": return (a, b) => { if (typeof a === "number" && typeof b === "number") { const r = a - b; return Number.isSafeInteger(r) ? check(r) : check(BigInt(a) - BigInt(b)); } return check(asBig(a) - asBig(b)); };
    case "*": return (a, b) => { if (typeof a === "number" && typeof b === "number") { const r = a * b; return Number.isSafeInteger(r) ? check(r) : check(BigInt(a) * BigInt(b)); } return check(asBig(a) * asBig(b)); };
    case "/":
      if (profile.intDivision !== "truncate") throw new SqlRefusal("operator /", range, "integer division is run as PostgreSQL's only");
      return (a, b) => {
        if (Number(b) === 0) throw zero();
        if (typeof a === "number" && typeof b === "number") return check(Math.trunc(a / b));
        return check(asBig(a) / asBig(b));
      };
    case "%": return (a, b) => {
      if (Number(b) === 0) throw zero();
      if (typeof a === "number" && typeof b === "number") { const r = a % b; return r === 0 ? 0 : r; }
      return intResult(asBig(a) % asBig(b));
    };
    default: throw new SqlRefusal("operator " + op, range, "the operator " + op + " is not run on integers");
  }
}

/**
 * Arithmetic on numeric values, as PostgreSQL's numeric does it: exact, each result at the scale its operands give it
 * (`+` `-` the larger, `*` the sum, `%` the larger, `/` select_div_scale, at least `numericMinSignificant` digits).
 * An integer operand is a numeric of scale 0.
 */
function numericArith(op, profile, range) {
  const finite = numericFinite(op, profile, range);
  return (x, y) => (numericSpecialOf(x) || numericSpecialOf(y) ? numericSpecialArith(op, x, y, range) : finite(x, y));
}
/**
 * Arithmetic with numeric's NaN or an infinity (numeric.c's special cases): what IEEE doubles give for `+ - *` over the
 * infinities, a number's sign, and NaN; a number over an infinity is 0; dividing an infinity by 0 is still an error, and
 * a number `%` an infinity is the number.
 */
export function numericSpecialArith(op, x, y, range) {
  const sx = numericSpecialOf(x), sy = numericSpecialOf(y);
  if (sx === "NaN" || sy === "NaN") return "NaN";
  /* a finite operand only by its sign (its size never matters against an infinity) */
  const val = (v, s) => (s ? Number(s) : Math.sign(Number(v)) || 0);
  const a = val(x, sx), b = val(y, sy);
  const back = (r) => (Number.isNaN(r) ? "NaN" : r === Infinity ? "Infinity" : r === -Infinity ? "-Infinity" : "0");
  switch (op) {
    case "+": return back(a + b);
    case "-": return back(a - b);
    case "*": return back(a * b);
    case "/":
      if (sx && !sy && b === 0) throw err("division by zero", "divide-by-zero", range);
      return back(a / b);
    case "%":
      if (sx && !sy && b === 0) throw err("division by zero", "divide-by-zero", range);
      return sx ? "NaN" : typeof x === "string" ? x : String(x);
    default: throw new SqlRefusal("operator " + op, range, "the operator " + op + " is not run on numeric");
  }
}
function numericFinite(op, profile, range) {
  const dec = (v) => (typeof v === "string" ? parseDecimal(v) : { unscaled: asBig(v), scale: 0 });
  const zero = () => err("division by zero", "divide-by-zero", range);
  switch (op) {
    case "+": case "-": return (x, y) => {
      const p = dec(x), q = dec(y), s = Math.max(p.scale, q.scale);
      const a = rescale(p.unscaled, p.scale, s), b = rescale(q.unscaled, q.scale, s);
      return numericChecked(op === "+" ? a + b : a - b, s);
    };
    /* a product keeps every decimal, up to PostgreSQL's 16383 (NUMERIC_DSCALE_MAX), rounded there */
    case "*": return (x, y) => {
      const p = dec(x), q = dec(y), s = p.scale + q.scale, u = p.unscaled * q.unscaled;
      return s > 16383 ? numericChecked(rescale(u, s, 16383, "half-away"), 16383) : numericChecked(u, s);
    };
    case "/": return (x, y) => {
      const q = dec(y);
      if (q.unscaled === 0n) throw zero();
      return numericDivide(typeof x === "string" ? x : String(x), typeof y === "string" ? y : String(y), profile.numericMinSignificant);
    };
    case "%": return (x, y) => {
      const p = dec(x), q = dec(y);
      if (q.unscaled === 0n) throw zero();
      const s = Math.max(p.scale, q.scale);
      return decimalString(rescale(p.unscaled, p.scale, s) % rescale(q.unscaled, q.scale, s), s);
    };
    default: throw new SqlRefusal("operator " + op, range, "the operator " + op + " is not run on numeric");
  }
}

/**
 * Floating-point arithmetic as float8 / float4 do it: a finite result that overflows is `value out of range: overflow`,
 * one that underflows to zero `value out of range: underflow`, and `/ 0` is `division by zero`. A real with a real stays
 * a real (each result rounded to single precision); `%` is not defined for floats.
 */
function floatArith(op, single, range) {
  const round = single ? Math.fround : (x) => x;
  const over = () => err("value out of range: overflow", "overflow", range), under = () => err("value out of range: underflow", "overflow", range);
  const checked = (a, b, r) => {
    if (!isFinite(r) && isFinite(a) && isFinite(b)) throw over();
    return r;
  };
  switch (op) {
    case "+": return (a, b) => checked(a, b, round(Number(a) + Number(b)));
    case "-": return (a, b) => checked(a, b, round(Number(a) - Number(b)));
    case "*": return (a, b) => { const x = Number(a), y = Number(b), r = round(x * y); if (r === 0 && x !== 0 && y !== 0) throw under(); return checked(x, y, r); };
    case "/": return (a, b) => { const x = Number(a), y = Number(b); if (y === 0) throw err("division by zero", "divide-by-zero", range); const r = round(x / y); if (r === 0 && x !== 0 && isFinite(y)) throw under(); return checked(x, y, r); };
    default: throw err("operator does not exist: double precision " + op + " double precision", "type", range);
  }
}
export const toDouble = (v) => (typeof v === "string" ? decimalToNumber(v) : Number(v));

/**
 * interval * factor and interval / divisor (interval_mul, interval_div): months and days are cut to whole units and what
 * is left over cascades down (a month is 30 days, a day 24 hours), rounded to the microsecond.
 */
function scaleInterval(iv, k, divide, range) {
  const by = (x) => (divide ? x / k : x * k);
  if (divide && k === 0) throw err("division by zero", "divide-by-zero", range);
  const tsRound = (x) => Math.round(x * 1e6) / 1e6;
  const months = Math.trunc(by(iv.months)), days0 = Math.trunc(by(iv.days));
  const monthDays = tsRound((by(iv.months) - months) * 30);
  let secs = tsRound((by(iv.days) - days0 + monthDays - Math.trunc(monthDays)) * 86400);
  let days = days0;
  if (Math.abs(secs) >= 86400) { const d = Math.trunc(secs / 86400); days += d; secs -= d * 86400; }
  days += Math.trunc(monthDays);
  return checkedInterval(months, days, Math.round(by(iv.ms) * 1000 + secs * 1e6) / 1000, range);
}
/** timestamp - timestamp (timestamp_mi): the difference in days and a time of day with the same sign (justify_hours). */
function timestampDiff(a, b) {
  const total = a - b, days = Math.trunc(total / DAY_MS);
  return interval(0, days, total - days * DAY_MS);
}

/**
 * Arithmetic between two typed values: the result type and the function over non-null inputs, as PostgreSQL's operators
 * resolve. An unknown literal is read as the other side's type first (`'2' + 1` is 3, `'1.5' + 1` an error).
 */
export function arithmetic(op, lt, rt, profile, range) {
  const o = op.toLowerCase();
  if (lt.t === "null" || rt.t === "null") return { type: lt.t === "null" ? (rt.unknown ? T_NULL : rt) : lt.unknown ? T_NULL : lt, fn: () => null };
  const nope = () => err("operator does not exist: " + typeName(lt) + " " + op + " " + typeName(rt), "type", range);
  if (lt.unknown && rt.unknown) throw err("operator is not unique: unknown " + op + " unknown", "type", range);
  if (lt.unknown || rt.unknown) {
    /* `date '...' + '1 day'` reads the literal as an interval, `1 + '2'` as the integer's type */
    const known = lt.unknown ? rt : lt;
    /* PostgreSQL first tries the known side's own type (date - '2024-01-01' is date - date); a date or time plus a literal is an interval */
    if (known.t === "date" && o === "+") throw err("operator is not unique: date + unknown", "type", range);
    const as = isTemporalType(known) && o === "+" ? T_INTERVAL : known;
    if (as.t === "string") throw nope();
    const read = castFn(T_STRING, as, profile, range), inner = arithmetic(op, lt.unknown ? as : lt, rt.unknown ? as : rt, profile, range);
    return { type: inner.type, fn: lt.unknown ? (a, b) => inner.fn(read(a), b) : (a, b) => inner.fn(a, read(b)) };
  }
  const sign = o === "-" ? -1 : 1;
  /* dates, times and intervals */
  if (lt.t === "date" && isIntegerType(rt) && (o === "+" || o === "-")) return { type: T_DATE, fn: (a, n) => a + sign * Number(n) * DAY_MS };
  if (isIntegerType(lt) && rt.t === "date" && o === "+") return { type: T_DATE, fn: (n, a) => a + Number(n) * DAY_MS };
  if (lt.t === "date" && rt.t === "date" && o === "-") return { type: T_INT, fn: (a, b) => Math.round((a - b) / DAY_MS) };
  if ((lt.t === "date" || lt.t === "timestamp") && rt.t === "interval" && (o === "+" || o === "-")) return { type: lt.t === "date" ? T_TIMESTAMP : lt, fn: (a, iv) => addInterval(a, iv, sign) };
  if (lt.t === "interval" && (rt.t === "date" || rt.t === "timestamp") && o === "+") return { type: rt.t === "date" ? T_TIMESTAMP : rt, fn: (iv, a) => addInterval(a, iv, 1) };
  if (lt.t === "time" && rt.t === "interval" && (o === "+" || o === "-")) return { type: T_TIME, fn: (a, iv) => ((((a + sign * iv.ms) % DAY_MS) + DAY_MS) % DAY_MS) };
  if (lt.t === "interval" && rt.t === "time" && o === "+") return { type: T_TIME, fn: (iv, a) => ((((a + iv.ms) % DAY_MS) + DAY_MS) % DAY_MS) };
  if (lt.t === "time" && rt.t === "time" && o === "-") return { type: T_INTERVAL, fn: (a, b) => interval(0, 0, a - b) };
  if (lt.t === "date" && rt.t === "time" && o === "+") return { type: T_TIMESTAMP, fn: (a, b) => a + b };
  if (lt.t === "time" && rt.t === "date" && o === "+") return { type: T_TIMESTAMP, fn: (a, b) => a + b };
  if ((lt.t === "timestamp" || lt.t === "date") && (rt.t === "timestamp" || rt.t === "date") && o === "-" && (lt.t === "timestamp" || rt.t === "timestamp")) return { type: T_INTERVAL, fn: timestampDiff };
  if (lt.t === "interval" && rt.t === "interval" && (o === "+" || o === "-")) return { type: T_INTERVAL, fn: (x, y) => checkedInterval(x.months + sign * y.months, x.days + sign * y.days, x.ms + sign * y.ms, range) };
  if (lt.t === "interval" && isNumericType(rt) && (o === "*" || o === "/")) return { type: T_INTERVAL, fn: (iv, k) => scaleInterval(iv, toDouble(k), o === "/", range) };
  if (isNumericType(lt) && rt.t === "interval" && o === "*") return { type: T_INTERVAL, fn: (k, iv) => scaleInterval(iv, toDouble(k), false, range) };
  if (!isNumericType(lt) || !isNumericType(rt)) throw nope();
  if (o !== "+" && o !== "-" && o !== "*" && o !== "/" && o !== "%") throw new SqlRefusal("operator " + op, range, "the operator " + op + " is not run");
  /* numbers: a float makes it a float (real only with a real), else numeric, else the wider integer */
  if (lt.t === "double" || rt.t === "double" || lt.t === "float" || rt.t === "float") {
    const single = lt.t === "float" && rt.t === "float";
    if (o === "%") throw nope();
    const f = floatArith(o, single, range);
    return { type: single ? T_REAL : T_DOUBLE, fn: (x, y) => f(toDouble(x), toDouble(y)) };
  }
  if (lt.t === "decimal" || rt.t === "decimal") return { type: T_NUMERIC, fn: numericArith(o, profile, range) };
  const wide = NUM_RANK[lt.t] >= NUM_RANK[rt.t] ? lt : rt;
  return { type: { t: wide.t }, fn: intArith(o, { t: wide.t }, profile, range) };
}

/** char(n) compares without its trailing blanks; char(n) against text compares the char(n) without them (it becomes text). */
const unpad = (v) => v.replace(/ +$/, "");
/**
 * A comparator over non-null values of two types, as PostgreSQL resolves the operator: fn(a, b) -> -1 | 0 | 1, and the
 * type both were read as. Text compares by code point (the "C" collation). An unknown literal is read as the other side's
 * type, strictly (`2 > '1.0'` is an error, as in PostgreSQL); text against a number is an error.
 */
export function comparator(lt, rt, profile, range, op = "=") {
  /* two arrays of one element type compare as array_cmp does (compareValues); any other pair has no operator */
  if (lt.t === "array" && rt.t === "array" && lt.elem && rt.elem && lt.elem.t === rt.elem.t) return { type: lt, fn: (a, b) => compareValues(a, b, lt) };
  if (lt.t === "array" || rt.t === "array") {
    if (lt.t === "null" || rt.t === "null") return { type: T_NULL, fn: () => 0 };
    /* an array literal written as text is read as the other side's array type */
    if (lt.unknown || rt.unknown) {
      const at = lt.unknown ? rt : lt, read = castFn(T_STRING, at, profile, range);
      return { type: at, fn: lt.unknown ? (a, b) => compareValues(read(a), b, at) : (a, b) => compareValues(a, read(b), at) };
    }
    throw err("operator does not exist: " + typeText(lt) + " " + op + " " + typeText(rt), "type", range);
  }
  /* two records compare field by field (record_cmp) */
  if (lt.t === "record" && rt.t === "record") {
    if (lt.fields.length !== rt.fields.length) throw err("cannot compare record types with different numbers of columns", "type", range);
    return { type: lt, fn: (a, b) => compareValues(a, b, lt) };
  }
  if (lt.t === "record" || rt.t === "record") {
    if (lt.t === "null" || rt.t === "null") return { type: T_NULL, fn: () => 0 };
    throw err("operator does not exist: " + typeText(lt) + " " + op + " " + typeText(rt), "type", range);
  }
  if (lt.t === "null" || rt.t === "null") return { type: T_NULL, fn: () => 0 };
  if (lt.t === "string" && rt.t === "string") {
    /* char(n) against char(n), an unknown literal or a varchar(n) is compared as char(n) (bpchar = bpchar wins the operator
       resolution); against text, the char(n) becomes text */
    const bp = (t) => t.fixed || t.unknown || !!t.n;
    const fixed = profile.charPadCompare && ((lt.fixed && bp(rt)) || (rt.fixed && bp(lt)));
    if (fixed) return { type: EX_PADDED_STRING, fn: (a, b) => compareText(unpad(a), unpad(b)) };
    if (profile.charPadCompare && lt.fixed) return { type: T_STRING, fn: (a, b) => compareText(unpad(a), b) };
    if (profile.charPadCompare && rt.fixed) return { type: T_STRING, fn: (a, b) => compareText(a, unpad(b)) };
    return { type: T_STRING, fn: compareText };
  }
  if (lt.unknown || rt.unknown) {
    const other = lt.unknown ? rt : lt;
    const read = castFn(T_STRING, other, profile, range), inner = comparator(other, other, profile, range);
    return { type: inner.type, fn: lt.unknown ? (a, b) => inner.fn(read(a), b) : (a, b) => inner.fn(a, read(b)) };
  }
  if (isNumericType(lt) && isNumericType(rt)) {
    if (lt.t === "double" || lt.t === "float" || rt.t === "double" || rt.t === "float") return { type: T_DOUBLE, fn: (a, b) => compareValues(toDouble(a), toDouble(b), T_DOUBLE) };
    if (lt.t === "decimal" || rt.t === "decimal") return { type: lt.t === "decimal" && rt.t === "decimal" && sameDecimal(lt, rt) ? lt : T_NUMERIC, fn: (a, b) => compareDecimal(typeof a === "string" ? a : String(a), typeof b === "string" ? b : String(b)) };
    return { type: T_BIGINT, fn: (a, b) => compareValues(a, b, T_BIGINT) };
  }
  if (isTemporalType(lt) && isTemporalType(rt) && (lt.t === rt.t || (lt.t !== "time" && rt.t !== "time"))) return { type: lt.t === "timestamp" ? lt : rt, fn: (a, b) => (a < b ? -1 : a > b ? 1 : 0) };
  if (lt.t === "boolean" && rt.t === "boolean") return { type: T_BOOL, fn: (a, b) => (a === b ? 0 : a ? 1 : -1) };
  if (lt.t === "binary" && rt.t === "binary") return { type: lt, fn: (a, b) => compareValues(a, b, lt) };
  /* intervals compare as PostgreSQL's interval_cmp_value: a month is 30 days, a day 24 hours */
  if (lt.t === "interval" && rt.t === "interval") return { type: T_INTERVAL, fn: (a, b) => { const x = a.months * 30 * DAY_MS + a.days * DAY_MS + a.ms, y = b.months * 30 * DAY_MS + b.days * DAY_MS + b.ms; return x < y ? -1 : x > y ? 1 : 0; } };
  throw err("operator does not exist: " + typeName(lt) + " " + op + " " + typeName(rt), "type", range);
}

/** A correlated subquery's answers are per row of the FROM it was run for: bound anywhere else (after GROUP BY), it is refused. */
function ex_sameRows(res, scope, range) {
  if (res.scope && res.scope !== scope) throw new SqlRefusal("correlated subquery", range, "a correlated subquery in a grouped select list, HAVING or a window is not run yet (#160)");
}

/* char(n)'s comparison ignores trailing blanks, and so does the key a join, IN or GROUP BY hashes under */
const EX_PADDED_STRING = { ...T_STRING, fixed: true, padded: true };

const int64 = (b, ty, range) => checkIntRange(b, ty, range);
/** numeric text rounded half away from zero to a whole number (numeric_int4, numeric_int8). */
const numericToInt = (v, to, range) => {
  const sp = numericSpecialOf(v);
  if (sp) throw err("cannot convert " + (sp === "NaN" ? "NaN" : "infinity") + " to " + typeName(to), "overflow", range);
  const d = parseDecimal(v);
  return rescale(d.unscaled, d.scale, 0, "half-away");
};
/** float8 / float4 to numeric (float8_numeric): the value written with 15 (real: 6) significant digits, then read as numeric. */
const floatToNumeric = (x, single) => {
  if (!isFinite(x)) return Number.isNaN(x) ? "NaN" : x < 0 ? "-Infinity" : "Infinity";
  /* C's %.15g (%.6g for a real): no trailing zeros after the point */
  const t = Number(x).toPrecision(single ? 6 : 15).replace(/(\.\d*?)0+(e|$)/, "$1$2").replace(/\.(e|$)/, "$1");
  return numericInput(t);
};
/**
 * A cast to time(p) or timestamp(p): the value rounded to p fractional digits of a second, half away from zero, as
 * PostgreSQL's AdjustTimestampForTypmod rounds it (a precision past 6 is 6, which a value always has).
 */
function withPrecision(f, to, p) {
  if (p === undefined || p === null || p >= 6 || (to.t !== "time" && to.t !== "timestamp")) return f;
  const scale = 10 ** (6 - p);
  return (v) => {
    const ms = f(v);
    if (ms === null || ms === undefined) return ms;
    const micros = Math.round(ms * 1000), units = Math.floor((Math.abs(micros) + scale / 2) / scale) * scale;
    return (micros < 0 ? -units : units) / 1000;
  };
}
/** A char(n) or varchar(n) value of `n` characters: a cast cuts longer text and pads char(n) with blanks. */
const fitText = (t, to) => {
  if (!to.n) return t;
  const cps = Array.from(t);
  if (cps.length > to.n) return cps.slice(0, to.n).join("");
  return to.fixed && cps.length < to.n ? t + " ".repeat(to.n - cps.length) : t;
};

/** A cast over non-null values from one type to another, as PostgreSQL's cast or input function does it. */
export function castFn(from, to, _profile, range) {
  const bad = (v) => err("invalid input syntax for type " + typeName(to) + ': "' + v + '"', "cast", range);
  if (from.t === "null") return () => null;
  if (from.t === to.t && to.t !== "decimal" && to.t !== "string" && to.t !== "array" && !(to.t === "timestamp" && !!to.utc !== !!from.utc)) return (v) => v;
  switch (to.t) {
    /* an array's elements cast one by one; text is read as array_in reads it, then each element as the element type */
    case "array": {
      const elem = to.elem || T_STRING;
      if (from.t === "array") { const each = castFn(from.elem || T_STRING, elem, _profile, range); return (v) => withShape(v, v.map((x) => (isNull(x) ? null : each(x)))); }
      if (from.t === "string") { const each = castFn(T_STRING, elem, _profile, range); return (v) => { const a = arrayInput(String(v), range); return withShape(a, a.map((x) => (x === null ? null : each(x)))); }; }
      break;
    }
    case "string": {
      /* char(n) becomes text without its trailing blanks; a length cuts (and char(n) pads) */
      const text = from.t === "string" ? (from.fixed && !to.fixed ? unpad : (v) => v) : (v) => valueText(v, from);
      return to.n ? (v) => fitText(text(v), to) : text;
    }
    case "boolean":
      if (from.t === "string") return (v) => { const b = booleanInput(v); if (b === null) throw bad(v); return b; };
      if (from.t === "int") return (v) => v !== 0;
      break;
    case "smallint": case "int": case "bigint": {
      if (isIntegerType(from)) return (v) => int64(typeof v === "bigint" ? v : BigInt(v), to, range);
      if (from.t === "decimal") return (v) => int64(numericToInt(v, to, range), to, range);
      /* float to integer rounds half to even (rint) */
      if (from.t === "double" || from.t === "float") return (v) => { if (!isFinite(v)) throw err(typeName(to) + " out of range", "overflow", range); return int64(BigInt(roundHalfEven(v)), to, range); };
      if (from.t === "string") return (v) => { const b = integerInput(v); if (b === null) throw bad(v); return int64(b, to, range); };
      if (from.t === "boolean" && to.t === "int") return (v) => (v ? 1 : 0);
      break;
    }
    case "decimal": {
      /* numeric(p, s): rounded half away from zero to s decimals (s may be negative, or past p), and the result must be
         under 10^(p - s) */
      /* NaN fits any numeric(p, s); an infinity none */
      const fit = isFreeNumeric(to) ? (t) => t : (t) => {
        if (t === "NaN") return t;
        if (numericSpecialOf(t)) throw err("numeric field overflow", "overflow", range);
        const d = parseDecimal(t), u = rescale(d.unscaled, d.scale, to.s, "half-away");
        if (u !== 0n && decimalDigits(u) > to.p) throw err("numeric field overflow", "overflow", range);
        return to.s >= 0 ? decimalString(u, to.s) : decimalString(u * pow10(-to.s), 0);
      };
      if (from.t === "decimal") return (v) => fit(v);
      if (isIntegerType(from)) return (v) => fit(String(v));
      if (from.t === "double" || from.t === "float") return (v) => fit(floatToNumeric(v, from.t === "float"));
      if (from.t === "string") return (v) => { const t = numericSpecialInput(v) ?? numericInput(v); if (t === null) throw bad(v); return fit(t); };
      break;
    }
    case "double": case "float": {
      const single = to.t === "float";
      const fit = (x, v) => {
        if (!single) { if (!isFinite(x) && isFinite(Number(v))) throw err('"' + v + '" is out of range for type double precision', "overflow", range); return x; }
        const f = Math.fround(x);
        if (!isFinite(f) && isFinite(x)) throw err('"' + v + '" is out of range for type real', "overflow", range);
        return f;
      };
      if (isNumericType(from)) return (v) => fit(toDouble(v), v);
      if (from.t === "string") return (v) => { const x = floatInput(v); if (x === null) throw bad(v); if (!isFinite(x) && !/inf|nan/i.test(v)) throw err('"' + String(v).trim() + '" is out of range for type ' + typeName(to), "overflow", range); return fit(x, v); };
      break;
    }
    case "date":
      if (from.t === "timestamp") return (v) => dateOf(v);
      if (from.t === "string") return (v) => { const ms = parseDateText(v); if (Number.isNaN(ms)) throw bad(v); return ms; };
      break;
    case "timestamp":
      if (from.t === "date" || from.t === "timestamp") return (v) => v;
      if (from.t === "string") return (v) => { const ms = parseTimestampText(v); if (Number.isNaN(ms)) throw bad(v); return ms; };
      break;
    case "time":
      if (from.t === "timestamp") return (v) => ((v % DAY_MS) + DAY_MS) % DAY_MS;
      if (from.t === "interval") return (v) => ((v.ms % DAY_MS) + DAY_MS) % DAY_MS;
      if (from.t === "string") return (v) => { const ms = parseTimeText(v); if (Number.isNaN(ms)) throw bad(v); return ms; };
      break;
    case "interval":
      if (from.t === "string") return (v) => parseIntervalText(v, range);
      if (from.t === "time") return (v) => interval(0, 0, v);
      break;
    case "binary":
      if (from.t === "string") return (v) => byteaInput(v, bad);
      break;
    default: break;
  }
  if (from.t === "binary" || to.t === "binary") throw new SqlRefusal("cast", range, "a cast between bytea and " + typeName(from.t === "binary" ? to : from) + " is not run");
  throw err("cannot cast type " + typeName(from) + " to " + typeName(to), "cast", range);
}
/**
 * array_in: `{a, b, "c d", NULL}`, an element quoted with "" or not (a backslash escapes the next character; blanks
 * around an unquoted element are dropped), an unquoted NULL the null value; braces inside braces are more dimensions
 * (`{{1,2},{3,4}}`, every sub-array of a level the same length), and bounds may come first (`[0:1][1:2]={...}`), which
 * must match what follows. The elements come back as text in storage order, in the array's shape; anything malformed is
 * PostgreSQL's error.
 */
function arrayInput(text, range) {
  const bad = (detail) => Object.assign(err('malformed array literal: "' + text + '"', "cast", range), detail ? { detail } : {});
  const blank = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\v" || c === "\f";
  let i = 0;
  const skip = () => { while (i < text.length && blank(text[i])) i++; };
  skip();
  /* [lb:ub] (or [ub], from 1) for each dimension, then = */
  let given = null;
  if (text[i] === "[") {
    given = [];
    const int = () => { const m = /^[+-]?\d+/.exec(text.slice(i)); if (!m) throw bad(); i += m[0].length; return Number(m[0]); };
    while (text[i] === "[") {
      i++;
      let lb = 1, ub = int();
      if (text[i] === ":") { i++; lb = ub; ub = int(); }
      if (text[i++] !== "]") throw bad();
      if (ub < lb) throw err("upper bound cannot be less than lower bound", "cast", range);
      given.push({ lb, ub });
    }
    skip();
    if (text[i++] !== "=") throw bad();
    skip();
  }
  if (text[i] !== "{") throw bad();
  /* a level: its sub-levels, or its elements ({ v } each) */
  const level = () => {
    i++;
    const out = [];
    skip();
    if (text[i] === "}") { i++; return out; }
    for (;;) {
      skip();
      if (text[i] === "{") out.push(level());
      else {
        let value = "", quoted = false, escaped = false;
        if (text[i] === '"') {
          quoted = true;
          for (i++; i < text.length && text[i] !== '"'; i++) { if (text[i] === "\\") i++; value += text[i] ?? ""; }
          if (i++ >= text.length) throw bad();
        } else {
          /* the element's text, its trailing blanks dropped unless escaped */
          let kept = 0;
          while (i < text.length && text[i] !== "," && text[i] !== "}") {
            if (text[i] === '"' || text[i] === "{") throw bad();
            if (text[i] === "\\") { if (++i >= text.length) throw bad(); value += text[i++]; escaped = true; kept = value.length; continue; }
            value += text[i++];
            if (!blank(value[value.length - 1])) kept = value.length;
          }
          value = value.slice(0, kept);
          if (!value) throw bad();
        }
        out.push({ v: !quoted && !escaped && value.toLowerCase() === "null" ? null : value });
      }
      skip();
      if (text[i] === ",") { i++; continue; }
      if (text[i] !== "}") throw bad();
      i++;
      return out;
    }
  };
  const tree = level();
  skip();
  if (i < text.length) throw bad();
  /* every level's sub-levels alike: the dimensions, and the elements in storage order */
  const matching = "Multidimensional arrays must have sub-arrays with matching dimensions.";
  const shapeOf = (node) => {
    if (!node.length) return [0];
    const leaves = node.filter((x) => !Array.isArray(x)).length;
    if (leaves && leaves !== node.length) throw bad(matching);
    if (leaves) return [node.length];
    const inner = shapeOf(node[0]);
    for (const x of node) if (shapeOf(x).join(",") !== inner.join(",")) throw bad(matching);
    return [node.length, ...inner];
  };
  const dims = shapeOf(tree);
  if (dims.length > ARRAY_MAXDIM) throw err("number of array dimensions (" + dims.length + ") exceeds the maximum allowed (" + ARRAY_MAXDIM + ")", "cast", range);
  const items = [];
  const flat = (node) => { for (const x of node) if (Array.isArray(x)) flat(x); else items.push(x.v); };
  flat(tree);
  if (!items.length) {
    if (given) throw bad("Specified array dimensions do not match array contents.");
    return [];
  }
  if (given && (given.length !== dims.length || given.some((g, k) => g.ub - g.lb + 1 !== dims[k]))) throw bad("Specified array dimensions do not match array contents.");
  return shapedArray(items, dims, given ? given.map((g) => g.lb) : dims.map(() => 1));
}
/** bytea input: `\x` and hex digits, or text with `\\` and `\nnn` octal escapes. */
function byteaInput(v, bad) {
  const t = String(v);
  if (/^\\x/i.test(t)) {
    const hex = t.slice(2).replace(/\s+/g, "");
    if (hex.length % 2 || /[^0-9a-f]/i.test(hex)) throw bad(v);
    return Uint8Array.from(hex.match(/../g) || [], (h) => parseInt(h, 16));
  }
  const out = [];
  const bytes = EX_UTF8.encode(t);
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x5c) { out.push(bytes[i]); continue; }
    if (bytes[i + 1] === 0x5c) { out.push(0x5c); i++; continue; }
    const oct = String.fromCharCode(bytes[i + 1], bytes[i + 2], bytes[i + 3]);
    if (!/^[0-3][0-7][0-7]$/.test(oct)) throw bad(v);
    out.push(parseInt(oct, 8)); i += 3;
  }
  return Uint8Array.from(out);
}
const EX_UTF8 = new TextEncoder();
/** Rounds half to even, as C's rint does for float to integer casts. */
export function roundHalfEven(x) {
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/**
 * A LIKE pattern as a test (PostgreSQL's like.c): `%` any run of characters, `_` one character, and the escape character
 * (a backslash unless ESCAPE names another; ESCAPE '' has none) takes the next character as it is. A pattern that ends in
 * the escape character is an error. ILIKE compares without case.
 */
export function likeMatcher(pattern, escapeChar, caseSensitive, range) {
  let re = "^", dangling = false;
  const esc = escapeChar || null;
  const chars = Array.from(pattern);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (esc && c === esc) {
      if (i + 1 >= chars.length) { dangling = true; break; }
      re += chars[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      continue;
    }
    if (c === "%") re += "[\\s\\S]*";
    else if (c === "_") re += "[\\s\\S]";
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  const flags = caseSensitive ? "u" : "iu";
  if (!dangling) { const rx = new RegExp(re + "$", flags); return (s) => rx.test(s); }
  /* a pattern ending in the escape character: PostgreSQL raises only when matching gets that far with text left */
  const whole = new RegExp(re + "$", flags), more = new RegExp(re + "[\\s\\S]", flags);
  return (s) => { if (more.test(s)) throw err("LIKE pattern must not end with escape character", "like", range); return whole.test(s) && false; };
}

/** An interval from arithmetic: months and days are 32-bit in PostgreSQL, and a result past them is an error. */
function checkedInterval(months, days, ms, range) {
  if (months > 2147483647 || months < -2147483648 || days > 2147483647 || days < -2147483648) throw err("interval out of range", "overflow", range);
  return interval(months, days, ms);
}

/**
 * A literal's type and value as PostgreSQL types a constant: a whole number is an integer when it fits, a bigint when that
 * fits, else a numeric; a number with a point or an exponent is a numeric (`1.5e3` is 1500); a string is `unknown` until
 * an operator, a cast or a column reads it as a type (T_UNKNOWN).
 */
export function literalValue(node, _profile, range, _env) {
  const v = node.value;
  switch (node.type) {
    case "null": return { type: T_NULL, value: null };
    case "boolean": return { type: T_BOOL, value: typeof v === "boolean" ? v : /^true$/i.test(String(v)) };
    case "string": {
      const t = String(v ?? "");
      if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t)) throw err("invalid Unicode surrogate pair", "syntax", range);
      return { type: T_UNKNOWN, value: t };
    }
    case "number": {
      if (node.numberType) throw new SqlRefusal("typed number literal", range, "a typed number literal (1L, 1D, ...) is not PostgreSQL");
      /* the front-end writes `- (-10)` as "--10": an even number of signs is none, an odd one a minus */
      const s = String(v).trim().toLowerCase().replace(/^[+-]+/, (m) => ((m.split("-").length - 1) % 2 ? "-" : ""));
      if (/^-?\d+$/.test(s)) {
        /* PostgreSQL folds a minus into the constant: -2147483648 is an integer, -9223372036854775808 a bigint */
        const b = BigInt(s);
        if (b >= -2147483648n && b <= 2147483647n) return { type: T_INT, value: Number(b) };
        if (b >= -9223372036854775808n && b <= 9223372036854775807n) return { type: T_BIGINT, value: intResult(b) };
      }
      const t = numericInput(s);
      if (t === null) throw err('invalid input syntax for type numeric: "' + v + '"', "cast", range);
      return { type: T_NUMERIC, value: t };
    }
    case "date": { const ms = parseDateText(String(v)); if (Number.isNaN(ms)) throw err('invalid input syntax for type date: "' + v + '"', "cast", range); return { type: T_DATE, value: ms }; }
    case "timestamp": { const ms = parseTimestampText(String(v)); if (Number.isNaN(ms)) throw err('invalid input syntax for type timestamp: "' + v + '"', "cast", range); return { type: T_TIMESTAMP, value: ms }; }
    case "time": { const ms = parseTimeText(String(v)); if (Number.isNaN(ms)) throw err('invalid input syntax for type time: "' + v + '"', "cast", range); return { type: T_TIME, value: ms }; }
    case "interval": return { type: T_INTERVAL, value: parseIntervalText(String(v), range) };
    default: throw new SqlRefusal("literal", range, "a " + node.type + " literal is not run");
  }
}

const IV_UNITS = {
  microsecond: "us", microseconds: "us", us: "us", usec: "us", usecs: "us", millisecond: "ms", milliseconds: "ms", ms: "ms", msec: "ms", msecs: "ms",
  second: "s", seconds: "s", s: "s", sec: "s", secs: "s", minute: "min", minutes: "min", m: "min", min: "min", mins: "min",
  hour: "h", hours: "h", h: "h", hr: "h", hrs: "h", day: "d", days: "d", d: "d", week: "w", weeks: "w", w: "w",
  month: "mon", months: "mon", mon: "mon", mons: "mon", year: "y", years: "y", y: "y", yr: "y", yrs: "y",
  decade: "dec", decades: "dec", century: "c", centuries: "c", millennium: "mil", millennia: "mil", millenniums: "mil",
};
const IV_MS = { us: 0.001, ms: 1, s: 1000, min: 60000, h: 3600000 };
/**
 * Adds `n` of a unit to an interval being read, cascading a fraction down as PostgreSQL's DecodeInterval does: a fraction
 * of a year is rounded to whole months, of a month is 30 days, of a week or day goes to hours.
 */
function addIntervalPart(acc, n, unitWord, range) {
  const u = IV_UNITS[String(unitWord).toLowerCase()];
  if (!u) throw err('invalid input syntax for type interval: unit "' + unitWord + '"', "cast", range);
  const whole = Math.trunc(n), frac = n - whole;
  const days = (d) => { const wd = Math.trunc(d); acc.days += wd; acc.ms += (d - wd) * DAY_MS; };
  if (u === "y" || u === "dec" || u === "c" || u === "mil") { const k = u === "y" ? 1 : u === "dec" ? 10 : u === "c" ? 100 : 1000; acc.months += whole * 12 * k + Math.round(frac * 12 * k); }
  else if (u === "mon") { acc.months += whole; days(frac * 30); }
  else if (u === "w") { acc.days += whole * 7; days(frac * 7); }
  else if (u === "d") { acc.days += whole; acc.ms += frac * DAY_MS; }
  else acc.ms += n * IV_MS[u];
}
const finishInterval = (acc) => interval(acc.months, acc.days, Math.round(acc.ms * 1000) / 1000);
/** An interval from the front-end's parts (`interval '1 day 2 hours'`, `interval '1-2' year to month`). */
export function intervalFromParts(parts, range) {
  const acc = { months: 0, days: 0, ms: 0 };
  for (const p of parts) addIntervalPart(acc, Number(p.value), p.unit, range);
  return finishInterval(acc);
}
/**
 * PostgreSQL's interval input: `1 day 2 hours`, `1.5 days`, `3 mons`, `10:30`, `1 02:00:00` (days then a time),
 * `1-2` (years-months), `@ 1 day ago`, a bare number of seconds.
 */
export function parseIntervalText(text, range) {
  const bad = () => err('invalid input syntax for type interval: "' + text + '"', "cast", range);
  let t = String(text).trim().toLowerCase().replace(/^@\s*/, "");
  const acc = { months: 0, days: 0, ms: 0 };
  let ago = false, any = false, pending = null;
  while (t.length) {
    const blank = /^[\s,]+/.exec(t), ag = /^ago\b/.exec(t), clock = /^([+-]?)(\d+):(\d+)(?::(\d+(?:\.\d*)?))?/.exec(t);
    const ym = /^([+-]?)(\d+)-(\d+)(?![\d:])/.exec(t), num = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*([a-z]+)?/.exec(t);
    if (blank) { t = t.slice(blank[0].length); continue; }
    if (ag) { ago = true; t = t.slice(3); continue; }
    if (clock) {
      if (pending !== null) { addIntervalPart(acc, pending, "day", range); pending = null; }
      const k = clock[1] === "-" ? -1 : 1;
      acc.ms += k * ((+clock[2] * 60 + +clock[3]) * 60000 + (clock[4] ? parseFloat(clock[4]) * 1000 : 0));
      t = t.slice(clock[0].length); any = true; continue;
    }
    if (ym) {
      const k = ym[1] === "-" ? -1 : 1;
      acc.months += k * (+ym[2] * 12 + +ym[3]);
      t = t.slice(ym[0].length); any = true; continue;
    }
    if (num) {
      if (pending !== null) throw bad();
      if (num[2] && num[2] !== "ago") addIntervalPart(acc, parseFloat(num[1]), num[2], range);
      else pending = parseFloat(num[1]);
      t = t.slice(num[0].length - (num[2] === "ago" ? 3 : 0)); any = true; continue;
    }
    throw bad();
  }
  if (!any) throw bad();
  if (pending !== null) acc.ms += pending * 1000;
  const iv = finishInterval(acc);
  return ago ? interval(-iv.months, -iv.days, -iv.ms) : iv;
}

const constant = (type, value) => ({ type, fn: () => value, nullable: value === null, refs: new Set(), isConst: true });
/** Whether a node holds a subquery anywhere: PostgreSQL does not fold one into a constant. */
/** A string literal's value read as `type` (null stays null); PostgreSQL's input error when it is not one. */
function castLiteral(b, type, profile, range) {
  const v = b.fn(0);
  return isNull(v) ? null : castFn(T_STRING, type, profile, range)(v);
}
/** A constant's value, or undefined where reading it raises (an error kept for the row that reaches it). */
function constValue(b) {
  if (!b.isConst) return undefined;
  try { return b.fn(0); } catch (_x) { return undefined; }
}
function holdsSubquery(node) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(holdsSubquery);
  if (node.kind === "subquery" || node.kind === "exists" || (node.kind === "in" && node.query) || (node.kind === "quantified" && node.query)) return true;
  for (const k of Object.keys(node)) if (k !== "range" && node[k] && typeof node[k] === "object" && holdsSubquery(node[k])) return true;
  return false;
}
/**
 * A constant expression that raised when folded. PostgreSQL folds constants before it runs anything, so the error is
 * the statement's (`CASE WHEN x > 0 THEN 1/0 ELSE 0 END` raises over any rows), except where its folding stops first: a
 * CASE arm after a WHEN that is constant true, an arm whose WHEN is constant false, what follows a non-null constant in
 * COALESCE or a false in AND (`env.lenient`), and anything over a subquery. There it raises only if a row reaches it.
 */
function folded(x, node, e, deferred) {
  if (!(x instanceof SqlError) || e.lenient || holdsSubquery(node)) return deferred;
  throw x;
}
/** The types of a bound expression as an operator reads it: a string literal is still `unknown` there. */
const opType = (b) => b.type;
const bound1 = (inner, type, f) => ({ type, fn: (r) => { const v = inner.fn(r); return v === null || v === undefined ? null : f(v); }, nullable: inner.nullable, refs: inner.refs, isConst: inner.isConst });

/**
 * Binds a node. env: { now: { date, timestamp, time }, timeZone, seed, subResults: Map(node -> result),
 *   aggs: [] (collected in "collect" mode), windows: [], aggSlots: Map(sig -> ci), windowSlots: Map(sig -> ci),
 *   groupKeys: [{ sig, ci }] (post-aggregate mode: a bare column must be one of them), mode: "scalar" | "collect" | "post" }
 */
export function bindExpr(node, scope, env) {
  const profile = scope.profile;
  const e = env || {};
  const range = node.range || null;
  /* after the group phase, an expression that is a grouping key (GROUP BY v + 1 ... HAVING v + 1 = 2) reads the key's column */
  if (e.mode === "post" && e.groupKeys && node.kind !== "column" && node.kind !== "literal") {
    const sig = nodeSig(node);
    const key = e.groupKeys.find((k) => k.sig === sig || (k.altSigs && k.altSigs.includes(sig)));
    if (key) return columnRef(scope, key.ci, range);
  }
  switch (node.kind) {
    case "literal": { const l = literalValue(node, profile, range, e); return constant(l.type, l.value); }
    case "param": throw new SqlRefusal("parameter marker", range, "a $1 parameter has no value here");
    case "unrepresentable": throw new SqlRefusal(node.construct || "expression", range, "the front-end could not model this: " + (node.construct || node.text || "expression"));
    case "column": {
      if (e.mode === "post" && e.groupKeys) {
        const sig = nodeSig(node);
        const key = e.groupKeys.find((k) => k.sig === sig || k.altSigs?.includes(sig));
        if (key) return columnRef(scope, key.ci, range);
        /* a column that is not a grouping key: allowed only if it is functionally one (same name as a key's column) */
        const byName = e.groupKeys.find((k) => k.name && k.name.toLowerCase() === node.name.toLowerCase() && (!node.qualifier || !k.qualifier || k.qualifier.toLowerCase() === node.qualifier[node.qualifier.length - 1].toLowerCase()));
        if (byName) return columnRef(scope, byName.ci, range);
        const lateral = lateralConstant(node, scope);
        if (lateral) return lateral;
        throw err("column " + node.name + " must appear in the GROUP BY clause or be used in an aggregate function", "group-by", range);
      }
      let entry;
      try { entry = scopeColumn(scope, node.name, node.qualifier, node.quoted, range); } catch (x) {
        /* t as a value: the record of t's columns, as ROW(t.a, t.b, ...) would be; an outer query's row is that row of
           its columns, each read as the outer query's column it is (a LATERAL row's constant, a correlated reference) */
        if (!x.wholeRow) throw x;
        if (x.wholeRow.scope !== scope) return bindExpr(wholeRowOf(x.wholeRow, range), scope, e);
        const cols = x.wholeRow.cis.map((ci) => columnRef(scope, ci, range)), fns = cols.map((c) => c.fn);
        return { type: { t: "record", fields: cols.map((c) => c.type) }, nullable: false, refs: union(...cols.map((c) => c.refs)), isConst: false, fn: (r) => fns.map((f) => { const v = f(r); return v === undefined ? null : v; }) };
      }
      if (entry.lateralOf) return lateralValue(entry);
      return columnRef(entry.outerScope || scope, entry.ci, range);
    }
    case "register": return bindRegister(node, e, profile, range);
    case "duration": {
      const inner = bindExpr(node.value, scope, e);
      const mk = (n) => intervalFromParts([{ value: toDouble(n), unit: node.unit }], range);
      if (inner.isConst) { const v = inner.fn(0); return constant(T_INTERVAL, v === null ? null : mk(v)); }
      return bound1(inner, T_INTERVAL, mk);
    }
    case "interval": return constant(T_INTERVAL, intervalFromParts(node.parts || [], range));
    case "cast": {
      const to = modelTypeToType(node.type);
      /* ARRAY[] has no type of its own: a cast gives it one */
      if (node.expr.kind === "array" && node.expr.items && !node.expr.items.length && to && to.t === "array") return constant(to, []);
      const inner = bindExpr(node.expr, scope, e);
      if (!to) throw new SqlRefusal("cast", range, "CAST to " + ((node.type && node.type.name) || "?") + (node.type && node.type.withTimeZone ? " with time zone" : "") + " is not run");
      if (node.try) throw new SqlRefusal("try-cast", range, "TRY_CAST is not PostgreSQL");
      const f = withPrecision(castFn(inner.type, to, profile, range), to, node.type.precision);
      const out = bound1(inner, to, f);
      /* a constant folds now, unless it raises: then it raises when (and if) a row reads it */
      if (inner.isConst) { try { return constant(to, out.fn(0)); } catch (x) { return folded(x, node, e, out); } }
      return out;
    }
    case "unary": {
      const inner = bindExpr(node.operand, scope, e);
      const g = inner.fn;
      if (node.op === "not") {
        if (inner.type.t !== "boolean" && inner.type.t !== "null" && !inner.type.unknown) throw err("argument of NOT must be type boolean, not type " + typeText(inner.type), "type", range);
        const read = inner.type.unknown ? castFn(T_STRING, T_BOOL, profile, range) : (v) => v;
        return { type: T_BOOL, fn: (r) => { const v = g(r); return isNull(v) ? null : not3(read(v)); }, nullable: inner.nullable, refs: inner.refs, isConst: inner.isConst };
      }
      if (node.op === "-") {
        const ty = inner.type;
        if (ty.t === "interval") return { type: T_INTERVAL, fn: (r) => { const v = g(r); return v === null ? null : checkedInterval(-v.months, -v.days, -v.ms, range); }, nullable: inner.nullable, refs: inner.refs, isConst: inner.isConst };
        if (!isNumericType(ty) && ty.t !== "null") throw err("operator does not exist: - " + typeText(ty), "type", range);
        const neg = ty.t === "decimal" ? (v) => (v === "NaN" ? v : v.startsWith("-") ? v.slice(1) : /^[0.]+$/.test(v) ? v : "-" + v)
          : isIntegerType(ty) ? (v) => checkIntRange(typeof v === "bigint" ? -v : -v, ty, range) : (v) => -v;
        const outType = ty.t === "decimal" ? T_NUMERIC : ty;
        const out = { type: outType, fn: (r) => { const v = g(r); return v === null || v === undefined ? null : neg(v); }, nullable: inner.nullable, refs: inner.refs, isConst: inner.isConst };
        if (inner.isConst) { try { return constant(outType, out.fn(0)); } catch (x) { return folded(x, node, e, out); } }
        return out;
      }
      if (!isNumericType(inner.type) && inner.type.t !== "interval" && inner.type.t !== "null") throw err("operator does not exist: + " + typeText(inner.type), "type", range);
      return inner;
    }
    case "binary": return bindBinary(node, scope, e, profile, range);
    case "isNull": {
      /* a row IS NULL when every value is, IS NOT NULL when none is */
      if (node.expr.kind === "row") {
        const fns = node.expr.items.map((x) => bindExpr(x, scope, e)), want = !node.negated;
        return { type: T_BOOL, nullable: false, refs: union(...fns.map((b) => b.refs)), isConst: fns.every((b) => b.isConst), fn: (r) => fns.every((b) => isNull(b.fn(r)) === want) };
      }
      const inner = bindExpr(node.expr, scope, e);
      const g = inner.fn, neg = !!node.negated;
      /* a record value (a table's whole row) likewise, by its fields */
      if (inner.type.t === "record") return { type: T_BOOL, nullable: false, refs: inner.refs, isConst: inner.isConst, fn: (r) => g(r).every((v) => isNull(v) === !neg) };
      return { type: T_BOOL, fn: (r) => { const v = g(r); const n = v === null || v === undefined; return neg ? !n : n; }, nullable: false, refs: inner.refs, isConst: inner.isConst };
    }
    case "isTruth": {
      const inner = bindExpr(node.expr, scope, e);
      if (inner.type.t !== "boolean" && inner.type.t !== "null" && !inner.type.unknown) throw err("argument of IS " + String(node.truth).toUpperCase() + " must be type boolean, not type " + typeText(inner.type), "type", range);
      const want = node.truth === "true" ? true : node.truth === "false" ? false : null, neg = !!node.negated, g = inner.fn;
      const read = inner.type.unknown ? castFn(T_STRING, T_BOOL, profile, range) : (v) => v;
      return { type: T_BOOL, nullable: false, refs: inner.refs, isConst: inner.isConst, fn: (r) => { const v = g(r); const t = (isNull(v) ? null : read(v)) === want; return neg ? !t : t; } };
    }
    case "between": {
      const x = bindExpr(node.expr, scope, e), lo = bindExpr(node.low, scope, e), hi = bindExpr(node.high, scope, e);
      const c1 = comparator(opType(x), opType(lo), profile, range).fn, c2 = comparator(opType(x), opType(hi), profile, range).fn;
      const c3 = node.symmetric ? comparator(opType(lo), opType(hi), profile, range).fn : null;
      const neg = !!node.negated, fx = x.fn, fl = lo.fn, fh = hi.fn;
      /* BETWEEN SYMMETRIC is x between the smaller and the larger bound (PostgreSQL: `a BETWEEN SYMMETRIC b AND c` is
         `(a BETWEEN b AND c) OR (a BETWEEN c AND b)`) */
      const between = (v, a, b) => and3(isNull(a) ? null : c1(v, a) >= 0, isNull(b) ? null : c2(v, b) <= 0);
      return { type: T_BOOL, nullable: true, refs: union(x.refs, lo.refs, hi.refs), isConst: x.isConst && lo.isConst && hi.isConst, fn: (r) => {
        const v = fx(r), a = fl(r), b = fh(r);
        if (isNull(v)) return null;
        let res = between(v, a, b);
        if (c3) res = or3(res, and3(isNull(b) ? null : c2(v, b) >= 0, isNull(a) ? null : c1(v, a) <= 0));
        return neg ? not3(res) : res;
      } };
    }
    case "like": return bindLike(node, scope, e, profile, range);
    case "quantified": return bindQuantified(node, scope, e, profile, range);
    case "in": return bindIn(node, scope, e, profile, range);
    case "exists": {
      const res = e.subResults && e.subResults.get(node.query);
      if (!res) throw new SqlRefusal("EXISTS", range, "the subquery was not evaluated before binding");
      if (res.correlated) {
        ex_sameRows(res, scope, range);
        const neg = !!node.negated;
        return { type: T_BOOL, nullable: false, refs: res.refs, isConst: false, fn: (r) => {
          const b = res.bucket(r);
          const v = b.length > 0 && (!res.check || res.check(r, b));
          return neg ? !v : v;
        } };
      }
      const v = res.n > 0;
      return constant(T_BOOL, node.negated ? !v : v);
    }
    case "subquery": {
      const res = e.subResults && e.subResults.get(node.query);
      if (!res) throw new SqlRefusal("scalar subquery", range, "the subquery was not evaluated before binding");
      if (res.cols.length !== 1) throw err("subquery must return only one column", "subquery", range);
      if (res.correlated) {
        ex_sameRows(res, scope, range);
        const col = res.cols[0], empty = res.empty && res.empty.n ? res.empty.cols[0].rows[0] ?? null : null;
        return { type: col.type || T_STRING, nullable: true, refs: res.refs, isConst: false, fn: (r) => {
          const b = res.bucket(r);
          if (b.length > 1) throw err("more than one row returned by a subquery used as an expression", "subquery", range);
          return b.length ? col.rows[b[0]] ?? null : empty;
        } };
      }
      if (res.n > 1) throw err("more than one row returned by a subquery used as an expression", "subquery", range);
      return constant(res.cols[0].type || T_STRING, res.n ? res.cols[0].rows[0] ?? null : null);
    }
    /* a condition the executor builds itself (never from SQL text): `test(types)` returns a check of the args' values */
    case "hostTest": {
      const args = node.args.map((a) => bindExpr(a, scope, e));
      const check = node.test(args.map((a) => a.type)), fns = args.map((a) => a.fn);
      return { type: T_BOOL, nullable: false, refs: union(...args.map((a) => a.refs)), isConst: false, fn: (r) => check(fns.map((f) => f(r))) };
    }
    case "case": return bindCase(node, scope, e, profile, range);
    case "call": return bindCall(node, scope, e, profile, range);
    /* EXTRACT(field FROM x), POSITION(a IN b), TRIM([side] [chars] FROM x): the front-end's own nodes, run as the functions they are */
    case "extract": return bindCall({ kind: "call", name: "EXTRACT", args: [{ kind: "literal", type: "string", value: String(node.field) }, node.expr], range }, scope, e, profile, range);
    case "position": return bindCall({ kind: "call", name: "POSITION", args: [node.needle, node.haystack], range }, scope, e, profile, range);
    case "trim": {
      const side = String(node.side || "both").toLowerCase(), name = side === "leading" ? "LTRIM" : side === "trailing" ? "RTRIM" : "BTRIM";
      return bindCall({ kind: "call", name, args: node.chars ? [node.expr, node.chars] : [node.expr], range }, scope, e, profile, range);
    }
    /* a constant the binder made itself (a string literal read as a type) */
    case "hostConst": return constant(node.type, node.value);
    /* a value the binder bound itself (a subquery's cell a row is compared with) */
    case "hostBound": return node.bound;
    /* a set-returning call of the select list (application/engine/executor/exec.js rxSetItems): its column once the
       select has run it (env.setCols), and before that the call itself, so the aggregates in its arguments are found */
    case "setRef": return e.setCols ? columnRef(scope, e.setCols[node.index], range) : bindExpr(node.call, scope, { ...e, setReturning: true });
    case "star": throw new SqlRefusal("*", range, "* is only a select item, not a value");
    /* a row as a value of its own: a record of its fields, ROW(1, 'a') is (1,a) */
    case "row": {
      const items = node.items.map((x) => bindExpr(x, scope, e)), fns = items.map((b) => b.fn);
      const type = { t: "record", fields: items.map((b) => (b.type.unknown || b.type.t === "null" ? T_STRING : b.type)) };
      const out = { type, nullable: false, refs: union(...items.map((b) => b.refs)), isConst: items.every((b) => b.isConst), fn: (r) => fns.map((f) => { const v = f(r); return v === undefined ? null : v; }) };
      return out.isConst ? constant(type, out.fn(0)) : out;
    }
    case "array": return bindArray(node, scope, e, profile, range);
    case "subscript": return bindSubscript(node, scope, e, profile, range);
    default: throw new SqlRefusal(node.kind || "expression", range, "a " + node.kind + " is not run");
  }
}

/**
 * A column of the row a LATERAL item is run for: that row's value, a constant of the column's type. The row's scope
 * (`scope.lateral`, a set) records which of its columns were read, so the executor runs the item once per distinct
 * combination of just those.
 */
function lateralValue(entry) {
  entry.lateralOf.lateral.add(entry.ci);
  entry.lateralOf.lateralReads = (entry.lateralOf.lateralReads || 0) + 1;
  const v = entry.lateralOf.rel.cols[entry.ci].rows[0];
  return constant(entry.type, v === undefined ? null : v);
}
/** The scope of the row a LATERAL item is run for, if `scope` is inside one. */
function lateralRowOf(scope) {
  for (let sc = scope.outer; sc; sc = sc.outer) if (sc.lateral) return sc;
  return null;
}
/** A column that is no grouping key but a LATERAL row's value (constant over the groups), or null. */
function lateralConstant(node, scope) {
  if (!scope.outer) return null;
  let entry = null;
  try { entry = scopeColumn(scope, node.name, node.qualifier, node.quoted, node.range || null); } catch (_e) { return null; }
  return entry.lateralOf ? lateralValue(entry) : null;
}

function union(...sets) { const out = new Set(); for (const s of sets) if (s) for (const x of s) out.add(x); return out; }

function columnRef(scope, ci, _range) {
  const entry = scope.entries[ci];
  const refs = new Set([ci]);
  /* the executor swaps scope.rel between batches; the reader is made once per relation's rows, not per row */
  let seen = null, at = null;
  const fn = (r) => {
    const rows = scope.rel.cols[ci].rows;
    if (rows !== seen) { seen = rows; at = rowsReader(rows); }
    const v = at(r);
    return v === undefined ? null : v;
  };
  return { type: entry.type, fn, nullable: entry.nullable, refs, isConst: false, ci };
}

/**
 * CURRENT_DATE (date) and CURRENT_TIMESTAMP (timestamp with time zone), read once per run (P5, decision 9). CURRENT_TIME is
 * a time with time zone, which the engine has no values for.
 */
function bindRegister(node, e, _profile, range) {
  const name = String(node.name).toLowerCase().replace(/[_\s]+/g, " ");
  const now = e.now || {};
  const ts = now.timestamp ?? Date.now();
  if (name === "current date") return constant(T_DATE, now.date ?? dateOf(ts));
  if (name === "current timestamp") return constant(T_TIMESTAMPTZ, ts);
  throw new SqlRefusal("register " + node.name, range, String(node.name).toUpperCase() + " is not run here");
}
const T_TIMESTAMPTZ = Object.freeze({ t: "timestamp", utc: true });

const COMPARE_OPS = { "=": (c) => c === 0, "<>": (c) => c !== 0, "!=": (c) => c !== 0, "<": (c) => c < 0, "<=": (c) => c <= 0, ">": (c) => c > 0, ">=": (c) => c >= 0 };
function bindBinary(node, scope, e, profile, range) {
  const op = String(node.op).toLowerCase();
  if ((COMPARE_OPS[op] || op === "<=>") && (node.left.kind === "row" || node.right.kind === "row")) return bindRowCompare(node, scope, e, range, op);
  const l = bindExpr(node.left, scope, e);
  /* what follows a constant false in AND, or a constant true in OR, is not folded (PostgreSQL stops there) */
  const settled = (op === "and" && constValue(l) === false) || (op === "or" && constValue(l) === true);
  const r = bindExpr(node.right, scope, settled ? { ...e, lenient: true } : e);
  const fl = l.fn, fr = r.fn;
  const refs = union(l.refs, r.refs), isConst = l.isConst && r.isConst;
  if (op === "and" || op === "or") {
    const lt = l.type, rt = r.type;
    for (const t of [lt, rt]) if (t.t !== "boolean" && t.t !== "null" && !t.unknown) throw err("argument of " + op.toUpperCase() + " must be type boolean, not type " + typeText(t), "type", range);
    const rl = lt.unknown ? castFn(T_STRING, T_BOOL, profile, range) : (v) => v, rr = rt.unknown ? castFn(T_STRING, T_BOOL, profile, range) : (v) => v;
    const a3 = (x) => { const v = fl(x); return isNull(v) ? null : rl(v); }, b3 = (x) => { const v = fr(x); return isNull(v) ? null : rr(v); };
    if (op === "and") return { type: T_BOOL, nullable: true, refs, isConst, fn: (x) => { const a = a3(x); if (a === false) return false; return and3(a, b3(x)); } };
    return { type: T_BOOL, nullable: true, refs, isConst, fn: (x) => { const a = a3(x); if (a === true) return true; return or3(a, b3(x)); } };
  }
  if (op === "||") {
    /* text || anything that is not an array (anytextcat): the other side as its text output; NULL on either side is NULL */
    const lt = l.type, rt = r.type;
    if (lt.t === "array" || rt.t === "array") return arrayConcat(l, r, profile, range);
    if (lt.t === "binary" || rt.t === "binary") throw new SqlRefusal("operator ||", range, "|| on bytea is not run");
    if (lt.t !== "string" && rt.t !== "string" && lt.t !== "null" && rt.t !== "null") throw err("operator does not exist: " + typeText(lt) + " || " + typeText(rt), "type", range);
    const toText = (ty) => (ty.t === "string" ? (ty.fixed ? unpad : (v) => v) : (v) => valueText(v, ty));
    const tl = toText(lt), tr = toText(rt);
    if (profile.concatNull !== "null") throw new SqlRefusal("operator ||", range, "|| is run as PostgreSQL's only");
    const out = { type: T_STRING, nullable: l.nullable || r.nullable, refs, isConst, fn: (x) => { const a = fl(x); if (isNull(a)) return null; const b = fr(x); if (isNull(b)) return null; return tl(a) + tr(b); } };
    return isConst ? constant(T_STRING, out.fn(0)) : out;
  }
  if (COMPARE_OPS[op] || op === "<=>") {
    /* a string literal against a typed value is read as that type now, as PostgreSQL reads it when it parses */
    if (l.type.unknown && l.isConst && r.type.t !== "string" && r.type.t !== "null") return bindBinary({ ...node, left: { kind: "hostConst", type: r.type, value: castLiteral(l, r.type, profile, range) } }, scope, e, profile, range);
    if (r.type.unknown && r.isConst && l.type.t !== "string" && l.type.t !== "null") return bindBinary({ ...node, right: { kind: "hostConst", type: l.type, value: castLiteral(r, l.type, profile, range) } }, scope, e, profile, range);
    const cmp = comparator(opType(l), opType(r), profile, range, op === "<=>" ? "=" : op === "!=" ? "<>" : op).fn;
    /* IS NOT DISTINCT FROM: two NULLs are equal, a NULL and a value are not */
    if (op === "<=>") return { type: T_BOOL, nullable: false, refs, isConst, fn: (x) => { const a = fl(x), b = fr(x); if (isNull(a) || isNull(b)) return isNull(a) && isNull(b); return cmp(a, b) === 0; } };
    const test = COMPARE_OPS[op];
    return { type: T_BOOL, nullable: true, refs, isConst, fn: (x) => { const a = fl(x); if (isNull(a)) return null; const b = fr(x); if (isNull(b)) return null; return test(cmp(a, b)); } };
  }
  if (op === "+" || op === "-" || op === "*" || op === "/" || op === "%") {
    /* NULL is an unknown literal too: NULL + NULL has no operator to choose */
    if (l.type.t === "null" && r.type.t === "null") throw err("operator is not unique: unknown " + op + " unknown", "type", range);
    /* a string literal beside a typed operand is read as the type the operator takes, now (see arithmetic) */
    if (l.type.unknown !== r.type.unknown && (l.type.unknown ? l : r).isConst && (l.type.unknown ? r : l).type.t !== "null") {
      const known = l.type.unknown ? r.type : l.type, lit = l.type.unknown ? l : r;
      arithmetic(op, l.type, r.type, profile, range);
      const as = isTemporalType(known) && op === "+" ? T_INTERVAL : known;
      const fixed = { kind: "hostConst", type: as, value: castLiteral(lit, as, profile, range) };
      return bindBinary(l.type.unknown ? { ...node, left: fixed } : { ...node, right: fixed }, scope, e, profile, range);
    }
    const a = arithmetic(op, opType(l), opType(r), profile, range);
    const f = a.fn;
    const out = { type: a.type, nullable: l.nullable || r.nullable || a.type.t === "null", refs, isConst, fn: (x) => { const p = fl(x); if (isNull(p)) return null; const q = fr(x); if (isNull(q)) return null; return f(p, q); } };
    /* a constant folds now, unless it raises: `1/0` in a CASE branch that is not taken is no error */
    if (isConst) { try { const v = out.fn(0); return constant(out.type, v); } catch (x) { return folded(x, node, e, out); } }
    return out;
  }
  if ((op === "@>" || op === "<@" || op === "&&") && (l.type.t === "array" || r.type.t === "array")) return arrayContains(op, l, r, profile, range);
  throw new SqlRefusal("operator " + node.op, range, "the operator " + node.op + " is not run");
}

/** A side of an array operator: an array, or a string literal or NULL beside one, read as an array of `like`'s type. */
function arraySide(b, like, profile, range) {
  if (b.type.t === "array") return { type: b.type, read: (v) => v };
  if (b.type.t === "null") return { type: like, read: (v) => v };
  if (b.type.unknown) return { type: like, read: castFn(T_STRING, like, profile, range) };
  return null;
}
/**
 * || with an array (array_cat, array_append, array_prepend): two arrays end to end, or an element put at one end, at
 * the element type both sides have in common. A NULL array side adds nothing and a NULL element side adds a NULL.
 */
function arrayConcat(l, r, profile, range) {
  const array = l.type.t === "array" ? l.type : r.type;
  const sl = arraySide(l, array, profile, range), sr = arraySide(r, array, profile, range);
  const lElem = sl ? sl.type.elem : l.type, rElem = sr ? sr.type.elem : r.type;
  const elem = commonType(lElem, rElem, profile);
  if (!elem || elem.t === "array") throw err("operator does not exist: " + typeText(l.type) + " || " + typeText(r.type), "type", range);
  const each = (from) => { const c = castFn(from, elem, profile, range); return (v) => (isNull(v) ? null : c(v)); };
  const cl = each(lElem), cr = each(rElem);
  const asArray = (side, c) => (v) => { if (isNull(v)) return null; const a = side.read(v); return withShape(a, a.map(c)); };
  const fl = l.fn, fr = r.fn;
  const type = { t: "array", elem };
  let fn;
  if (sl && sr) { const al = asArray(sl, cl), ar = asArray(sr, cr); fn = (x) => arrayCat(al(fl(x)), ar(fr(x)), range); }
  else if (sl) { const al = asArray(sl, cl); fn = (x) => arrayPut(al(fl(x)), cr(fr(x)), false, range); }
  else { const ar = asArray(sr, cr); fn = (x) => arrayPut(ar(fr(x)), cl(fl(x)), true, range); }
  const out = { type, nullable: true, refs: union(l.refs, r.refs), isConst: l.isConst && r.isConst, fn };
  return out.isConst ? constant(type, fn(0)) : out;
}
/**
 * array_cat: a NULL or empty side gives the other; arrays of as many dimensions join along the first (the other
 * dimensions alike), and one of a dimension fewer is added to the other as its first or last sub-array (its dimensions
 * and bounds those of the other's sub-arrays). The bounds are the outer array's, the left one's when both are.
 */
function arrayCat(a, b, range) {
  if (a === null || !a.length) return b === null && a !== null ? a : b;
  if (b === null || !b.length) return a;
  const sa = arrayShape(a), sb = arrayShape(b), na = sa.dims.length, nb = sb.dims.length;
  const incompatible = () => Object.assign(err("cannot concatenate incompatible arrays", "array", range), { detail: "Arrays with differing dimensions are not compatible for concatenation." });
  const fits = (outer, inner, from) => inner.dims.every((d, k) => d === outer.dims[k + from] && inner.lbs[k] === outer.lbs[k + from]);
  let dims, lbs;
  if (na === nb) {
    if (!fits(sa, { dims: sb.dims.slice(1), lbs: sb.lbs.slice(1) }, 1)) throw incompatible();
    dims = [sa.dims[0] + sb.dims[0], ...sa.dims.slice(1)]; lbs = sa.lbs;
  } else if (na === nb + 1) {
    if (!fits(sa, sb, 1)) throw incompatible();
    dims = [sa.dims[0] + 1, ...sa.dims.slice(1)]; lbs = sa.lbs;
  } else if (nb === na + 1) {
    if (!fits(sb, sa, 1)) throw incompatible();
    dims = [sb.dims[0] + 1, ...sb.dims.slice(1)]; lbs = sb.lbs;
  } else throw incompatible();
  return shapedArray([...a, ...b], dims, lbs);
}
/** array_append and array_prepend: an element put at one end of an array of one dimension (or none), its bounds kept. */
function arrayPut(a, v, first, range) {
  if (a === null || !a.length) return [v];
  const { dims, lbs } = arrayShape(a);
  if (dims.length !== 1) throw err("argument must be empty or one-dimensional array", "array", range);
  return shapedArray(first ? [v, ...a] : [...a, v], [dims[0] + 1], lbs);
}
/**
 * @> (contains), <@ (is contained by) and && (overlaps) on arrays of one element type: every element of the one side
 * equals some element of the other, or some element of each are equal; a NULL element equals nothing.
 */
function arrayContains(op, l, r, profile, range) {
  const array = l.type.t === "array" ? l.type : r.type;
  const sl = arraySide(l, array, profile, range), sr = arraySide(r, array, profile, range);
  if (!sl || !sr || (sl.type.elem || T_STRING).t !== (sr.type.elem || T_STRING).t) throw err("operator does not exist: " + typeText(l.type) + " " + op + " " + typeText(r.type), "type", range);
  const elem = sl.type.elem || T_STRING, eq = (a, b) => a !== null && b !== null && compareValues(a, b, elem) === 0;
  const within = (inner, outer) => inner.every((y) => outer.some((x) => eq(x, y)));
  const test = op === "@>" ? (a, b) => within(b, a) : op === "<@" ? within : (a, b) => a.some((x) => b.some((y) => eq(x, y)));
  const fl = l.fn, fr = r.fn;
  const fn = (x) => { const a = fl(x); if (isNull(a)) return null; const b = fr(x); if (isNull(b)) return null; return test(sl.read(a), sr.read(b)); };
  const isConst = l.isConst && r.isConst;
  return isConst ? constant(T_BOOL, fn(0)) : { type: T_BOOL, nullable: true, refs: union(l.refs, r.refs), isConst, fn };
}

/**
 * A comparison of two row values, PostgreSQL's row-wise comparison, made of the comparisons of its pairs (each resolved
 * as a scalar comparison): `=` is true when every pair is equal and false when one is not, `<>` the reverse, IS NOT
 * DISTINCT FROM when no pair is distinct; `<` `<=` `>` `>=` read the pairs left to right and the first that is not equal
 * decides (NULL when either of its values is), and rows equal throughout satisfy only `<=` and `>=`.
 */
function bindRowCompare(node, scope, e, range, op) {
  const li = node.left.kind === "row" ? node.left.items : null, ri = node.right.kind === "row" ? node.right.items : null;
  if (!li || !ri) {
    const other = li ? node.right : node.left;
    /* a row is compared with a subquery's row only from the left, and not by IS [NOT] DISTINCT FROM: elsewhere the
       subquery is a scalar one (PostgreSQL: subquery must return only one column) */
    if (other.kind === "subquery" && li && op !== "<=>") return bindRowScalar(node, li, true, scope, e, range, op);
    /* a row against a record value (a subquery's cell of rows, a whole row): the record comparison, field by field */
    const ob = bindExpr(other, scope, e);
    if (ob.type.t === "record") {
      const rb = bindExpr(li ? node.left : node.right, scope, e), bound = (b) => ({ kind: "hostBound", bound: b });
      return bindBinary({ ...node, left: bound(li ? rb : ob), right: bound(li ? ob : rb) }, scope, e, scope.profile, range);
    }
    const t = typeText(ob.type), shown = op === "<=>" ? "IS NOT DISTINCT FROM" : op;
    throw err("operator does not exist: " + (li ? "record " + shown + " " + t : t + " " + shown + " record"), "type", range);
  }
  if (li.length !== ri.length) throw err("unequal number of entries in row expressions", "syntax", range);
  if (!li.length) throw new SqlRefusal("row value", range, "a comparison of rows with no values is not run");
  const pairs = (pairOp) => li.map((x, i) => bindExpr({ kind: "binary", op: pairOp, left: x, right: ri[i], range }, scope, e));
  const eq = pairs(op === "<=>" ? "<=>" : "=");
  const refs = union(...eq.map((b) => b.refs)), isConst = eq.every((b) => b.isConst);
  const eqFns = eq.map((b) => b.fn), n = eqFns.length;
  let fn;
  if (op === "=" || op === "<=>") fn = (x) => { let res = true; for (let i = 0; i < n; i++) { const v = eqFns[i](x); if (v === false) return false; if (isNull(v)) res = null; } return res; };
  else if (op === "<>" || op === "!=") fn = (x) => { let res = false; for (let i = 0; i < n; i++) { const v = eqFns[i](x); if (v === false) return true; if (isNull(v)) res = null; } return res; };
  else {
    const strict = pairs(op === "<" || op === "<=" ? "<" : ">").map((b) => b.fn), orEqual = op === "<=" || op === ">=";
    fn = (x) => { for (let i = 0; i < n; i++) { const v = eqFns[i](x); if (isNull(v)) return null; if (v === false) return strict[i](x); } return orEqual; };
  }
  const out = { type: T_BOOL, nullable: op !== "<=>", refs, isConst, fn };
  if (isConst) { try { return constant(T_BOOL, fn(0)); } catch (x) { return folded(x, node, e, out); } }
  return out;
}

function bindArrayOfArrays(items, e, profile, range) {
  let elem = null;
  for (const it of items) {
    if (it.type.t === "array") elem = unify(elem, it.type.elem || T_STRING, profile, range, "ARRAY");
    else if (it.type.t !== "null" && !it.type.unknown) throw err("ARRAY could not convert type " + typeText(it.type) + " to " + typeText({ t: "array", elem: it.type }), "type", range);
  }
  if (!elem || elem.t === "null" || elem.unknown) elem = T_STRING;
  const type = { t: "array", elem };
  const fns = items.map((it) => (it.type.t === "null" ? () => null : wrapCast(it, type, profile, range)));
  const matching = () => err("multidimensional arrays must have array expressions with matching dimensions", "array", range);
  const fn = (r) => {
    const out = [];
    let shape = null, empty = false;
    for (const f of fns) {
      const a = f(r);
      if (isNull(a) || !a.length) { empty = true; continue; }
      const sh = arrayShape(a);
      if (!shape) shape = sh;
      else if (sh.dims.join(",") !== shape.dims.join(",") || sh.lbs.join(",") !== shape.lbs.join(",")) throw matching();
      for (const x of a) out.push(x);
    }
    if (!shape) return [];
    if (empty) throw matching();
    if (shape.dims.length + 1 > ARRAY_MAXDIM) throw err("number of array dimensions (" + (shape.dims.length + 1) + ") exceeds the maximum allowed (" + ARRAY_MAXDIM + ")", "array", range);
    return shapedArray(out, [fns.length, ...shape.dims], [1, ...shape.lbs]);
  };
  const isConst = items.every((it) => it.isConst);
  if (isConst) { try { return constant(type, fn(0)); } catch (x) { return folded(x, { kind: "array", items: [] }, e, { type, fn, nullable: false, refs: new Set(), isConst }); } }
  return { type, nullable: false, refs: union(...items.map((it) => it.refs)), isConst, fn };
}

/**
 * The rows of a subquery a row of `width` values is compared with: `rowsOf(r)` lists the subquery's rows outer row r
 * reads (all of them, or a correlated subquery's rows of r's key). A subquery of another width is PostgreSQL's error.
 */
function rowSubqueryOf(query, width, scope, e, range) {
  const res = e.subResults && e.subResults.get(query);
  if (!res) throw new SqlRefusal("row value", range, "the subquery was not evaluated before binding");
  if (res.cols.length > width) throw err("subquery has too many columns", "subquery", range);
  if (res.cols.length < width) throw err("subquery has too few columns", "subquery", range);
  if (res.correlated) ex_sameRows(res, scope, range);
  const all = res.correlated ? null : Array.from({ length: res.n }, (_v, i) => i);
  return { res, rowsOf: res.correlated ? (r) => res.bucket(r) : () => all };
}
/**
 * A row compared with one row of a subquery, by bindRowCompare's rules: `fn(r, i)` compares outer row r with the
 * subquery's row i (i = -1: a row of NULLs). `rowLeft` says the row is the left operand.
 */
function rowAgainst(items, res, op, rowLeft, scope, e, range) {
  let at = -1;
  const cells = res.cols.map((c) => ({ kind: "hostBound", bound: { type: c.type || T_STRING, nullable: true, refs: new Set(), isConst: false, fn: () => { const v = at < 0 ? null : c.rows[at]; return v === undefined ? null : v; } } }));
  const row = { kind: "row", items }, other = { kind: "row", items: cells };
  const cmp = bindRowCompare({ kind: "binary", op, left: rowLeft ? row : other, right: rowLeft ? other : row, range }, scope, e, range, op);
  return { refs: union(cmp.refs, res.correlated ? res.refs : null), fn: (r, i) => { at = i; return cmp.fn(r); } };
}
/**
 * `(a, b) op (SELECT x, y ...)`: the row compared with the subquery's one row, a row of NULLs when it has none, and
 * PostgreSQL's error when it has more than one.
 */
function bindRowScalar(node, items, rowLeft, scope, e, range, op) {
  const sub = rowLeft ? node.right : node.left;
  const { res, rowsOf } = rowSubqueryOf(sub.query, items.length, scope, e, range);
  const many = () => err("more than one row returned by a subquery used as an expression", "subquery", range);
  if (!res.correlated && res.n > 1) throw many();
  const cmp = rowAgainst(items, res, op, rowLeft, scope, e, range);
  return { type: T_BOOL, nullable: true, refs: cmp.refs, isConst: false, fn: (r) => {
    const rows = rowsOf(r);
    if (rows.length > 1) throw many();
    return cmp.fn(r, rows.length ? rows[0] : -1);
  } };
}
/**
 * `(a, b) [NOT] IN (SELECT x, y ...)`: a semi-join on every column at once. The subquery's rows with no NULL are a set
 * of keys (each pair read at the type its `=` compares at, as a one-column IN reads them); a row with no NULL is in it
 * or not, and otherwise the rows with a NULL decide between false and NULL, as row equality does pair by pair. No rows
 * is false (NOT IN true), whatever the row.
 */
function bindRowIn(node, scope, e, profile, range) {
  const items = node.expr.items, neg = !!node.negated;
  const { res, rowsOf } = rowSubqueryOf(node.query, items.length, scope, e, range);
  const eq = rowAgainst(items, res, "=", true, scope, e, range);
  const keys = items.map((x, j) => {
    const b = bindExpr(x, scope, e), ty = res.cols[j].type || T_STRING;
    /* a NULL of no type is never a key: its rows go the way of the rows with a NULL */
    if (b.type.t === "null") return { kt: null, fn: () => null, refs: b.refs, readL: (v) => v, readR: (v) => v };
    const kt = keyTypeOf(comparator(b.type, ty, profile, range).type, profile);
    return { kt, fn: b.fn, refs: b.refs, readL: b.type.t === kt.t && !b.type.unknown ? (v) => v : castFn(b.type, kt, profile, range), readR: ty.t === kt.t ? (v) => v : castFn(ty, kt, profile, range) };
  });
  const setOf = (rows) => {
    const set = new Set(), nulls = [];
    for (const i of rows) {
      let k = "";
      for (let j = 0; j < keys.length && k !== null; j++) { const v = res.cols[j].rows[i]; k = isNull(v) ? null : k + valueKey(keys[j].readR(v), keys[j].kt) + "\u0001"; }
      if (k === null) nulls.push(i); else set.add(k);
    }
    return { set, nulls, rows };
  };
  /* the rows that may still make it NULL: those with a NULL, or all of them when the row has one */
  const some = (r, list) => { let out = false; for (const i of list) { const t = eq.fn(r, i); if (t === true) return true; if (t === null) out = null; } return out; };
  const test = (s3, r) => {
    if (!s3.rows.length) return false;
    let k = "";
    for (let j = 0; j < keys.length && k !== null; j++) { const v = keys[j].fn(r); k = isNull(v) ? null : k + valueKey(keys[j].readL(v), keys[j].kt) + "\u0001"; }
    if (k === null) return some(r, s3.rows);
    return s3.set.has(k) ? true : some(r, s3.nulls);
  };
  const sets = new WeakMap();
  const setFor = (rows) => { let s3 = sets.get(rows); if (!s3) { s3 = setOf(rows); sets.set(rows, s3); } return s3; };
  return { type: T_BOOL, nullable: true, refs: union(eq.refs, ...keys.map((k) => k.refs)), isConst: false, fn: (r) => { const v = test(setFor(rowsOf(r)), r); return neg ? not3(v) : v; } };
}

/**
 * ARRAY[a, b, ...]: a one-dimensional array of its values read at their common type (ARRAY[1, 2.5] is numeric[], a string
 * literal takes the others' type, only NULLs or strings make text[]). An empty one has no type until it is cast. Arrays
 * as its items (ARRAY[[1, 2], [3, 4]], ARRAY[ARRAY[1], ARRAY[2]]) make an array of one more dimension, its first counted
 * from 1 and the rest the items' own: every item the same dimensions and bounds, NULL or empty ones only if all are
 * (then the array is empty), as PostgreSQL has it.
 */
function bindArray(node, scope, e, profile, range) {
  if (node.query) throw new SqlRefusal("array-subquery", range, "ARRAY(subquery) is not run");
  if (!node.items.length) throw err("cannot determine type of empty array", "type", range);
  const items = node.items.map((n) => bindExpr(n, scope, e));
  if (node.items.some((n) => n.kind === "array") || items.some((b) => b.type.t === "array")) return bindArrayOfArrays(items, e, profile, range);
  let elem = null;
  for (const it of items) elem = unify(elem, it.type, profile, range, "ARRAY");
  if (!elem || elem.t === "null" || elem.unknown) elem = T_STRING;
  const fns = items.map((it) => wrapCast(it, elem, profile, range));
  const type = { t: "array", elem }, isConst = items.every((it) => it.isConst);
  const fn = (r) => fns.map((f) => { const v = f(r); return v === undefined ? null : v; });
  if (isConst) { try { return constant(type, fn(0)); } catch (x) { return folded(x, node, e, { type, fn, nullable: false, refs: new Set(), isConst }); } }
  return { type, nullable: false, refs: union(...items.map((it) => it.refs)), isConst, fn };
}

/**
 * Subscripts, as PostgreSQL reads them: a[i][j] is one subscripting with a subscript per dimension, counted from each
 * dimension's lower bound (`(a[i])[j]` in parentheses is two). With no slice it is an element: NULL unless there are as
 * many subscripts as dimensions, each within its bounds. With a slice anywhere every subscript is a slice (a lone i is
 * 1:i, a bound left out is the array's own), the dimensions not named are taken whole, and the result is the part of the
 * array inside them, counted from 1 (empty when they hold nothing, or name more dimensions than it has). A NULL
 * subscript gives NULL. Each is read as an integer, as PostgreSQL coerces it (a numeric rounds).
 */
function bindSubscript(node, scope, e, profile, range) {
  const subs = [node];
  for (let at = node; at.expr && at.expr.kind === "subscript" && !(at.range && at.expr.range && at.expr.range[0] !== at.range[0]); at = at.expr) subs.unshift(at.expr);
  const base = bindExpr(subs[0].expr, scope, e);
  if (base.type.t !== "array") {
    if (base.type.t === "null") return constant(T_NULL, null);
    throw err("cannot subscript type " + typeText(base.type) + " because it does not support subscripting", "type", range);
  }
  const refs = [base.refs];
  const index = (n) => {
    if (!n) return null;
    const b = bindExpr(n, scope, e), t = b.type;
    if (!(isNumericType(t) && t.t !== "double" && t.t !== "float") && !t.unknown && t.t !== "null") throw err("array subscript must have type integer", "type", n.range || range);
    refs.push(b.refs);
    return wrapCast(b, T_INT, profile, n.range || range);
  };
  if (subs.length > ARRAY_MAXDIM) throw err("number of array dimensions (" + subs.length + ") exceeds the maximum allowed (" + ARRAY_MAXDIM + ")", "array", range);
  const g = base.fn;
  if (!subs.some((s) => s.slice)) {
    const at = subs.map((s) => index(s.index));
    const fn = (r) => {
      const a = g(r);
      if (isNull(a)) return null;
      const { dims, lbs } = arrayShape(a);
      if (dims.length !== at.length) return null;
      let off = 0;
      for (let k = 0; k < at.length; k++) {
        const i = at[k](r);
        if (isNull(i) || i < lbs[k] || i >= lbs[k] + dims[k]) return null;
        off = off * dims[k] + (i - lbs[k]);
      }
      return a[off] ?? null;
    };
    return { type: base.type.elem || T_STRING, nullable: true, refs: union(...refs), isConst: false, fn };
  }
  const bounds = subs.map((s) => (s.slice ? { lo: index(s.lower), hi: index(s.upper) } : { lo: null, one: true, hi: index(s.index) }));
  const fn = (r) => {
    const a = g(r);
    if (isNull(a)) return null;
    const box = [];
    for (const b of bounds) {
      const lo = b.lo ? b.lo(r) : null, hi = b.hi ? b.hi(r) : null;
      if ((b.lo && isNull(lo)) || (b.hi && isNull(hi))) return null;
      box.push({ lo: b.one ? 1 : lo, hi });
    }
    const { dims, lbs } = arrayShape(a);
    if (!dims.length || box.length > dims.length) return [];
    const from = [], size = [];
    for (let k = 0; k < dims.length; k++) {
      const top = lbs[k] + dims[k] - 1, b = box[k] || { lo: null, hi: null };
      const lo = Math.max(b.lo === null ? lbs[k] : b.lo, lbs[k]), hi = Math.min(b.hi === null ? top : b.hi, top);
      if (lo > hi) return [];
      from.push(lo - lbs[k]); size.push(hi - lo + 1);
    }
    /* the elements inside the box, in storage order */
    const out = [], pos = from.slice();
    for (;;) {
      let off = 0;
      for (let k = 0; k < dims.length; k++) off = off * dims[k] + pos[k];
      out.push(a[off] ?? null);
      let k = dims.length - 1;
      while (k >= 0 && ++pos[k] >= from[k] + size[k]) { pos[k] = from[k]; k--; }
      if (k < 0) break;
    }
    return shapedArray(out, size, size.map(() => 1));
  };
  return { type: base.type, nullable: true, refs: union(...refs), isConst: false, fn };
}

/**
 * LIKE, ILIKE and their NOT forms. The escape character is a backslash unless ESCAPE names another (ESCAPE '' has none).
 * SIMILAR TO and the regular expression operators (~ ~* !~ !~*) read their pattern as PostgreSQL does (regex.js).
 */
function bindLike(node, scope, e, profile, range) {
  if (node.syntax === "similar" || node.syntax === "regex") return bindPattern(node, scope, e, range);
  const x = bindExpr(node.expr, scope, e), p = bindExpr(node.pattern, scope, e);
  const esc = node.escape ? bindExpr(node.escape, scope, e) : null;
  if (x.type.t === "binary" || p.type.t === "binary") throw new SqlRefusal("LIKE over bytea", range, "LIKE over bytea is not run");
  /* PostgreSQL has LIKE for text: anything else is 42883, named as it names it (`numeric ~~ unknown` for amount LIKE '1%') */
  for (const b of [x, p]) {
    if (b.type.t !== "string" && b.type.t !== "null") throw err("operator does not exist: " + argTypeText(x.type) + " " + likeOperator(!!node.insensitive, !!node.negated) + " " + argTypeText(p.type), "type", range);
  }
  const caseSensitive = !node.insensitive && profile.likeCaseSensitive;
  const fx = x.fn, fp = p.fn, fe = esc ? esc.fn : null, neg = !!node.negated;
  /* a char(n) is matched with its blanks, as PostgreSQL's bpchar LIKE does */
  const asText = (v) => v;
  let cached = null, cachedKey = null;
  const matcherFor = (pat, escChar) => {
    const key = pat + "\u0000" + escChar;
    if (key !== cachedKey) { cached = likeMatcher(pat, escChar, caseSensitive, range); cachedKey = key; }
    return cached;
  };
  return { type: T_BOOL, nullable: true, refs: union(x.refs, p.refs), isConst: x.isConst && p.isConst, fn: (r) => {
    const v = fx(r), pat = fp(r);
    if (isNull(v) || isNull(pat)) return null;
    const escChar = fe ? fe(r) : "\\";
    if (isNull(escChar)) return null;
    if (Array.from(String(escChar)).length > 1) throw err("invalid escape string", "like", range);
    const res = matcherFor(String(pat), String(escChar))(asText(v));
    return neg ? !res : res;
  } };
}

/** The operator PostgreSQL names a pattern match by, in its errors: `~`, `!~*`, or SIMILAR TO's `~` over similar_to_escape. */
const patternOperator = (node) => (node.syntax === "similar" ? (node.negated ? "!~" : "~") : (node.negated ? "!~" : "~") + (node.insensitive ? "*" : ""));

/**
 * `x ~ pattern` and its forms, and `x [NOT] SIMILAR TO pattern [ESCAPE c]`: text against a pattern read as PostgreSQL
 * reads it, run as a JavaScript RegExp (regex.js). A construct the two languages read differently is refused by name;
 * a pattern PostgreSQL rejects raises its error (2201B).
 */
function bindPattern(node, scope, e, range) {
  const similar = node.syntax === "similar";
  const x = bindExpr(node.expr, scope, e), p = bindExpr(node.pattern, scope, e);
  const esc = similar && node.escape ? bindExpr(node.escape, scope, e) : null;
  for (const b of [x, p]) {
    if (b.type.t !== "string" && b.type.t !== "null") throw err("operator does not exist: " + argTypeText(x.type) + " " + patternOperator(node) + " " + argTypeText(p.type), "type", range);
  }
  const compile = (pat, escChar) => {
    try {
      return similar ? similarToRegExp(pat, escChar) : pgRegExp(pat, !!node.insensitive);
    } catch (x) {
      if (x instanceof RegexUnsupported) throw new SqlRefusal("regular expression " + x.construct, range, "the regular expression construct " + x.construct + " is not run yet");
      if (x instanceof RegexInvalid) throw err(x.whole ? x.message : "invalid regular expression: " + x.message, "regex", range);
      throw x;
    }
  };
  const fx = x.fn, fp = p.fn, fe = esc ? esc.fn : null, neg = !!node.negated;
  let cached = null, cachedKey = null;
  const fn = (r) => {
    const v = fx(r), pat = fp(r);
    if (isNull(v) || isNull(pat)) return null;
    const escChar = fe ? fe(r) : undefined;
    if (fe && isNull(escChar)) return null;
    if (fe && Array.from(String(escChar)).length > 1) throw err("invalid escape string", "like", range);
    const key = pat + "\u0000" + escChar;
    if (key !== cachedKey) { cached = compile(String(pat), escChar === undefined ? undefined : String(escChar)); cachedKey = key; }
    return cached.test(String(v)) !== neg;
  };
  /* a constant pattern is read now, so a construct not run is refused before any row is */
  if (p.isConst && (!esc || esc.isConst)) { const pat = fp(0), escChar = fe ? fe(0) : undefined; if (!isNull(pat) && !(fe && isNull(escChar)) && !(fe && Array.from(String(escChar)).length > 1)) compile(String(pat), escChar === undefined ? undefined : String(escChar)); }
  return { type: T_BOOL, nullable: true, refs: union(x.refs, p.refs), isConst: x.isConst && p.isConst, fn };
}

/**
 * `x op ANY | SOME | ALL (subquery)` and `x op ANY | ALL (array)`: ANY is true when the comparison holds for one
 * value, ALL false when it fails for one; no values is false for ANY and true for ALL; otherwise a NULL leaves it NULL.
 */
function bindQuantified(node, scope, e, profile, range) {
  const test = COMPARE_OPS[node.op];
  if (!test) throw new SqlRefusal("quantified", range, "the comparison " + node.op + " " + String(node.quantifier).toUpperCase() + " is not run");
  /* `(a, b) op ANY | ALL (SELECT x, y ...)`: the row compared with each of the subquery's rows */
  if (node.expr.kind === "row" && node.query) {
    const all = node.quantifier === "all", items = node.expr.items;
    const { res, rowsOf } = rowSubqueryOf(node.query, items.length, scope, e, range);
    const cmp = rowAgainst(items, res, node.op, true, scope, e, range);
    return { type: T_BOOL, nullable: true, refs: cmp.refs, isConst: false, fn: (r) => {
      let out = all;
      for (const i of rowsOf(r)) { const t = cmp.fn(r, i); if (t === !all) return t; if (t === null) out = null; }
      return out;
    } };
  }
  const x = bindExpr(node.expr, scope, e), fx = x.fn, all = node.quantifier === "all";
  const decide = (v, values, cmp) => {
    if (!values.length) return all;
    if (isNull(v)) return null;
    let unknown = false;
    for (const w of values) {
      if (isNull(w)) { unknown = true; continue; }
      const t = test(cmp(v, w));
      if (all && !t) return false;
      if (!all && t) return true;
    }
    return unknown ? null : all;
  };
  if (node.array) {
    if (node.array.kind !== "array" || !node.array.items || node.array.items.some((n) => n.kind === "array")) {
      /* an array value (a column, array_agg(..), '{1,2}'): its elements; a NULL array gives NULL */
      const a = bindExpr(node.array, scope, e), fa = a.fn;
      const at = a.type.t === "array" ? a.type : a.type.unknown ? { t: "array", elem: x.type.unknown || x.type.t === "null" ? T_STRING : x.type } : null;
      if (!at) throw err("op ANY/ALL (array) requires array on right side", "type", range);
      const read = a.type.unknown ? castFn(T_STRING, at, profile, range) : (v) => v;
      const cmp = comparator(x.type, at.elem || T_STRING, profile, range).fn;
      return { type: T_BOOL, nullable: true, refs: union(x.refs, a.refs), isConst: x.isConst && a.isConst, fn: (r) => { const v = fa(r); return isNull(v) ? null : decide(fx(r), read(v), cmp); } };
    }
    const items = node.array.items.map((n) => bindExpr(n, scope, e));
    let elem = null;
    for (const it of items) elem = unify(elem, it.type, profile, range);
    const cmp = comparator(x.type, elem || T_NULL, profile, range).fn, fns = items.map((it) => wrapCast(it, elem || T_NULL, profile, range));
    return { type: T_BOOL, nullable: true, refs: union(x.refs, ...items.map((it) => it.refs)), isConst: x.isConst && items.every((it) => it.isConst), fn: (r) => decide(fx(r), fns.map((f) => f(r)), cmp) };
  }
  const res = e.subResults && e.subResults.get(node.query);
  if (!res) throw new SqlRefusal("quantified", range, "the subquery was not evaluated before binding");
  if (res.cols.length !== 1) throw err("subquery has too many columns", "subquery", range);
  const col = res.cols[0], cmp = comparator(x.type, col.type || T_STRING, profile, range).fn;
  if (res.correlated) ex_sameRows(res, scope, range);
  const every = res.correlated ? null : Array.from({ length: res.n }, (_v, i) => i);
  return { type: T_BOOL, nullable: true, refs: res.correlated ? union(x.refs, res.refs) : x.refs, isConst: x.isConst && !res.correlated, fn: (r) => {
    const rows = every || res.bucket(r);
    return decide(rows.length ? fx(r) : null, rows.map((i) => col.rows[i]), cmp);
  } };
}

function bindIn(node, scope, e, profile, range) {
  /* a row IN a list of rows is the rows' equalities joined by OR (and NOT IN its negation), as PostgreSQL expands it */
  if (node.expr.kind === "row") {
    if (node.query) return bindRowIn(node, scope, e, profile, range);
    const any = node.list.map((it) => ({ kind: "binary", op: "=", left: node.expr, right: it, range })).reduce((a, b) => ({ kind: "binary", op: "or", left: a, right: b, range }));
    return bindExpr(node.negated ? { kind: "unary", op: "not", operand: any, range } : any, scope, e);
  }
  const x = bindExpr(node.expr, scope, e);
  const fx = x.fn, neg = !!node.negated;
  if (node.query) {
    const res = e.subResults && e.subResults.get(node.query);
    if (!res) throw new SqlRefusal("IN (subquery)", range, "the subquery was not evaluated before binding");
    if (res.cols.length !== 1) throw err("subquery has too many columns", "subquery", range);
    const col = res.cols[0], ty = col.type || T_STRING;
    const cmp = comparator(x.type, ty, profile, range);
    const keyType = keyTypeOf(cmp.type, profile);
    const readL = x.type.t === keyType.t && !x.type.unknown ? (v) => v : castFn(x.type, keyType, profile, range);
    const readR = ty.t === keyType.t ? (v) => v : castFn(ty, keyType, profile, range);
    /* the values of some rows of the subquery as a set; `x IN (no rows)` is false, and NOT IN true, even when x is NULL */
    const setOf = (rows) => {
      const set = new Set();
      let hasNull = false;
      for (const i of rows) { const v = col.rows[i]; if (isNull(v)) hasNull = true; else set.add(valueKey(readR(v), keyType)); }
      return { set, hasNull, empty: rows.length === 0 };
    };
    const test = (s3, r) => {
      if (s3.empty) return !!neg;
      const v = fx(r);
      if (isNull(v)) return null;
      const res3 = s3.set.has(valueKey(readL(v), keyType)) ? true : s3.hasNull ? null : false;
      return neg ? not3(res3) : res3;
    };
    if (res.correlated) {
      ex_sameRows(res, scope, range);
      const sets = new WeakMap();
      return { type: T_BOOL, nullable: true, refs: union(x.refs, res.refs), isConst: false, fn: (r) => {
        const b = res.bucket(r);
        let s3 = sets.get(b);
        if (!s3) { s3 = setOf(b); sets.set(b, s3); }
        return test(s3, r);
      } };
    }
    const all = setOf(Array.from({ length: res.n }, (_v, i) => i));
    return { type: T_BOOL, nullable: true, refs: x.refs, isConst: x.isConst && all.empty, fn: (r) => test(all, r) };
  }
  /* IN (a, b, ...) is x = a OR x = b ...: the list is read at one common type with x, as PostgreSQL resolves it */
  const items = (node.list || []).map((n) => bindExpr(n, scope, e));
  /* each item must compare with x: text IN (1, 2) is PostgreSQL's operator error, not a CASE's */
  for (const it of items) if (!x.type.unknown && !it.type.unknown) comparator(x.type, it.type, profile, range);
  let common = x.type;
  for (const it of items) common = unify(common, it.type, profile, range);
  const cmps = items.map((it) => comparator(x.type.unknown ? common : x.type, it.type.unknown ? common : it.type, profile, range).fn);
  const readX = x.type.unknown && common && !common.unknown ? castFn(T_STRING, common, profile, range) : (v) => v;
  const fns = items.map((it) => (it.type.unknown && common && !common.unknown ? wrapCast(it, common, profile, range) : it.fn));
  const refs = union(x.refs, ...items.map((it) => it.refs));
  return { type: T_BOOL, nullable: true, refs, isConst: x.isConst && items.every((it) => it.isConst), fn: (r) => {
    const v0 = fx(r);
    if (isNull(v0)) return null;
    const v = readX(v0);
    let sawNull = false;
    for (let i = 0; i < fns.length; i++) {
      const w = fns[i](r);
      if (isNull(w)) { sawNull = true; continue; }
      if (cmps[i](v, w) === 0) return !neg;
    }
    return sawNull ? null : !!neg;
  } };
}

function bindCase(node, scope, e, profile, range) {
  const operand = node.operand ? bindExpr(node.operand, scope, e) : null;
  /* folding stops at a WHEN that is constant true, and skips the arm of one that is constant false or NULL */
  let after = e;
  const whens = node.whens.map((w) => {
    const when = bindExpr(w.when, scope, after);
    /* CASE x WHEN v: constant when both are, as x = v */
    let k = !operand ? constValue(when) : undefined;
    if (operand && constValue(operand) !== undefined && constValue(when) !== undefined) {
      const a = constValue(operand), b = constValue(when);
      try { k = isNull(a) || isNull(b) ? null : comparator(operand.type, when.type, scope.profile, range).fn(a, b) === 0; } catch (_x) { k = undefined; }
    }
    const result = bindExpr(w.result, scope, k === false || k === null ? { ...after, lenient: true } : after);
    if (k === true) after = { ...after, lenient: true };
    return { when, result };
  });
  const elseB = node.else ? bindExpr(node.else, scope, after) : null;
  let type = null;
  for (const w of whens) type = unify(type, w.result.type, profile, range, "CASE");
  if (elseB) type = unify(type, elseB.type, profile, range, "CASE");
  /* NULLs and string literals alone make a text CASE, as PostgreSQL resolves them */
  if (!type || type.t === "null" || type.unknown) type = T_STRING;
  const conv = (b) => (b.type.t === type.t && !b.type.unknown && (type.t !== "decimal" || sameDecimal(b.type, type)) && (type.t !== "string" || !b.type.fixed === !type.fixed) ? b.fn : wrapCast(b, type, profile, range));
  const tests = operand
    ? whens.map((w) => { const cmp = comparator(operand.type, w.when.type, profile, range).fn; const f = w.when.fn; return (r, v) => { const t = f(r); return !isNull(t) && cmp(v, t) === 0; }; })
    : whens.map((w) => {
      const wt = w.when.type;
      if (wt.t !== "boolean" && wt.t !== "null" && !wt.unknown) throw err("argument of CASE/WHEN must be type boolean, not type " + typeText(wt), "type", w.when.range || range);
      const read = wt.unknown ? castFn(T_STRING, T_BOOL, profile, range) : (v) => v, f = w.when.fn;
      return (r) => { const v = f(r); return !isNull(v) && read(v) === true; };
    });
  const results = whens.map((w) => conv(w.result));
  const elseF = elseB ? conv(elseB) : () => null;
  const fo = operand ? operand.fn : null;
  const refs = union(operand ? operand.refs : null, ...whens.map((w) => w.when.refs), ...whens.map((w) => w.result.refs), elseB ? elseB.refs : null);
  const isConst = (!operand || operand.isConst) && whens.every((w) => w.when.isConst && w.result.isConst) && (!elseB || elseB.isConst);
  return { type, nullable: true, refs, isConst, fn: (r) => {
    if (fo) { const v = fo(r); if (isNull(v)) return elseF(r); for (let i = 0; i < tests.length; i++) if (tests[i](r, v)) return results[i](r); return elseF(r); }
    for (let i = 0; i < tests.length; i++) if (tests[i](r)) return results[i](r);
    return elseF(r);
  } };
}
/** The common type of two values that must become one (CASE, COALESCE, UNION, VALUES); PostgreSQL's error when there is none. */
export function unify(a, b, profile, range, what) {
  if (!a) return b;
  const c = commonType(a, b, profile);
  if (!c) throw err((what || "CASE") + " types " + typeText(a) + " and " + typeText(b) + " cannot be matched", "type", range);
  return c;
}
/** A bound expression cast to another type, nulls passed through. */
export function wrapCast(b, type, profile, range) {
  if (b.type.t === "null") return () => null;
  const f = castFn(b.type, type, profile, range), g = b.fn;
  /* a string literal is read as its type when the statement is read, not row by row: a bad one is an error over no rows too */
  if (b.type.unknown && b.isConst) { const v = g(0); const c = isNull(v) ? null : f(v); return () => c; }
  return (r) => { const v = g(r); return isNull(v) ? null : f(v); };
}
/** Binds `node` and returns a bound expression coerced to `type`. */
export function bindAs(node, scope, e, type) {
  const b = bindExpr(node, scope, e);
  if (b.type.t === type.t && !b.type.unknown && (type.t !== "decimal" || sameDecimal(b.type, type))) return b;
  return { ...b, type, fn: wrapCast(b, type, scope.profile, node.range) };
}

function bindCall(node, scope, e, profile, range) {
  const name = String(node.name).toUpperCase();
  /* clauses of a call the model reads and this engine does not run: refused by name, never run without them */
  if (node.argNames && node.argNames.some((n) => n !== null && n !== undefined)) throw new SqlRefusal("named arguments", range, "named arguments (name => value) are not run");
  if (node.filter && !EX_AGGS[name]) throw err("FILTER specified, but " + node.name + " is not an aggregate function", "aggregate", range);
  if (node.filter && node.over) throw new SqlRefusal("aggregate-filter", range, "FILTER (WHERE ...) on a window aggregate is not run yet");
  if (node.orderBy && node.over) throw new SqlRefusal("aggregate-order", range, "ORDER BY inside a window aggregate's call is not run");
  if (node.withinGroup) {
    /* PERCENTILE_CONT(p) / PERCENTILE_DISC(p) WITHIN GROUP (ORDER BY x [DESC]): the percentile p of x, counted from the
       top when the order is descending; any other ordered-set aggregate is refused by name */
    const wg = node.withinGroup;
    /* a parse-analysis error in PostgreSQL (42601), whatever the function */
    if (node.orderBy && node.orderBy.length) throw err("cannot use multiple ORDER BY clauses with WITHIN GROUP", "syntax", range);
    const ordered = name === "PERCENTILE_CONT" || name === "PERCENTILE_DISC" ? 1 : name === "MODE" ? 0 : -1;
    if (ordered < 0 || wg.length !== 1 || node.args.length !== ordered || node.over || node.distinct) throw new SqlRefusal("within-group", range, "WITHIN GROUP (ORDER BY ...) runs for PERCENTILE_CONT, PERCENTILE_DISC and MODE over one key, not " + node.name);
    const desc = wg[0].direction === "desc", base = EX_AGGS[name];
    const agg = desc ? { ...base, init: (...a) => ({ ...base.init(...a), desc: true }) } : base;
    return bindAggCall({ ...node, name: desc ? name + "_DESC" : name, withinGroup: undefined, args: [wg[0].expr, ...node.args] }, name, agg, scope, e, profile, range);
  }
  if (name === "PERCENTILE_CONT" || name === "PERCENTILE_DISC" || name === "MODE") throw err("WITHIN GROUP is required for ordered-set aggregate " + String(node.name).toLowerCase(), "aggregate", range);
  if (node.nulls === "ignore") throw new SqlRefusal("ignore-nulls", range, "IGNORE NULLS is not PostgreSQL");
  if (node.over && node.over.name) throw new SqlRefusal("named-window", range, "a named window is resolved before binding; this one was not");
  if (name === "GROUPING" && !node.over) return bindGrouping(node, name, scope, e, profile, range);
  const agg = EX_AGGS[name];
  if (node.over) return bindWindowCall(node, name, scope, e, profile, range);
  if ((agg && agg.windowOnly) || EX_WINDOWS[name]) throw err("window function " + String(node.name).toLowerCase() + " requires an OVER clause", "window", range);
  if (agg) return bindAggCall(node, name, agg, scope, e, profile, range);
  if (node.distinct || node.star || node.orderBy) throw err((node.distinct ? "DISTINCT" : node.star ? "*" : "ORDER BY") + " specified, but " + node.name + " is not an aggregate function", "aggregate", range);
  const spec = EX_FUNCS[name];
  if (!spec) throw new SqlRefusal("function " + node.name, range, "the function " + node.name + " is not run here yet");
  /* a set-returning function runs where a set is read (a function in FROM, or a whole select-list item, which the
     executor reads as one: env.setReturning); its arguments are values */
  if (spec.set && !e.setReturning) throw new SqlRefusal("function " + node.name, range, String(node.name).toLowerCase() + " returns a set of rows: it runs in FROM, or in a select list outside CASE, COALESCE and an aggregate");
  /* COALESCE's arguments after a non-null constant are not folded */
  let argEnv = e.setReturning ? { ...e, setReturning: false } : e;
  const args = node.args.map((a) => {
    const b = bindExpr(a, scope, argEnv);
    if (name === "COALESCE" && constValue(b) !== undefined && constValue(b) !== null) argEnv = { ...argEnv, lenient: true };
    return b;
  });
  if (spec.arity && !spec.arity.includes(args.length) && !(spec.arity.includes(-1) && args.length >= (spec.min || 0))) throw err("function " + String(node.name).toLowerCase() + "(" + args.map((a) => (a.type.unknown ? "unknown" : typeText(a.type))).join(", ") + ") does not exist", "arity", range);
  const built = spec.build(args.map((a) => a.type), profile, { range, name: node.name, args, env: e, scope });
  const fns = args.map((a) => a.fn);
  const refs = union(...args.map((a) => a.refs));
  const isConst = args.every((a) => a.isConst) && !spec.volatile && !spec.set;
  const nullIn = spec.nullIn !== "custom";
  let fn;
  if (built.fn) {
    const f = built.fn;
    if (nullIn) {
      if (fns.length === 1) { const g = fns[0]; fn = (r) => { const v = g(r); return isNull(v) ? null : f(v); }; }
      else if (fns.length === 2) { const g = fns[0], h = fns[1]; fn = (r) => { const a = g(r); if (isNull(a)) return null; const b = h(r); if (isNull(b)) return null; return f(a, b); }; }
      else fn = (r) => { const vals = new Array(fns.length); for (let i = 0; i < fns.length; i++) { const v = fns[i](r); if (isNull(v)) return null; vals[i] = v; } return f(...vals); };
    } else fn = (r) => f(...fns.map((g) => g(r)));
  } else fn = built.row(fns);
  if (isConst) { try { const v = fn(0); return constant(built.type, v); } catch (x) { return folded(x, node, e, { type: built.type, fn, nullable: true, refs, isConst }); } }
  return { type: built.type, fn, nullable: true, refs, isConst, ...(spec.set ? { set: true } : {}) };
}

/**
 * GROUPING(a, b, ...): one bit per argument, the first highest, set in a row where the grouping set leaves that key out
 * (its NULL is a subtotal's); under a plain GROUP BY every bit is 0. The executor keeps each row's set as a bitmask
 * column (`groupingCol`, bit i for key i left out).
 */
function bindGrouping(node, _name, scope, e, _profile, range) {
  const type = T_INT;
  if (e.mode === "collect") return { type, fn: () => { throw err("GROUPING evaluated before the group phase", "internal", range); }, nullable: false, refs: new Set(), isConst: false };
  if (e.mode !== "post" || !e.groupKeys) throw err("arguments to GROUPING must be grouping expressions of the associated query level", "grouping", range);
  if (!node.args.length || node.args.length > 31) throw err("GROUPING must have fewer than 32 arguments", "arity", range);
  const keys = node.args.map((a) => {
    const sig = nodeSig(a);
    const k = e.groupKeys.findIndex((g) => g.sig === sig || (g.altSigs && g.altSigs.includes(sig)));
    if (k < 0) throw err("arguments to GROUPING must be grouping expressions of the associated query level", "grouping", a.range || range);
    return k;
  });
  if (e.groupingCol === undefined) return constant(type, 0);
  const col = e.groupingCol;
  const n = keys.length;
  return { type, nullable: false, refs: new Set([col]), isConst: false, fn: (r) => {
    const mask = scope.rel.cols[col].rows[r];
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + (Math.floor(mask / 2 ** keys[i]) % 2);
    return v;
  } };
}

function bindAggCall(node, name, agg, scope, e, profile, range) {
  const sig = nodeSig(node);
  if (e.mode === "post") {
    const slot = e.aggSlots && e.aggSlots.get(sig);
    if (slot === undefined) throw new SqlRefusal("aggregate", range, "the aggregate " + node.name + " was not computed for this select");
    return columnRef(scope, slot, range);
  }
  if (e.mode !== "collect") throw new SqlRefusal("aggregate", range, "an aggregate function is not allowed here");
  const inner = { ...e, mode: "scalar" };
  const row = lateralRowOf(scope), readsBefore = row ? row.lateralReads || 0 : 0;
  const args = node.star ? [] : node.args.map((a) => bindExpr(a, scope, inner));
  /* an aggregate whose arguments read only the row a LATERAL item runs for belongs to the query that row is of, and
     PostgreSQL refuses it there (it is in that query's FROM) */
  if (row && (row.lateralReads || 0) > readsBefore && args.every((a) => !a.refs.size)) throw err("aggregate functions are not allowed in FROM clause of their own query level", "aggregate", range);
  if (node.star && name !== "COUNT") throw err(node.name + "(*) must be used to call a parameterless aggregate function", "aggregate", range);
  if (name === "COUNT" && !node.star && !node.args.length) throw err("count(*) must be used to call a parameterless aggregate function", "aggregate", range);
  /* DISTINCT with an ORDER BY of its own: each ORDER BY expression must be one of the arguments */
  if (node.distinct && node.orderBy && node.orderBy.some((o) => !node.args.some((a) => nodeSig(a) === nodeSig(o.expr)))) throw err("in an aggregate with DISTINCT, ORDER BY expressions must appear in argument list", "aggregate", range);
  const type = agg.type(args.map((a) => a.type), profile, { distinct: !!node.distinct, star: !!node.star, range, name: node.name });
  /* FILTER (WHERE c): only rows where c is true are fed to the aggregate */
  const filter = node.filter ? bindExpr(node.filter, scope, inner) : null;
  if (filter && filter.type.t !== "boolean" && filter.type.t !== "null") throw err("argument of FILTER must be type boolean, not type " + typeText(filter.type), "type", range);
  /* string_agg(x, ',' ORDER BY y): the rows are fed in that order */
  let order = node.orderBy ? node.orderBy.map((o) => ({ ...bindExpr(o.expr, scope, inner), direction: o.direction || "asc", nulls: o.nulls || null })) : null;
  /* a DISTINCT aggregate sorts its input to find the duplicates: an order-sensitive one (array_agg, string_agg) gives
     its values in that order */
  if (!order && node.distinct && agg.ordered) order = args.slice(0, 1).map((a) => ({ ...a, direction: "asc", nulls: null }));
  const entry = { sig, name, node, args, type, distinct: !!node.distinct, star: !!node.star, agg, filter, order };
  e.aggs.push(entry);
  return { type, fn: () => { throw err("aggregate evaluated before the group phase", "internal", range); }, nullable: true, refs: union(...args.map((a) => a.refs)), isConst: false, aggregate: entry };
}

/**
 * A window's frame, from the front-end's `frameSpec`, checked as PostgreSQL checks it: a bound cannot start at UNBOUNDED
 * FOLLOWING or end at UNBOUNDED PRECEDING, one that starts at FOLLOWING cannot end before it, a ROWS or GROUPS offset is
 * a non-negative whole number (a frame whose offsets leave it empty is empty, not an error), GROUPS needs an ORDER BY,
 * and a RANGE offset needs exactly one ORDER BY key of a type it can be added to (a number to a number, whole days to a
 * date). EXCLUDE CURRENT ROW, GROUP or TIES takes the current row, its peers, or its peers but itself out of the frame.
 * Bounds are { kind: "unbounded" | "preceding" | "current" | "following" | "unboundedF", n }; a ROWS offset counts rows,
 * a GROUPS offset peer groups, and a RANGE offset over a date is in milliseconds, as dates are held.
 */
function windowFrame(over, orderBy, scope, e, range) {
  const spec = over.frameSpec;
  if (!spec) {
    if (over.frame) throw new SqlRefusal("window frame", range, "the window frame '" + over.frame + "' is not understood");
    return orderBy.length ? { unit: "range", start: { kind: "unbounded" }, end: { kind: "current" }, exclude: null } : { unit: "rows", start: { kind: "unbounded" }, end: { kind: "unboundedF" }, exclude: null };
  }
  const EXCLUDE = { "current row": "current", group: "group", ties: "ties", "no others": null };
  if (spec.exclude && !(spec.exclude in EXCLUDE)) throw new SqlRefusal("window frame", range, "EXCLUDE " + String(spec.exclude).toUpperCase() + " is not run");
  const exclude = spec.exclude ? EXCLUDE[spec.exclude] : null;
  const bad = (msg, code) => err(msg, code || "window-frame", range);
  if (spec.unit === "groups" && !orderBy.length) throw bad("GROUPS mode requires an ORDER BY clause");
  const KIND = { unboundedPreceding: "unbounded", preceding: "preceding", currentRow: "current", following: "following", unboundedFollowing: "unboundedF" };
  const bound = (b, side) => {
    const kind = KIND[b.kind];
    if (!kind) throw new SqlRefusal("window frame", range, "the frame bound " + b.kind + " is not run");
    if (kind !== "preceding" && kind !== "following") return { kind };
    const off = bindExpr(b.offset, scope, { ...e, mode: "scalar", windows: null });
    if (!off.isConst) throw bad("argument of " + spec.unit.toUpperCase() + " must not contain variables");
    const n = off.fn(0);
    if (isNull(n)) throw bad("frame " + side + " offset must not be null");
    return { kind, n, type: off.type, side };
  };
  const start = bound(spec.start, "starting"), end = spec.end ? bound(spec.end, "ending") : { kind: "current" };
  if (start.kind === "unboundedF") throw bad("a window frame cannot start at UNBOUNDED FOLLOWING");
  if (end.kind === "unbounded") throw bad("a window frame cannot end at UNBOUNDED PRECEDING");
  const offsets = [start, end].filter((b) => b.type);
  let keyKind = null;
  if (spec.unit === "rows" || spec.unit === "groups") {
    /* the offset is read as a bigint, as an assignment cast reads it: a numeric rounds half away from zero, a double to
       the nearest even, an unknown literal as its text */
    for (const b of offsets) {
      const t = b.type;
      if (t.unknown) b.n = Number(castFn(T_STRING, T_BIGINT, scope.profile, range)(b.n));
      else if (isIntegerType(t)) b.n = Number(b.n);
      else if (t.t === "decimal") { const x = Number(b.n); b.n = Math.sign(x) * Math.round(Math.abs(x)); }
      else if (t.t === "double" || t.t === "float") { const x = Number(b.n), r = Math.round(x); b.n = Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r; }
      else throw bad("argument of " + spec.unit.toUpperCase() + " must be type bigint, not type " + typeText(t));
      if (b.n < 0) throw bad("frame " + b.side + " offset must not be negative");
    }
  } else if (offsets.length) {
    if (!orderBy.length) throw bad("a RANGE frame with an offset needs an ORDER BY");
    if (orderBy.length > 1) throw bad("a RANGE frame with an offset needs exactly one ORDER BY key");
    const kt = orderBy[0].type;
    const unsupported = (b) => bad("RANGE with offset PRECEDING/FOLLOWING is not supported for column type " + typeText(kt) + " and offset type " + typeText(b.type));
    if (isNumericType(kt)) {
      keyKind = "number";
      for (const b of offsets) {
        /* an unknown literal offset is read as the key's type ('inf' over a double precision key is Infinity) */
        if (b.type.unknown) { b.n = castFn(T_STRING, kt, scope.profile, range)(b.n); b.type = kt; }
        if (!isNumericType(b.type)) throw unsupported(b);
        /* numeric's in_range takes a numeric offset only */
        if (kt.t === "decimal" && (b.type.t === "double" || b.type.t === "float")) throw unsupported(b);
        b.n = Number(b.n);
      }
    } else if (kt.t === "date") {
      keyKind = "date";
      for (const b of offsets) {
        /* an interval of whole days (RANGE INTERVAL '5' DAY PRECEDING) */
        if (b.type.t !== "interval") throw unsupported(b);
        if (b.n.months || b.n.ms) throw new SqlRefusal("window frame", range, "a RANGE frame over a date with an interval of months or hours is not run yet");
        b.n = b.n.days * DAY_MS;
      }
    } else if (kt.t === "timestamp" && offsets.every((b) => b.type.t === "interval")) throw new SqlRefusal("window frame", range, "a RANGE frame over a TIMESTAMP key is not run yet");
    else throw bad("a RANGE frame with an offset needs a numeric or date ORDER BY key, not " + typeText(kt));
  }
  /* PostgreSQL checks the kinds of the bounds, not their offsets: a frame that starts after it ends is empty */
  if (start.kind === "following" && (end.kind === "current" || end.kind === "preceding")) throw bad("frame starting from following row cannot have preceding rows");
  if (start.kind === "current" && end.kind === "preceding") throw bad("frame starting from current row cannot have preceding rows");
  /* a negative or NaN RANGE offset is refused when a row is compared with it, so only over rows */
  const invalid = keyKind && offsets.some((b) => b.n < 0 || Number.isNaN(b.n)) ? "invalid preceding or following size in window function" : null;
  return { unit: spec.unit, start, end, keyKind, exclude, invalid };
}
function bindWindowCall(node, name, scope, e, profile, range) {
  const sig = nodeSig(node);
  if (e.mode === "post" && e.windowSlots) {
    const slot = e.windowSlots.get(sig);
    if (slot !== undefined) return columnRef(scope, slot, range);
  }
  if (e.mode !== "collect" && e.mode !== "post") throw new SqlRefusal("window function", range, "a window function is not allowed here");
  if (!e.windows) throw new SqlRefusal("window function", range, "window functions are not run in this position");
  /* a window's arguments may hold aggregates (RANK() OVER (ORDER BY SUM(b))): collect them in the collect pass, read their slots in the post pass */
  const inner = { ...e, mode: e.mode === "post" ? "post" : "collect", windows: null };
  const win = EX_WINDOWS[name] || (EX_AGGS[name] ? { aggregate: EX_AGGS[name] } : null);
  if (!win) throw new SqlRefusal("window function " + node.name, range, "the window function " + node.name + " is not run yet");
  if (name === "COUNT" && !node.star && !node.args.length) throw err("count(*) must be used to call a parameterless aggregate function", "aggregate", range);
  const args = node.star ? [] : node.args.map((a) => bindExpr(a, scope, inner));
  const partitionBy = (node.over.partitionBy || []).map((p) => bindExpr(p, scope, inner));
  const orderBy = (node.over.orderBy || []).map((o) => ({ ...bindExpr(o.expr, scope, inner), direction: o.direction || "asc", nulls: o.nulls || null }));
  const type = win.aggregate ? win.aggregate.type(args.map((a) => a.type), profile, { distinct: !!node.distinct, star: !!node.star, range, name: node.name }) : win.type(args.map((a) => a.type), profile, { range, name: node.name, orderBy });
  const frame = windowFrame(node.over, orderBy, scope, inner, range);
  const entry = { sig, name, node, args, partitionBy, orderBy, frame, type, win, distinct: !!node.distinct, star: !!node.star };
  e.windows.push(entry);
  return { type, fn: () => { throw err("window evaluated before the window phase", "internal", range); }, nullable: true, refs: union(...args.map((a) => a.refs), ...partitionBy.map((a) => a.refs), ...orderBy.map((a) => a.refs)), isConst: false, window: entry };
}

/* the comparison operators a leaf takes, and the operator with its sides swapped (`3 < x` is `x > 3`) */
const PRED_OPS = { "=": "eq", "==": "eq", "<>": "ne", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge" };
const PRED_FLIP = { eq: "eq", ne: "ne", lt: "gt", le: "ge", gt: "lt", ge: "le" };

/** The scope's own column a node names directly (not an outer query's), or null. */
function predColumn(node, scope) {
  if (!node || node.kind !== "column") return null;
  let entry;
  try { entry = scopeColumn(scope, node.name, node.qualifier, node.quoted, node.range); } catch (_e) { return null; }
  if (entry.outerScope) return null;
  const col = scope.rel && scope.rel.cols ? scope.rel.cols[entry.ci] : null;
  return col ? { ci: entry.ci, type: entry.type, spec: col.spec || null } : null;
}

/** A constant node's type and value, or null where it is not one (or computing it raises: the row test raises it). */
function predConstant(node, scope, e) {
  try {
    const b = bindExpr(node, scope, e);
    if (!b.isConst || (b.refs && b.refs.size)) return null;
    const v = b.fn(0);
    return { type: b.type, value: v === undefined ? null : v };
  } catch (_e) {
    return null;
  }
}

/**
 * How the kernels compare a column with constants as `comparator` does under PostgreSQL's rules, or null where they do
 * not follow it: text with text by code point (a char(n) compares without its blanks: that stays with JS), numbers as
 * doubles in PostgreSQL's order (NaN equal to NaN and above every number), integers with integers exactly, dates and
 * times as milliseconds, booleans. A string literal of no type yet (PostgreSQL's unknown) is read as the column's type
 * once, here, as comparator reads it for each row; where that raises, the row test raises it.
 */
function predCompare(col, constType, values, profile) {
  const ct = col.type, spec = col.spec;
  if (!spec || spec.nested || ct.unknown) return null;
  if (constType.unknown && ct.t !== "string") {
    try {
      const read = castFn(T_STRING, ct, profile, null);
      values = values.map((v) => read(v));
    } catch (_e) {
      return null;
    }
    constType = ct;
  }
  if (ct.t === "string" && constType.t === "string") {
    if (spec.kind !== "string" || !spec.utf8 || ct.fixed || constType.fixed) return null;
    const lits = values.map((v) => String(v));
    return lits.every(textExact) ? { type: "text", lits } : null;
  }
  if (isNumericType(ct) && isNumericType(constType)) {
    if (ct.t === "decimal" || spec.kind !== "number" || !spec.identity) return null;
    if (ct.t === "double" || ct.t === "float" || constType.t === "double" || constType.t === "float") {
      return { type: "num", lits: values.map((v) => toDouble(v)), total: true, exact: null, transform: { kind: "none", k: 0 } };
    }
    if (constType.t === "decimal") return null;
    const big = values.map((v) => (typeof v === "bigint" ? v : Number.isSafeInteger(v) ? BigInt(v) : null));
    if (big.some((v) => v === null || v < -(2n ** 63n) || v >= 2n ** 63n)) return null;
    return { type: "num", lits: big, total: false, exact: "i64", transform: null };
  }
  if (isTemporalType(ct) && isTemporalType(constType) && (ct.t === constType.t || (ct.t !== "time" && constType.t !== "time"))) {
    const transform = specNumberTransform(spec);
    if (!transform || values.some((v) => typeof v !== "number" || v !== v)) return null;
    return { type: "num", lits: values, total: false, exact: null, transform };
  }
  if (ct.t === "boolean" && constType.t === "boolean" && spec.kind === "bool") return { type: "bool" };
  return null;
}

/* SQL's order puts NaN above every number and equal to itself: a comparison with a NaN literal is one of these */
const PRED_NAN_OP = { eq: "isnan", ne: "notnan", lt: "notnan", le: "all", gt: "none", ge: "isnan" };

/** A comparison leaf's kernel: column `col` op the constants. */
function predCompareKernel(col, op, constType, values, profile) {
  if (values.some((v) => v === null || v === undefined)) return op === "in" ? null : { type: "unknown" };
  const k = predCompare(col, constType, values, profile);
  if (!k || k.type === "bool") return k;
  if (k.type === "num" && k.total && op !== "in") {
    const nan = k.lits.some((v) => v !== v);
    if (nan) {
      if (op === "between") return null;
      return { ...k, op: PRED_NAN_OP[op], lits: [0] };
    }
  }
  return { ...k, op };
}

/** The test of `node` over a one-row column `ci` holding a value: a leaf's test of a dictionary entry. */
function predValueTest(node, scope, e, ci) {
  const holder = [null];
  const cols = scope.rel.cols.slice();
  cols[ci] = { ...cols[ci], rows: holder };
  const probe = { ...scope, rel: { ...scope.rel, cols, n: 1 } };
  const f = bindExpr(node, probe, e).fn;
  return (v) => { holder[0] = v; return f(0); };
}

/** One predicate node as a program tree: AND / OR / NOT kept, everything else a leaf (with a kernel where it can). */
function predTree(node, scope, e, strict) {
  const profile = scope.profile;
  const op = node.kind === "binary" ? String(node.op).toLowerCase() : null;
  if (op === "and" || op === "or") {
    const args = [];
    const flat = (n) => { if (n.kind === "binary" && String(n.op).toLowerCase() === op) { flat(n.left); flat(n.right); } else args.push(n); };
    flat(node);
    const parts = args.map((a) => predTree(a, scope, e, false));
    return op === "and" ? predAnd(parts, strict) : predOr(parts);
  }
  if (node.kind === "unary" && node.op === "not") return predNot(predTree(node.operand, scope, e, false));
  if ((node.kind === "between" || node.kind === "like" || (node.kind === "in" && !node.query)) && node.negated) {
    return predNot(predTree({ ...node, negated: false }, scope, e, false));
  }
  const bound = bindExpr(node, scope, e);
  const leaf = (col, kernel) => (col && kernel ? predLeaf(col.ci, kernel, bound.fn, predValueTest(node, scope, e, col.ci)) : predLeaf(-1, null, bound.fn, null));
  if (node.kind === "isNull") {
    const col = predColumn(node.expr, scope);
    return leaf(col, col && col.spec && !col.spec.nested ? { type: "null", negated: !!node.negated } : null);
  }
  if (node.kind === "binary" && PRED_OPS[op]) {
    let col = predColumn(node.left, scope), other = node.right, cop = PRED_OPS[op];
    if (!col) { col = predColumn(node.right, scope); other = node.left; cop = PRED_FLIP[cop]; }
    const c = col ? predConstant(other, scope, e) : null;
    return leaf(col, c ? predCompareKernel(col, cop, c.type, [c.value], profile) : null);
  }
  if (node.kind === "between") {
    if (node.symmetric) return leaf(null, null);
    const col = predColumn(node.expr, scope), lo = col && predConstant(node.low, scope, e), hi = col && predConstant(node.high, scope, e);
    if (!lo || !hi || lo.value === null || hi.value === null) return leaf(null, null);
    const a = predCompareKernel(col, "between", lo.type, [lo.value], profile), b = predCompareKernel(col, "between", hi.type, [hi.value], profile);
    const same = a && b && a.type === b.type && a.type !== "bool" && a.exact === b.exact && a.total === b.total;
    return leaf(col, same ? { ...a, lits: [a.lits[0], b.lits[0]] } : null);
  }
  if (node.kind === "in" && !node.query) {
    const col = predColumn(node.expr, scope);
    const items = col ? (node.list || []).map((n) => predConstant(n, scope, e)) : [];
    if (!col || items.some((x) => !x)) return leaf(null, null);
    /* a list of literals of no type yet and typed ones is read at their common type, which may not be the column's */
    if (items.some((x) => x.type.unknown) && !items.every((x) => x.type.unknown || x.value === null)) return leaf(null, null);
    const present = items.filter((x) => x.value !== null);
    const kinds = present.map((x) => predCompareKernel(col, "in", x.type, [x.value], profile));
    const first = kinds[0];
    const same = kinds.every((k) => k && first && k.type === first.type && k.type !== "bool" && k.exact === first.exact && k.total === first.total && k.padded === first.padded);
    if (!present.length || !same) return leaf(null, null);
    return leaf(col, { ...first, op: "in", lits: kinds.map((k) => k.lits[0]), missUnknown: present.length < items.length });
  }
  if (node.kind === "like") {
    if (node.syntax === "similar" || node.syntax === "regex") return leaf(null, null);
    const col = predColumn(node.expr, scope), pat = col && predConstant(node.pattern, scope, e);
    /* PostgreSQL's escape is a backslash unless ESCAPE says otherwise ('' for none) */
    const esc = node.escape ? predConstant(node.escape, scope, e) : { value: "\\" };
    if (!col || !pat || !esc || typeof pat.value !== "string" || typeof esc.value !== "string" || !col.spec || col.spec.kind !== "string" || !col.spec.utf8 || col.type.t !== "string") return leaf(null, null);
    const fold = !!node.insensitive || !profile.likeCaseSensitive;
    const text = String(pat.value);
    if (fold && !isAsciiText(text)) return leaf(null, null);
    const tokens = likeTokens(text, { escape: String(esc.value) || null, fold, trailingEscape: "refuse" });
    /* ILIKE folds case as Unicode does, which takes some non-ASCII letters to ASCII ones (K, the Kelvin sign, to k):
       a value with a non-ASCII character is left to JS */
    return leaf(col, tokens && { type: "text", op: "like", tokens, fold, asciiOnly: fold });
  }
  return leaf(null, null);
}

/**
 * A WHERE (or a conjunction of them) as a predicate program the kernels can run, or null where they would not
 * help: no part the kernels take, or more than one part only JS evaluates (each would be evaluated over every row in
 * turn, so an error two such parts raise could come in another order than the per-row evaluation raises it).
 * @param {object | object[]} where a predicate node, or conjuncts (AND-ed; `strict`: each read only where the ones
 *   before it were true, as the executor's residual WHERE reads them)
 * @param {object} scope
 * @param {object} [env]
 * @param {{strict?: boolean}} [opts]
 * @returns {import("../../../domain/predicates/index.js").PredProgram | null}
 */
export function bindPredicate(where, scope, env, opts = {}) {
  try {
    const e = env || {};
    const tree = Array.isArray(where) ? predAnd(where.map((c) => predTree(c, scope, e, false)), !!opts.strict) : predTree(where, scope, e, !!opts.strict);
    const program = predCompile(tree);
    return program.colNodes > 0 && program.jsNodes <= 1 ? program : null;
  } catch (_e) {
    return null;
  }
}
