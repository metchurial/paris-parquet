// The relational engine's shared vocabulary (P5, decisions 2 and 4): SQL types and
// their two-way map to the reader's column `spec`, the runtime values, exact
// decimals, three-valued logic and typed keys. Everything in application/engine/expressions/expr.js,
// application/engine/executor/plan.js, application/engine/executor/exec.js and application/engine/scripts/script.js speaks this; nothing here knows
// about the front-end's model or the page.

import { arrayShape } from "../../../domain/values/index.js";
import { utcFromParts } from "../../../infrastructure/parquet/bytes.js";
import { decimalString, fmtDatePart, fmtTimePart } from "../../../infrastructure/parquet/types.js";

/** A SQL type: { t, p?, s?, n?, utc?, elem? }. `t` names the family. */
export const SQL_T = ["null", "boolean", "smallint", "int", "bigint", "float", "double", "decimal", "string", "date", "time", "timestamp", "interval", "binary", "array"];
export const sqlType = (t, extra) => (extra ? { t, ...extra } : { t });
export const T_NULL = sqlType("null"), T_BOOL = sqlType("boolean"), T_INT = sqlType("int"), T_BIGINT = sqlType("bigint");
export const T_DOUBLE = sqlType("double"), T_STRING = sqlType("string"), T_DATE = sqlType("date"), T_TIME = sqlType("time");
export const T_TIMESTAMP = sqlType("timestamp"), T_INTERVAL = sqlType("interval"), T_BINARY = sqlType("binary");
export const decimalType = (p, s) => ({ t: "decimal", p, s });
/**
 * PostgreSQL's `numeric` with no precision or scale: every value carries its own scale (its text's digits after the
 * point), as PostgreSQL's dscale does, so `1.50 + 1` is 2.50 and `1/3` is 0.33333333333333333333. Arithmetic on
 * numbers of any decimal type gives one of these; a `numeric(p, s)` column or cast fixes the scale of its values.
 */
export const T_NUMERIC = Object.freeze({ t: "decimal", p: null, s: null });
/** True for `numeric` without a modifier (T_NUMERIC): the scale is the value's own. */
export const isFreeNumeric = (ty) => !!ty && ty.t === "decimal" && (ty.s === null || ty.s === undefined);

export const isNumericType = (ty) => ty.t === "smallint" || ty.t === "int" || ty.t === "bigint" || ty.t === "float" || ty.t === "double" || ty.t === "decimal";
export const isIntegerType = (ty) => ty.t === "smallint" || ty.t === "int" || ty.t === "bigint";
export const isTemporalType = (ty) => ty.t === "date" || ty.t === "time" || ty.t === "timestamp";
export const isStringType = (ty) => ty.t === "string";

const PG_TYPE_NAMES = { boolean: "boolean", smallint: "smallint", int: "integer", bigint: "bigint", float: "real", double: "double precision", string: "text", date: "date", time: "time", timestamp: "timestamp", interval: "interval", binary: "bytea", null: "unknown" };
/** A type as PostgreSQL names it: `numeric(10,2)`, `integer`, `timestamp with time zone`, `text[]`, ... */
export function typeText(ty) {
  if (!ty) return "?";
  if (ty.t === "decimal") return isFreeNumeric(ty) ? "numeric" : "numeric(" + ty.p + "," + ty.s + ")";
  if (ty.t === "array") return typeText(ty.elem || T_STRING) + "[]";
  if (ty.t === "record") return "record";
  if (ty.t === "string" && ty.n) return (ty.fixed ? "character(" : "character varying(") + ty.n + ")";
  if (ty.t === "string" && ty.fixed) return "character(1)";
  if (ty.t === "timestamp" && ty.utc) return "timestamp with time zone";
  return PG_TYPE_NAMES[ty.t] || ty.t;
}
/**
 * A type as PostgreSQL names an operator's argument in "operator does not exist" (format_type_be): no modifier
 * (`numeric`, `character varying`), the zone said for a time or timestamp, and `unknown` for a quoted literal not yet
 * given a type (and for NULL).
 */
export function argTypeText(ty) {
  if (!ty || ty.unknown || ty.t === "null") return "unknown";
  if (ty.t === "decimal") return "numeric";
  if (ty.t === "array") return argTypeText(ty.elem || T_STRING) + "[]";
  if (ty.t === "string" && (ty.n || ty.fixed)) return ty.fixed ? "character" : "character varying";
  if (ty.t === "timestamp" || ty.t === "time") return typeText(ty).replace(/^(timestamp|time)$/, "$1 without time zone");
  return typeText(ty);
}
/** PostgreSQL's operator behind LIKE, ILIKE and their NOT forms: ~~, ~~*, !~~, !~~*. */
export const likeOperator = (insensitive, negated) => (negated ? "!" : "") + "~~" + (insensitive ? "*" : "");

/** A row-locking clause as PostgreSQL names it in a message: FOR UPDATE, FOR NO KEY UPDATE, FOR SHARE, FOR KEY SHARE. */
export const lockingName = (strength) => "FOR " + String(strength).toUpperCase();
/** A model's row-locking clause as text: `FOR UPDATE OF orders NOWAIT`. */
export function lockingText(l) {
  const part = (x) => (typeof x === "string" ? x : x.name);
  const of = (l.of || []).map((n) => (Array.isArray(n) ? n.map(part).join(".") : part(n)));
  return lockingName(l.strength) + (of.length ? " OF " + of.join(", ") : "") + (l.wait ? " " + String(l.wait).toUpperCase() : "");
}
/** What the page says of a row-locking clause (or an isolation clause) it reads: a file has nothing to lock. */
export const lockingIgnored = (text) => '"' + text + '" is ignored: a file has no isolation level or locks';
/**
 * Why PostgreSQL refuses a row-locking clause on a query (CheckSelectLocking, 0A000), or null: the first of a set
 * operation, DISTINCT, GROUP BY, HAVING, aggregates and window functions the query has (`has`), in PostgreSQL's order.
 */
