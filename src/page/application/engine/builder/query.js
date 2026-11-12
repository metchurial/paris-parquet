// The query engine: predicate/metric vocabulary, filter compilation, value
// parsing and comparison, row-mode sorting, group-by aggregation (including
// cube grouping sets and pivot), and the PostgreSQL text this all round-trips
// through — `querySql()` writes it from the query object, `parseSql()`
// reads it back. `runQuery()` ties it together against the loaded rows.

import { isAsciiText, LIKE_ANY_RUN, likeTokens, predAnd, predCompile, predLeaf, predOr, specNumberTransform, textExact } from "../../../domain/predicates/index.js";
import { PROFILE_POSTGRES } from "../../../domain/sql/index.js";
import { newRadix, newWordSelect, planRadix, RADIX, RADIX_BYTES, radixAdd, radixAdvance, radixOpen, radixPending, radixQuantile, radixVisit, wordSelectCounted, wordSelectMode, wordSelectPins } from "../../../domain/statistics/index.js";
import { batchRows, ColumnBatch, columnRowsOf, computedRows, rowsReader } from "../../../domain/values/index.js";
import { AGG_DOMAIN, AGG_OP, AGG_STATE_OVERFLOW, AggDecline, aggDomOfSpec, KernelAgg } from "../../../infrastructure/kernels/aggregate.js";
import { KERNELS } from "../../../infrastructure/kernels/loader.js";
import { predicateIndex } from "../../../infrastructure/kernels/predicates.js";
import { utcFromParts } from "../../../infrastructure/parquet/bytes.js";
import { binBounds, decimalString, fmtValue, lessThan, numeric } from "../../../infrastructure/parquet/types.js";
import { $ } from "../../../infrastructure/sources/columns.js";
import { holdForAdopt, renderQuery } from "../../../interface/builder/query-builder.js";
import { cardFor } from "../../../interface/grid/cards.js";
import { recordHistory } from "../../../interface/grid/history.js";
import { baseView, displayCols, neededColumns, needFilled, num, setView, state } from "../../../interface/grid/view.js";
import { openOrderRanker } from "../../ports/index.js";
import { argTypeText, compareText, likeOperator, lockingConflict, lockingIgnored, lockingName, numericDivide, specToType, T_DOUBLE, valuesAt } from "../expressions/index.js";
import { describeScope, regrow, runWhole, showPlan, unscan } from "../scan/index.js";

/** The filter predicates: the chip's label and the PostgreSQL operator (the builder's LIKE is its "contains", written ILIKE '%value%'; see filterClause). */
export const PREDS = [
  { id: "eq", label: "=", sql: "=" },
  { id: "ne", label: "≠", sql: "<>" },
  { id: "lt", label: "<", sql: "<" },
  { id: "le", label: "≤", sql: "<=" },
  { id: "gt", label: ">", sql: ">" },
  { id: "ge", label: "≥", sql: ">=" },
  { id: "like", label: "LIKE", sql: "ILIKE" },
  { id: "between", label: "BTW", sql: "BETWEEN" },
  { id: "null", label: "NULL", sql: "IS NULL" },
  { id: "notnull", label: "!NULL", sql: "IS NOT NULL" },
];
export const NO_OPERAND = { null: 1, notnull: 1 };
/* The six that answer "how much" and "how big" stay inline in the METRICS
   row; the ones that answer "how spread out" and "how much is missing" sit
   behind the row's "more" button. A metric's `agg` is one of these short
   names, and AGG_FN/AGG_COMPOSITE turn one into the SQL it means. */
export const AGGS = ["COUNT", "COUNT_DISTINCT", "SUM", "AVG", "MIN", "MAX"];
export const AGG_GROUPS = [
  { label: "spread", aggs: ["STD", "STDP", "VAR", "CV", "RANGE"] },
  { label: "distribution", aggs: ["MED", "P90", "P95", "P99", "IQR", "MODE"] },
  { label: "missing", aggs: ["NULLS"] },
];
export const AGG_MORE = AGG_GROUPS.reduce((a, g) => a.concat(g.aggs), []);
export const AGG_SHORT = {
  COUNT: "COUNT", COUNT_DISTINCT: "CNTD", SUM: "SUM", AVG: "AVG", MIN: "MIN", MAX: "MAX",
  STD: "STD", STDP: "STDP", VAR: "VAR", CV: "CV", RANGE: "RANGE",
  MED: "MED", P90: "P90", P95: "P95", P99: "P99", IQR: "IQR", MODE: "MODE", NULLS: "NULLS",
};
export const AGG_TITLE = {
  COUNT: "rows with a value", COUNT_DISTINCT: "distinct values", SUM: "total", AVG: "mean",
  MIN: "smallest", MAX: "largest",
  STD: "standard deviation (sample, n\u22121)", STDP: "standard deviation (population, n)",
  VAR: "variance (sample, n\u22121)", CV: "coefficient of variation \u2014 std \u00f7 |mean|, unitless",
  RANGE: "max \u2212 min", MED: "median", P90: "90th percentile", P95: "95th percentile",
  P99: "99th percentile", IQR: "interquartile range \u2014 p75 \u2212 p25", MODE: "most common value",
  NULLS: "rows with no value",
};
/** The kinds that only mean something over a column that reads as a number. */
export const AGG_NUMERIC = { SUM: 1, AVG: 1, STD: 1, STDP: 1, VAR: 1, CV: 1, RANGE: 1, MED: 1, P90: 1, P95: 1, P99: 1, IQR: 1 };
/** kind -> the PostgreSQL aggregate that says it, where one call over the column is enough. */
export const AGG_FN = { STD: "STDDEV_SAMP", STDP: "STDDEV_POP", VAR: "VAR_SAMP" };
/**
 * kind -> the PostgreSQL it takes more than a plain call to say, with `#` for the column. The SQL box writes these and
 * reads them back from this same string, so the two directions cannot drift apart. Each means what the builder computes:
 * a percentile is PERCENTILE_CONT's linear interpolation (quantileOf), CV is NULL where the mean is 0 (the NULLIF keeps
 * PostgreSQL from raising division by zero there), and MODE ignores NULLs. MODE differs in one thing, said in
 * builderNotes: of values equally common, PostgreSQL's mode() keeps the smallest and the builder the first it read.
 */
export const AGG_COMPOSITE = {
  NULLS: "COUNT(*) - COUNT(#)",
  RANGE: "MAX(#) - MIN(#)",
  CV: "STDDEV_SAMP(#) / NULLIF(ABS(AVG(#)), 0)",
  IQR: "PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY #) - PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY #)",
  MED: "PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY #)",
  P90: "PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY #)",
  P95: "PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY #)",
  P99: "PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY #)",
  MODE: "MODE() WITHIN GROUP (ORDER BY #)",
};
/** Every PostgreSQL aggregate the readers take as a plain call over one column, mapped onto the builder's kind. STDDEV and VARIANCE are PostgreSQL's sample ones. */
export const AGG_BY_NAME = {
  COUNT: "COUNT", SUM: "SUM", AVG: "AVG", MIN: "MIN", MAX: "MAX",
  STDDEV_SAMP: "STD", STDDEV: "STD", STDDEV_POP: "STDP", VAR_SAMP: "VAR", VARIANCE: "VAR",
};
/** The SQL for one metric over one already-quoted column expression. */
export function aggSqlExpr(kind, inner) {
  if (kind === "COUNT_DISTINCT") return "COUNT(DISTINCT " + inner + ")";
  const t = AGG_COMPOSITE[kind];
  return t ? t.replace(/#/g, inner) : (AGG_FN[kind] || kind) + "(" + inner + ")";
}
const AGG_LIST = "COUNT, SUM, AVG, MIN, MAX, STDDEV_SAMP, STDDEV_POP, VAR_SAMP, PERCENTILE_CONT(...) WITHIN GROUP or MODE() WITHIN GROUP";
const PERCENTILE_FORM = "PERCENTILE_CONT(p) WITHIN GROUP (ORDER BY column), with p 0.5, 0.9, 0.95 or 0.99";
/** Why a call is not a metric the builder holds, named for the PostgreSQL that would say what was meant. `fn` is upper case. */
export function aggRefusal(fn) {
  if (fn === "MEDIAN" || fn === "QUANTILE_CONT" || fn === "PERCENTILE") return fn + "() is not PostgreSQL; write " + PERCENTILE_FORM;
  if (fn === "PERCENTILE_CONT") return "the builder holds " + PERCENTILE_FORM + ", and the 0.75 one minus the 0.25 one as the IQR";
  if (fn === "PERCENTILE_DISC") return "PERCENTILE_DISC() picks a value rather than interpolating; the builder's percentiles are " + PERCENTILE_FORM;
  if (fn === "MODE") return "the builder holds MODE() as MODE() WITHIN GROUP (ORDER BY column)";
  if (fn === "VAR_POP") return "VAR_POP() is the population variance, which the builder has no metric for";
  if (fn === "STDEV" || fn === "STDEVP" || fn === "STDEV_SAMP" || fn === "STDEV_POP" || fn === "VAR" || fn === "STD") return fn + "() is not PostgreSQL; write STDDEV_SAMP, STDDEV_POP or VAR_SAMP";
  return fn + "() is not one of " + AGG_LIST;
}
let qid = 0;
/** Ids for the builder's own chips: unique per page load, nothing more. */
export function nextQid(prefix) {
  qid++;
  return prefix + qid;
}

export function newQuery() {
  return { active: false, mode: "rows", select: [], filters: [], sort: [], groupBy: [], groupMode: "", metrics: [], limit: null, names: {} };
}

export function parseTemporal(text, spec) {
  const t = text.trim();
  if (/^-?\d+(\.\d+)?$/.test(t)) return parseFloat(t);          /* raw epoch millis */
  if (spec.sub === "time") {
    const m = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/);
    if (!m) return NaN;
    return (((+m[1] * 60 + +m[2]) * 60 + (+m[3] || 0)) * 1e6 + (m[4] ? +(m[4] + "000000").slice(0, 6) : 0)) / 1000;
  }
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?Z?$/);
  if (!m) return NaN;
  /* whole microseconds, divided once, the way toMillis() turns a stored
     value into millis -- so a timestamp the grid prints reads back as
     exactly the number it was printed from, not one a fraction below it */
  const whole = utcFromParts(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  return (whole * 1000 + (m[7] ? +(m[7] + "000000").slice(0, 6) : 0)) / 1000;
}
export function parseOperand(text, spec) {
  const t = String(text).trim();
  if (spec.kind === "number") return parseFloat(t);
  if (spec.kind === "temporal") return parseTemporal(t, spec);
  if (spec.kind === "bool") return /^(true|t|1|y|yes)$/i.test(t) ? 1 : 0;
  return t;
}
/** Numeric key for a stored value, or null when the column compares as text. */
export function sortKey(spec) {
  if (spec.kind === "bool") return (v) => (v === true ? 1 : v === false ? 0 : NaN);
  if (spec.kind === "number" || spec.kind === "temporal") return numeric;
  return null;
}
export function textOf(v, spec) {
  return spec.kind === "string" ? v : fmtValue(v, spec);
}

/**
 * A LIKE pattern as a regular expression, as PostgreSQL reads one: % any run of characters, _ exactly one (a character,
 * not a UTF-16 unit), and a backslash takes the next character as it is.
 */