export function lockingConflict(strength, has) {
  const what = has.setop ? "UNION/INTERSECT/EXCEPT" : has.distinct ? "DISTINCT clause" : has.groupBy ? "GROUP BY clause"
    : has.having ? "HAVING clause" : has.aggregates ? "aggregate functions" : has.windows ? "window functions" : null;
  return what ? lockingName(strength) + " is not allowed with " + what : null;
}

/** The type of a scanned column, from the reader's spec (and its leaf when there is one). */
export function specToType(spec, leaf) {
  if (!spec) return T_STRING;
  if (spec.nested || spec.kind === "nested") return { t: "array", elem: { t: spec.elementKind === "number" ? "double" : spec.elementKind === "bool" ? "boolean" : "string" } };
  switch (spec.kind) {
    case "bool": return T_BOOL;
    case "string": return spec.interval ? T_INTERVAL : T_STRING;
    case "binary": return T_BINARY;
    case "temporal":
      if (spec.sub === "date") return T_DATE;
      if (spec.sub === "time") return T_TIME;
      return spec.utc ? { t: "timestamp", utc: true } : T_TIMESTAMP;
    case "number": {
      /* PostgreSQL's numeric without a precision or scale: each value keeps its own scale */
      if (spec.decimal && spec.free) return T_NUMERIC;
      if (spec.decimal) {
        const p = (leaf && (leaf.precision || (leaf.logical && leaf.logical.precision))) || spec.precision || 38;
        const s = (leaf && (leaf.scale ?? (leaf.logical && leaf.logical.scale))) ?? spec.scale ?? 0;
        return decimalType(p, s);
      }
      const label = spec.label || "";
      if (label === "int64" || label === "uint64" || label === "uint32" || label === "count" || spec.physical === "INT64") return T_BIGINT;
      if (label === "float" || label === "float16") return sqlType("float");
      if (label === "double") return T_DOUBLE;
      if (/^u?int(8|16)$/.test(label)) return sqlType("smallint");
      if (label === "int32" || spec.physical === "INT32" || /^u?int32$/.test(label)) return T_INT;
      if (spec.physical === "FLOAT") return sqlType("float");
      if (spec.physical === "DOUBLE" || spec.physical === "text") return T_DOUBLE;
      return T_DOUBLE;
    }
    default: return T_STRING;
  }
}

/** A reader spec for a computed column of the given type: what the grid, cards and export consume. */
export function typeToSpec(ty) {
  const id = (v) => v;
  switch (ty.t) {
    case "boolean": return { kind: "bool", label: "boolean", physical: "BOOLEAN", convert: id };
    case "smallint": return { kind: "number", label: "int16", physical: "INT32", convert: id };
    case "int": return { kind: "number", label: "int32", physical: "INT32", convert: id };
    case "bigint": return { kind: "number", label: "int64", physical: "INT64", convert: id };
    case "float": return { kind: "number", label: "float", physical: "FLOAT", convert: id };
    case "double": return { kind: "number", label: "double", physical: "DOUBLE", convert: id };
    /* a free numeric's scale is each value's own: no precision or scale to state (Save picks them from the values) */
    case "decimal": return isFreeNumeric(ty) ? { kind: "number", label: "numeric", physical: "FIXED_LEN_BYTE_ARRAY", decimal: true, free: true, convert: id }
      : { kind: "number", label: "decimal(" + ty.p + "," + ty.s + ")", physical: ty.p <= 9 ? "INT32" : ty.p <= 18 ? "INT64" : "FIXED_LEN_BYTE_ARRAY", decimal: true, precision: ty.p, scale: ty.s, convert: id };
    case "date": return { kind: "temporal", sub: "date", label: "date", physical: "INT32", convert: id };
    case "time": return { kind: "temporal", sub: "time", label: "time[us]", physical: "INT64", convert: id };
    case "timestamp": return { kind: "temporal", sub: "timestamp", utc: !!ty.utc, label: "timestamp[us" + (ty.utc ? ", UTC" : "") + "]", physical: "INT64", convert: id };
    case "interval": return { kind: "string", label: "interval", physical: "BYTE_ARRAY", convert: id, interval: true };
    case "binary": return { kind: "binary", label: "binary", physical: "BYTE_ARRAY", convert: id };
    case "array": return { kind: "nested", nested: true, elementKind: "string", label: "list<...>", physical: "BYTE_ARRAY", convert: id };
    case "record": return { kind: "nested", nested: true, elementKind: "string", label: "record", physical: "BYTE_ARRAY", convert: id };
    default: return { kind: "string", label: "string", physical: "BYTE_ARRAY", convert: id };
  }
}

/**
 * The front-end's SqlType (`{ name, precision, scale, length, fixed, withTimeZone, element }`, read from PostgreSQL text)
 * as an engine type: `numeric` without a modifier is free (T_NUMERIC), `numeric(p)` is `numeric(p,0)`, `varchar(n)` and
 * `char(n)` keep their length (`fixed` for char), `timestamptz` is a timestamp with `utc`. Null for a type the engine has
 * no values for (`bit`, `json`, `time with time zone`, ...), which the caller refuses by name.
 */
export function modelTypeToType(mt) {
  const name = String((mt && mt.name) || "").toLowerCase();
  switch (name) {
    case "integer": case "int": return T_INT;
    case "smallint": return sqlType("smallint");
    case "bigint": return T_BIGINT;
    case "decimal": case "numeric": {
      const p = mt.precision ?? (mt.args && mt.args[0]);
      if (p === undefined || p === null) return T_NUMERIC;
      return decimalType(p, mt.scale ?? (mt.args && mt.args[1]) ?? 0);
    }
    case "double": return T_DOUBLE;
    case "real": return sqlType("float");
    case "string": case "varchar": case "char": case "text": case "character": {
      const fixed = !!mt.fixed || name === "char" || name === "character";
      /* PostgreSQL's bare `char` / `character` is char(1) */
      const n = mt.length || (fixed ? 1 : 0);
      return n || fixed ? { t: "string", ...(n ? { n } : {}), ...(fixed ? { fixed: true } : {}) } : T_STRING;
    }
    case "boolean": return T_BOOL;
    case "date": return T_DATE;
    case "time": return mt.withTimeZone ? null : T_TIME;
    case "timestamp": return mt.withTimeZone ? { t: "timestamp", utc: true } : T_TIMESTAMP;
    case "binary": return T_BINARY;
    case "interval": return T_INTERVAL;
    case "array": { const e = mt.element || (mt.args && mt.args[0]); const elem = e ? modelTypeToType(e) : null; return elem ? { t: "array", elem } : null; }
    default: return null;
  }
}

export const isNull = (v) => v === null || v === undefined;

/** Three-valued logic. Values are true, false or null. */
export const and3 = (a, b) => (a === false || b === false ? false : a === true && b === true ? true : null);
export const or3 = (a, b) => (a === true || b === true ? true : a === false && b === false ? false : null);
export const not3 = (a) => (a === null || a === undefined ? null : !a);

export const SAFE = 9007199254740991;

/** An integer result as a number when it is safe, else a BigInt (the reader's rule for INT64). */
export function intResult(b) {
  return b >= -9007199254740991n && b <= 9007199254740991n ? Number(b) : b;
}
export const asBig = (v) => (typeof v === "bigint" ? v : BigInt(Math.trunc(v)));
export const asNum = (v) => (typeof v === "bigint" ? Number(v) : v);

export const INT_MIN = -2147483648, INT_MAX = 2147483647;
export const BIGINT_MIN = -9223372036854775808n, BIGINT_MAX = 9223372036854775807n;

/**
 * numeric's three values that are not numbers, held as the texts PostgreSQL writes: NaN, Infinity, -Infinity. They run
 * where the engine handles them on purpose (input and casts, arithmetic, comparison and keys, SUM and AVG, the math
 * functions, to_char); everywhere else the decimal reader below refuses them by name.
 */
export const numericSpecialOf = (v) => (v === "NaN" || v === "Infinity" || v === "-Infinity" ? v : null);
/** numeric_in's NaN and infinities: `NaN` (no sign), `[+-]inf` or `[+-]infinity`, any case, blanks around; null otherwise. */
export function numericSpecialInput(text) {
  const m = /^\s*(?:(nan)|([+-]?)(?:inf|infinity))\s*$/i.exec(String(text));
  return m ? (m[1] ? "NaN" : m[2] === "-" ? "-Infinity" : "Infinity") : null;
}
/** The rank of a numeric in PostgreSQL's order: -Infinity, every number, Infinity, NaN. */
const specialRank = (v) => (v === "-Infinity" ? -1 : v === "Infinity" ? 1 : v === "NaN" ? 2 : 0);

/** Parses a decimal string (or number) into { unscaled: BigInt, scale }. */
export function parseDecimal(v) {
  if (typeof v === "bigint") return { unscaled: v, scale: 0 };
  if (numericSpecialOf(v)) throw new SqlRefusal("numeric NaN or Infinity", null, "numeric " + v + " runs in arithmetic, comparisons, casts, SUM, AVG and the math functions; this use of it is not run");
  let s = typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toString()) : String(v).trim();
  if (/e/i.test(s)) s = expandExponent(s);
  const neg = s.startsWith("-");
  if (neg || s.startsWith("+")) s = s.slice(1);
  const dot = s.indexOf(".");
  let digits = s, scale = 0;
  if (dot >= 0) { digits = s.slice(0, dot) + s.slice(dot + 1); scale = s.length - dot - 1; }
  if (!/^\d+$/.test(digits)) throw new Error("not a decimal: " + String(v));
  let unscaled = BigInt(digits);
  if (neg) unscaled = -unscaled;
  return { unscaled, scale };
}
function expandExponent(s) {
  const m = s.match(/^([+-]?)(\d*)(?:\.(\d*))?[eE]([+-]?\d+)$/);
  if (!m) return s;
  const sign = m[1], intPart = m[2] || "0", frac = m[3] || "", exp = +m[4];
  let digits = intPart + frac, point = intPart.length + exp;
  if (point <= 0) { digits = "0".repeat(-point + 1) + digits; point = 1; }
  while (digits.length < point) digits += "0";
  const out = digits.slice(0, point) + (digits.length > point ? "." + digits.slice(point) : "");
  return sign + out;
}
/* the small powers are kept; a table of every power up to a numeric's 131072 digits would hold gigabytes, and a large
   power is a few milliseconds of 10n ** n */