export function likeRegex(pattern) {
  let out = "";
  const chars = Array.from(pattern);
  for (let i = 0; i < chars.length; i++) {
    let ch = chars[i], escaped = false;
    if (ch === "\\" && i + 1 < chars.length) { ch = chars[++i]; escaped = true; }
    out += !escaped && ch === "%" ? "[\\s\\S]*" : !escaped && ch === "_" ? "[\\s\\S]" : ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp("^" + out + "$", "u");
}
/**
 * Lower case one character to one character, as ILIKE folds case under PostgreSQL's builtin C.UTF-8 locale (Unicode's
 * simple mapping): JavaScript's toLowerCase uses the full one, which makes İ two characters (i and a combining dot).
 */
export function simpleLower(s) {
  let out = "";
  for (const ch of s) { const m = ch === "\u0130" ? "i" : ch.toLowerCase(); out += Array.from(m).length === 1 ? m : ch; }
  return out;
}
/** Compiles one clause into a row test, or null if it is not filled in yet. */
export function compileFilter(f, cols) {
  const col = cols[f.ci];
  if (!col) return null;
  const at = rowsReader(col.rows), spec = col.spec, p = f.pred;
  if (p === "null") return (r) => { const v = at(r); return v === null || v === undefined; };
  if (p === "notnull") return (r) => { const v = at(r); return v !== null && v !== undefined; };
  if (f.value === "" || f.value == null) return null;
  if (p === "like" && f.pattern) {
    /* a LIKE pattern read from the SQL box, as PostgreSQL matches it: % any run of characters, _ exactly one, a
       backslash takes the next character as it is, everything else as written, case too */
    const re = likeRegex(String(f.value));
    return (r) => { const v = at(r); return v !== null && v !== undefined && re.test(String(textOf(v, spec))); };
  }
  /* the builder's own "contains", which it writes as ILIKE '%value%': the value anywhere, without regard to case */
  if (p === "like") {
    const needle = simpleLower(String(f.value));
    return (r) => {
      const v = at(r);
      return v !== null && v !== undefined && simpleLower(String(textOf(v, spec))).indexOf(needle) >= 0;
    };
  }
  const key = sortKey(spec);
  if (!key) {                                   /* text comparison */
    /* text compares by code point, as PostgreSQL's "C" collation */
    const a = String(f.value), b = String(f.valueTo == null ? f.value : f.valueTo);
    const get = (r) => { const v = at(r); return v === null || v === undefined ? null : String(textOf(v, spec)); };
    switch (p) {
      case "eq": return (r) => get(r) === a;
      case "ne": return (r) => { const x = get(r); return x !== null && x !== a; };
      case "lt": return (r) => { const x = get(r); return x !== null && compareText(x, a) < 0; };
      case "le": return (r) => { const x = get(r); return x !== null && compareText(x, a) <= 0; };
      case "gt": return (r) => { const x = get(r); return x !== null && compareText(x, a) > 0; };
      case "ge": return (r) => { const x = get(r); return x !== null && compareText(x, a) >= 0; };
      case "between": return (r) => { const x = get(r); return x !== null && compareText(x, a) >= 0 && compareText(x, b) <= 0; };
      default: return null;
    }
  }
  const a = parseOperand(f.value, spec);
  if (!isFinite(a)) return null;
  const b = f.valueTo == null || f.valueTo === "" ? a : parseOperand(f.valueTo, spec);
  switch (p) {
    case "eq": return (r) => key(at(r)) === a;
    case "ne": return (r) => { const x = key(at(r)); return x === x && x !== a; };
    case "lt": return (r) => key(at(r)) < a;
    case "le": return (r) => key(at(r)) <= a;
    case "gt": return (r) => key(at(r)) > a;
    case "ge": return (r) => key(at(r)) >= a;
    case "between": return (r) => { const x = key(at(r)); return x >= a && x <= b; };
    default: return null;
  }
}
/**
 * Why a clause will not be applied: "empty" if no value has been typed yet,
 * "invalid" if what was typed is not a value this column could hold. Either
 * way the clause is skipped, and the UI says so rather than quietly widening
 * the result.
 */
export function filterIssue(f, cols) {
  const col = cols[f.ci];
  if (!col) return "missing";
  if (NO_OPERAND[f.pred]) return null;
  if (f.value === "" || f.value == null) return "empty";
  if (f.pred === "like") return null;
  if (!sortKey(col.spec)) return null;                 /* text compares anything */
  if (!isFinite(parseOperand(f.value, col.spec))) return "invalid";
  if (f.pred === "between" && f.valueTo !== "" && f.valueTo != null &&
      !isFinite(parseOperand(f.valueTo, col.spec))) return "invalid";
  return null;
}

/** AND binds tighter than OR, so the clauses become OR-ed groups of ANDs. */
export function orGroups(filters, cols) {
  const groups = [];
  let current = null;
  for (const f of filters) {
    const test = compileFilter(f, cols);
    if (!test) continue;
    if (!current || f.linker === "OR") { current = []; groups.push(current); }
    current.push(test);
  }
  return groups;
}

/**
 * What a kernel needs to evaluate one builder clause the way compileFilter's test does, or null where only that test
 * can (a column read through a conversion the kernels do not follow, text that is not UTF-8, a literal TextEncoder
 * would change).
 */
export function filterKernel(f, cols) {
  const col = cols[f.ci];
  if (!col || !col.spec || col.spec.nested) return null;
  const spec = col.spec, p = f.pred;
  if (p === "null" || p === "notnull") return { type: "null", negated: p === "notnull" };
  if (f.value === "" || f.value == null) return null;
  const text = spec.kind === "string" && !!spec.utf8;
  if (p === "like") {
    if (!text) return null;
    if (f.pattern) {
      /* a LIKE pattern from the SQL box, as likeRegex reads it: a backslash takes the next character as it is */
      const tokens = likeTokens(String(f.value), { escape: "\\" });
      return tokens && { type: "text", op: "like", tokens };
    }
    /* "contains" without regard to case: an ASCII needle in ASCII text is decided by the kernel, other text by
       simpleLower (a non-ASCII character may fold to an ASCII one) */
    const needle = simpleLower(String(f.value));
    const lit = isAsciiText(needle) ? likeTokens(needle, { literal: true }) : null;
    return lit && { type: "text", op: "like", tokens: Uint16Array.of(LIKE_ANY_RUN, ...lit, LIKE_ANY_RUN), fold: true, asciiOnly: true };
  }
  const key = sortKey(spec);
  if (!key) {
    /* text compares by code point, which for UTF-8 is the order of the bytes */
    if (!text || !["eq", "ne", "lt", "le", "gt", "ge", "between"].includes(p)) return null;
    const a = String(f.value), b = String(f.valueTo == null ? f.value : f.valueTo);
    if (!textExact(a) || !textExact(b)) return null;
    return { type: "text", op: p, lits: p === "between" ? [a, b] : [a] };
  }
  if (spec.kind === "bool") return { type: "bool" };
  const transform = specNumberTransform(spec);
  if (!transform || !["eq", "ne", "lt", "le", "gt", "ge", "between"].includes(p)) return null;
  const a = parseOperand(f.value, spec);
  if (!isFinite(a)) return null;
  const b = f.valueTo == null || f.valueTo === "" ? a : parseOperand(f.valueTo, spec);
  return { type: "num", op: p, lits: p === "between" ? [a, b] : [a], total: false, exact: null, transform };
}

/** compileFilter's test of one value rather than a row: the clause compiled over a one-row column it is put into. */
function filterValueTest(f, cols) {
  const holder = [null], probe = cols.slice();
  probe[f.ci] = { ...cols[f.ci], rows: holder };
  const test = compileFilter(f, probe);
  return test ? (v) => { holder[0] = v; return test(0); } : null;
}

/**
 * The builder's WHERE as a predicate program (domain/predicates): OR-ed groups of AND-ed clauses, as orGroups reads
 * them, each clause a leaf with its kernel and compileFilter's own test. Null when no clause applies.
 */
export function filterProgram(filters, cols) {
  const groups = [];
  let current = null;
  for (const f of filters) {
    const test = compileFilter(f, cols);
    if (!test) continue;
    if (!current || f.linker === "OR") { current = []; groups.push(current); }
    current.push(predLeaf(f.ci, filterKernel(f, cols), test, filterValueTest(f, cols)));
  }
  if (!groups.length) return null;
  return predCompile(predOr(groups.map((g) => predAnd(g))));
}

/**
 * What the builder's answers follow: PostgreSQL's (P6), the same rules a script's SELECT is run by. NULLs are the
 * highest values (last ascending, first descending); SUM, AVG and MAX - MIN of an exact column (an integer, a decimal)
 * are computed exactly, in PostgreSQL's types: SUM of a smallint or integer is a bigint, of a bigint or a decimal a
 * numeric; AVG is a numeric of at least 16 significant digits; MAX - MIN keeps the column's type. Text compares by code
 * point. The builder's "contains" is its own filter, written as ILIKE '%value%' (tests/unit/page/application/engine/builder/builder-rules.test.js).
 */
export const builderRules = () => {
  const profile = PROFILE_POSTGRES;
  return {
    profile,
    nullsHigh: profile.nullsAsc === "last",
    overflow: (what, type) => "Not run: " + what + " is past what " + type + " holds; " + profile.label + " raises \"" + type.toLowerCase() + " out of range\" here",
  };
};

/** An exact column's type: an integer (its bits) or a DECIMAL (precision and scale); null for anything else. */
export function exactType(spec) {
  if (!spec || spec.kind !== "number") return null;
  if (spec.decimal) {
    const m = /decimal\((\d+),\s*(\d+)\)/.exec(spec.label || "");
    return m ? { dec: true, p: +m[1], s: +m[2], big: +m[1] > 15 } : null;
  }
  const i = /^u?int(\d+)$/.exec(spec.label || "");
  return i ? { dec: false, bits: +i[1], p: 0, s: 0, big: false } : null;
}
const TWO51 = 2251799813685248;
/** A DECIMAL's text (`-12.30`) as its unscaled integer at `scale` digits. */
function unscaled(v, scale) {
  const t = String(v);
  const neg = t.startsWith("-"), body = neg ? t.slice(1) : t;
  const [i, f = ""] = body.split(".");
  const u = BigInt((i || "0") + (f + "0".repeat(scale)).slice(0, scale));
  return neg ? -u : u;
}
/** Adds one value of an exact column to a running exact total: small ones as numbers, folded into a BigInt before they could lose a digit. */
function addExact(a, v, e) {
  if (typeof v === "bigint") { a.xb = (a.xb || 0n) + v * 10n ** BigInt(e.s); return; }
  if (typeof v === "number" && e.dec) { a.xbad = true; return; }      /* a decimal that is already a double has no exact total */
  const u = e.dec ? (e.big ? null : Number(String(v).replace(".", ""))) : v;
  if (u === null || !Number.isSafeInteger(u) || u >= TWO51 || u <= -TWO51 || (e.dec && String(v).indexOf(".") >= 0 && String(v).length - String(v).indexOf(".") - 1 !== e.s)) {
    a.xb = (a.xb || 0n) + (e.dec ? unscaled(v, e.s) : BigInt(v));
    return;
  }
  a.xi += u;
  if (a.xi >= TWO51 || a.xi <= -TWO51) { a.xb = (a.xb || 0n) + BigInt(a.xi); a.xi = 0; }
}
const exactTotal = (a) => (a.xb || 0n) + BigInt(a.xi);
const intOut = (u) => (u >= BigInt(Number.MIN_SAFE_INTEGER) && u <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(u) : u);
const INT_TYPE = { 16: "SMALLINT", 32: "INTEGER", 64: "BIGINT" };
function checkInt(u, bits, rules, what) {
  const lim = 1n << BigInt(bits - 1);
  if (u >= lim || u < -lim) throw new Error(rules.overflow(what, INT_TYPE[bits] || "a " + bits + "-bit integer"));
  return intOut(u);
}
const NUMERIC_SPEC = { kind: "number", label: "numeric", decimal: true, free: true, physical: "FIXED_LEN_BYTE_ARRAY", convert: (v) => v };
/** The spec of what a metric gives under PostgreSQL's rules, or null when it is the page's own (a float column, a count). */
function ruledSpec(kind, src, rules) {
  const t = exactType(src);
  if (!rules || !t || !(kind === "SUM" || kind === "AVG" || kind === "RANGE")) return null;
  const int = (bits) => ({ kind: "number", label: "int" + bits, physical: bits <= 32 ? "INT32" : "INT64", convert: (v) => v });
  if (kind === "AVG" || t.dec) return NUMERIC_SPEC;
  if (kind === "SUM") return t.bits <= 32 ? int(64) : NUMERIC_SPEC;
  return int(Math.max(16, t.bits));
}
/**
 * Adds a value that stands for `times` output rows to a COUNT, SUM or AVG's state, as `times` adds of it would: what a
 * key-first join's factors give, a side's row once with the output rows it is in. The count goes up by times, a
 * double sum by the value times it, an exact total by the exact product.
 * @param {object} a the metric's state (newAcc)
 * @param {object} m the metric
 * @param {any} v the value (null for NULL)
 * @param {number} times
 * @param {object} spec the column's type spec
 */
export function foldWeighted(a, m, v, times, spec) {
  a.t += times;
  if (v === null || v === undefined) return;
  a.n += times;
  const kind = metricKind(m);
  if (kind !== "SUM" && kind !== "AVG") return;
  const key = sortKey(spec), x = key ? key(v) : NaN;
  if (x !== x) return;
  a.k += times;
  addSum(a, x * times);
  const e = exactType(spec);
  if (!e) return;
  if (typeof v === "number" && e.dec) { a.xbad = true; return; }
  const u = typeof v === "bigint" ? v * 10n ** BigInt(e.s) : e.dec ? unscaled(v, e.s) : BigInt(v);
  a.xb = (a.xb || 0n) + u * BigInt(times);
}
/** A metric's value under PostgreSQL's rules: exact where the column is, in PostgreSQL's type; the page's own otherwise. */
export function ruledValue(a, m, src, rules) {
  const kind = metricKind(m);
  const t = rules ? exactType(src) : null;
  if (!t || a.xbad) {
    if (rules && kind === "CV" && t) return null;
    return metricValue(a, kind);
  }
  switch (kind) {
    case "SUM": {
      if (!a.n) return null;
      const u = exactTotal(a);
      if (!t.dec) return t.bits <= 32 ? checkInt(u, 64, rules, "the sum") : u.toString();
      return decimalString(u, t.s);
    }
    case "AVG": {
      if (!a.n) return null;
      return numericDivide(decimalString(exactTotal(a), t.dec ? t.s : 0), String(a.n), rules.profile.numericMinSignificant);
    }
    case "RANGE": {
      if (a.lov === null || a.lov === undefined) return null;
      if (!t.dec) return checkInt(BigInt(a.hiv) - BigInt(a.lov), Math.max(16, t.bits), rules, "MAX - MIN");
      return decimalString(unscaled(a.hiv, t.s) - unscaled(a.lov, t.s), t.s);
    }
    case "CV": {
      /* STDDEV_SAMP(x) / ABS(AVG(x)), as doubles */
      if (a.k < 2) return null;
      const mean = Number(ruledValue(a, { ...m, agg: "AVG", star: false }, src, rules));
      return mean === 0 ? null : Math.sqrt(Math.max(0, a.m2 / (a.k - 1))) / Math.abs(mean);
    }
    default: return metricValue(a, kind);
  }
}

/**
 * The builder's ORDER BY comparator over row numbers of `cols`: NULL is the highest value, text compares by code point,
 * and rows that tie on every key keep their order (`positional`), or compare equal.
 * @param {{ci: number, dir: string}[]} sorts
 * @param {any[]} cols
 * @param {boolean} [positional]
 * @returns {(x: number, y: number) => number}
 */
export function buildComparator(sorts, cols, positional = true) {
  /* where NULLs go: PostgreSQL's NULL is the highest value (last ascending, first descending) */
  const rules = builderRules();
  const nullAt = (an, sign) => (an ? 1 : -1) * (rules.nullsHigh ? sign : -sign);
  const parts = sorts.map((s) => {
    const col = cols[s.ci];
    const key = sortKey(col.spec), spec = col.spec, read = rowsReader(col.rows);
    /* a sort reads each row many times: text from a column batch is decoded once per sort, not once per comparison */
    const memo = !key && columnRowsOf(col.rows) ? new Array(col.rows.length) : null;
    const at = memo ? (x) => { let v = memo[x]; if (v === undefined) { v = read(x); memo[x] = v === undefined ? null : v; } return v; } : read;
    const sign = s.dir === "DESC" ? -1 : 1;
    if (key) {
      return (x, y) => {
        const a = key(at(x)), b = key(at(y));
        const an = a !== a || a === undefined, bn = b !== b || b === undefined;
        if (an || bn) return an && bn ? 0 : nullAt(an, sign);
        return a < b ? -sign : a > b ? sign : 0;
      };
    }
    return (x, y) => {
      const va = at(x), vb = at(y);
      const an = va === null || va === undefined, bn = vb === null || vb === undefined;
      if (an || bn) return an && bn ? 0 : nullAt(an, sign);
      return sign * compareText(String(textOf(va, spec)), String(textOf(vb, spec)));
    };
  });
  return (x, y) => {
    for (let i = 0; i < parts.length; i++) { const c = parts[i](x, y); if (c) return c; }
    return positional ? x - y : 0;
  };
}

/* a group key joins its parts with U+0001 and writes null as U+0000, so no
   two group values can collide by running into each other */
export const keyPart = (v) => (v === null || v === undefined ? "\u0000" : typeof v === "object" ? JSON.stringify(v) : String(v));

/* the group-by positions to scan for, one array per subtotal row: ROLLUP
   drops columns from the right one at a time down to the grand total, CUBE
   is every subset of them. Both start with the full set, so a plain
   GROUP BY is just the one-set list a groupMode of "" produces. */
export const CUBE_MAX_COLS = 8;
export function groupingSets(k, mode) {
  const full = Array.from({ length: k }, (_, i) => i);
  if (mode === "ROLLUP") {
    const sets = [];
    for (let i = k; i >= 0; i--) sets.push(full.slice(0, i));
    return sets;
  }
  if (mode === "CUBE" && k <= CUBE_MAX_COLS) {
    const sets = [];
    for (let mask = (1 << k) - 1; mask >= 0; mask--) {
      const s = [];
      for (let b = 0; b < k; b++) if (mask & (1 << b)) s.push(b);
      sets.push(s);
    }
    return sets;
  }
  return [full];
}

/**
 * One group's running state for one metric. Every field is here rather than
 * per kind so a group is one object shape, but the containers stay null
 * until a metric that needs them turns up -- the way COUNT(DISTINCT)'s set
 * always has.
 */
/** A mode candidate beats another when it is more common, or as common and smaller in the column's order (`less`). */
const modeBetter = (e, best, less) => e.c > best.c || (e.c === best.c && (less ? less(e.v, best.v) : e.at < best.at));
export function newAcc() {
  return { t: 0, n: 0, sum: 0, c: 0, k: 0, mean: 0, m2: 0, lo: Infinity, hi: -Infinity,
    min: null, max: null, set: null, vals: null, freq: null, sorted: false, xi: 0, xb: null, xbad: false, lov: null, hiv: null };
}
/** What a kind has to keep per group, worked out once per kind, not per row. */
const ACC_NEEDS = {};
export function accNeeds(kind) {
  let f = ACC_NEEDS[kind];
  if (!f) {
    f = {
      sum: kind === "SUM" || kind === "AVG",
      stat: kind === "STD" || kind === "STDP" || kind === "VAR" || kind === "CV",
      span: kind === "RANGE",
      vals: kind === "MED" || kind === "IQR" || kind === "P90" || kind === "P95" || kind === "P99",
      set: kind === "COUNT_DISTINCT",
      freq: kind === "MODE",
      minmax: kind === "MIN" || kind === "MAX",
    };
    f.num = f.sum || f.stat || f.span || f.vals;
    ACC_NEEDS[kind] = f;
  }
  return f;
}
/* Neumaier summation: adding a million doubles naively drifts, and the lost
   low bits are exactly what a mean is made of */
function addSum(a, x) {
  const t = a.sum + x;
  a.c += Math.abs(a.sum) >= Math.abs(x) ? (a.sum - t) + x : (x - t) + a.sum;
  a.sum = t;
}

/**
 * What feeding rows into groups needs to know about the metrics, worked out once per batch of rows
 * rather than once per row.
 */
/** A fast 32-bit hash (FNV-1a) of a key's text, for dividing groups or values into slices. */
export function hashKey(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
/**
 * How a streamed aggregate is sliced when its running state would not fit whole. Mode "G" keeps only the
 * groups whose key hashes into slice k of P (each pass then holds about 1/P of the groups); mode "V" keeps
 * only the distinct values (and mode candidates) that hash into slice k, and the passes after the first
 * feed nothing else. Either way the source is read again for every slice, so nothing is written anywhere.
 */
export function sliceFns(slice) {
  if (!slice) return { gslice: null, vslice: null, only: false };
  const P = slice.P, k = slice.k;
  if (slice.mode === "G") return { gslice: (key) => hashKey(key) % P === k, vslice: null, only: false };
  return { gslice: null, vslice: (key) => hashKey(key) % P === k, only: k > 0 };
}
export function groupScanCtx(metrics, mKeys, mSpecs, radix, slice) {
  return {
    metrics, mKeys, radix: !!radix, ...sliceFns(slice),
    needs: metrics.map((m) => accNeeds(m.agg)),
    /* a SUM, AVG or MAX - MIN of an integer or decimal column is kept exactly, as PostgreSQL computes it */
    exact: metrics.map((m, i) => (m.agg === "SUM" || m.agg === "AVG" || m.agg === "CV" ? exactType(mSpecs[i]) : null)),
    /* one comparator per metric, built here rather than per row */
    less: metrics.map((_m, i) => (mKeys[i]
      ? (x, y) => lessThan(x, y)
      : (x, y) => compareText(String(textOf(x, mSpecs[i])), String(textOf(y, mSpecs[i]))) < 0)),
  };
}
/** What a group, a kept value, a distinct value and a mode entry are estimated to cost, for the running byte count. */
export const STATE_BYTES = { group: 96, perMetric: 168, perKeyChar: 2, value: 16, distinct: 72, freq: 104 };

/**
 * Feeds rows into `groups`, which may already hold the running totals of earlier rows: the totals
 * are the only thing kept, so rows can come in batches and be dropped as they are folded. With
 * `keepKeys` each new group also remembers the values it is grouped on (a batch's rows will not
 * be there to ask later), and with `track` its estimated bytes are added to `track.bytes` so a
 * caller can stop a query whose groups, kept values or distinct values are outgrowing memory.
 */
export function feedGroups(groups, ctx, gRows, mRows, positions, index, n, keepKeys, track, lo, hi) {
  const { metrics, mKeys, needs, less, gslice, vslice, only, exact } = ctx, base = ctx.base || 0;
  const kp = keyPart;
  const total = hi == null ? (index ? index.length : n) : hi;       /* a window of the rows, so a long batch can be fed in pieces */
  /* a column batch is read through its reader, not the rows adapter's Proxy, which costs a trap per read */
  const gAt = gRows.map(rowsReader), mAt = mRows.map(rowsReader);
  let bytes = 0, groupBytes = 0, setBytes = 0;
  for (let i = lo || 0; i < total; i++) {
    const r = index ? index[i] : i;
    let key = "";
    for (const g of positions) key += kp(gAt[g](r)) + "\u0001";
    if (gslice && !gslice(key)) continue;          /* another slice's group */
    let acc = groups.get(key);
    if (!acc) {
      if (only) continue;                          /* later passes of a value-sliced run add nothing new */
      acc = { row: r, m: metrics.map(newAcc) };
      if (keepKeys) acc.gv = positions.map((g) => gAt[g](r));
      groups.set(key, acc);
      if (track) { const b = STATE_BYTES.group + metrics.length * STATE_BYTES.perMetric + key.length * STATE_BYTES.perKeyChar; bytes += b; groupBytes += b; }
    }
    for (let m = 0; m < metrics.length; m++) {
      const f = needs[m];
      if (only && !(f.set || f.freq)) continue;
      const a = acc.m[m];
      a.t++;                          /* rows in the group; NULLS is t minus n */
      const v = mAt[m](r);
      if (v === null || v === undefined) continue;
      a.n++;
      if (f.num) {
        const x = mKeys[m] ? mKeys[m](v) : NaN;
        if (x === x) {
          a.k++;
          if (f.sum) addSum(a, x);
          if (exact && exact[m]) addExact(a, v, exact[m]);
          if (f.stat) {
            /* Welford. The textbook E[x^2] - E[x]^2 cancels catastrophically
               when the mean dwarfs the spread -- epoch millis, prices in a
               tight band -- and can come out negative. This is the same one
               pass and the same constant memory, and it stays right. */
            const d = x - a.mean;
            a.mean += d / a.k;
            a.m2 += d * (x - a.mean);
          }
          if (f.span) { if (x < a.lo) { a.lo = x; a.lov = v; } if (x > a.hi) { a.hi = x; a.hiv = v; } }
          if (f.vals) {
            if (a.rh) radixAdd(a.rh, x);
            else {
              if (!a.vals) a.vals = [];
              a.vals.push(x);
              if (track) bytes += STATE_BYTES.value;
              /* a streamed group that keeps more values than this stops keeping them and counts them into
                 buckets instead (src/page/domain/statistics/radix.js): its percentiles are then found by narrowing passes over the
                 file, exactly, without a sorted copy */
              if (ctx.radix && a.vals.length > RADIX.promote) {
                a.rh = newRadix();
                for (const v of a.vals) radixAdd(a.rh, v);
                if (track) bytes += RADIX_BYTES - a.vals.length * STATE_BYTES.value;
                a.vals = null;
              }
            }
          }
        }
      }
      else if (f.set) {
        const dk = kp(v);
        if (vslice && !vslice(dk)) continue;
        if (!a.set) a.set = new Set();
        const before = a.set.size;
        a.set.add(dk);
        if (track && a.set.size !== before) { bytes += STATE_BYTES.distinct; setBytes += STATE_BYTES.distinct; }
      }
      else if (f.freq) {
        const fk = keyPart(v);
        if (vslice && !vslice(fk)) continue;
        if (!a.freq) { a.freq = new Map(); a.less = less[m]; }
        const hit = a.freq.get(fk);
        if (hit) hit.c++; else { a.freq.set(fk, { v, c: 1, at: base + r }); if (track) { bytes += STATE_BYTES.freq; setBytes += STATE_BYTES.freq; } }
      }
      else if (f.minmax) {
        if (a.min === null || less[m](v, a.min)) a.min = v;
        if (a.max === null || less[m](a.max, v)) a.max = v;
      }
    }
  }
  if (track) { track.bytes += bytes; track.group += groupBytes; track.set += setBytes; }
}
export function scanGroups(gRows, mRows, mKeys, mSpecs, metrics, positions, index, n) {
  const groups = new Map();
  feedGroups(groups, groupScanCtx(metrics, mKeys, mSpecs), gRows, mRows, positions, index, n, false, null);
  return groups;
}
/**
 * Exact quantiles, each linearly interpolated between the two values it falls
 * between -- what PostgreSQL's PERCENTILE_CONT and numpy's percentile both give.
 * Exact means the values are kept, so a percentile metric costs memory in
 * the group that a streaming one does not. The two values are found by
 * selection (expressions/select.js), not by sorting every value; a streamed
 * group that counted its values instead has them from its narrowing passes.
 */
export function quantilesOf(a, ps) {
  if (a.rh) return ps.map((p) => radixQuantile(a.rh, p));
  const v = a.vals;
  if (!v || !v.length) return ps.map(() => null);
  const n = v.length, places = [];
  for (const p of ps) { const lo = Math.floor((n - 1) * p); places.push(lo, Math.min(n - 1, lo + 1)); }
  const at = valuesAt(v, places, T_DOUBLE, (x, y) => x - y);
  return ps.map((p) => {
    const h = (n - 1) * p, lo = Math.floor(h), d = h - lo;
    return d ? at.get(lo) + (at.get(lo + 1) - at.get(lo)) * d : at.get(lo);
  });
}
export const quantileOf = (a, p) => quantilesOf(a, [p])[0];
export function metricValue(m, kind) {
  switch (kind) {
    case "COUNT": return m.n;
    case "COUNT_STAR": return m.t;           /* COUNT(*): every row, NULL or not */
    case "COUNT_DISTINCT": return (m.dc || 0) + (m.set ? m.set.size : 0);
    case "NULLS": return m.t - m.n;
    case "SUM": return m.n ? m.sum + m.c : null;
    case "AVG": return m.n ? (m.sum + m.c) / m.n : null;
    case "MIN": return m.min;
    case "MAX": return m.max;
    case "RANGE": return m.k ? m.hi - m.lo : null;
    /* m2 is a sum of squares and cannot really be negative; rounding can
       still leave it a hair below zero on a constant column */
    case "STD": return m.k > 1 ? Math.sqrt(Math.max(0, m.m2 / (m.k - 1))) : null;
    case "STDP": return m.k ? Math.sqrt(Math.max(0, m.m2 / m.k)) : null;
    case "VAR": return m.k > 1 ? Math.max(0, m.m2 / (m.k - 1)) : null;
    /* spread divided by level: unitless, so it is the one metric that
       compares columns which have no business being compared in their own
       units. Undefined at a mean of zero, where it would divide by it. */
    case "CV": return m.k > 1 && m.mean !== 0 ? Math.sqrt(Math.max(0, m.m2 / (m.k - 1))) / Math.abs(m.mean) : null;
    case "MED": return quantileOf(m, 0.5);
    case "P90": return quantileOf(m, 0.9);
    case "P95": return quantileOf(m, 0.95);
    case "P99": return quantileOf(m, 0.99);
    case "IQR": { const [a, b] = quantilesOf(m, [0.25, 0.75]); return a === null ? null : b - a; }
    case "MODE": {
      let best = m.best || null;                /* the best candidate of the slices already finished */
      /* of values equally common, PostgreSQL's mode() keeps the first in the column's order: the smallest */
      if (m.freq) for (const e of m.freq.values()) if (!best || modeBetter(e, best, m.less)) best = e;
      return best ? best.v : null;
    }
    default: return null;
  }
}
export const AGG_COUNT_SPEC = { kind: "number", label: "count", physical: "INT64", convert: (v) => v };
export function metricSpec(m, cols) {
  const src = cols[m.ci];
  const counts = m.agg === "COUNT" || m.agg === "COUNT_DISTINCT" || m.agg === "NULLS";
  /* MIN/MAX/MODE hand back a value the column really holds, so they keep its
     type; everything else is a derived number, and one that has left the
     column's units behind -- STD of a timestamp is a duration, not a date */
  const keeps = m.agg === "MIN" || m.agg === "MAX" || m.agg === "MODE";
  const ruled = counts || keeps ? null : ruledSpec(m.agg, src.spec, builderRules());
  if (ruled) return ruled;
  return counts ? AGG_COUNT_SPEC : keeps ? src.spec : { kind: "number", label: m.agg.toLowerCase(), physical: src.spec.physical, convert: (v) => v };
}
export function metricName(m, cols) { return m.alias || (m.star ? "COUNT(*)" : AGG_SHORT[m.agg] + "(" + cols[m.ci].name + ")"); }
/** What a metric computes: COUNT(*) is a COUNT that counts rows, not the non-NULL values of the column it rides on. */
export const metricKind = (m) => (m.star && m.agg === "COUNT" ? "COUNT_STAR" : m.agg);

export function aggregate(q, cols, index, n) {
  const gcis = q.groupBy;
  if (q.groupMode === "PIVOT" && gcis.length >= 1) return pivotTable(q, cols, index, n);

  const metrics = q.metrics.filter((m) => cols[m.ci]);
  const gRows = gcis.map((ci) => cols[ci].rows);
  const mRows = metrics.map((m) => cols[m.ci].rows);
  const mKeys = metrics.map((m) => sortKey(cols[m.ci].spec));
  const mSpecs = metrics.map((m) => cols[m.ci].spec);

  const outCols = [];
  for (const ci of gcis) outCols.push({ name: cols[ci].name, spec: cols[ci].spec, leaf: cols[ci].leaf, rows: [] });
  for (const m of metrics) outCols.push({ name: metricName(m, cols), spec: metricSpec(m, cols), rows: [] });

  /* every grouping set is a full pass over the rows: SUM could be re-added
     across a finer group's already-summed rows, but AVG, MIN/MAX and
     COUNT(DISTINCT) cannot be derived from an already-aggregated subtotal,
     so each set scans fresh rather than rolling up the previous one */
  for (const positions of groupingSets(gcis.length, q.groupMode)) {
    emitGroups(outCols, scanGroups(gRows, mRows, mKeys, mSpecs, metrics, positions, index, n), gcis, positions, metrics, cols);
  }
  return outCols;
}
/**
 * Writes finished groups out as rows. A column this grouping set dropped shows null, the same as
 * SQL's own ROLLUP/CUBE -- indistinguishable from a real null there, which is the one ambiguity
 * the standard has too. A group that kept its own key values (a streamed one) reads them from
 * there; otherwise they come from the row it first appeared at.
 */
export function emitGroups(outCols, groups, gcis, positions, metrics, cols) {
  const rules = builderRules();
  for (const acc of groups.values()) {
    let k = 0;
    for (let g = 0; g < gcis.length; g++) {
      const at = positions.indexOf(g);
      outCols[k++].rows.push(at < 0 ? null : acc.gv ? acc.gv[at] : cols[gcis[g]].rows[acc.row]);
    }
    for (let m = 0; m < metrics.length; m++) outCols[k++].rows.push(ruledValue(acc.m[m], metrics[m], cols[metrics[m].ci].spec, rules));
  }
}

/**
 * Which rows of a batch pass the WHERE clause: null when there is none (every row does), else their indexes. The
 * clauses run as a predicate program in the kernels; matchIndexJs is the per-row evaluation it answers as.
 */
export function matchIndex(q, cols, n) {
  if (KERNELS.predOff) return matchIndexJs(q, cols, n);
  const program = filterProgram(q.filters, cols);
  if (!program) return null;
  return predicateIndex(program, cols, n);
}

/** matchIndex row by row, with compileFilter's tests: the oracle the kernels are checked against. */
export function matchIndexJs(q, cols, n) {
  const groups = orGroups(q.filters, cols);
  if (!groups.length) return null;
  const buf = new Int32Array(n);
  let k = 0;
  for (let r = 0; r < n; r++) {
    for (let g = 0; g < groups.length; g++) {
      const grp = groups[g];
      let ok = true;
      for (let i = 0; i < grp.length; i++) if (!grp[i](r)) { ok = false; break; }
      if (ok) { buf[k++] = r; break; }
    }
  }
  return buf.slice(0, k);
}

/** True when a query can be answered by folding row groups one at a time (everything but a pivot). */
export function streamable(q) {
  return q.mode === "agg" && (q.groupBy.length > 0 || q.metrics.length > 0) && q.groupMode !== "PIVOT";
}

/**
 * A streamed aggregate: running totals per group (one map per grouping set), fed a batch of decoded
 * rows at a time. `bytes` is the running estimate of what the totals, the values a percentile keeps
 * and the distinct values a count keeps have cost so far.
 */
export function newAggStream(q, cols, slice) {
  const metrics = q.metrics.filter((m) => cols[m.ci]);
  const sets = groupingSets(q.groupBy.length, q.groupMode);
  return { q, metrics, sets, slice: slice || null, maps: sets.map(() => new Map()), track: { bytes: 0, group: 0, set: 0 }, rows: 0, matched: 0, batches: 0, last: cols };
}
/** True when the query has a metric that keeps distinct values or mode candidates, the only kind a value slice can shrink. */
export function hasSetMetrics(q) {
  return q.metrics.some((m) => { const f = accNeeds(m.agg); return f.set || f.freq; });
}
/**
 * After a pass of a value-sliced run: what this slice's distinct values and mode candidates came to is folded
 * into totals and the sets are let go, so the next slice starts empty. Distinct values in different slices are
 * different values, so their counts simply add; the mode is the best candidate seen in any slice.
 */
export function endValueSlice(st) {
  for (const map of st.maps) {
    for (const acc of map.values()) {
      for (const a of acc.m) {
        if (a.set) { a.dc = (a.dc || 0) + a.set.size; a.set = null; }
        if (a.freq) {
          for (const e of a.freq.values()) if (!a.best || modeBetter(e, a.best, a.less)) a.best = e;
          a.freq = null;
        }
      }
    }
  }
  st.track.bytes -= st.track.set;
  st.track.set = 0;
}
export function feedAggBatch(st, cols, n) {
  if (st.kernel) { feedAggKernel(st, cols, n); return; }
  const q = st.q, gcis = q.groupBy;
  const index = matchIndex(q, cols, n);
  const gRows = gcis.map((ci) => cols[ci].rows);
  const mRows = st.metrics.map((m) => cols[m.ci].rows);
  const ctx = groupScanCtx(st.metrics, st.metrics.map((m) => sortKey(cols[m.ci].spec)), st.metrics.map((m) => cols[m.ci].spec), true, st.slice);
  ctx.base = st.rows;                    /* rows before this batch: where a value was first seen decides a tied mode */
  for (let i = 0; i < st.sets.length; i++) feedGroups(st.maps[i], ctx, gRows, mRows, st.sets[i], index, n, true, st.track);
  st.rows += n;
  st.matched += index ? index.length : n;
  st.batches++;
  st.last = cols;
}
/**
 * The same as feedAggBatch, in pieces: after each window of rows `pause(set, sets, done, total)` is awaited, so a caller can
 * report progress and let the page breathe. A CUBE over several columns is many grouping sets over every row, which is
 * seconds of work for one row group, and this is what keeps that from being a frozen page.
 */
export async function feedAggBatchAsync(st, cols, n, pause) {
  if (st.kernel) {
    feedAggKernel(st, cols, n);
    if (pause) await pause(0, 1, 1, 1);
    return;
  }
  const q = st.q, gcis = q.groupBy;
  const index = matchIndex(q, cols, n);
  const gRows = gcis.map((ci) => cols[ci].rows);
  const mRows = st.metrics.map((m) => cols[m.ci].rows);
  const ctx = groupScanCtx(st.metrics, st.metrics.map((m) => sortKey(cols[m.ci].spec)), st.metrics.map((m) => cols[m.ci].spec), true, st.slice);
  ctx.base = st.rows;
  const total = index ? index.length : n, STEP = 25000;
  for (let i = 0; i < st.sets.length; i++) {
    for (let lo = 0; lo < total; lo += STEP) {
      feedGroups(st.maps[i], ctx, gRows, mRows, st.sets[i], index, n, true, st.track, lo, Math.min(total, lo + STEP));
      if (pause) await pause(i, st.sets.length, Math.min(total, lo + STEP), total);
    }
  }
  st.rows += n;
  st.matched += total;
  st.batches++;
  st.last = cols;
}
// the passes that find exact percentiles for groups that kept counts instead of values
const QUANTILES = { MED: [0.5], P90: [0.9], P95: [0.95], P99: [0.99], IQR: [0.25, 0.75] };
export const isQuantile = (agg) => !!QUANTILES[agg];
const eachRadix = (st, fn) => {
  for (const map of st.maps) for (const acc of map.values()) for (let m = 0; m < st.metrics.length; m++) if (acc.m[m].rh) fn(acc.m[m].rh, m);
};
/** After the first pass: where in its buckets each wanted rank falls. */
export function radixPlanStream(st) {
  eachRadix(st, (rh, m) => planRadix(rh, QUANTILES[st.metrics[m].agg]));
}
export function radixOpenStream(st) {
  let open = false;
  eachRadix(st, (rh) => { if (radixOpen(rh)) open = true; });
  return open;
}
/** What the next narrowing pass will hold: the buckets it gathers and the digit counters it fills. */
export function radixPendingBytes(st) {
  let bytes = 0;
  eachRadix(st, (rh) => { bytes += radixPending(rh); });
  return bytes;
}
/** The columns a narrowing pass has to read: what groups and filters need, and only the percentile columns still open. */
export function radixColumns(st) {
  const need = new Set(st.q.groupBy);
  for (const f of st.q.filters) need.add(f.ci);
  eachRadix(st, (rh, m) => { if (radixOpen(rh)) need.add(st.metrics[m].ci); });
  return need;
}
/** One batch of a narrowing pass: every value goes to the targets its group's buckets still want. */
export function radixFeedBatch(st, cols, n) {
  const q = st.q, gcis = q.groupBy;
  const index = matchIndex(q, cols, n);
  const total = index ? index.length : n;
  const gRows = gcis.map((ci) => cols[ci].rows);
  const mRows = st.metrics.map((m) => cols[m.ci].rows);
  const mKeys = st.metrics.map((m) => sortKey(cols[m.ci].spec));
  const kp = keyPart;   /* the keys feedGroups made */
  for (let s = 0; s < st.sets.length; s++) {
    const positions = st.sets[s], map = st.maps[s];
    for (let i = 0; i < total; i++) {
      const r = index ? index[i] : i;
      let key = "";
      for (const g of positions) key += kp(gRows[g][r]) + "\u0001";
      const acc = map.get(key);                  /* a group in another slice was never kept, so it is not here */
      if (!acc) continue;
      for (let m = 0; m < st.metrics.length; m++) {
        const rh = acc.m[m].rh;
        if (!rh || !rh.targets) continue;
        const v = mRows[m][r];
        if (v === null || v === undefined) continue;
        const x = mKeys[m] ? mKeys[m](v) : NaN;
        if (x === x) radixVisit(rh, x);
      }
    }
  }
}
/** After a narrowing pass over the whole file. */
export function radixAdvanceStream(st) {
  eachRadix(st, (rh) => { if (radixOpen(rh)) radixAdvance(rh); });
}

/** The output columns of a finished stream, named and typed from the last batch's columns. */
export function finishAggStream(st) {
  const q = st.q, gcis = q.groupBy, cols = st.last, metrics = st.metrics;
  const outCols = [];
  for (const ci of gcis) outCols.push({ name: cols[ci].name, spec: cols[ci].spec, leaf: cols[ci].leaf, rows: [] });
  for (const m of metrics) outCols.push({ name: metricName(m, cols), spec: metricSpec(m, cols), rows: [] });
  if (st.kernel) { emitKernelGroups(outCols, st); return outCols; }
  for (let i = 0; i < st.sets.length; i++) emitGroups(outCols, st.maps[i], gcis, st.sets[i], metrics, cols);
  return outCols;
}

/**
 * How a builder aggregate folds in the kernels: the domain of each key and each metric's fold, with what its
 * value is read back as. Null where any part is JS's: a percentile, RANGE or CV, ROLLUP or CUBE (several grouping
 * sets), a pivot, a column the kernels do not read (aggDomOfSpec), a MIN, MAX or MODE of booleans (lessThan never
 * orders them, so JS keeps the first), and a double made from a decimal of more than 15 digits (parseFloat rounds it,
 * the kernel would not).
 * @param {object} q
 * @param {object[]} cols
 * @returns {{keys: object[], folds: object[], uses: object[]} | null}
 */
export function aggKernelPlan(q, cols) {
  if (KERNELS.aggOff || q.groupMode === "PIVOT" || groupingSets(q.groupBy.length, q.groupMode).length !== 1 || q.groupBy.length > 15) return null;
  const keys = [];
  for (const ci of q.groupBy) {
    const d = cols[ci] ? aggDomOfSpec(cols[ci].spec) : null;
    if (!d) return null;
    keys.push(d);
  }
  const folds = [], uses = [];
  for (const m of q.metrics.filter((x) => cols[x.ci])) {
    const kind = metricKind(m), spec = cols[m.ci].spec, dom = aggDomOfSpec(spec), t = exactType(spec);
    const add = (op) => { folds.push({ op, dom, flags: 0, ci: m.ci }); return folds.length - 1; };
    if (kind === "COUNT_STAR") { uses.push({ kind }); continue; }
    if (!dom) return null;
    const lossy = dom.domain === AGG_DOMAIN.dec && dom.precision > 15;
    switch (kind) {
      case "COUNT": case "NULLS": uses.push({ kind, f: add(AGG_OP.nonNull) }); break;
      case "COUNT_DISTINCT": uses.push({ kind, f: add(AGG_OP.distinct) }); break;
      case "SUM": case "AVG":
        if (t) {
          if (dom.domain !== AGG_DOMAIN.int && dom.domain !== AGG_DOMAIN.dec) return null;
          uses.push({ kind, t, f: add(AGG_OP.sumExact) });
        } else {
          if (dom.domain === AGG_DOMAIN.text || lossy) return null;
          uses.push({ kind, f: add(AGG_OP.sumNeumaier) });
        }
        break;
      case "STD": case "STDP": case "VAR":
        if (dom.domain === AGG_DOMAIN.text || lossy) return null;
        uses.push({ kind, f: add(AGG_OP.welford) });
        break;
      case "MIN": case "MAX": case "MODE":
        if (dom.domain === AGG_DOMAIN.bool || lossy) return null;
        uses.push({ kind, f: add(kind === "MIN" ? AGG_OP.min : kind === "MAX" ? AGG_OP.max : AGG_OP.mode) });
        break;
      default: return null;
    }
  }
  if (folds.length > 64) return null;
  return { keys, folds, uses };
}

/**
 * A streamed aggregate whose groups live in the kernels' arena (`inst`, an AggInstance): what newAggStream makes,
 * with the fold done by a KernelAgg. `slice` is the kernels' (a bucket-to-slice table); `direct` a single integer
 * key's range from the footer, found by value instead of by hash.
 */
export function newAggStreamKernel(q, cols, inst, plan, slice, direct) {
  const st = newAggStream(q, cols, null);
  const agg = new KernelAgg(inst, { keys: plan.keys, folds: plan.folds.map((f) => ({ op: f.op, dom: f.dom, flags: f.flags })), slice: slice || null, direct: direct || null });
  st.kernel = { inst, plan, agg };
  return st;
}

/** One batch into a kernel stream: the WHERE's surviving rows, then the fold in the arena. */
function feedAggKernel(st, cols, n) {
  const q = st.q, k = st.kernel, index = matchIndex(q, cols, n);
  if (st.rows + n > 4e9) throw new AggDecline("more rows than the kernels' counts hold");
  k.agg.feed(q.groupBy.map((ci) => cols[ci].rows), k.plan.folds.map((f) => cols[f.ci].rows), n, index);
  st.rows += n;
  st.matched += index ? index.length : n;
  st.batches++;
  st.last = cols;
  st.track.bytes = k.inst.used();
}

/**
 * A kernel stream's groups as rows, with the values emitGroups and ruledValue give: counts as numbers, an exact SUM
 * and AVG as PostgreSQL types them (bigint, numeric), a double SUM as the compensated total, Welford's variance. The
 * answer stays in typed arrays copied out of the arena (a column batch per column, as a file's columns are), and a value
 * becomes JS only when its row is read: a 10 M-group answer shows its first page without 10 M values made.
 */
function emitKernelGroups(outCols, st) {
  const q = st.q, agg = st.kernel.agg, plan = st.kernel.plan, rules = builderRules();
  /* the JS fold makes the one group of an aggregate with no GROUP BY on its first row: over no rows there is none */
  if (!q.groupBy.length && st.matched === 0) return;
  const G = agg.groups();
  for (let k = 0; k < q.groupBy.length; k++) outCols[k].rows = batchRowsOf(agg.keyBatch(k));
  const counts = agg.rowCounts();
  plan.uses.forEach((u, j) => {
    outCols[q.groupBy.length + j].rows = kernelUseRows(u, agg, u.f === undefined ? 0 : agg.foldAt[u.f], counts, G, plan, rules);
  });
}
/** A batch's rows as the page keeps a column's: the typed array itself where every row is a plain number. */
const batchRowsOf = (batch) => batchRows(batch, null, { identity: true, text: true });
/** Counts as rows: the same 32 bits read as int32 when every count fits, else as doubles. */
function countRows(c) {
  for (let g = 0; g < c.length; g++) if (c[g] > 0x7fffffff) return Float64Array.from(c);
  return new Int32Array(c.buffer, c.byteOffset, c.length);
}
/** A validity bitmap with the groups `absent` says have no value cleared, or null when every group has one. */
function presentWhere(G, absent) {
  let bits = null;
  for (let g = 0; g < G; g++) {
    if (!absent(g)) continue;
    if (!bits) { bits = new Uint8Array((G + 7) >> 3); bits.fill(255); }
    bits[g >> 3] &= ~(1 << (g & 7));
  }
  return bits;
}
/** A double SUM or AVG: the state's count, sum and compensation read in one pass, null where no row was summed. */
function floatSumRows(u, agg, at, G) {
  const out = new Float64Array(G), avg = u.kind === "AVG";
  let validity = null;
  agg.gather(at, 24, (u8, base, from, m) => {
    const n = new Uint32Array(u8.buffer, base, 6 * m), f = new Float64Array(u8.buffer, base, 3 * m);
    for (let j = 0; j < m; j++) {
      const c = n[6 * j], g = from + j;
      if (c) { out[g] = avg ? (f[3 * j + 1] + f[3 * j + 2]) / c : f[3 * j + 1] + f[3 * j + 2]; continue; }
      if (!validity) { validity = new Uint8Array((G + 7) >> 3); validity.fill(255); }
      validity[g >> 3] &= ~(1 << (g & 7));
    }
  });
  return batchRowsOf(new ColumnBatch({ kind: "f64", length: G, values: out, validity }));
}
/**
 * An exact SUM or AVG, as PostgreSQL types it: a decimal or wide integer's sum as numeric (int128 at the scale), an
 * int32 or narrower column's as bigint (with PostgreSQL's error where a total leaves 64 bits), an AVG as numeric worked
 * out when its row is read.
 */
function exactSumRows(u, agg, at, G, rules) {
  const n = agg.u32At(at), flags = agg.u32At(at + 4), w = agg.i128At(at + 16), validity = presentWhere(G, (g) => !n[g]);
  for (let g = 0; g < G; g++) if (flags[g] & AGG_STATE_OVERFLOW) throw new AggDecline("an exact sum past 128 bits");
  const total = (g) => (w[2 * g + 1] << 64n) + BigInt.asUintN(64, w[2 * g]);
  if (u.kind === "AVG") {
    const scale = u.t.dec ? u.t.s : 0;
    return computedRows(G, (g) => (n[g] ? numericDivide(decimalString(total(g), scale), String(n[g]), rules.profile.numericMinSignificant) : null));
  }
  if (u.t.dec || u.t.bits > 32) return batchRowsOf(new ColumnBatch({ kind: "i128", length: G, values: w, validity, scale: u.t.dec ? u.t.s : 0 }));
  /* a total fits 64 bits when its high word is the low word's sign */
  const w32 = new Int32Array(w.buffer, w.byteOffset, 4 * G), lo = new BigInt64Array(G), lo32 = new Int32Array(lo.buffer);
  for (let g = 0; g < G; g++) {
    const sign = w32[4 * g + 1] >> 31;
    if (n[g] && (w32[4 * g + 2] !== sign || w32[4 * g + 3] !== sign)) checkInt(total(g), 64, rules, "the sum");
    lo32[2 * g] = w32[4 * g];
    lo32[2 * g + 1] = w32[4 * g + 1];
  }
  return batchRowsOf(new ColumnBatch({ kind: "i64", length: G, values: lo, validity }));
}
/** One metric of a kernel stream's answer as rows. */
function kernelUseRows(u, agg, at, counts, G, plan, rules) {
  switch (u.kind) {
    case "COUNT_STAR": return countRows(counts);
    case "COUNT": case "COUNT_DISTINCT": return countRows(agg.u32At(at));
    case "NULLS": { const c = agg.u32At(at); for (let g = 0; g < G; g++) c[g] = counts[g] - c[g]; return countRows(c); }
    case "SUM": case "AVG": return u.t ? exactSumRows(u, agg, at, G, rules) : floatSumRows(u, agg, at, G);
    case "STD": case "STDP": case "VAR": {
      const k = agg.u32At(at + 4), m2 = agg.f64At(at + 16);
      const validity = presentWhere(G, (g) => (u.kind === "STDP" ? !k[g] : k[g] <= 1));
      for (let g = 0; g < G; g++) {
        const kk = k[g];
        if (u.kind === "STD") m2[g] = kk > 1 ? Math.sqrt(Math.max(0, m2[g] / (kk - 1))) : 0;
        else if (u.kind === "STDP") m2[g] = kk ? Math.sqrt(Math.max(0, m2[g] / kk)) : 0;
        else m2[g] = kk > 1 ? Math.max(0, m2[g] / (kk - 1)) : 0;
      }
      return batchRowsOf(new ColumnBatch({ kind: "f64", length: G, values: m2, validity }));
    }
    default: return batchRowsOf(agg.valueBatch(at, plan.folds[u.f].dom));
  }
}
/** What identifies an aggregate's answer, so a stored one can be reused when only the ordering or limit changed. */
/** The stored streamed aggregate, if it is the answer to the query on screen. */
export function aggKept() {
  const q = state.query, a = state.agg;
  if (!q || !a || a.dataset !== state.dataset) return null;
  if (!(q.mode === "agg" && (q.groupBy.length || q.metrics.length))) return null;
  return a.sig === aggSignature(q) ? a : null;
}
export function aggSignature(q) {
  return JSON.stringify([q.filters.map((f) => [f.ci, f.pred, f.value, f.valueTo, f.linker]), q.groupBy, q.groupMode,
    q.metrics.map((m) => [m.id, m.ci, m.agg, m.alias])]);
}

/* Excel-style reshape: the last GROUP BY column's own distinct values
   become new output columns instead of a row of their own, and every
   other grouped column stays a row dimension. A cell nothing matched is
   null, same as an unfilled cell in a spreadsheet pivot. Past
   PIVOT_MAX_COLS distinct values, the rest fold into one "(other)"
   column rather than being dropped -- every row is still accounted for. */
export const PIVOT_MAX_COLS = 50;
export function mergeAcc(target, acc, metrics, mKeys, mSpecs) {
  for (let mi = 0; mi < metrics.length; mi++) {
    const a = acc.m[mi], o = target[mi], f = accNeeds(metrics[mi].agg);
    o.t += a.t;
    o.n += a.n;
    if (f.sum) { const x = a.n ? a.sum + a.c : NaN; if (x === x) addSum(o, x); }
    /* the exact totals add up exactly */
    if (a.xb !== null || a.xi) { o.xb = (o.xb || 0n) + (a.xb || 0n) + BigInt(a.xi); }
    if (a.xbad) o.xbad = true;
    if (f.stat) {
      /* Chan's parallel form: two Welford states combine exactly, which is
         what lets a pivot merge partial groups instead of rescanning them */
      if (a.k) {
        const k = o.k + a.k, d = a.mean - o.mean;
        o.m2 += a.m2 + d * d * ((o.k * a.k) / k);
        o.mean += d * (a.k / k);
        o.k = k;
      }
    } else o.k += a.k;
    if (f.span) { if (a.lo < o.lo) { o.lo = a.lo; o.lov = a.lov; } if (a.hi > o.hi) { o.hi = a.hi; o.hiv = a.hiv; } }
    if (f.vals && a.vals) {
      if (!o.vals) o.vals = [];
      for (let i = 0; i < a.vals.length; i++) o.vals.push(a.vals[i]);
    }
    if (f.set && a.set) { if (!o.set) o.set = new Set(); for (const v of a.set) o.set.add(v); }
    if (f.freq && a.freq) {
      if (!o.freq) { o.freq = new Map(); o.less = a.less; }
      for (const [fk, e] of a.freq) {
        const hit = o.freq.get(fk);
        if (hit) hit.c += e.c; else o.freq.set(fk, { v: e.v, c: e.c, at: e.at });
      }
    }
    if (f.minmax) {
      const cmpLess = mKeys[mi]
        ? (x, y) => lessThan(x, y)
        : (x, y) => String(textOf(x, mSpecs[mi])) < String(textOf(y, mSpecs[mi]));
      if (a.min !== null && (o.min === null || cmpLess(a.min, o.min))) o.min = a.min;
      if (a.max !== null && (o.max === null || cmpLess(o.max, a.max))) o.max = a.max;
    }
  }
}
export function pivotTable(q, cols, index, n) {
  const gcis = q.groupBy;
  const rowCis = gcis.slice(0, -1);
  const pivotCi = gcis[gcis.length - 1];
  const pivotSpec = cols[pivotCi].spec;
  const declared = q.metrics.filter((m) => cols[m.ci]);
  /* an empty METRICS zone still needs something in each cell, so pivot
     falls back to COUNT of the pivoted column, the way a fresh Excel
     pivot defaults its Values area to Count */
  const metrics = declared.length ? declared : [{ id: "n", ci: pivotCi, agg: "COUNT", alias: "" }];

  const gRows = gcis.map((ci) => cols[ci].rows);
  const mRows = metrics.map((m) => cols[m.ci].rows);
  const mKeys = metrics.map((m) => sortKey(cols[m.ci].spec));
  const mSpecs = metrics.map((m) => cols[m.ci].spec);
  const positions = gcis.map((_, i) => i);
  const groups = scanGroups(gRows, mRows, mKeys, mSpecs, metrics, positions, index, n);

  const rowOrder = [];
  const rowIndex = new Map();     /* rowKey -> { dims, cells: Map(pivotKey -> acc), other } */
  const pivotOrder = [];
  const pivotIndex = new Map();   /* pivotKey -> raw pivot value */
  let overflow = false;

  for (const acc of groups.values()) {
    let rk = "";
    for (const ci of rowCis) rk += keyPart(cols[ci].rows[acc.row]) + "\u0001";
    let rec = rowIndex.get(rk);
    if (!rec) {
      rec = { dims: rowCis.map((ci) => cols[ci].rows[acc.row]), cells: new Map(), other: null };
      rowIndex.set(rk, rec);
      rowOrder.push(rk);
    }
    const pv = cols[pivotCi].rows[acc.row];
    const pk = keyPart(pv);
    let known = pivotIndex.has(pk);
    if (!known && pivotOrder.length < PIVOT_MAX_COLS) { pivotIndex.set(pk, pv); pivotOrder.push(pk); known = true; }
    if (known) rec.cells.set(pk, acc);
    else {
      overflow = true;
      if (!rec.other) rec.other = metrics.map(newAcc);
      mergeAcc(rec.other, acc, metrics, mKeys, mSpecs);
    }
  }

  const outCols = [];
  for (const ci of rowCis) outCols.push({ name: cols[ci].name, spec: cols[ci].spec, leaf: cols[ci].leaf, rows: [] });
  const pivotCols = [];   /* { pk, mi } in output order, parallel to outCols past the row dims */
  const addPivotGroup = (pk, label) => {
    for (let mi = 0; mi < metrics.length; mi++) {
      const name = metrics.length > 1 ? label + " · " + metricName(metrics[mi], cols) : label;
      outCols.push({ name, spec: metricSpec(metrics[mi], cols), rows: [] });
      pivotCols.push({ pk, mi });
    }
  };
  for (const pk of pivotOrder) addPivotGroup(pk, pk === "\u0000" ? "(null)" : textOf(pivotIndex.get(pk), pivotSpec));
  if (overflow) addPivotGroup(null, "(other)");

  for (const rk of rowOrder) {
    const rec = rowIndex.get(rk);
    let k = 0;
    for (let i = 0; i < rowCis.length; i++) outCols[k++].rows.push(rec.dims[i]);
    for (const { pk, mi } of pivotCols) {
      let bucket = null;
      if (pk === null) bucket = rec.other ? rec.other[mi] : null;
      else { const acc = rec.cells.get(pk); bucket = acc ? acc.m[mi] : null; }
      outCols[k++].rows.push(bucket ? ruledValue(bucket, metrics[mi], cols[metrics[mi].ci].spec, builderRules()) : null);
    }
  }
  return outCols;
}

export function runQuery() {
  const q = state.query, table = state.table;
  if (!table) return;
  /* a whole-file aggregate that was streamed is kept, so ordering or limiting it does not re-aggregate
     over whatever rows happen to be loaded */
  const kept = aggKept();
  /* running is what settles it: an aggregate about to replace the grid does
     not need the columns it is replacing */
  if (!kept && needFilled([...neededColumns(table, true)], runQuery)) return;
  const t0 = performance.now();
  const cols = table.cols, n = kept ? kept.rows : table.rowsLoaded;

  let index = kept ? null : matchIndex(q, cols, n);

  let view;
  if (q.mode === "agg" && (q.groupBy.length || q.metrics.length)) {
    /* the answer's rows are shared, never copied: an ORDER BY is an index over them and a LIMIT a count, as a row view's are */
    const outCols = kept ? kept.outCols.map((c) => Object.assign({}, c)) : aggregate(q, cols, index, n);
    let count = outCols.length ? outCols[0].rows.length : 0;
    const order = aggSort(q, cols, outCols);
    let at = null;
    if (order) {
      at = new Int32Array(count);
      for (let i = 0; i < count; i++) at[i] = i;
      at.sort(buildComparator(order, outCols));
    }
    if (q.limit != null && q.limit < count) { count = q.limit; if (at) at = at.subarray(0, count); }
    view = { cols: outCols, index: at, count, agg: true, label: "grouped" };
  } else {
    const outCols = q.select.length ? q.select.map((ci) => cols[ci]).filter(Boolean) : displayCols(cols);
    if (q.sort.length) {
      if (!index) { index = new Int32Array(n); for (let i = 0; i < n; i++) index[i] = i; }
      index.sort(buildComparator(q.sort, cols));
    }
    let count = index ? index.length : n;
    if (q.limit != null && q.limit < count) {
      count = q.limit;
      if (index) index = index.subarray(0, count);
    }
    view = { cols: outCols, index, count, agg: false,
      label: !index ? (count < n ? "limited" : null) : orGroups(q.filters, cols).length ? "filtered" : "sorted" };
  }
  q.active = true;
  recordHistory();
  const ms = Math.round(performance.now() - t0);
  setView(view);
  const skipped = q.filters.filter((f) => filterIssue(f, cols)).length;
  /* a partial answer says how partial: "from 250,000 read" hides that the file has ten million */
  const ofTotal = table.dataset.numRows;
  const scan = kept ? kept.plan : table.scan;
  const partial = !kept && table.truncated;
  /* one way of saying what the answer covers, the same as the scope line under it: a whole-file answer says so and never
     mentions how many rows happen to be loaded; only a plain browse says how much of the file it has read */
  const covers = kept ? "from " + num(kept.rows) + " rows"
    : table.topk ? "from the top of " + num(table.topk.seen) + " matching rows"
    : table.scan ? (partial ? "first matches" : "matching") + " &middot; whole file of " + num(ofTotal) + " rows"
    : partial ? "from the first " + num(n) + " of " + num(ofTotal) + " rows" : "from " + num(n);
  $("qstat").innerHTML = "<b>" + num(view.count) + "</b> " + (view.agg ? "groups" : "rows") +
    " " + covers + " &middot; " + (kept ? kept.ms : ms) + " ms" +
    (skipped ? " &middot; <em class='qwarn'>" + skipped + " clause" + (skipped === 1 ? "" : "s") +
      " skipped</em>" : "") +
    (scan ? " &middot; over " + num(scan.kept) + " of " + num(scan.total) +
      " row groups" : "");
  describeScope();
}
// the top rows of the whole file, without holding the file
/**
 * A bounded ranking: the K best rows seen so far by the query's ORDER BY, each kept as just its sort values and
 * where it came from (part, row group, row number). Memory is K rows of the sort columns, however many rows go by.
 * With `arena` bytes for the order kernels, each row group's rows are ranked there first: the group sends only
 * its best rows that can still beat the K-th kept, so the merge here compares a few rows, never every one.
 *
 * A stretch of a sorted scroll is a ranking too: `after` keeps only the rows that come after a given row in the
 * order, and `reverse` ranks the order backwards (row groups are then fed last first), for the stretch before one.
 * @param {any} q
 * @param {number} k
 * @param {number} [arena] bytes the kernel instance may hold (one row group's sort columns, staged); 0 = rank in JS
 * @param {{reverse?: boolean, after?: TopKRow | null}} [opts]
 */
export function newTopK(q, k, arena = 0, opts = {}) {
  const sortCis = [...new Set(q.sort.map((s) => s.ci))];
  const reverse = !!opts.reverse;
  /* backwards is the order with every key turned round: NULLs first ascending are NULLs last descending */
  const sort = reverse ? q.sort.map((s) => ({ ...s, dir: s.dir === "DESC" ? "ASC" : "DESC" })) : q.sort;
  return { q, k, sort, reverse, after: opts.after || null, sortCis, best: sortCis.map(() => []), part: [], group: [], row: [], seen: 0,
    kernel: arena > 0 ? openOrderRanker(arena) : null };
}
/**
 * A row of the order: its value under each ORDER BY key and where it is in the file.
 * @typedef {{values: any[], pi: number, gi: number, row: number}} TopKRow
 */
/** Row `i` of a ranking (an index into what it keeps), as a TopKRow. */
export function topKRow(t, i) {
  return { values: t.q.sort.map((s) => t.best[t.sortCis.indexOf(s.ci)][i]), pi: t.part[i], gi: t.group[i], row: t.row[i] };
}
/** Turns a backwards ranking round, so its rows run in the order's own direction. */
export function topKReverse(t) {
  for (const a of [...t.best, t.part, t.group, t.row]) a.reverse();
  t.reverse = false;
  t.sort = t.q.sort;
}
/** The row-group row number of each row of a batch that was read through `sel` ranges (null: the whole group, so the same). */
function rowNumbers(sel, n) {
  if (!sel) return null;
  const out = new Int32Array(n);
  let at = 0;
  for (const [a, b] of sel) for (let r = a; r < b && at < n; r++) out[at++] = r;
  return out;
}
/** Whether NULL comes before every value under sort clause `s` (the comparator's nullAt). */
const nullsFirstOf = (s) => (builderRules().nullsHigh ? 1 : -1) * (s.dir === "DESC" ? -1 : 1) < 0;
/** How many rows of a batch of row group (pi, gi) come before row `r` of the file (as `pos` numbers them, or `le`: at or before). */
function rowsBefore(n, at, pi, gi, b, le) {
  if (b.pi !== pi || b.gi !== gi) return b.pi < pi || (b.pi === pi && b.gi < gi) ? 0 : n;
  let c = 0;
  for (let i = 0; i < n; i++) { const r = at ? at[i] : i; if (r < b.row || (le && r === b.row)) c++; }
  return c;
}
/**
 * The rows of a batch the order kernel says can enter the ranking, best first: the batch's best K that come after the
 * stretch's start and before the K-th kept (rows tie the K-th on every key only after it: they come later in the pass).
 * Null where the kernel does not take these columns; the caller then ranks every row.
 */
function topKKernelRows(t, cols, n, index, pi, gi, at) {
  const keys = [];
  for (const s of t.sort) {
    const col = cols[s.ci];
    if (!col) return null;
    keys.push({ rows: col.rows, spec: col.spec, desc: s.dir === "DESC", nullsFirst: nullsFirstOf(s) });
  }
  const held = t.row.length;
  const upper = held >= t.k ? { values: topKRow(t, held - 1).values, tie: 0 } : null;
  /* a position is the row's number, or n - 1 - it backwards: rows after the start are those past it in the pass */
  const lower = t.after ? { values: t.after.values, tie: t.reverse ? n - rowsBefore(n, at, pi, gi, t.after, false) : rowsBefore(n, at, pi, gi, t.after, true) } : null;
  const got = t.kernel.top(keys, n, index, t.k, upper, lower, t.reverse);
  if (!got) { KERNELS.counts.orderDecline++; return null; }
  KERNELS.counts.orderKernel++;
  return got.rows;
}
/** The rows of a batch in the order a pass meets them (backwards for a reverse pass), after the stretch's start. */
function topKJsRows(t, cols, n, index, pi, gi, at) {
  const total = index ? index.length : n;
  let rows = new Int32Array(total);
  for (let i = 0; i < total; i++) rows[i] = index ? index[i] : i;
  if (t.after) {
    const comb = cols.map(() => null);
    t.sortCis.forEach((ci) => { comb[ci] = { spec: cols[ci].spec, rows: [t.after.values[t.q.sort.findIndex((s) => s.ci === ci)]] }; });
    const read = t.sortCis.map((ci) => rowsReader(cols[ci].rows)), cmp = buildComparator(t.sort, comb, false), b = t.after;
    const same = pi === b.pi && gi === b.gi, groupLater = pi > b.pi || (pi === b.pi && gi > b.gi);
    const keep = [];
    for (const r of rows) {
      t.sortCis.forEach((ci, s) => { comb[ci].rows[1] = read[s](r); });
      const c = cmp(1, 0), rr = at ? at[r] : r;
      /* a row tying the start on every key is after it when it is past it in the pass */
      const past = same ? (t.reverse ? rr < b.row : rr > b.row) : t.reverse ? !groupLater : groupLater;
      if (c > 0 || (c === 0 && past)) keep.push(r);
    }
    rows = Int32Array.from(keep);
  }
  return t.reverse ? rows.reverse() : rows;
}
/** Folds one row group's sort and WHERE columns into the ranking: rows that cannot beat the current K-th are never copied. */
export function feedTopK(t, cols, n, pi, gi, sel) {
  const q = t.q, index = matchIndex(q, cols, n);
  const total = index ? index.length : n;
  t.seen += total;
  if (!total) return;
  const nb = t.row.length, at = rowNumbers(sel, n);
  /* the rows that are candidates, as row numbers of the batch: the kernel's few, best first, or every matching row */
  const picked = t.kernel ? topKKernelRows(t, cols, n, index, pi, gi, at) : null;
  if (!picked) KERNELS.counts.orderJs++;
  const take = picked || topKJsRows(t, cols, n, index, pi, gi, at);
  const count = take.length;
  const comb = cols.map(() => null);
  t.sortCis.forEach((ci, s) => {
    const src = cols[ci].rows, rows = t.best[s].slice();
    for (let i = 0; i < count; i++) rows.push(src[take[i]]);
    comb[ci] = { spec: cols[ci].spec, rows };
  });
  /* ties fall to the comb's order: the rows kept, then this group's in the order the pass meets them */
  const cmp = buildComparator(t.sort, comb);
  const worst = nb >= t.k ? nb - 1 : -1;
  const fresh = [];
  for (let i = nb; i < nb + count; i++) if (worst < 0 || cmp(worst, i) > 0) fresh.push(i);
  if (!picked) fresh.sort(cmp);
  /* the rows kept and the group's are each in order already: one merge of the two, as far as K */
  const keep = [];
  let a = 0, b = 0;
  while (keep.length < t.k && (a < nb || b < fresh.length)) keep.push(b >= fresh.length || (a < nb && cmp(a, fresh[b]) < 0) ? a++ : fresh[b++]);
  t.best = t.sortCis.map((ci) => keep.map((i) => comb[ci].rows[i]));
  const part = [], group = [], row = [];
  for (const i of keep) {
    if (i < nb) { part.push(t.part[i]); group.push(t.group[i]); row.push(t.row[i]); continue; }
    const r = take[i - nb];
    part.push(pi); group.push(gi); row.push(at ? at[r] : r);
  }
  t.part = part; t.group = group; t.row = row;
}
/**
 * Whether no row of a row group can enter a full ranking, from the group's statistics for the first ORDER BY column
 * (scan/pushdown.js chunkBounds: lo, hi and nulls in the comparator's terms). The group comes after every row kept, so
 * with one sort key a row that only ties the K-th loses too.
 * @param {any} t the ranking (newTopK)
 * @param {{lo: any, hi: any, nulls: number | null} | null} b
 * @param {any} spec the first sort column's type
 * @returns {boolean}
 */
export function topKSkips(t, b, spec) {
  if (t.row.length < t.k || !t.k || !b) return false;
  const s = t.q.sort[0], sign = s.dir === "DESC" ? -1 : 1, first = nullsFirstOf(s);
  /* a NULL of the group would come before every value */
  if (first && b.nulls !== 0) return false;
  const key = sortKey(spec);
  let kth = t.best[t.sortCis.indexOf(s.ci)][t.k - 1];
  if (key) kth = key(kth);
  const kthNull = kth === null || kth === undefined || kth !== kth;
  /* the K-th sorts as NULL: with NULLs first every value of the group comes after it; with NULLs last any value beats it */
  if (kthNull) return first;
  const best = sign > 0 ? b.lo : b.hi;
  if (best === null || best === undefined) return false;
  const c = sign * (key ? (best < kth ? -1 : best > kth ? 1 : 0) : compareText(String(best), String(textOf(kth, spec))));
  return c > 0 || (c === 0 && q1(t.q));
}
/** One ORDER BY key: a row tying the K-th on it ties it on every key. */
const q1 = (q) => q.sort.length === 1;
/**
 * Where the kept rows live, as the plan a table is read through: per row group (key "part:group", in file order), a
 * selection of its kept rows (a bit per row, sources/columns.js RowSelection), so only those rows are decoded and pages
 * holding none of them are not decompressed.
 * @param {any} t the ranking (newTopK)
 * @param {(pi: number, gi: number) => number} groupRows how many rows a row group has
 * @returns {Map<string, {bits: Uint8Array, count: number}>}
 */
export function topKPlan(t, groupRows) {
  const by = new Map();
  for (let i = 0; i < t.row.length; i++) {
    const key = t.part[i] + ":" + t.group[i];
    if (!by.has(key)) by.set(key, { pi: t.part[i], gi: t.group[i], rows: [] });
    by.get(key).rows.push(t.row[i]);
  }
  const plan = new Map();
  for (const g of [...by.values()].sort((a, b) => a.pi - b.pi || a.gi - b.gi)) {
    const bits = new Uint8Array((groupRows(g.pi, g.gi) + 7) >> 3);
    for (const r of g.rows) bits[r >> 3] |= 1 << (r & 7);
    plan.set(g.pi + ":" + g.gi, { bits, count: g.rows.length });
  }
  return plan;
}
/**
 * The kept rows' sort values in the order a table read through topKPlan holds its rows (part, row group, row), per sort
 * column: the winners then read only their other columns.
 * @param {any} t the ranking (newTopK)
 * @returns {Map<number, any[]>}
 */
export function topKColumns(t) {
  const at = t.row.map((_r, i) => i).sort((a, b) => t.part[a] - t.part[b] || t.group[a] - t.group[b] || t.row[a] - t.row[b]);
  return new Map(t.sortCis.map((ci, s) => [ci, at.map((i) => t.best[s][i])]));
}
/**
 * The row at one place of the query's order over a whole file, by radix selection: a far jump in a sorted scroll
 * starts its stretch after the row just before it, found in a few counting passes of the ORDER BY columns instead of
 * a ranking pass per stretch on the way. The counting is domain/statistics/radix.js wordSelect over the order kernels'
 * words; a pass is started (orderSelectPass), fed every row group in file order (orderSelectFeed) and ended
 * (orderSelectEnd) until `row` is found.
 * @param {any} q
 * @param {number} place
 * @param {number} few rows at or below which the rest are gathered and compared in JS
 * @param {import("../../ports/order-kernel.js").OrderRanker} ranker
 * @param {any[]} cols the table's columns (their types)
 */
export function newOrderSelect(q, place, few, ranker, cols) {
  const keys = q.sort.map((s) => ({ text: cols[s.ci].spec.kind === "string", desc: s.dir === "DESC" }));
  return { q, ranker, specs: q.sort.map((s) => cols[s.ci].spec), s: newWordSelect(place, keys, few), pass: null, row: /** @type {TopKRow | null} */ (null) };
}
/** Starts a pass of a selection: what it does (count, gather or position) and what it gathers. */
export function orderSelectPass(os) {
  const mode = wordSelectMode(os.s);
  os.pass = { mode, pins: wordSelectPins(os.s), buckets: mode === "count" ? os.ranker.buckets() : null, n: 0, found: null,
    values: os.q.sort.map(() => []), part: [], group: [], at: [] };
}
/**
 * One row group's rows (its sort and WHERE columns) into the pass: counted, or the rows left gathered with their sort
 * values and places in the file. False where the kernel declines these columns (the scroll then walks).
 */
export function orderSelectFeed(os, cols, n, pi, gi, sel) {
  const { q, pass, s } = os;
  const index = matchIndex(q, cols, n);
  const keys = q.sort.slice(0, pass.pins.words.length).map((x) => ({ rows: cols[x.ci].rows, spec: cols[x.ci].spec, desc: x.dir === "DESC", nullsFirst: nullsFirstOf(x) }));
  const total = index ? index.length : n;
  const got = os.ranker.count(keys, n, index, pass.pins, pass.buckets, pass.mode === "count" ? 0 : pass.mode === "gather" ? Math.max(1, s.few) : Math.max(1, total));
  if (!got) { KERNELS.counts.orderDecline++; return false; }
  KERNELS.counts.orderKernel++;
  const at = rowNumbers(sel, n), prior = pass.n;
  pass.n += got.count;
  if (pass.mode === "count") return true;
  /* the place among rows that tie on every key is their order in the file */
  const rows = pass.mode === "position" ? (s.rel < pass.n ? got.rows.subarray(s.rel - prior, s.rel - prior + 1) : []) : got.rows;
  const read = q.sort.map((x) => rowsReader(cols[x.ci].rows));
  for (const r of rows) {
    for (let k = 0; k < read.length; k++) pass.values[k].push(read[k](r));
    pass.part.push(pi); pass.group.push(gi); pass.at.push(at ? at[r] : r);
  }
  if (pass.mode === "position" && rows.length) pass.found = true;
  return true;
}
/** Ends a pass: the counts narrow the place, or the rows gathered give the row. */
export function orderSelectEnd(os) {
  const { q, pass, s } = os;
  if (pass.mode === "count") { wordSelectCounted(s, pass.buckets, pass.n); return; }
  let i = 0;
  if (pass.mode === "gather") {
    if (pass.n !== s.count) throw new Error("the rows changed between two passes");
    /* gathered in file order, so rows that tie on every key stay in it */
    const comb = [];
    q.sort.forEach((x, k) => { comb[x.ci] = { spec: os.specs[k], rows: pass.values[k] }; });
    const order = pass.at.map((_v, j) => j).sort(buildComparator(q.sort, comb));
    i = order[s.rel];
  } else if (!pass.found) throw new Error("the rows changed between two passes");
  os.row = { values: q.sort.map((_x, k) => pass.values[k][i]), pi: pass.part[i], gi: pass.group[i], row: pass.at[i] };
}

/** What a ranking of K rows costs to hold, in bytes: its sort values and where each row came from. */
export const topKBytes = (k, sortCols) => k * (sortCols * 16 + 40);

/** Which output column a sort clause means in aggregate mode, or -1. */
export function aggSortIndex(q, s) {
  if (q.groupMode === "PIVOT" && q.groupBy.length >= 1) {
    /* a pivoted column's values became new output columns, and a metric
       fans out across all of them, so only the row dimensions that are
       still plain output columns can be ordered on */
    if (s.mid) return -1;
    return q.groupBy.slice(0, -1).indexOf(s.ci);
  }
  if (s.mid) {
    const m = q.metrics.findIndex((x) => x.id === s.mid);
    return m >= 0 ? q.groupBy.length + m : -1;
  }
  const g = q.groupBy.indexOf(s.ci);
  if (g >= 0) return g;
  const m = q.metrics.findIndex((x) => x.ci === s.ci);
  return m >= 0 ? q.groupBy.length + m : -1;
}
/** In aggregate mode, ORDER BY can only mean one of the output columns. */
export function aggSort(q, _cols, outCols) {
  const order = [];
  for (const s of q.sort) {
    const at = aggSortIndex(q, s);
    if (at >= 0 && at < outCols.length) order.push({ ci: at, dir: s.dir });
  }
  return order.length ? order : null;
}
/**
 * Clicking a column header edits the query's ORDER BY, so the header arrows,
 * the ORDER BY zone and the SQL never disagree about how the rows are sorted.
 * Shift-click adds a key instead of replacing.
 */
export function toggleSort(viewIdx, additive, rerun) {
  const view = state.view, q = state.query, table = state.table;
  if (!view || !table) return;
  const col = view.cols[viewIdx];
  if (!col) return;
  let ci = table.cols.indexOf(col), mid = null;
  if (ci < 0 && view.agg) {
    if (viewIdx < q.groupBy.length) ci = q.groupBy[viewIdx];
    else {
      const m = q.metrics[viewIdx - q.groupBy.length];
      if (m) { ci = m.ci; mid = m.id; }
    }
  }
  if (ci < 0) return;
  const same = (s) => (mid ? s.mid === mid : !s.mid && s.ci === ci);
  const at = q.sort.findIndex(same);
  const fresh = () => ({ id: nextQid("s"), ci, dir: "ASC", mid });
  if (!additive) {
    if (at < 0) q.sort = [fresh()];
    else if (q.sort[at].dir === "ASC") q.sort = [Object.assign(q.sort[at], { dir: "DESC" })];
    else q.sort = [];
  } else if (at < 0) q.sort.push(fresh());
  else if (q.sort[at].dir === "ASC") q.sort[at].dir = "DESC";
  else q.sort.splice(at, 1);
  renderQuery();
  (rerun || runQuery)();
}
/**
 * Drags a header to a new position among the columns on screen. SELECT is
 * implicit ("*", in display order) until this runs; the first drag makes it
 * explicit, naming every column currently shown, in the order dragged to --
 * from then on the picker's hide/pin no longer applies, the same as typing
 * a column list into the SQL box would.
 */
export function reorderColumns(fromCi, toCi, after, rerun) {
  const view = state.view, q = state.query, table = state.table;
  if (!view || !table || view.agg || fromCi === toCi) return;
  if (holdForAdopt()) return;
  const order = q.select.length ? q.select.slice() : view.cols.map((c) => table.cols.indexOf(c));
  const from = order.indexOf(fromCi);
  if (from < 0) return;
  order.splice(from, 1);
  const at = order.indexOf(toCi);
  order.splice(at < 0 ? order.length : at + (after ? 1 : 0), 0, fromCi);
  q.select = order;
  renderQuery();
  (rerun || runQuery)();
}
/* the clauses a scope may replace: each one admits a single unbroken range
   of this column's values, so a range drawn from inside the current result
   already satisfies it and it can go */
const RANGE_PREDS = { eq: 1, between: 1, lt: 1, le: 1, gt: 1, ge: 1 };
/**
 * Narrows a WHERE list to `clause` as well. With only ANDs it is appended,
 * and any range clause on the same column is dropped rather than stacked,
 * since the new one came from rows that already passed it. With ORs it
 * has to hold in every branch, so a copy goes at the end of each OR group
 * -- AND binds tighter, and one appended to the end would narrow only the
 * last. A group with nothing runnable in it yet gets no copy: that group
 * is skipped today, and a lone scope clause would bring it to life.
 */
export function scopeFilters(filters, clause, cols) {
  const fresh = () => Object.assign({}, clause, { id: nextQid("f"), linker: "AND" });
  if (!filters.some((f, i) => i > 0 && f.linker === "OR")) {
    const kept = filters.filter((f) => !(f.ci === clause.ci && RANGE_PREDS[f.pred] && !filterIssue(f, cols)));
    return kept.concat(fresh());
  }
  const out = [];
  let live = false;
  const close = () => { if (live) out.push(fresh()); live = false; };
  filters.forEach((f, i) => {
    if (i > 0 && f.linker === "OR") close();
    out.push(f);
    if (!filterIssue(f, cols)) live = true;
  });
  close();
  return out;
}
/**
 * A click on a summary bar scopes the result to what that bar counted: a
 * histogram bin to the smallest and largest value that fell in it, a
 * top-values bar to that value, a true/false/null segment to that. `pick`
 * is the bar's dataset: one of bin, top or bool. It goes in as an ordinary WHERE clause, so
 * the zones, the SQL and the grid all move together, and taking it back
 * out is the same × as any other filter.
 */
export function scopeToBar(viewIdx, pick) {
  const view = state.view, table = state.table, q = state.query;
  if (!view || !table || !q || view.agg) return;
  const col = view.cols[viewIdx];
  const ci = table.cols.indexOf(col);
  if (!col || ci < 0) return;
  let clause = null;
  const whole = cardFor(col);
  if (pick.bin != null) {
    const bin = +pick.bin;
    if (whole && whole.hist && col.spec.kind === "number" && !col.spec.decimal) {
      /* a bar of a card over every row: the rows are not all loaded, so the bar's range is what is filtered on
         (its top edge nudged down, since a value on an edge belongs to the bar above) */
      const span = whole.max - whole.min, n = whole.hist.length;
      const lo = whole.min + (span * bin) / n, hi = bin === n - 1 ? whole.max : whole.min + (span * (bin + 1)) / n - span * 1e-9;
      const t = (x) => String(Number(x.toPrecision(15)));
      clause = { ci, pred: "between", value: t(lo), valueTo: t(hi) };
    } else {
      const b = binBounds(col, view.index, view.count, bin);
      if (!b) return;
      const lo = fmtValue(b.lo, col.spec), hi = fmtValue(b.hi, col.spec);
      clause = lo === hi ? { ci, pred: "eq", value: lo, valueTo: "" } : { ci, pred: "between", value: lo, valueTo: hi };
    }
  } else if (pick.bool != null) {
    clause = pick.bool === "null" ? { ci, pred: "null", value: "", valueTo: "" }
      : { ci, pred: "eq", value: pick.bool, valueTo: "" };
  } else if (pick.top != null) {
    const sum = whole || col.summary;
    const top = sum && sum.top && sum.top[+pick.top];
    /* an empty string is how a clause says "no value yet", so '' cannot be one */
    if (!top || top[0] === "") return;
    clause = { ci, pred: "eq", value: top[0], valueTo: "" };
  } else return;
  /* SQL being typed is adopted first, as Run would; if it does not parse,
     the click is refused rather than overwriting it */
  if (holdForAdopt()) return;
  q.filters = scopeFilters(q.filters, clause, table.cols);
  renderQuery();
  runWhole();          /* a query means the whole file, so a click on a bar is run like Run is */
}
/** The arrow a header shows: direction, plus its place when there are several. */
export function sortMark(viewIdx) {
  const view = state.view, q = state.query, table = state.table;
  if (!view || !q || !q.sort.length) return "";
  const col = view.cols[viewIdx];
  let at = -1;
  if (view.agg) {
    at = q.sort.findIndex((s) => aggSortIndex(q, s) === viewIdx);
  } else {
    const ci = table.cols.indexOf(col);
    at = ci < 0 ? -1 : q.sort.findIndex((s) => !s.mid && s.ci === ci);
  }
  if (at < 0) return "";
  return "<span class='sortmark'>" + (q.sort[at].dir === "ASC" ? "▲" : "▼") +
    (q.sort.length > 1 ? "<i>" + (at + 1) + "</i>" : "") + "</span>";
}

export function resetQuery() {
  state.agg = null;
  const mode = state.query ? state.query.mode : "rows";
  const scanned = !!(state.table && state.table.scan);
  state.query = newQuery();
  state.query.mode = mode;
  $("qstat").textContent = "";
  /* Reset is always there: it also takes a script (or text that does not parse) back to the builder's own query */
  state.scriptMode = false;
  state.sqlDirty = false;
  showPlan("");
  if (scanned) unscan();
  else if (state.table) { setView(baseView(state.table)); regrow(); }
  renderQuery();
}

/*
 * PostgreSQL 18's keywords that are not unreserved (pg_get_keywords() catcode R, T or C): a column or table with one of
 * these names is written quoted. The SQL box's own keywords (SQL_KEYWORDS) are quoted too, so a name always reads back.
 */
const PG_KEYWORDS = new Set(("all analyse analyze and any array as asc asymmetric authorization between bigint binary bit boolean " +
  "both case cast char character check coalesce collate collation column concurrently constraint create cross current_catalog " +
  "current_date current_role current_schema current_time current_timestamp current_user dec decimal default deferrable desc " +
  "distinct do else end except exists extract false fetch float for foreign freeze from full grant greatest group grouping " +
  "having ilike in initially inner inout int integer intersect interval into is isnull join json json_array json_arrayagg " +
  "json_exists json_object json_objectagg json_query json_scalar json_serialize json_table json_value lateral leading least " +
  "left like limit localtime localtimestamp merge_action national natural nchar none normalize not notnull null nullif numeric " +
  "offset on only or order out outer overlaps overlay placing position precision primary real references returning right row " +
  "select session_user setof similar smallint some substring symmetric system_user table tablesample then time timestamp to " +
  "trailing treat trim true union unique user using values varchar variadic verbose when where window with xmlattributes " +
  "xmlconcat xmlelement xmlexists xmlforest xmlnamespaces xmlparse xmlpi xmlroot xmlserialize xmltable").split(" "));
/**
 * Whether PostgreSQL needs a name quoted to read it as written: anything but a plain lower-case name (an unquoted name is
 * folded to lower case, so `Amount` would read as amount), and a keyword.
 */
export function identNeedsQuotes(name) {
  const n = String(name);
  return !/^[a-z_][a-z0-9_$]*$/.test(n) || PG_KEYWORDS.has(n) || Object.hasOwn(SQL_KEYWORDS, n.toUpperCase());
}
/** A name as PostgreSQL reads it back exactly: bare where it can be, else in double quotes with any " doubled. */
export function sqlIdent(name) {
  return identNeedsQuotes(name) ? '"' + String(name).replace(/"/g, '""') + '"' : String(name);
}
/** A typed value as a PostgreSQL literal for a column of `spec`: a number as written, TRUE/FALSE, else a quoted string. */
export function sqlLiteral(text, spec) {
  /* a number as written when it is one (an exact decimal keeps every digit), else as parseFloat reads it */
  if (spec.kind === "number" && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(String(text).trim())) return String(text).trim();
  if (spec.kind === "number" && isFinite(parseFloat(text))) return String(parseFloat(text));
  if (spec.kind === "bool") return /^(true|t|1|y|yes)$/i.test(String(text).trim()) ? "TRUE" : "FALSE";
  return "'" + String(text).replace(/'/g, "''") + "'";
}
/** Normalizes a JOIN description so the written and the read-back form of
    the same join compare equal, whatever the spacing, case or quoting. */
export function joinClauseText(text) {
  return String(text).replace(/["]/g, "").replace(/\s*([.=()])\s*/g, "$1")
    .replace(/\s+/g, " ").trim().toUpperCase();
}

/** A file name as a table name: "orders.parquet" reads as orders. */
export function sqlTableName(name) {
  return String(name || "parquet").replace(/\.[^.]*$/, "");
}

/**
 * How a join step names its two keys: `{ using }` when both keys have the same name, else `{ left, right }` with the
 * table each key is read from. Two keys of one name are one column to the result (the grid keeps A's), which is what
 * PostgreSQL's USING says, and `ON k = b.k` would be ambiguous there (42702). Keys of different names are each
 * qualified: A's key is read from the file it came from (`aFrom`, after a chain), else from the first table (`base`).
 */
export function joinStepKeys(step, base) {
  if (step.aCol === step.bCol) return { using: step.aCol };
  return { left: { table: sqlTableName(step.aFrom || base), col: step.aCol }, right: { table: sqlTableName(step.table), col: step.bCol } };
}

/**
 * The FROM clause. A joined table is the one case with more than one file behind it, and it says so -- both names and
 * the key each side -- rather than inventing a single table that nothing on disk corresponds to: `JOIN b USING (k)` for
 * keys of one name, `JOIN b ON a.x = b.y` otherwise (joinStepKeys).
 */
export function sqlFromLines(table) {
  const src = state.src ? state.src.name : "";
  const base = table.joinFrom || src || "parquet";
  /* a database table is named as the database knows it, schema and table, never by a file's stem */
  const rel = !table.joinFrom && state.dataset && state.dataset.database && state.dataset.relation;
  const lines = [rel ? "FROM " + sqlIdent(rel.schema) + "." + sqlIdent(rel.name) : "FROM " + sqlIdent(sqlTableName(base))];
  for (const step of table.joinSteps || []) {
    const b = sqlIdent(sqlTableName(step.table));
    const type = step.type || "inner", more = step.more || [];
    if (type === "inner" && !more.length) {
      const k = joinStepKeys(step, base);
      lines.push("INNER JOIN " + b + (k.using ? " USING (" + sqlIdent(k.using) + ")"
        : " ON " + sqlIdent(k.left.table) + "." + sqlIdent(k.left.col) + " = " + sqlIdent(k.right.table) + "." + sqlIdent(k.right.col)));
      continue;
    }
    /* another join type, or several keys: ON, every key qualified by its table */
    const lt = sqlIdent(sqlTableName(step.aFrom || base)), rt = sqlIdent(sqlTableName(step.table));
    const on = [[step.aCol, step.bCol], ...more].map(([ac, bc]) => lt + "." + sqlIdent(ac) + " = " + rt + "." + sqlIdent(bc)).join(" AND ");
    /* PostgreSQL has no SEMI or ANTI JOIN: the rows of the left side with (without) a partner are an EXISTS */
    if (type === "semi" || type === "anti") {
      const left = lines.splice(0).join(" ").replace(/^FROM /, "");
      lines.push("FROM (SELECT * FROM " + left + " WHERE " + (type === "anti" ? "NOT " : "") + "EXISTS (SELECT 1 FROM " + b + " WHERE " + on + ")) AS " + lt);
      continue;
    }
    lines.push(type.toUpperCase() + " JOIN " + b + " ON " + on);
  }
  return lines;
}

/** Said under a query that has a clause with no usable value yet. */
export const PENDING_NOTE = "\n\n-- clauses shown with ? are skipped: no value, or it does not\n-- parse as this column's type";

/** A value as a LIKE pattern that matches it literally: PostgreSQL's default escape, the backslash, before each %, _ and backslash. */
export function likeEscape(value) {
  return String(value).replace(/[\\%_]/g, "\\$&");
}
/**
 * A LIKE pattern written with another escape character (ESCAPE 'c'; "" for none at all) as the same pattern with
 * PostgreSQL's default escape, the backslash, which is how the builder holds a pattern; null where PostgreSQL would raise
 * an error (an escape longer than one character, or one that ends the pattern).
 */
export function likeWithBackslash(pattern, escapeChar) {
  const esc = String(escapeChar);
  if (esc === "\\") return String(pattern);
  if (Array.from(esc).length > 1) return null;
  const chars = Array.from(String(pattern));
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    if (esc && chars[i] === esc) {
      if (i + 1 >= chars.length) return null;
      out += "\\" + chars[++i];
    } else out += chars[i] === "\\" ? "\\\\" : chars[i];
  }
  return out;
}
/**
 * A LIKE or ILIKE pattern, as the text holds it, read as the builder's filter: `{ value, pattern: true }` for a
 * case-sensitive LIKE (the pattern as it is, matched as PostgreSQL matches it), `{ value }` for the builder's own
 * "contains", ILIKE '%value%' with no other wildcard (the value unescaped), or `{ msg }` saying why it cannot be held:
 * `hold` when the pattern is PostgreSQL's to run as it is (the builder has no place for it), not a mistake.
 */
export function likeFilter(text, insensitive) {
  const chars = Array.from(String(text)), units = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== "\\") { units.push({ ch: chars[i], esc: false }); continue; }
    /* PostgreSQL raises "LIKE pattern must not end with escape character" for such a pattern */
    if (i + 1 >= chars.length) return { msg: "a LIKE pattern cannot end with a lone \\ (PostgreSQL's escape character)" };
    units.push({ ch: chars[++i], esc: true });
  }
  if (!insensitive) return units.length ? { value: String(text), pattern: true } : { msg: "LIKE '' matches only the empty string, which the builder cannot hold", hold: true };
  const wild = (u) => !u.esc && (u.ch === "%" || u.ch === "_");
  const n = units.length;
  if (n > 2 && wild(units[0]) && units[0].ch === "%" && wild(units[n - 1]) && units[n - 1].ch === "%" && !units.slice(1, -1).some(wild)) {
    return { value: units.slice(1, -1).map((u) => u.ch).join("") };
  }
  return { msg: "ILIKE is held as the builder's contains, ILIKE '%value%' with no other wildcard (a literal %, _ or \\ escaped by \\); for a pattern, use LIKE", hold: true };
}

/**
 * Why PostgreSQL refuses LIKE or ILIKE over this column as it is (a quoted pattern beside it), or null for a text column.
 * PostgreSQL has LIKE for text only (and bytea, which the engine does not match): a number, a date or a boolean is
 * ERROR 42883, `operator does not exist: numeric ~~ unknown`. The builder's own text casts such a column to text.
 */
export function likeTypeRefusal(col, insensitive) {
  const ty = specToType(col.spec, col.leaf);
  if (ty.t === "string") return null;
  if (ty.t === "binary") return "LIKE over bytea is not run";
  return "operator does not exist: " + argTypeText(ty) + " " + likeOperator(insensitive, false) + " unknown (PostgreSQL has " +
    (insensitive ? "ILIKE" : "LIKE") + " for text only: CAST(" + sqlIdent(col.name) + " AS TEXT) " + (insensitive ? "ILIKE" : "LIKE") + " matches the value's text)";
}

/**
 * One filter as a PostgreSQL condition, over `ref`: the column's name by default, or any SQL that stands for the column
 * (the expression a script's SELECT computes it with). `pending` says the filter has no usable value yet: the shape is
 * written, with ? for the value, but it is not something to run. The builder's "contains" is ILIKE '%value%' with the
 * value's own %, _ and backslash escaped; a pattern read from the text is a case-sensitive LIKE. PostgreSQL has LIKE for text
 * only, so another column is matched by its text, CAST(column AS text), which is what the builder matches too.
 */
export function filterClause(f, cols, ref) {
  const col = cols[f.ci];
  if (!col) return null;
  const r = ref || sqlIdent(col.name);
  const p = PREDS.find((x) => x.id === f.pred) || PREDS[0];
  if (NO_OPERAND[f.pred]) return { clause: r + " " + p.sql, pending: false };
  const target = f.pred === "like" && col.spec.kind !== "string" ? "CAST(" + r + " AS TEXT)" : r;
  const op = f.pred === "like" ? (f.pattern ? "LIKE" : "ILIKE") : p.sql;
  /* no usable value yet: shown so the shape is visible, but not run */
  if (filterIssue(f, cols)) return { clause: target + " " + op + " ?", pending: true };
  if (f.pred === "between") return { clause: r + " BETWEEN " + sqlLiteral(f.value, col.spec) + " AND " + sqlLiteral(f.valueTo == null ? f.value : f.valueTo, col.spec), pending: false };
  if (f.pred === "like") return { clause: target + " " + op + " " + quoteText(f.pattern ? String(f.value) : "%" + likeEscape(f.value) + "%"), pending: false };
  return { clause: r + " " + p.sql + " " + sqlLiteral(f.value, col.spec), pending: false };
}
const quoteText = (t) => "'" + String(t).replace(/'/g, "''") + "'";

/**
 * What the builder's PostgreSQL cannot say exactly about a query, one line each: written as comments under the text
 * (querySql).
 */
export function builderNotes(q) {
  const notes = [];
  if (q.mode !== "agg") return notes;
  if (q.groupMode === "PIVOT" && q.groupBy.length) notes.push("GROUP BY PIVOT(...) is this page's own way of reshaping the result; PostgreSQL has no PIVOT.");
  return notes;
}

/**
 * The builder's query as PostgreSQL text, one clause to a line: names quoted where PostgreSQL needs it, LIMIT for a row
 * limit, the builder's metrics as PostgreSQL's aggregates (AGG_FN, AGG_COMPOSITE), a note under it for a clause with no
 * value yet and for what the text cannot say exactly (builderNotes). parseSql reads it back to the same query.
 */
export function querySql() {
  const q = state.query, table = state.table;
  if (!table) return "";
  const cols = table.cols;
  const lines = [];
  if (q.mode === "agg" && (q.groupBy.length || q.metrics.length)) {
    const sel = q.groupBy.map((ci) => sqlIdent(cols[ci].name) + (q.names && q.names[ci] ? " AS " + sqlIdent(q.names[ci]) : ""));
    for (const m of q.metrics) {
      if (!cols[m.ci]) continue;
      const inner = sqlIdent(cols[m.ci].name);
      const fn = m.star && m.agg === "COUNT" ? "COUNT(*)" : aggSqlExpr(m.agg, inner);
      sel.push(m.alias ? fn + " AS " + sqlIdent(m.alias) : fn);
    }
    lines.push("SELECT " + (sel.length ? sel.join(",\n       ") : "*"));
  } else if (q.select.length) {
    lines.push("SELECT " + q.select.map((ci) => sqlIdent(cols[ci].name) + (q.names && q.names[ci] ? " AS " + sqlIdent(q.names[ci]) : "")).join(",\n       "));
  } else {
    /* `*` would say every column while some are out of the grid (hidden by the person, or kept out of memory by the
       budget), so the ones that are in it are named, wrapped to a readable width */
    const shown = displayCols(cols);
    if (shown.length && shown.length < cols.length) {
      const names = shown.map((c) => sqlIdent(c.name));
      let line = "SELECT ", indent = "       ";
      const out = [];
      names.forEach((n, i) => {
        const piece = n + (i < names.length - 1 ? "," : "");
        if (line.length + piece.length > 92 && line.trim() !== "SELECT") { out.push(line.replace(/\s+$/, "")); line = indent; }
        line += piece + " ";
      });
      out.push(line.replace(/\s+$/, ""));
      lines.push(...out);
    } else lines.push("SELECT *");
  }
  for (const line of sqlFromLines(table)) lines.push(line);
  let pending = false;
  q.filters.forEach((f, i) => {
    const c = filterClause(f, cols);
    if (!c) return;
    if (c.pending) pending = true;
    lines.push((i === 0 ? "WHERE " : "  " + (f.linker || "AND") + " ") + c.clause);
  });
  if (q.mode === "agg" && q.groupBy.length) {
    const gnames = q.groupBy.map((ci) => sqlIdent(cols[ci].name)).join(", ");
    lines.push("GROUP BY " + (q.groupMode ? q.groupMode + "(" + gnames + ")" : gnames));
  }
  const agg = q.mode === "agg" && (q.groupBy.length || q.metrics.length);
  const order = [];
  for (const st of q.sort) {
    const col = cols[st.ci];
    if (!col) continue;
    if (!agg) { order.push(sqlIdent(col.name) + " " + st.dir); continue; }
    /* an aggregate can only be ordered by something it actually selects */
    if (!st.mid && q.groupBy.indexOf(st.ci) >= 0) { order.push(sqlIdent(col.name) + " " + st.dir); continue; }
    const m = st.mid ? q.metrics.find((x) => x.id === st.mid) : q.metrics.find((x) => x.ci === st.ci);
    if (m) {
      const inner = sqlIdent(col.name);
      order.push((m.alias ? sqlIdent(m.alias) : m.star && m.agg === "COUNT" ? "COUNT(*)" : aggSqlExpr(m.agg, inner)) + " " + st.dir);
    }
  }
  if (order.length) lines.push("ORDER BY " + order.join(", "));
  if (q.limit != null) lines.push("LIMIT " + q.limit);
  const notes = builderNotes(q);
  return lines.join("\n") + ";" + (pending ? PENDING_NOTE : "") + (notes.length ? "\n\n" + notes.map((n) => "-- " + n).join("\n") : "");
}


/** The words parseSql reads as keywords: a name spelled like one is written quoted (identNeedsQuotes). */
export const SQL_KEYWORDS = {
  SELECT: 1, FROM: 1, WHERE: 1, GROUP: 1, ORDER: 1, BY: 1, LIMIT: 1, AND: 1, OR: 1, NOT: 1,
  IS: 1, NULL: 1, LIKE: 1, ILIKE: 1, BETWEEN: 1, AS: 1, ASC: 1, DESC: 1, DISTINCT: 1, TRUE: 1, FALSE: 1,
  HAVING: 1, JOIN: 1, UNION: 1, OFFSET: 1, FETCH: 1, INNER: 1, LEFT: 1, RIGHT: 1, FULL: 1, OUTER: 1,
  CROSS: 1, ON: 1, CASE: 1, WHEN: 1, WITH: 1, INTO: 1, VALUES: 1, INSERT: 1, UPDATE: 1, DELETE: 1,
};
/** One token of PostgreSQL text: a string ('' doubles a quote), a "quoted" name, a name (PostgreSQL takes letters past ASCII), a number, an operator. */
export const SQL_SCAN = /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|[A-Za-z_\u0080-\uffff][A-Za-z_0-9$\u0080-\uffff]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|::|<=|>=|<>|!=|[(),.*<>=;]|\S/g;

/** The tokens of SQL text: `{ t: "str" | "name" | "kw" | "num" | "op" | "end", v, at, raw, quoted? }`, comments and blanks left out. */
export function sqlTokenize(text) {
  const out = [];
  SQL_SCAN.lastIndex = 0;
  for (let m = SQL_SCAN.exec(text); m; m = SQL_SCAN.exec(text)) {
    const raw = m[0], at = m.index;
    const c = raw[0];
    if (/\s/.test(c) || raw.startsWith("--") || raw.startsWith("/*")) continue;
    if (c === "'") { out.push({ t: "str", v: raw.slice(1, -1).replace(/''/g, "'"), at, raw }); continue; }
    if (c === '"') { out.push({ t: "name", v: raw.slice(1, -1).replace(/""/g, '"'), at, raw, quoted: true }); continue; }
    if (/[0-9]/.test(c)) { out.push({ t: "num", v: parseFloat(raw), at, raw }); continue; }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      const up = raw.toUpperCase();
      out.push(SQL_KEYWORDS[up] ? { t: "kw", v: up, at, raw } : { t: "name", v: raw, at, raw });
      continue;
    }
    out.push({ t: "op", v: raw, at, raw });
  }
  out.push({ t: "end", v: "", at: text.length, raw: "" });
  return out;
}

/* A composite metric is more than one SQL call, so it is read back by
   matching the very template the writer printed from, token for token. */
const COMPOSITE_TOKS = {};
/** A composite metric's template (AGG_COMPOSITE) as tokens, `#` standing for the column. */
export function compositeToks(kind) {
  let t = COMPOSITE_TOKS[kind];
  if (!t) { t = sqlTokenize(AGG_COMPOSITE[kind]).slice(0, -1); COMPOSITE_TOKS[kind] = t; }
  return t;
}

/** Cheap edit distance, only used to suggest a column the user meant. */
export function nearestName(name, names) {
  const a = name.toLowerCase();
  let best = null, bestScore = Infinity;
  for (const n of names) {
    const b = n.toLowerCase();
    if (Math.abs(a.length - b.length) > 3) continue;
    const d = new Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) d[j] = j;
    for (let i = 1; i <= a.length; i++) {
      let prev = d[0];
      d[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const t = d[j];
        d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = t;
      }
    }
    if (d[b.length] < bestScore) { bestScore = d[b.length]; best = n; }
  }
  return bestScore <= Math.max(2, Math.ceil(name.length / 3)) ? best : null;
}

/** The column a name in SQL text stands for: `{ ci }`, or `{ msg }` saying why not (no such column, or more than one). */
export function resolveColumn(names, name) {
  const i = names.indexOf(name);
  if (i >= 0) return { ci: i };
  const lower = name.toLowerCase();
  const hits = [];
  for (let k = 0; k < names.length; k++) if (names[k].toLowerCase() === lower) hits.push(k);
  if (hits.length === 1) return { ci: hits[0] };
  if (hits.length > 1) return { msg: '"' + name + '" matches more than one column; quote the exact name' };
  const near = nearestName(name, names);
  return { msg: 'no column named "' + name + '"' + (near ? ' — did you mean "' + near + '"?' : "") };
}

export const OP_PRED = { "=": "eq", "<>": "ne", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge" };

/**
 * What the select list and GROUP BY add up to: an aggregate query (metrics, plain columns that must be grouped) or a rows
 * query (the columns named, or all of them), for parseSql. `fail(msg, tok)` and `warn(msg)` are the caller's; a part's `tok` is whatever the caller wants to point at.
 * Returns whether it is an aggregate query.
 */
export function assembleSelect(q, { starSelect, selectAggs, selectPlain }, cols, fail, warn) {
  const agg = selectAggs.length > 0 || q.groupBy.length > 0;
  /* a plain column may be renamed (`status AS s`): the rename is kept by column, and no two output columns may share a name */
  q.names = {};
  const outNames = new Set(selectAggs.map((m) => (m.alias || "").toLowerCase()).filter(Boolean));
  for (const s of selectPlain) {
    const out = (s.alias || cols[s.ci].name).toLowerCase();
    if (outNames.has(out)) fail('two columns would be named "' + (s.alias || cols[s.ci].name) + '"', s.tok);
    outNames.add(out);
    if (s.alias) q.names[s.ci] = s.alias;
  }
  if (agg) {
    q.mode = "agg";
    q.metrics = selectAggs.map((m) => ({ id: nextQid("m"), ci: m.ci, agg: m.agg, alias: m.alias, ...(m.star ? { star: true } : {}) }));
    if (starSelect) fail("SELECT * cannot be mixed with grouping; list the columns");
    for (const s of selectPlain) {
      if (q.groupBy.indexOf(s.ci) < 0) {
        fail('"' + cols[s.ci].name + '" is selected but not grouped; add it to GROUP BY or aggregate it', s.tok);
      }
    }
    for (const g of q.groupBy) {
      if (!selectPlain.some((s) => s.ci === g)) warn('"' + cols[g].name + '" is grouped, so it is selected too');
    }
  } else {
    q.mode = "rows";
    q.select = starSelect ? [] : selectPlain.map((s) => s.ci);
  }
  return agg;
}
/** The checks a finished query has to pass whichever way it was read: a value that does not fit its column, a metric that yields nothing. */
export function checkQuery(q, cols, errors, warnings) {
  for (const f of q.filters) {
    const issue = filterIssue(f, cols);
    if (issue === "invalid") {
      const col = cols[f.ci];
      errors.push({ msg: '"' + f.value + '" is not a ' + col.spec.label + " value for " + col.name, at: 0 });
    }
  }
  for (const m of q.metrics) {
    const col = cols[m.ci];
    if (AGG_NUMERIC[m.agg] && col && col.spec.kind !== "number") {
      warnings.push({ msg: m.agg + "(" + col.name + ") over a " + col.spec.label + " column yields nothing", at: 0 });
    }
  }
}

/**
 * Reads PostgreSQL text into the builder's own shape: everything querySql writes, and the PostgreSQL people type for the
 * same things (quoted or unquoted names, ILIKE '%v%' as "contains", LIKE as a pattern, the aggregates' other spellings,
 * FETCH FIRST n ROWS ONLY, NULLS LAST/FIRST where it is the default anyway). Returns { query, errors, warnings }; query
 * is null when it cannot be held, and each message carries the range it points at.
 */
export function parseSql(text, cols) {
  const toks = sqlTokenize(text);
  const errors = [], warnings = [];
  let p = 0;
  const at = (t) => (t ? t.at : text.length);
  const to = (t) => (t ? t.at + (t.raw || "").length : text.length);
  const fail = (msg, tok) => { const t = tok || toks[p]; errors.push({ msg, at: at(t), to: to(t) }); };
  /* PostgreSQL that only the builder cannot hold: the SQL edition's engine runs it as it is (`hold`, as infrastructure/sql-frontend/dialect.js says) */
  const hold = (msg, tok) => { fail(msg, tok); errors[errors.length - 1].hold = true; };
  /* p can run past the end when a clause is cut short, so every read clamps */
  const tokAt = (i) => toks[Math.min(i, toks.length - 1)];
  const peek = () => tokAt(p);
  const isKw = (w) => peek().t === "kw" && peek().v === w;
  const isOp = (w) => peek().t === "op" && peek().v === w;
  const step = () => { if (p < toks.length - 1) p++; };
  const eatKw = (w) => (isKw(w) ? (step(), true) : false);
  const eatOp = (w) => (isOp(w) ? (step(), true) : false);
  const names = cols.map((c) => c.name);
  /* PostgreSQL's row-locking clauses, FOR UPDATE | NO KEY UPDATE | SHARE | KEY SHARE [OF t, ...] [NOWAIT | SKIP LOCKED],
     as many as are written, before or after LIMIT */
  const wordAt = (i, ...ws) => { const t = tokAt(i); return t.t === "name" && !t.quoted && ws.includes(t.v.toUpperCase()); };
  const lockingAt = () => wordAt(p, "FOR") && ((tokAt(p + 1).t === "kw" && tokAt(p + 1).v === "UPDATE") || wordAt(p + 1, "NO", "SHARE", "KEY"));
  const lockings = [];
  const readLocking = () => {
    while (lockingAt()) {
      const tok = peek();
      step();
      let strength = "update";
      const expect = (ok, what) => { if (ok) step(); else fail("expected " + what); return ok; };
      if (isKw("UPDATE")) step();
      else if (wordAt(p, "NO")) { step(); if (!expect(wordAt(p, "KEY"), "KEY after FOR NO") || !expect(isKw("UPDATE"), "UPDATE after FOR NO KEY")) return; strength = "no key update"; }
      else if (wordAt(p, "KEY")) { step(); if (!expect(wordAt(p, "SHARE"), "SHARE after FOR KEY")) return; strength = "key share"; }
      else { step(); strength = "share"; }
      const of = [];
      if (wordAt(p, "OF")) {
        step();
        for (;;) {
          let t = peek();
          if (t.t !== "name") { fail("expected a table name after OF", t); return; }
          step();
          while (isOp(".") && tokAt(p + 1).t === "name") { step(); t = peek(); step(); }
          of.push(t);
          if (!eatOp(",")) break;
        }
      }
      if (wordAt(p, "NOWAIT")) step();
      else if (wordAt(p, "SKIP") && wordAt(p + 1, "LOCKED")) { step(); step(); }
      const last = toks[p - 1];
      lockings.push({ strength, of, at: tok.at, to: last.at + last.raw.length, text: text.slice(tok.at, last.at + last.raw.length).replace(/\s+/g, " ") });
    }
  };

  const resolve = (tok) => {
    const r = resolveColumn(names, tok.v);
    if (r.msg) { fail(r.msg, tok); return -1; }
    return r.ci;
  };

  /* resolve() reports what it cannot find; matching a template has to be
     able to fail without saying anything, because the next template may fit */
  const lookup = (tok) => {
    if (tok.t !== "name") return -1;
    const i = names.indexOf(tok.v);
    if (i >= 0) return i;
    const lower = tok.v.toLowerCase();
    let hit = -1, seen = 0;
    for (let k = 0; k < names.length; k++) if (names[k].toLowerCase() === lower) { hit = k; seen++; }
    return seen === 1 ? hit : -1;
  };
  /** The composite metric starting here, consumed, or null and nothing moved. */
  const matchComposite = () => {
    for (const kind of Object.keys(AGG_COMPOSITE)) {
      const tpl = compositeToks(kind);
      let i = p, ci = -1, ok = true;
      for (let w = 0; w < tpl.length; w++) {
        const want = tpl[w], got = tokAt(i);
        if (want.t === "op" && want.v === "#") {        /* the column, the same one each time */
          const at = lookup(got);
          if (at < 0 || (ci >= 0 && at !== ci)) { ok = false; break; }
          ci = at;
          /* WITHIN GROUP (ORDER BY x ASC) is the same order written out */
          if (w > 0 && tpl[w - 1].t === "kw" && tpl[w - 1].v === "BY" && tokAt(i + 1).t === "kw" && tokAt(i + 1).v === "ASC") i++;
        } else if (got.t !== want.t || String(got.v).toUpperCase() !== String(want.v).toUpperCase()) {
          ok = false;
          break;
        }
        i++;
      }
      if (ok && ci >= 0) { const tok = peek(); p = i; return { kind, ci, tok }; }
    }
    return null;
  };
  /** Past a call the builder cannot hold, its WITHIN GROUP (...) included, so one refusal is said once. */
  const skipCall = () => {
    const group = () => {
      if (!isOp("(")) return;
      let depth = 0;
      do {
        if (isOp("(")) depth++;
        else if (isOp(")")) depth--;
        step();
      } while (depth > 0 && peek().t !== "end");
    };
    step();
    group();
    if (peek().t === "name" && !peek().quoted && peek().v.toUpperCase() === "WITHIN" && tokAt(p + 1).t === "kw" && tokAt(p + 1).v === "GROUP") {
      step(); step();
      group();
    }
  };
  const eatAlias = () => {
    if (eatKw("AS")) {
      if (peek().t === "name") return (step(), tokAt(p - 1)).v;
      fail("expected a name after AS");
      return "";
    }
    return peek().t === "name" ? (step(), tokAt(p - 1)).v : "";
  };

  const q = { active: false, mode: "rows", select: [], filters: [], sort: [], groupBy: [], groupMode: "", metrics: [], limit: null, names: {} };
  let starSelect = false;
  const selectAggs = [];      /* {ci, agg, alias, tok} */
  const selectPlain = [];     /* {ci, tok} */

  if (!eatKw("SELECT")) { fail("expected SELECT"); return { query: null, errors, warnings }; }
  if (isKw("DISTINCT")) { fail("SELECT DISTINCT is not supported; use GROUP BY instead"); p++; }
  for (;;) {
    if (eatOp("*")) { starSelect = true; }
    else if (peek().t === "kw" && AGG_BY_NAME[peek().v]) { fail("unexpected keyword " + peek().v); p++; }
    else if (peek().t === "name" && tokAt(p + 1) && tokAt(p + 1).t === "op" && tokAt(p + 1).v === "(") {
      const comp = matchComposite();
      if (comp) selectAggs.push({ ci: comp.ci, agg: comp.kind, alias: eatAlias(), tok: comp.tok });
      else if (!Object.hasOwn(AGG_BY_NAME, peek().v.toUpperCase())) {
        const fnTok = peek();
        fail(aggRefusal(fnTok.v.toUpperCase()), fnTok);
        skipCall();
        eatAlias();
      } else {
        const fnTok = peek();
        const fn = fnTok.v.toUpperCase();
        step(); step();
        let agg = AGG_BY_NAME[fn];
        if (fn === "COUNT" && isKw("DISTINCT")) { p++; agg = "COUNT_DISTINCT"; }
        let ci = -1, star = false;
        if (eatOp("*")) {
          if (agg !== "COUNT") fail("only COUNT(*) may take a star", fnTok);
          ci = 0; star = true;                         /* COUNT(*) counts rows: it rides on column 0 and never reads it */
        } else if (peek().t === "name") ci = resolve((step(), tokAt(p - 1)));
        else fail("expected a column inside " + fn + "()");
        if (!eatOp(")")) fail("expected )");
        const alias = eatAlias();
        if (agg && ci >= 0) selectAggs.push({ ci, agg, alias, tok: fnTok, ...(star ? { star: true } : {}) });
      }
    } else if (peek().t === "name") {
      const tok = (step(), tokAt(p - 1));
      const ci = resolve(tok);
      const alias = eatAlias();
      if (ci >= 0) selectPlain.push({ ci, tok, alias });
    } else { fail("expected a column, * or an aggregate"); break; }
    if (!eatOp(",")) break;
  }

  /* the tables FROM names, as PostgreSQL folds them: what a locking clause's OF may name */
  const fromNames = new Set();
  const folded = (t) => (t.quoted ? t.v : String(t.v).toLowerCase());
  if (eatKw("FROM")) {
    const fromTok = peek();
    if (peek().t === "name") { fromNames.add(folded(fromTok)); p++; }
    else fail("expected a table name after FROM");
    /* a database's table is named schema.table: the builder holds it only when it is the table on screen; any other
       qualified name is a script's to read, which sends it to its database */
    if (isOp(".") && tokAt(p + 1) && tokAt(p + 1).t === "name") {
      const parts = [String(fromTok.v)];
      while (isOp(".") && tokAt(p + 1) && tokAt(p + 1).t === "name") { parts.push(String(tokAt(p + 1).v)); p += 2; }
      const rel = state.dataset && state.dataset.database && !(state.table && state.table.scripted) ? state.dataset.relation : null;
      const fold = (n) => String(n).toLowerCase();
      if (!rel || parts.length !== 2 || fold(parts[0]) !== fold(rel.schema) || fold(parts[1]) !== fold(rel.name)) fail("FROM " + parts.join(".") + " is not the table on screen", fromTok);
    }
    if (isOp(",") || isKw("JOIN") || isKw("INNER") || isKw("LEFT") || isKw("RIGHT") ||
        isKw("FULL") || isKw("CROSS")) {
      /* a join is run in the Join panel, not from here: the clause the
         builder writes describes the one already applied, so it is read
         back and checked rather than acted on. Anything else is refused
         by name, the way an unrepresentable WHERE is */
      let applied = null;
      if (state.table) applied = state.table.joinSteps ? state.table : null;
      if (!applied) fail("one file at a time: joins are set up in the Join panel, not here");
      else {
        const want = joinClauseText(sqlFromLines(applied).slice(1).join(" "));
        const got = [];
        while (isKw("INNER") || isKw("JOIN") || isKw("ON") || isOp(".") || isOp("=") || isOp("(") || isOp(")") ||
               (peek().t === "name" && !lockingAt())) {
          got.push(peek().t === "kw" ? peek().v : String(peek().v));
          step();
        }
        for (const st of applied.joinSteps) fromNames.add(sqlTableName(st.table).toLowerCase());
        if (joinClauseText(got.join(" ")) !== want) {
          fail("that is not the join this table came from. It is " +
            sqlFromLines(applied).join(" ") +
            " — set in the Join panel, which is also where it can be changed.", fromTok);
        }
      }
    }
  } else fail("expected FROM");

  /* a column, or a column read as text, CAST(c AS text) or c::text, which only LIKE and ILIKE can hold */
  const TEXT_TYPES = { TEXT: 1, VARCHAR: 1 };
  const castType = () => {
    const ty = peek();
    if (ty.t === "name" && !ty.quoted && TEXT_TYPES[ty.v.toUpperCase()]) { step(); return true; }
    fail("only a cast to text can be held, before LIKE or ILIKE", ty);
    return false;
  };
  const parseTarget = () => {
    const t = peek();
    if (t.t === "name" && !t.quoted && t.v.toUpperCase() === "CAST" && tokAt(p + 1).t === "op" && tokAt(p + 1).v === "(") {
      step(); step();
      const colTok = peek();
      if (colTok.t !== "name") { fail("expected a column name in CAST", colTok); return null; }
      step();
      if (!eatKw("AS")) { fail("expected AS in CAST"); return null; }
      if (!castType()) return null;
      if (!eatOp(")")) { fail("expected )"); return null; }
      return { colTok, cast: t };
    }
    if (t.t !== "name") return { colTok: t };
    step();
    if (isOp("::")) {
      const castTok = peek();
      step();
      return castType() ? { colTok: t, cast: castTok } : null;
    }
    return { colTok: t };
  };
  const parsePredicate = () => {
    const target = parseTarget();
    if (!target) return null;
    const { colTok, cast } = target;
    if (colTok.t !== "name") { fail("expected a column name in WHERE", colTok); p++; return null; }
    const ci = resolve(colTok);
    if (cast && !isKw("LIKE") && !isKw("ILIKE")) { fail("a column cast to text can only be held before LIKE or ILIKE", cast); return null; }
    if (isKw("IS")) {
      step();
      const not = eatKw("NOT");
      if (isKw("DISTINCT") && tokAt(p + 1).t === "kw" && tokAt(p + 1).v === "FROM") { hold("IS " + (not ? "NOT " : "") + "DISTINCT FROM cannot be held by the builder", tokAt(p)); return null; }
      if (!eatKw("NULL")) { fail("expected NULL after IS"); return null; }
      return { ci, pred: not ? "notnull" : "null", value: "", linker: "AND" };
    }
    if (isKw("NOT") && tokAt(p + 1) && tokAt(p + 1).t === "kw" &&
        (tokAt(p + 1).v === "LIKE" || tokAt(p + 1).v === "ILIKE" || tokAt(p + 1).v === "BETWEEN")) {
      hold("NOT " + tokAt(p + 1).v + " cannot be held by the builder");
      return null;
    }
    if (isKw("LIKE") || isKw("ILIKE")) {
      const opTok = peek(), insensitive = opTok.v === "ILIKE";
      step();
      const t = peek();
      if (t.t !== "str") { fail(insensitive ? "ILIKE needs a quoted pattern" : "LIKE needs a quoted pattern", t); return null; }
      step();
      /* PostgreSQL looks the operator up before it reads the pattern: LIKE over a number is refused there */
      const wrongType = ci >= 0 && !cast ? likeTypeRefusal(cols[ci], insensitive) : null;
      if (wrongType) { fail(wrongType, opTok); return null; }
      /* ESCAPE 'c' is read into the backslash form the builder keeps (PostgreSQL's default escape) */
      let patternText = t.v;
      if (peek().t === "name" && !peek().quoted && peek().v.toUpperCase() === "ESCAPE") {
        step();
        const e = peek();
        if (e.t !== "str") { fail("ESCAPE needs a quoted character", e); return null; }
        step();
        patternText = likeWithBackslash(t.v, e.v);
        if (patternText === null) { fail("ESCAPE takes one character, and a pattern cannot end with it (PostgreSQL raises an error for either)", e); return null; }
      }
      const read = likeFilter(patternText, insensitive);
      if (read.msg) { (read.hold ? hold : fail)(read.msg, t); return null; }
      return { ci, pred: "like", value: read.value, ...(read.pattern ? { pattern: true } : {}), linker: "AND" };
    }
    if (eatKw("BETWEEN")) {
      const lo = literal();
      if (!eatKw("AND")) { fail("expected AND in BETWEEN"); return null; }
      const hi = literal();
      if (lo === null || hi === null) return null;
      return { ci, pred: "between", value: lo, valueTo: hi, linker: "AND" };
    }
    const opTok = peek();
    if (opTok.t === "op" && OP_PRED[opTok.v]) {
      step();
      const v = literal();
      if (v === null) return null;
      return { ci, pred: OP_PRED[opTok.v], value: v, linker: "AND" };
    }
    /* PostgreSQL's other matches: SIMILAR TO and the regular expression operators ~, ~*, !~, !~* */
    if (wordAt(p, "SIMILAR") || (isKw("NOT") && wordAt(p + 1, "SIMILAR"))) { hold("SIMILAR TO cannot be held by the builder", opTok); return null; }
    if (isOp("~") || (isOp("!") && tokAt(p + 1).t === "op" && tokAt(p + 1).v === "~")) { hold("a regular expression match cannot be held by the builder", opTok); return null; }
    fail("expected a comparison after " + colTok.v, opTok);
    return null;
  };
  function literal() {
    const t = peek();
    if (t.t === "str") { p++; return t.v; }
    if (t.t === "num") { p++; return t.raw; }
    if (t.t === "kw" && (t.v === "TRUE" || t.v === "FALSE")) { p++; return t.v.toLowerCase(); }
    if (t.t === "op" && (t.v === "-" || t.v === "+") && tokAt(p + 1) && tokAt(p + 1).t === "num") {
      step(); step();
      return (t.v === "-" ? "-" : "") + toks[p - 1].raw;
    }
    if (t.t === "kw" && t.v === "NULL") { fail("compare with IS NULL rather than = NULL", t); p++; return null; }
    fail("expected a value", t);
    step();
    return null;
  }
  /* boolean expression -> OR of ANDs, which is exactly what the zones hold */
  const parseAnd = () => {
    const items = [];
    for (;;) {
      if (isKw("NOT")) { hold("NOT cannot be held by the builder"); p++; }
      let pred;
      if (eatOp("(")) {
        const inner = parseOr();
        if (!eatOp(")")) fail("expected )");
        if (inner && inner.length === 1) pred = inner[0].length === 1 ? inner[0][0] : { group: inner[0] };
        else if (inner) { return { nested: inner, items }; }
        else pred = null;
      } else pred = parsePredicate();
      if (pred && pred.group) for (const x of pred.group) items.push(x);
      else if (pred) items.push(pred);
      if (!eatKw("AND")) break;
    }
    return { items };
  };
  const parseOr = () => {
    const groups = [];
    for (;;) {
      const and = parseAnd();
      if (and.nested) {
        hold("an OR inside an AND cannot be held: rewrite (a OR b) AND c as (a AND c) OR (b AND c)");
        return null;
      }
      groups.push(and.items);
      if (!eatKw("OR")) break;
    }
    return groups;
  };
  if (eatKw("WHERE")) {
    const groups = parseOr();
    if (groups) {
      groups.forEach((g, gi) => {
        g.forEach((f, fi) => {
          f.id = nextQid("f");
          f.linker = fi === 0 && gi > 0 ? "OR" : "AND";
          q.filters.push(f);
        });
      });
    }
  }

  if (isKw("GROUP")) {
    step();
    if (!eatKw("BY")) fail("expected BY after GROUP");
    const gfnTok = peek();
    const gfn = gfnTok.t === "name" ? gfnTok.v.toUpperCase() : "";
    const wrapped = (gfn === "ROLLUP" || gfn === "CUBE" || gfn === "PIVOT") &&
      tokAt(p + 1) && tokAt(p + 1).t === "op" && tokAt(p + 1).v === "(";
    if (wrapped) { q.groupMode = gfn; step(); step(); }
    for (;;) {
      const t = peek();
      if (t.t !== "name") { fail("expected a column in GROUP BY", t); break; }
      step();
      const ci = resolve(t);
      if (ci >= 0 && q.groupBy.indexOf(ci) < 0) q.groupBy.push(ci);
      if (!eatOp(",")) break;
    }
    if (wrapped && !eatOp(")")) fail("expected ) to close " + gfn + "(...)");
  }
  if (isKw("HAVING")) fail("HAVING is not supported; filter before grouping with WHERE");

  const agg = assembleSelect(q, { starSelect, selectAggs, selectPlain }, cols, fail, (msg) => warnings.push({ msg, at: 0 }));

  if (isKw("ORDER")) {
    step();
    if (!eatKw("BY")) fail("expected BY after ORDER");
    for (;;) {
      const t = peek();
      let entry = null;
      if (t.t === "name" && tokAt(p + 1) && tokAt(p + 1).t === "op" && tokAt(p + 1).v === "(") {
        /* ORDER BY COUNT(x) — match it to the metric that produces it */
        const fnTok = toks[p];
        const comp = matchComposite();
        let kind = null, ci = -1, shown = "", starOrder = false;
        if (comp) { kind = comp.kind; ci = comp.ci; shown = AGG_SHORT[kind]; }
        else if (!Object.hasOwn(AGG_BY_NAME, fnTok.v.toUpperCase())) { fail(aggRefusal(fnTok.v.toUpperCase()), fnTok); skipCall(); }
        else {
          const fn = fnTok.v.toUpperCase();
          shown = fn + "(...)";
          step(); step();
          const distinct = fn === "COUNT" && isKw("DISTINCT") ? (p++, true) : false;
          kind = distinct ? "COUNT_DISTINCT" : AGG_BY_NAME[fn];
          if (eatOp("*")) { ci = 0; starOrder = true; } else if (peek().t === "name") ci = resolve((step(), tokAt(p - 1)));
          if (!eatOp(")")) fail("expected )");
        }
        const m = kind ? q.metrics.find((x) => x.ci === ci && x.agg === kind && !!x.star === starOrder) : null;
        if (m) entry = { id: nextQid("s"), ci: m.ci, mid: m.id, dir: "ASC" };
        else if (kind) fail("ORDER BY " + shown + " does not match anything selected", fnTok);
      } else if (t.t === "name") {
        step();
        const alias = q.metrics.find((m) => m.alias && m.alias === t.v);
        const renamed = Object.keys(q.names).find((k) => q.names[k] === t.v);
        if (alias) entry = { id: nextQid("s"), ci: alias.ci, mid: alias.id, dir: "ASC" };
        else {
          const ci = renamed !== undefined ? +renamed : resolve(t);
          if (ci >= 0) {
            if (agg && q.groupBy.indexOf(ci) < 0 && !q.metrics.some((m) => m.ci === ci)) {
              fail('"' + t.v + '" is not selected, so it cannot be ordered by', t);
            } else entry = { id: nextQid("s"), ci, dir: "ASC" };
          }
        }
      } else { fail("expected a column in ORDER BY", t); break; }
      const desc = eatKw("DESC");
      if (desc) { if (entry) entry.dir = "DESC"; }
      else eatKw("ASC");
      /* PostgreSQL's NULL is the largest value: NULLS LAST ascending and NULLS FIRST descending are what it does anyway */
      if (peek().t === "name" && !peek().quoted && peek().v.toUpperCase() === "NULLS") {
        const nullsTok = peek();
        step();
        const where = peek().t === "name" && !peek().quoted ? peek().v.toUpperCase() : "";
        if (where !== "FIRST" && where !== "LAST") fail("expected FIRST or LAST after NULLS");
        else {
          step();
          if ((where === "FIRST") !== desc) hold("NULLS " + where + " cannot be held: the builder sorts NULLs last ascending and first descending, as PostgreSQL does by default", nullsTok);
        }
      }
      if (entry) q.sort.push(entry);
      if (!eatOp(",")) break;
    }
  }

  readLocking();
  if (eatKw("LIMIT")) {
    const t = peek();
    if (t.t === "num" && t.v > 0 && Number.isInteger(t.v)) { q.limit = t.v; p++; }
    else { fail("LIMIT needs a positive whole number", t); p++; }
  }
  if (isKw("OFFSET")) hold("OFFSET is not supported; use the pager");
  /* the standard's spelling of LIMIT, which PostgreSQL takes too: FETCH FIRST|NEXT [n] ROW|ROWS ONLY */
  if (isKw("FETCH")) {
    const word = (...ws) => peek().t === "name" && !peek().quoted && ws.includes(peek().v.toUpperCase());
    const fetchTok = peek();
    step();
    if (word("FIRST", "NEXT")) step(); else fail("expected FIRST after FETCH");
    let n = 1;
    if (peek().t === "num") { n = peek().v; step(); }
    if (word("ROW", "ROWS")) step(); else fail("expected ROWS");
    if (word("ONLY")) step(); else fail("expected ONLY");
    if (!(n > 0 && Number.isInteger(n))) fail("FETCH FIRST needs a positive whole number", fetchTok);
    else if (q.limit != null) fail("LIMIT and FETCH FIRST both say how many rows", fetchTok);
    else q.limit = n;
  }
  readLocking();
  for (const l of lockings) {
    /* a file has nothing to lock: the clause is read and said to be ignored, unless PostgreSQL refuses it */
    const why = lockingConflict(l.strength, { groupBy: q.groupBy.length > 0, aggregates: q.metrics.length > 0 });
    const missing = l.of.find((t) => !fromNames.has(folded(t)));
    if (why) errors.push({ msg: why, at: l.at, to: l.to });
    else if (missing) fail('relation "' + folded(missing) + '" in ' + lockingName(l.strength) + " clause not found in FROM clause", missing);
    else warnings.push({ msg: lockingIgnored(l.text), at: l.at, to: l.to });
  }
  if (isKw("UNION")) fail("UNION is not supported");
  eatOp(";");
  /* only worth saying when nothing more specific has already been said */
  if (peek().t !== "end" && !errors.length) fail("unexpected " + (peek().raw || "input"), peek());

  checkQuery(q, cols, errors, warnings);
  return { query: errors.length ? null : q, errors, warnings };
}

// narrowing the query to particular rows
export const ROW_FILTER_MAX = 200;
const KEYISH = /^(id|.*_id|.*id|key|pk|uuid|guid|rowid|row_id|index|idx|no|number)$/i;
/** True when every loaded row of a column has a value no other loaded row has. Remembered until more rows load. */
function isUniqueColumn(table, ci) {
  const c = table.cols[ci], n = table.rowsLoaded;
  if (!c || c.partKey !== undefined || c.rows.length < n || !n) return false;
  if (c.uniqAt === n) return c.uniq;
  const seen = new Set(), read = rowsReader(c.rows);
  let ok = true;
  for (let i = 0; i < n && ok; i++) {
    const v = read(i);
    if (v === null || v === undefined) { ok = false; break; }
    const k = keyPart(v);
    if (seen.has(k)) ok = false; else seen.add(k);
  }
  c.uniqAt = n;
  c.uniq = ok;
  return ok;
}
/** The column whose values tell rows apart, best guess first: a key-looking name, then whole numbers, then text. */
export function rowKeyColumn(table) {
  const order = [];
  table.cols.forEach((c, i) => {
    if (c.partKey !== undefined || !c.spec || c.spec.nested || c.rows.length < table.rowsLoaded) return;
    const k = c.spec.kind;
    if (k !== "number" && k !== "string" && k !== "temporal") return;
    const rank = (KEYISH.test(c.name) ? 0 : 3) + (k === "number" && /INT/.test(c.leaf ? c.leaf.type : "") ? 0 : k === "string" ? 1 : 2);
    order.push([rank, i]);
  });
  order.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [, i] of order.slice(0, 6)) if (isUniqueColumn(table, i)) return i;
  return -1;
}
/**
 * WHERE clauses that pick out exactly the given rows of the table (row indexes into its columns): on the key column when there
 * is one (whole runs of consecutive integers as one BETWEEN, everything else as equalities), otherwise on the values of the
 * row's columns. Returns { filters, by, exact } or { refusal }.
 */
export function filtersForRows(table, rows) {
  const cols = table.cols;
  const mk = (ci, pred, value, valueTo, orStart) => ({ id: nextQid("f"), ci, pred, value, valueTo: valueTo || "", linker: orStart ? "OR" : "AND" });
  const key = rowKeyColumn(table);
  if (key >= 0) {
    const col = cols[key];
    const vals = [...new Set(rows.map((r) => col.rows[r]))];
    const clauses = [];
    if (col.spec.kind === "number" && vals.every((v) => Number.isInteger(v))) {
      vals.sort((a, b) => a - b);
      for (let i = 0; i < vals.length;) {
        let j = i;
        while (j + 1 < vals.length && vals[j + 1] === vals[j] + 1) j++;
        clauses.push(j > i ? ["between", String(vals[i]), String(vals[j])] : ["eq", String(vals[i]), ""]);
        i = j + 1;
      }
    } else for (const v of vals) clauses.push(["eq", fmtValue(v, col.spec), ""]);
    if (clauses.length > ROW_FILTER_MAX) return { refusal: "These " + rows.length.toLocaleString("en-US") + " rows would need " + clauses.length.toLocaleString("en-US") + " conditions on " + col.name + " (the most it writes is " + ROW_FILTER_MAX + "). Select fewer rows, or rows whose " + col.name + " runs consecutively." };
    return { filters: clauses.map(([p, a, b], i) => mk(key, p, a, b, i > 0)), by: col.name, exact: true };
  }
  /* no column tells the rows apart: match them on their values instead, and say that identical rows come along */
  const use = [];
  cols.forEach((c, i) => { if (c.partKey === undefined && c.spec && !c.spec.nested && ["number", "string", "bool", "temporal"].indexOf(c.spec.kind) >= 0 && c.rows.length >= table.rowsLoaded) use.push(i); });
  const cap = use.slice(0, 8);
  const seen = new Set(), filters = [];
  for (const r of rows) {
    const sig = cap.map((ci) => keyPart(cols[ci].rows[r])).join("\u0002");
    if (seen.has(sig)) continue;
    seen.add(sig);
    cap.forEach((ci, k) => {
      const v = cols[ci].rows[r];
      filters.push(v === null || v === undefined ? mk(ci, "null", "", "", k === 0 && filters.length > 0) : mk(ci, "eq", cols[ci].spec.kind === "bool" ? String(v === true) : fmtValue(v, cols[ci].spec), "", k === 0 && filters.length > 0));
    });
  }
  if (!cap.length || filters.length > ROW_FILTER_MAX) return { refusal: "No column identifies a row on its own, and these rows would need " + filters.length.toLocaleString("en-US") + " conditions on their values (the most it writes is " + ROW_FILTER_MAX + "). Select fewer rows." };
  return { filters, by: cap.map((ci) => cols[ci].name).join(", "), exact: false };
}