const POW10 = [1n];
const POW10_KEPT = 1024;
export function pow10(n) {
  if (n < 0) return 1n;
  if (n >= POW10_KEPT) return 10n ** BigInt(n);
  while (POW10.length <= n) POW10.push(POW10[POW10.length - 1] * 10n);
  return POW10[n];
}
/** Rescales an unscaled value; rounding half away from zero when the scale shrinks. */
export function rescale(unscaled, from, to, mode) {
  if (to === from) return unscaled;
  if (to > from) return unscaled * pow10(to - from);
  const div = pow10(from - to);
  const q = unscaled / div, r = unscaled % div;
  if (r === 0n) return q;
  const twice = (r < 0n ? -r : r) * 2n;
  if (mode === "down") return q;
  if (mode === "half-even") {
    if (twice > div || (twice === div && (q % 2n !== 0n))) return unscaled < 0n ? q - 1n : q + 1n;
    return q;
  }
  /* half away from zero: PostgreSQL's numeric rounding */
  if (twice >= div) return unscaled < 0n ? q - 1n : q + 1n;
  return q;
}
export const decimalToString = (d) => decimalString(d.unscaled, d.scale);
export function decimalDigits(unscaled) {
  const s = (unscaled < 0n ? -unscaled : unscaled).toString();
  return s === "0" ? 1 : s.length;
}
/** A decimal string re-expressed at the given scale (rounded half away from zero), for casts and inserts. */
export function decimalAt(v, scale, mode) {
  const d = parseDecimal(v);
  return decimalString(rescale(d.unscaled, d.scale, scale, mode), scale);
}
export function decimalToNumber(v) {
  return typeof v === "string" ? parseFloat(v) : Number(v);
}
/** Compares two decimal strings exactly. */
export function compareDecimal(a, b) {
  const ra = specialRank(a), rb = specialRank(b);
  if (ra || rb) return ra < rb ? -1 : ra > rb ? 1 : 0;
  const x = parseDecimal(a), y = parseDecimal(b);
  const s = Math.max(x.scale, y.scale);
  const u = rescale(x.unscaled, x.scale, s), w = rescale(y.unscaled, y.scale, s);
  return u < w ? -1 : u > w ? 1 : 0;
}

/**
 * PostgreSQL's numeric division (numeric.c select_div_scale): the result keeps at least `minSig` significant digits and
 * no fewer decimals than either operand shows, and is rounded half away from zero. Both are decimal strings; returns
 * the quotient's text. The caller has already refused a zero divisor.
 */
export function numericDivide(a, b, minSig) {
  const x = parseDecimal(a), y = parseDecimal(b);
  const scale = divScale(x, y, minSig);
  /* x / y at `scale`: (ux / 10^sx) / (uy / 10^sy) = ux * 10^(scale - sx + sy) / uy / 10^scale */
  const shift = scale - x.scale + y.scale;
  const num = shift >= 0 ? x.unscaled * pow10(shift) : x.unscaled / pow10(-shift);
  let q = num / y.unscaled;
  const r = num % y.unscaled;
  const absR = r < 0n ? -r : r, absY = y.unscaled < 0n ? -y.unscaled : y.unscaled;
  if (absR * 2n >= absY) q += (num < 0n) !== (y.unscaled < 0n) ? -1n : 1n;
  return decimalString(q, scale);
}
/* the weight (power of 10000) and first base-10000 digit of a decimal, as PostgreSQL's NumericVar holds it */
function nbaseLead(d) {
  const u = d.unscaled < 0n ? -d.unscaled : d.unscaled;
  if (u === 0n) return { weight: 0, first: 0 };
  const e = u.toString().length - 1 - d.scale;
  const weight = Math.floor(e / 4), shift = d.scale + 4 * weight;
  const first = shift >= 0 ? u / pow10(shift) : u * pow10(-shift);
  return { weight, first: Number(first % 10000n) };
}
/** select_div_scale: the decimals of x / y. */
export function divScale(x, y, minSig) {
  const a = nbaseLead(x), b = nbaseLead(y);
  let qweight = a.weight - b.weight;
  if (a.first <= b.first) qweight--;
  return Math.min(1000, Math.max(minSig - qweight * 4, x.scale, y.scale, 0));
}
/**
 * PostgreSQL's numeric input (numeric_in): blanks around, a sign, digits with `_` between them, a point, an exponent.
 * The scale is the digits written after the point less the exponent (`1.5e3` is 1500, `1e-3` is 0.001). Returns the
 * value's text, or null when the text is not a number. NaN and Infinity are read by `numericSpecialInput`.
 */
export function numericInput(text) {
  /* a whole number may be written in hex, octal or binary too (0x1F, 0o17, 0b101) */
  const radix = /^\s*([+-]?)(0[xX](?:_?[0-9a-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+)\s*$/.exec(String(text));
  if (radix) { const b = BigInt(radix[2].slice(0, 2).toLowerCase() + radix[2].slice(2).replace(/_/g, "")); return (radix[1] === "-" && b !== 0n ? "-" : "") + b.toString(); }
  const m = /^\s*([+-]?)((?:\d(?:_?\d)*)?)(?:\.((?:\d(?:_?\d)*)?))?(?:[eE]([+-]?\d(?:_?\d)*))?\s*$/.exec(String(text));
  if (!m || (!m[2] && !m[3])) return null;
  const whole = m[2].replace(/_/g, ""), frac = (m[3] || "").replace(/_/g, ""), ex = m[4] ? Number(m[4].replace(/_/g, "")) : 0;
  /* past PostgreSQL's numeric range (131072 digits before the point, 16383 after) the text is not read */
  if (Math.abs(ex) > 200000) return null;
  const scale = Math.max(0, frac.length - ex);
  /* the digits as an integer at `frac.length` decimals, then moved by the exponent */
  let u = BigInt((whole || "0") + frac);
  const at = frac.length - ex;
  if (at < 0) u *= pow10(-at);
  const atScale = rescale(u, Math.max(0, at), scale);
  return decimalString(m[1] === "-" ? -atScale : atScale, scale);
}
/**
 * PostgreSQL's integer input (int4in / int8in, 16 and later): blanks around, a sign, decimal digits or 0x / 0o / 0b
 * digits, `_` between digits. A BigInt, or null when the text is not an integer.
 */
export function integerInput(text) {
  const m = /^\s*([+-]?)(0[xX](?:_?[0-9a-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|\d(?:_?\d)*)\s*$/.exec(String(text));
  if (!m) return null;
  const body = m[2].replace(/_/g, "");
  const v = /^0[xXoObB]/.test(body) ? BigInt(body.slice(0, 2).toLowerCase() + body.slice(2)) : BigInt(body);
  return m[1] === "-" ? -v : v;
}
/**
 * A numeric result checked against PostgreSQL's range: at most 131072 digits before the point. Past it PostgreSQL
 * raises "value overflows numeric format"; the result is returned as it is otherwise.
 */
export function numericChecked(unscaled, scale) {
  const digits = (unscaled < 0n ? -unscaled : unscaled).toString().length - scale;
  if (digits > 131072) throw new SqlError("value overflows numeric format", "overflow", null);
  return decimalString(unscaled, scale);
}
/** PostgreSQL's float input (float8in): a decimal or exponent number, Infinity, inf, NaN, any case, blanks around; null otherwise. */
export function floatInput(text) {
  const t = String(text).trim();
  if (/^[+-]?(inf|infinity)$/i.test(t)) return t[0] === "-" ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(t)) return NaN;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return null;
  return Number(t);
}
/** PostgreSQL's boolean input (boolin): t, true, y, yes, on, 1 and f, false, n, no, off, 0, or a prefix that is not ambiguous. */
export function booleanInput(text) {
  const t = String(text).trim().toLowerCase();
  if (!t) return null;
  if (t === "1") return true;
  if (t === "0") return false;
  if ("true".startsWith(t) || "yes".startsWith(t)) return true;
  if ("false".startsWith(t) || "no".startsWith(t)) return false;
  if (t.length >= 2 && "on".startsWith(t)) return true;
  if (t.length >= 2 && "off".startsWith(t)) return false;
  return null;
}
/**
 * Text order by code point, PostgreSQL's "C" collation (P6, decision 3). JavaScript's `<` orders UTF-16 code units, which
 * puts a character past U+FFFF before U+E000..U+FFFF; the first differing units are mapped so surrogates sort last.
 */
export function compareText(a, b) {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) { x = x >= 0xe000 ? x - 0x800 : x + 0x2000; y = y >= 0xe000 ? y - 0x800 : y + 0x2000; }
    return x < y ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}


export const DAY_MS = 86400000;
export const dateMs = (y, m, d) => utcFromParts(y, m - 1, d);
/** Days in a month (1-based month). */
export function daysInMonth(y, m) { return new Date(utcFromParts(y, m, 0)).getUTCDate(); }
/** Adds whole months to an epoch-ms value, clamping the day of month (the ADD_MONTHS rule). */
export function addMonths(ms, months, keepEnd) {
  const d = new Date(ms);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  const wasEnd = day === daysInMonth(y, m + 1);
  const total = y * 12 + m + months;
  const ny = Math.floor(total / 12), nm = total - ny * 12;
  const dim = daysInMonth(ny, nm + 1);
  const nd = keepEnd && wasEnd ? dim : Math.min(day, dim);
  const timeOfDay = ms - utcFromParts(y, m, day);
  return utcFromParts(ny, nm, nd) + timeOfDay;
}
export const dateOf = (ms) => Math.floor(ms / DAY_MS) * DAY_MS;
export const timeOfDay = (ms) => ((ms % DAY_MS) + DAY_MS) % DAY_MS;
export const fmtDate = fmtDatePart;
export const fmtTime = fmtTimePart;
export function fmtTimestamp(ms) { return fmtDatePart(ms) + " " + fmtTimePart(ms); }
/** Parses `YYYY-MM-DD[ T]HH:MM[:SS[.ffffff]]` (or a date alone) to epoch ms with fractional micros; NaN when it is not one. */
export function parseTimestampText(text) {
  const t = String(text).trim();
  const m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2})[:.](\d{1,2})(?:[:.](\d{1,2})(?:\.(\d+))?)?)?\s*(Z|UTC|(?:UTC|GMT)?[+-]\d{1,2}(?::?\d{2}(?::?\d{2})?)?|[A-Za-z]{3,5}|[A-Za-z_]+\/[A-Za-z_+-]+(?:\/[A-Za-z_]+)?)?$/i);
  if (!m) return NaN;
  if (m[8] && /^[A-Za-z]{3,5}$|\//.test(m[8]) && !/^(Z|UTC|GMT)$/i.test(m[8])) {
    /* a named zone: the wall-clock time is in that zone, so its offset at that instant is taken off */
    const local = parseTimestampText(t.slice(0, t.length - m[8].length).trim());
    if (Number.isNaN(local)) return NaN;
    const off = zoneOffsetMs(m[8], local);
    return off === null ? NaN : local - off;
  }
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return NaN;
  const h = +(m[4] || 0), mi = +(m[5] || 0), s = +(m[6] || 0);
  if (h > 24 || mi > 59 || s > 59) return NaN;
  const whole = utcFromParts(y, mo - 1, d, h, mi, s);
  let ms = (whole * 1000 + (m[7] ? +(m[7] + "000000").slice(0, 6) : 0)) / 1000;
  if (m[8] && !/^(Z|UTC)$/i.test(m[8])) {
    const z = m[8].replace(/^(UTC|GMT)/i, "");
    const sign = z[0] === "-" ? 1 : -1;
    const digits = z.slice(1).replace(/:/g, "");
    const hh = +(digits.length % 2 ? digits.slice(0, 1) : digits.slice(0, 2)), rest = digits.length % 2 ? digits.slice(1) : digits.slice(2);
    const mm = rest.length >= 2 ? +rest.slice(0, 2) : 0, ss = rest.length >= 4 ? +rest.slice(2, 4) : 0;
    ms += sign * ((hh * 60 + mm) * 60 + ss) * 1000;
  }
  return ms;
}
const ZONE_SHORT = { PST: "America/Los_Angeles", PDT: "America/Los_Angeles", EST: "America/New_York", EDT: "America/New_York", CST: "America/Chicago", CDT: "America/Chicago", MST: "America/Denver", MDT: "America/Denver", CET: "Europe/Paris", CEST: "Europe/Paris", BST: "Europe/London", JST: "Asia/Tokyo", IST: "Asia/Kolkata", KST: "Asia/Seoul", HST: "Pacific/Honolulu", AKST: "America/Anchorage", AEST: "Australia/Sydney" };
const zoneFormats = new Map();
/** The offset (ms east of UTC) of an IANA zone at a wall-clock instant given as UTC ms, or null for a zone Intl does not know. */
export function zoneOffsetMs(zone, wallMs) {
  const id = ZONE_SHORT[zone.toUpperCase()] || zone;
  let fmt = zoneFormats.get(id);
  if (fmt === undefined) {
    try { fmt = new Intl.DateTimeFormat("en-US", { timeZone: id, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }); }
    catch (_e) { fmt = null; }
    zoneFormats.set(id, fmt);
  }
  if (!fmt) return null;
  const asUtc = (ms) => { const p = {}; for (const x of fmt.formatToParts(new Date(ms))) p[x.type] = x.value; return utcFromParts(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second); };
  /* two rounds settle the offset across a DST edge */
  let guess = wallMs - (asUtc(wallMs) - wallMs);
  guess = wallMs - (asUtc(guess) - guess);
  return asUtc(guess) - guess;
}
export function parseDateText(text) {
  const t = String(text).trim();
  if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(t)) {
    const ms = parseTimestampText(t);
    return Number.isNaN(ms) ? NaN : dateOf(ms);
  }
  return parseTimestampText(t);
}
export function parseTimeText(text) {
  const m = String(text).trim().match(/^(\d{1,2})[:.](\d{1,2})(?:[:.](\d{1,2})(?:\.(\d+))?)?$/);
  if (!m) return NaN;
  const h = +m[1], mi = +m[2], s = +(m[3] || 0);
  if (h > 24 || mi > 59 || s > 59) return NaN;
  return (((h * 60 + mi) * 60 + s) * 1e6 + (m[4] ? +(m[4] + "000000").slice(0, 6) : 0)) / 1000;
}
/** An interval value: { months, days, ms }. */
export const interval = (months, days, ms) => ({ months: months || 0, days: days || 0, ms: ms || 0 });
/**
 * Interval text as PostgreSQL prints it (IntervalStyle postgres): `1 year 2 mons 3 days 04:05:06.5`, `-1 days +02:00:00`,
 * `00:00:00`. A field is written when it is not zero; a sign is repeated when it changes from the field before.
 */
export function fmtInterval(iv) {
  const months = iv.months || 0, days = iv.days || 0, ms = iv.ms || 0;
  const years = Math.trunc(months / 12), mons = months - years * 12;
  let out = "", zero = true, before = false;
  const part = (n, unit) => {
    if (!n) return;
    out += (zero ? "" : " ") + (before && n > 0 ? "+" : "") + n + " " + unit + (n !== 1 ? "s" : "");
    before = n < 0; zero = false;
  };
  part(years, "year"); part(mons, "mon"); part(days, "day");
  if (zero || ms) {
    const neg = ms < 0, micros = Math.round(Math.abs(ms) * 1000);
    const h = Math.floor(micros / 3600e6), mi = Math.floor(micros / 60e6) % 60, sec = Math.floor(micros / 1e6) % 60, frac = micros % 1e6;
    const pad = (n) => String(n).padStart(2, "0");
    out += (zero ? "" : " ") + (neg ? "-" : before ? "+" : "") + pad(h) + ":" + pad(mi) + ":" + pad(sec) + (frac ? "." + String(frac).padStart(6, "0").replace(/0+$/, "") : "");
  }
  return out;
}
export function addInterval(ms, iv, sign) {
  const k = sign || 1;
  let out = ms;
  if (iv.months) out = addMonths(out, k * iv.months, false);
  return out + k * (iv.days * DAY_MS + iv.ms);
}

/** The type a value is hashed under for equality: a `char(n)` value compares without its trailing blanks (PostgreSQL's bpchar). */
export function keyTypeOf(ty, profile) {
  return ty && ty.t === "string" && ty.fixed && profile && profile.charPadCompare && !ty.padded ? { ...ty, padded: true } : ty;
}
/** A hash key for a typed value: equal values give equal keys, and no two types collide. */
export function valueKey(v, ty) {
  if (v === null || v === undefined) return "\u0000";
  switch (ty && ty.t) {
    /* a decimal's key is its value: trailing zeros after the point dropped (1.50 is 1.5, 10 stays 10), -0 is 0 */
    case "decimal": { if (numericSpecialOf(v)) return "d" + v; const d = parseDecimal(v); return "d" + decimalString(d.unscaled, d.scale).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "").replace(/^-0$/, "0"); }
    /* a padded string key (char(n)'s comparison: 'x' = 'x  ') drops trailing blanks */
    case "string": return "s" + (ty.padded ? String(v).replace(/ +$/, "") : v);
    case "boolean": return v ? "t" : "f";
    case "binary": return "b" + Array.from(v, (x) => x.toString(16).padStart(2, "0")).join("");
    case "float": case "double": return "n" + (v === 0 ? "0" : String(v));
    /* an array's key is its elements' keys: arrays are equal when their elements are, NULLs included (array_eq) */
    case "array": return "a" + (v.dims ? v.dims.join(",") + "/" + v.lbs.join(",") + "=" : "") + v.map((x) => valueKey(x, ty.elem)).join("\u0002");
    /* a record's key is its fields' keys (record_eq: NULL fields equal each other here, as in DISTINCT and GROUP BY) */
    case "record": return "r" + v.map((x, i) => valueKey(x, ty.fields && ty.fields[i])).join("\u0003");
    default:
      if (typeof v === "bigint") return "n" + v.toString();
      if (typeof v === "number") return "n" + (v === 0 ? "0" : String(v));
      if (typeof v === "string") return "s" + v;
      if (typeof v === "boolean") return v ? "t" : "f";
      if (v instanceof Uint8Array) return "b" + Array.from(v, (x) => x.toString(16).padStart(2, "0")).join("");
      try { return "j" + JSON.stringify(v); } catch (_e) { return "j" + String(v); }
  }
}

/** Compares two non-null values of one type: -1, 0, 1. */
export function compareValues(a, b, ty) {
  const t = ty && ty.t;
  if (t === "decimal") return compareDecimal(a, b);
  /* PostgreSQL's array_cmp: element by element in storage order (a NULL element after every value), then the one with
     fewer elements first, then fewer dimensions, then the dimensions' lengths and lower bounds */
  if (t === "array") {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const x = a[i], y = b[i];
      if (isNull(x) || isNull(y)) { if (isNull(x) !== isNull(y)) return isNull(x) ? 1 : -1; continue; }
      const c = compareValues(x, y, ty.elem);
      if (c) return c;
    }
    if (a.length !== b.length) return a.length < b.length ? -1 : 1;
    const sa = arrayShape(a), sb = arrayShape(b);
    if (sa.dims.length !== sb.dims.length) return sa.dims.length < sb.dims.length ? -1 : 1;
    for (let i = 0; i < sa.dims.length; i++) if (sa.dims[i] !== sb.dims[i]) return sa.dims[i] < sb.dims[i] ? -1 : 1;
    for (let i = 0; i < sa.lbs.length; i++) if (sa.lbs[i] !== sb.lbs[i]) return sa.lbs[i] < sb.lbs[i] ? -1 : 1;
    return 0;
  }
  /* PostgreSQL's record_cmp: field by field, a NULL field after every value */
  if (t === "record") {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const x = a[i], y = b[i];
      if (isNull(x) || isNull(y)) { if (isNull(x) !== isNull(y)) return isNull(x) ? 1 : -1; continue; }
      const c = compareValues(x, y, ty.fields && ty.fields[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  if (t === "string" || (typeof a === "string" && typeof b === "string")) return compareText(a, b);
  if (t === "binary" || a instanceof Uint8Array) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return a.length - b.length;
  }
  if (t === "boolean") return (a ? 1 : 0) - (b ? 1 : 0);
  if (typeof a === "bigint" || typeof b === "bigint") {
    if (typeof a === "number" && !Number.isInteger(a)) return a < Number(b) ? -1 : a > Number(b) ? 1 : 0;
    if (typeof b === "number" && !Number.isInteger(b)) return Number(a) < b ? -1 : Number(a) > b ? 1 : 0;
    const x = BigInt(a), y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === "number" && typeof b === "number") {
    if (a !== a) return b !== b ? 0 : 1;      /* NaN sorts after every number, as PostgreSQL's float order has it */
    if (b !== b) return -1;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Text for a value of a type, as PostgreSQL's output function writes it (a cast to text, `||`, string functions). */
export function valueText(v, ty) {
  if (v === null || v === undefined) return null;
  switch (ty && ty.t) {
    case "date": return pgYear(v) + fmtDatePart(v).replace(/^-?\d+/, "") + bc(v);
    case "time": return fmtTimePart(v);
    case "timestamp": return pgYear(v) + fmtTimestamp(v).replace(/^-?\d+/, "") + (ty.utc ? "+00" : "") + bc(v);
    case "boolean": return v ? "true" : "false";
    case "interval": return fmtInterval(v);
    case "array": return Array.isArray(v) ? arrayText(v, ty.elem || T_STRING) : String(v);
    case "record": return "(" + v.map((x, i) => recordFieldText(x, ty.fields && ty.fields[i])).join(",") + ")";
    case "binary": return "\\x" + Array.from(v, (x) => x.toString(16).padStart(2, "0")).join("");
    case "double": return fmtDouble(v);
    case "float": return fmtReal(v);
    default: return typeof v === "string" ? v : String(v);
  }
}
/* PostgreSQL writes a year with at least four digits, and a year before 1 as BC (year 0 is 1 BC) */
const pgYear = (ms) => { const y = new Date(ms).getUTCFullYear(); return String(y > 0 ? y : 1 - y).padStart(4, "0"); };
const bc = (ms) => (new Date(ms).getUTCFullYear() > 0 ? "" : " BC");
/* array_out: nested braces, one level per dimension, and the bounds first ([0:1][1:2]=) when one is not 1 */
function arrayText(v, elem) {
  const { dims, lbs } = arrayShape(v);
  if (!dims.length) return "{}";
  let at = 0;
  const level = (d) => {
    const parts = new Array(dims[d]);
    for (let i = 0; i < dims[d]; i++) parts[i] = d === dims.length - 1 ? arrayElementText(v[at++], elem) : level(d + 1);
    return "{" + parts.join(",") + "}";
  };
  const bounds = lbs.some((lb) => lb !== 1) ? dims.map((n, i) => "[" + lbs[i] + ":" + (lbs[i] + n - 1) + "]").join("") + "=" : "";
  return bounds + level(0);
}
/* an array element: NULL bare, and a string quoted where PostgreSQL's array_out quotes it (empty, NULL, blanks, {},"\) */
function arrayElementText(x, ty) {
  if (x === null || x === undefined) return "NULL";
  /* an element is written by its type's output function: a boolean as t or f */
  const t = ty.t === "boolean" ? (x ? "t" : "f") : valueText(x, ty);
  return t === "" || /^null$/i.test(t) || /[{},"\\\s]/.test(t) ? '"' + t.replace(/["\\]/g, "\\$&") + '"' : t;
}
/* a record's field, as record_out writes it: NULL as nothing, and quoted ("" and \\ doubled) where it is empty or holds a
   blank, a comma, a parenthesis, a quote or a backslash */
function recordFieldText(x, ty) {
  if (x === null || x === undefined) return "";
  const t = typeof x === "boolean" ? (x ? "t" : "f") : valueText(x, ty || (Array.isArray(x) ? { t: "array", elem: T_STRING } : undefined));
  return t === "" || /[(),"\\\s]/.test(t) ? '"' + t.replace(/["\\]/g, "$&$&") + '"' : t;
}
/* float8out and float4out (extra_float_digits 1, the default): the shortest text that reads back as the same value, in
   exponent form when the exponent is below -4 or at least the type's digits (15 for double precision, 6 for real) */
function shortestFloat(v, mantissa, limit) {
  if (v !== v) return "NaN";
  if (v === Infinity) return "Infinity";
  if (v === -Infinity) return "-Infinity";
  if (v === 0) return Object.is(v, -0) ? "-0" : "0";
  const [m, ex] = mantissa.split("e");
  const e = +ex;
  if (e < -4 || e >= limit) return m + "e" + (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(2, "0");
  const digits = m.replace(/^-/, "").replace(".", "");
  const neg = v < 0 ? "-" : "";
  if (e < 0) return neg + "0." + "0".repeat(-e - 1) + digits;
  return neg + (digits.length > e + 1 ? digits.slice(0, e + 1) + "." + digits.slice(e + 1) : digits + "0".repeat(e + 1 - digits.length));
}
/** A double precision as PostgreSQL prints it: 1, 1.5, 1e+15, 1e-05, NaN, Infinity. */
export function fmtDouble(v) {
  return shortestFloat(v, isFinite(v) && v !== 0 ? v.toExponential() : "", 15);
}
/** A real (float4) as PostgreSQL prints it: the shortest digits that read back as the same single-precision value. */
export function fmtReal(v) {
  if (!isFinite(v) || v === 0) return shortestFloat(v, "", 6);
  const f = Math.fround(v);
  let m = f.toExponential();
  for (let d = 1; d <= 9; d++) { const t = f.toExponential(d - 1); if (Math.fround(Number(t)) === f) { m = t; break; } }
  return shortestFloat(f, m, 6);
}

/** A new column for a relation. */
export function newCol(name, ty, rows, extra) {
  return { name, type: ty, spec: typeToSpec(ty), rows: rows || [], ...(extra || {}) };
}
export const relationOf = (cols, n) => ({ cols, n: n ?? (cols.length ? cols[0].rows.length : 0) });
/** Estimated bytes of a relation once decoded: the budget's per-cell rule, roughly. */
export function relationBytes(rel) {
  let bytes = 0;
  for (const c of rel.cols) {
    const t = c.type ? c.type.t : "string";
    const per = t === "string" || t === "decimal" || t === "binary" ? 40 : t === "array" || t === "interval" ? 64 : 8;
    bytes += per * rel.n + 64;
  }
  return bytes;
}

/** A construct the engine will not run: named, positioned, never half-applied (P5, decision 8). */
export class SqlRefusal extends Error {
  constructor(construct, range, why) {
    super(why || construct);
    this.name = "SqlRefusal";
    this.construct = construct;
    this.range = range || null;
    this.why = why || "";
  }
  toJSON() { return { construct: this.construct, range: this.range, why: this.why }; }
}
/** A statement that ran and failed the way the dialect says it must (divide by zero, overflow, a bad cast). */
export class SqlError extends Error {
  constructor(message, code, range) {
    super(message);
    this.name = "SqlError";
    this.code = code || "error";
    this.range = range || null;
  }
}
