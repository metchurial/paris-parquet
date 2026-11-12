// PostgreSQL's functions as the page runs them (P6): scalar functions (`EX_FUNCS`), aggregates (`EX_AGGS`) and
// window-only functions (`EX_WINDOWS`), by PostgreSQL's names, with PostgreSQL's argument types, result types and
// NULL behaviour. application/engine/expressions/expr.js looks a call up here when it binds it; a name that is not here is refused with its range,
// never approximated, and so is a form of a function this page does not run (to_char's L, gcd of a numeric NaN). The
// numeric forms of exp, ln, log and power are numeric.js, a number's to_char number-template.js. Every function is
// checked against PostgreSQL 18.6 (tests/conformance/core-pg and regress-pg).
//
// Entry shape: { arity: [n...] (-1 = variadic, with `min`), build(argTypes, profile, ctx) -> { type, fn(...values) } |
//   { type, row(fns) -> (r) => value }, nullIn: "custom" (receive nulls; otherwise a NULL argument is a NULL result),
//   volatile }. ctx = { range, name, args: bound expressions, env, scope }. An argument written as a string literal has
//   the type T_UNKNOWN and is read as the type the function takes there.

import { ARRAY_MAXDIM, arrayShape, shapedArray, withShape } from "../../../domain/values/index.js";
import { decimalString } from "../../../infrastructure/parquet/types.js";
import {
  addInterval, asBig, DAY_MS, dateOf, daysInMonth, divScale, integerInput, interval,
  intResult, isIntegerType, isNull, isNumericType, numericChecked, numericDivide, numericSpecialOf, parseDecimal, pow10, rescale,
  SqlError, SqlRefusal, sqlType, T_BIGINT, T_BOOL, T_DATE, T_DOUBLE, T_INT, T_INTERVAL, T_NULL, T_NUMERIC, T_STRING,
  T_TIMESTAMP, typeText, valueKey, valueText,
} from "./core.js";
import { castFn, comparator, err, numericSpecialArith, roundHalfEven, toDouble, unify, wrapCast } from "./expr.js";
import { numberTemplate, numberToChar } from "./number-template.js";
import { numericExp, numericLn, numericLog, numericPower, nvIsqrt } from "./numeric.js";
import { pgMatcher, RegexInvalid, RegexUnsupported, rxOptions, similarToAre } from "./regex.js";
import { floatOrder, valuesAt } from "./select.js";

const T_FLOAT4 = sqlType("float"), T_SMALLINT = sqlType("smallint"), FX_TIMESTAMPTZ = Object.freeze({ t: "timestamp", utc: true });
const refuse = (name, range, why) => new SqlRefusal("function " + name, range, why);
/**
 * PostgreSQL's answer to a call no signature takes: `function length(integer) does not exist`. A bytea argument is
 * refused instead: PostgreSQL has bytea forms of many text functions, which this page does not run.
 */
const noSuch = (ctx, types) => types.some((t) => t.t === "binary") ? refuse(ctx.name, ctx.range, String(ctx.name).toLowerCase() + " over bytea is not run") : err("function " + String(ctx.name).toLowerCase() + "(" + types.map((t) => (t.unknown ? "unknown" : typeText(t))).join(", ") + ") does not exist", "type", ctx.range);
const fxUnpad = (v) => v.replace(/ +$/, "");
const isText = (t) => t.t === "string" || t.t === "null";
/** A text argument's reader: text and unknown as they are, char(n) without its trailing blanks (it becomes text). */
function textArg(types, i, ctx) {
  const t = types[i];
  if (!t || !isText(t)) throw noSuch(ctx, types);
  return t.fixed ? fxUnpad : (v) => v;
}
/** An integer argument's reader: smallint and integer (bigint only where `big`), an unknown literal read as an integer. */
function intArg(types, i, ctx, big) {
  const t = types[i];
  if (t.t === "null") return Number;
  if (t.unknown) return (v) => { const b = integerInput(v); if (b === null) throw err('invalid input syntax for type integer: "' + v + '"', "cast", ctx.range); return Number(b); };
  if (t.t === "smallint" || t.t === "int" || (big && t.t === "bigint")) return Number;
  throw noSuch(ctx, types);
}
/**
 * The variant of a math function a number takes: PostgreSQL has a numeric one and a double precision one, and an integer
 * (or an unknown literal, or a real) goes to double precision, its preferred type. Returns "numeric" or "double".
 */
function mathVariant(types, i, ctx) {
  const t = types[i];
  if (!t || (!isNumericType(t) && t.t !== "null" && !t.unknown)) throw noSuch(ctx, types);
  return t.t === "decimal" ? "numeric" : "double";
}
const dbl = (t, ctx) => (t.unknown ? castFn(T_STRING, T_DOUBLE, null, ctx.range) : toDouble);
const _dec = (v) => (typeof v === "string" ? parseDecimal(v) : { unscaled: asBig(v), scale: 0 });
const numericArg = (types, ctx) => { if (types[0].t !== "decimal" && types[0].t !== "null" && !isIntegerType(types[0])) throw noSuch(ctx, types); };
const decText = (v) => (typeof v === "string" ? v : String(v));
/** A double precision result checked as PostgreSQL's float functions check theirs: an infinite result from finite input is an error. */
const finite = (x, ctx, ...ins) => { if (!isFinite(x) && !Number.isNaN(x) && ins.every((v) => isFinite(v))) throw err("value out of range: overflow", "overflow", ctx.range); return x; };

/** Rounds a numeric's text to `places` decimals (negative: tens, hundreds, ...), half away from zero; scale max(places, 0). */
export function roundNumeric(v, places, mode = "half-away") {
  /* NaN and the infinities round (and cut, floor, ceil) to themselves */
  if (numericSpecialOf(v)) return v;
  const d = parseDecimal(v);
  /* PostgreSQL bounds the places by what a numeric can hold: 16383 decimals, 131072 digits before the point */
  const target = Math.max(-131073, Math.min(16383, places));
  const whole = (d.unscaled < 0n ? -d.unscaled : d.unscaled).toString().length - d.scale;
  /* rounding at a place above every digit the value has (and one more, where a 5 could round up) is 0 */
  if (target < 0 && -target > whole + 1) return "0";
  const u = rescale(d.unscaled, d.scale, target, mode);
  return numericChecked(target < 0 ? u * pow10(-target) : u, Math.max(0, target));
}
/** Truncates a numeric's text toward zero to `places` decimals. */
const truncNumeric = (v, places) => roundNumeric(v, places, "down");
/** floor / ceil of a numeric: a whole number, scale 0. */
function floorNumeric(v, up) {
  if (numericSpecialOf(v)) return v;
  const d = parseDecimal(v), q = rescale(d.unscaled, d.scale, 0, "down");
  const exact = rescale(q, 0, d.scale) === d.unscaled;
  return decimalString(exact ? q : up ? (d.unscaled > 0n ? q + 1n : q) : d.unscaled < 0n ? q - 1n : q, 0);
}
/** The square root of a numeric (sqrt_var) at `scale` decimals, rounded half away from zero. */
function sqrtAt(d, scale) {
  /* sqrt(u / 10^s) at scale+1 digits: isqrt(u * 10^(2(scale+1) - s)) / 10^(scale+1), then the last digit rounds */
  const e = 2 * (scale + 1) - d.scale;
  const r = nvIsqrt(e >= 0 ? d.unscaled * pow10(e) : d.unscaled / pow10(-e));
  return decimalString(rescale(r, scale + 1, scale, "half-away"), scale);
}
/** numeric sqrt: at least 16 significant digits and no fewer decimals than the argument (numeric_sqrt). */
function numericSqrt(v, ctx) {
  if (v === "-Infinity") throw err("cannot take square root of a negative number", "argument", ctx.range);
  if (numericSpecialOf(v)) return v;
  const d = parseDecimal(v);
  if (d.unscaled < 0n) throw err("cannot take square root of a negative number", "argument", ctx.range);
  const u = d.unscaled, digitsBefore = u === 0n ? 1 : u.toString().length - d.scale;
  /* PostgreSQL's base-10000 weight of the argument, then sweight = weight * 4 / 2 + 1 (C division) */
  const weight = u === 0n ? 0 : Math.floor((digitsBefore - 1) / 4);
  const sweight = Math.trunc((weight * 4) / 2) + 1;
  const scale = Math.min(1000, Math.max(16 - sweight, d.scale, 0));
  return sqrtAt(d, scale);
}

const UTF8 = new TextEncoder();
/** upper / lower with PostgreSQL's simple case mapping (the builtin C.UTF-8 locale): a character maps to one character or stays. */
const caseMap = (s, upper) => { let out = ""; for (const ch of s) { const m = upper ? ch.toUpperCase() : ch.toLowerCase(); out += Array.from(m).length === 1 ? m : ch; } return out; };
/** initcap: the first letter or digit of each run of letters and digits upper (title) case, the rest lower. */
function initcap(s) {
  let out = "", inWord = false;
  for (const ch of s) {
    const alnum = /[\p{L}\p{N}]/u.test(ch);
    out += alnum ? (inWord ? caseMap(ch, false) : caseMap(ch, true)) : ch;
    inWord = alnum;
  }
  return out;
}
/** substr(s, start [, count]): characters from `start`, counted from 1; positions before 1 count against `count`. */
function substrChars(s, start, count, ctx) {
  const cps = Array.from(s);
  if (count === undefined) return cps.slice(Math.max(0, start - 1)).join("");
  if (count < 0) throw err("negative substring length not allowed", "argument", ctx.range);
  const end = start + count;
  return cps.slice(Math.max(0, start - 1), Math.max(0, end - 1)).join("");
}
/** lpad / rpad to `n` characters: cut when longer, filled with the fill text (a space by default) when shorter. */
function pad(s, n, fill, left) {
  const cps = Array.from(s);
  if (n <= 0) return "";
  if (cps.length >= n) return cps.slice(0, n).join("");
  const f = Array.from(fill);
  if (!f.length) return s;
  const add = [];
  for (let i = 0; add.length < n - cps.length; i++) add.push(f[i % f.length]);
  return left ? add.join("") + s : s + add.join("");
}
/** btrim / ltrim / rtrim: the characters of `chars` (a space by default) taken off one or both ends. */
function trimChars(s, chars, where) {
  const set = new Set(Array.from(chars));
  const cps = Array.from(s);
  let a = 0, b = cps.length;
  if (where !== "right") while (a < b && set.has(cps[a])) a++;
  if (where !== "left") while (b > a && set.has(cps[b - 1])) b--;
  return cps.slice(a, b).join("");
}
/** The text a value gives in concat / concat_ws / format: its output function (a boolean is t or f). */
const outputText = (ty) => (ty.t === "boolean" ? (v) => (v ? "t" : "f") : ty.t === "string" ? (v) => v : (v) => valueText(v, ty));

function rotl(x, n) { return (x << n) | (x >>> (32 - n)); }
const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
/** MD5 of bytes. */
export function fxMd5(bytes) {
  const len = bytes.length, words = new Uint32Array(((len + 8 >> 6) + 1) * 16);
  for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i & 3) * 8);
  words[len >> 2] |= 0x80 << ((len & 3) * 8);
  words[words.length - 2] = (len * 8) >>> 0; words[words.length - 1] = Math.floor(len * 8 / 4294967296);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let off = 0; off < words.length; off += 16) {
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      const tmp = d; d = c; c = b;
      b = (b + rotl((a + f + MD5_K[i] + words[off + g]) >>> 0, MD5_S[(i >> 4) * 4 + (i & 3)])) >>> 0;
      a = tmp;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16);
  const words4 = [a0, b0, c0, d0];
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) out[i * 4 + j] = (words4[i] >>> (j * 8)) & 255;
  return out;
}
const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** The calendar and clock fields of an epoch-ms value (UTC wall time, micros kept). */
function fieldsOf(ms) {
  const d = new Date(Math.floor(ms));
  const y = d.getUTCFullYear(), mo = d.getUTCMonth() + 1, day = d.getUTCDate();
  const micros = Math.round((ms - Math.floor(ms / 1000) * 1000) * 1000);
  const doy = Math.floor((dateOf(ms) - utcDate(y, 1, 1)) / DAY_MS) + 1;
  return { y, mo, day, h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), micros, dow: d.getUTCDay(), doy };
}
/** The ISO year and week of a date (weeks start on Monday; week 1 holds January 4th). */
export function isoWeek(ms) {
  const d = new Date(dateOf(ms));
  const dow = d.getUTCDay() || 7;
  const thursday = new Date(d.getTime() + (4 - dow) * DAY_MS);
  const y = thursday.getUTCFullYear();
  const jan1 = new Date(0); jan1.setUTCFullYear(y, 0, 1); jan1.setUTCHours(0, 0, 0, 0);
  return { year: y, week: Math.floor((thursday.getTime() - jan1.getTime()) / DAY_MS / 7) + 1 };
}
/** The Julian day number of a date. */
const julianDay = (ms) => Math.floor(dateOf(ms) / DAY_MS) + 2440588;
const utcDate = (y, m, d) => { const t = new Date(0); t.setUTCFullYear(y, m - 1, d); t.setUTCHours(0, 0, 0, 0); return t.getTime(); };

/* EXTRACT's fields (PostgreSQL 14 and later: a numeric), by what they are read from */
const EXTRACT_ALIASES = { microsecond: "microseconds", microseconds: "microseconds", us: "microseconds", millisecond: "milliseconds", milliseconds: "milliseconds", ms: "milliseconds",
  second: "second", seconds: "second", sec: "second", secs: "second", s: "second", minute: "minute", minutes: "minute", min: "minute", mins: "minute", m: "minute",
  hour: "hour", hours: "hour", h: "hour", hr: "hour", hrs: "hour", day: "day", days: "day", d: "day", month: "month", months: "month", mon: "month", mons: "month",
  year: "year", years: "year", y: "year", yr: "year", yrs: "year", quarter: "quarter", qtr: "quarter", week: "week", weeks: "week", w: "week",
  dow: "dow", isodow: "isodow", doy: "doy", epoch: "epoch", decade: "decade", decades: "decade", century: "century", centuries: "century",
  millennium: "millennium", millennia: "millennium", julian: "julian", isoyear: "isoyear", timezone: "timezone", timezone_hour: "timezone_hour", timezone_minute: "timezone_minute" };
const TIME_FIELDS = new Set(["microseconds", "milliseconds", "second", "minute", "hour"]);
/**
 * EXTRACT(field FROM x) as PostgreSQL computes it: a numeric, with six decimals for SECOND and a timestamp's EPOCH,
 * three for MILLISECONDS; `numeric` false gives date_part's double precision.
 */
function extractBuild(fieldText, ty, ctx, numeric) {
  const field = EXTRACT_ALIASES[String(fieldText).toLowerCase()];
  /* the messages name the type as PostgreSQL's format_type does */
  const longName = ty.t === "timestamp" ? (ty.utc ? "timestamp with time zone" : "timestamp without time zone") : ty.t === "time" ? "time without time zone" : typeText(ty);
  const unsupported = () => err("unit \"" + String(fieldText).toLowerCase() + "\" not supported for type " + longName, "field", ctx.range);
  if (!field) throw err("unit \"" + String(fieldText).toLowerCase() + "\" not recognized for type " + longName, "field", ctx.range);
  const out = numeric ? (u, scale) => decimalString(u, scale) : (u, scale) => Number(decimalString(u, scale));
  const type = numeric ? T_NUMERIC : T_DOUBLE;
  const ms6 = (ms) => BigInt(Math.round(ms * 1000));
  if (ty.t === "interval") {
    const f = {
      microseconds: (iv) => out(ms6(iv.ms % 60000), 0), milliseconds: (iv) => out(ms6(iv.ms % 60000), 3), second: (iv) => out(ms6(iv.ms % 60000), 6),
      minute: (iv) => out(BigInt(Math.trunc(iv.ms / 60000) % 60), 0), hour: (iv) => out(BigInt(Math.trunc(iv.ms / 3600000)), 0), day: (iv) => out(BigInt(iv.days), 0),
      month: (iv) => out(BigInt(iv.months % 12), 0), quarter: (iv) => out(BigInt(Math.floor((iv.months % 12) / 3) + 1), 0), year: (iv) => out(BigInt(Math.trunc(iv.months / 12)), 0),
      decade: (iv) => out(BigInt(Math.trunc(iv.months / 120)), 0), century: (iv) => out(BigInt(Math.trunc(iv.months / 1200)), 0), millennium: (iv) => out(BigInt(Math.trunc(iv.months / 12000)), 0),
      /* an interval's epoch counts a year as 365.25 days and a month as 30 */
      epoch: (iv) => out(BigInt(Math.trunc(iv.months / 12)) * 31557600000000n + BigInt(iv.months % 12) * 2592000000000n + BigInt(iv.days) * 86400000000n + ms6(iv.ms), 6),
    }[field];
    if (!f) throw unsupported();
    return { type, fn: f };
  }
  if (ty.t === "time") {
    const f = { microseconds: (v) => out(ms6(v % 60000), 0), milliseconds: (v) => out(ms6(v % 60000), 3), second: (v) => out(ms6(v % 60000), 6),
      minute: (v) => out(BigInt(Math.floor(v / 60000) % 60), 0), hour: (v) => out(BigInt(Math.floor(v / 3600000)), 0), epoch: (v) => out(ms6(v), 6) }[field];
    if (!f) throw unsupported();
    return { type, fn: f };
  }
  const isDate = ty.t === "date";
  if (isDate && TIME_FIELDS.has(field)) throw unsupported();
  if (field === "timezone" || field === "timezone_hour" || field === "timezone_minute") {
    if (!ty.utc) throw unsupported();
    return { type, fn: () => out(0n, 0) };
  }
  const p = fieldsOf;
  const f = {
    microseconds: (v) => { const x = p(v); return out(BigInt(x.s) * 1000000n + BigInt(x.micros), 0); },
    milliseconds: (v) => { const x = p(v); return out(BigInt(x.s) * 1000000n + BigInt(x.micros), 3); },
    second: (v) => { const x = p(v); return out(BigInt(x.s) * 1000000n + BigInt(x.micros), 6); },
    minute: (v) => out(BigInt(p(v).mi), 0), hour: (v) => out(BigInt(p(v).h), 0), day: (v) => out(BigInt(p(v).day), 0),
    month: (v) => out(BigInt(p(v).mo), 0), year: (v) => out(BigInt(p(v).y), 0), quarter: (v) => out(BigInt(Math.floor((p(v).mo - 1) / 3) + 1), 0),
    week: (v) => out(BigInt(isoWeek(v).week), 0), isoyear: (v) => out(BigInt(isoWeek(v).year), 0),
    dow: (v) => out(BigInt(p(v).dow), 0), isodow: (v) => out(BigInt(p(v).dow || 7), 0), doy: (v) => out(BigInt(p(v).doy), 0),
    decade: (v) => out(BigInt(Math.floor(p(v).y / 10)), 0),
    century: (v) => { const y = p(v).y; return out(BigInt(y > 0 ? Math.floor((y + 99) / 100) : -Math.floor((99 - (y - 1)) / 100)), 0); },
    millennium: (v) => { const y = p(v).y; return out(BigInt(y > 0 ? Math.floor((y + 999) / 1000) : -Math.floor((999 - (y - 1)) / 1000)), 0); },
    julian: (v) => (isDate ? out(BigInt(julianDay(v)), 0) : out(BigInt(julianDay(v)) * 86400000000n + ms6(v - dateOf(v)), 0) ),
    epoch: (v) => (isDate ? out(BigInt(Math.round(v / 1000)), 0) : out(ms6(v), 6)),
  }[field];
  if (!f) throw unsupported();
  if (field === "julian" && !isDate) throw refuse("EXTRACT", ctx.range, "EXTRACT(JULIAN FROM a timestamp) is not run");
  return { type, fn: f };
}
/** A function's build whose error PostgreSQL raises only when a row reaches it: then every call raises it. */
function deferred(build, type) {
  try { return build(); } catch (x) {
    if (!(x instanceof SqlError)) throw x;
    return { type, fn: () => { throw x; } };
  }
}
/* date_trunc's units */
const TRUNC_UNITS = { microseconds: "us", milliseconds: "ms", second: "second", minute: "minute", hour: "hour", day: "day", week: "week", month: "month", quarter: "quarter", year: "year", decade: "decade", century: "century", millennium: "millennium" };
/** date_trunc(unit, x): the start of the unit x is in (a week starts on Monday, a century in a year ending in 01). */
function truncTo(ms, unit) {
  const x = fieldsOf(ms);
  switch (unit) {
    case "us": return ms;
    case "ms": return Math.floor(ms);
    case "second": return Math.floor(ms / 1000) * 1000;
    case "minute": return Math.floor(ms / 60000) * 60000;
    case "hour": return Math.floor(ms / 3600000) * 3600000;
    case "day": return dateOf(ms);
    case "week": return dateOf(ms) - ((x.dow + 6) % 7) * DAY_MS;
    case "month": return utcDate(x.y, x.mo, 1);
    case "quarter": return utcDate(x.y, Math.floor((x.mo - 1) / 3) * 3 + 1, 1);
    case "year": return utcDate(x.y, 1, 1);
    case "decade": return utcDate(Math.floor(x.y / 10) * 10, 1, 1);
    case "century": return utcDate(Math.floor((x.y - 1) / 100) * 100 + 1, 1, 1);
    case "millennium": return utcDate(Math.floor((x.y - 1) / 1000) * 1000 + 1, 1, 1);
    default: return ms;
  }
}
function truncInterval(iv, unit, ctx) {
  const ms = iv.ms;
  switch (unit) {
    case "us": return iv;
    case "ms": return interval(iv.months, iv.days, Math.trunc(ms));
    case "second": return interval(iv.months, iv.days, Math.trunc(ms / 1000) * 1000);
    case "minute": return interval(iv.months, iv.days, Math.trunc(ms / 60000) * 60000);
    case "hour": return interval(iv.months, iv.days, Math.trunc(ms / 3600000) * 3600000);
    case "day": return interval(iv.months, iv.days, 0);
    case "month": return interval(iv.months, 0, 0);
    case "quarter": return interval(Math.trunc(iv.months / 3) * 3, 0, 0);
    case "year": return interval(Math.trunc(iv.months / 12) * 12, 0, 0);
    case "decade": return interval(Math.trunc(iv.months / 120) * 120, 0, 0);
    case "century": return interval(Math.trunc(iv.months / 1200) * 1200, 0, 0);
    case "millennium": return interval(Math.trunc(iv.months / 12000) * 12000, 0, 0);
    default: throw err("unit \"" + unit + "\" not supported for type interval", "field", ctx.range);
  }
}

/*
 * to_char's template patterns for dates and times (formatting.c's DCH keywords), longest first so `HH24` wins over `HH`.
 * A pattern this page writes has a writer below; one it does not (`J` of a timestamp, `RM`, `TZ` names other than UTC
 * ...) is refused by name rather than copied as text, which is what PostgreSQL would not do.
 */
const DCH = ["A.D.", "A.M.", "AD", "AM", "B.C.", "BC", "CC", "DAY", "DDD", "DD", "DY", "Day", "Dy", "D", "FF1", "FF2", "FF3", "FF4", "FF5", "FF6", "FX",
  "HH24", "HH12", "HH", "IDDD", "ID", "IW", "IYYY", "IYY", "IY", "I", "J", "MI", "MM", "MONTH", "MON", "MS", "Month", "Mon", "OF", "P.M.", "PM", "Q", "RM",
  "SSSSS", "SSSS", "SS", "TZH", "TZM", "TZ", "US", "WW", "W", "Y,YYY", "YYYY", "YYY", "YY", "Y",
  "a.d.", "a.m.", "ad", "am", "b.c.", "bc", "cc", "day", "ddd", "dd", "dy", "d", "ff1", "ff2", "ff3", "ff4", "ff5", "ff6", "fx",
  "hh24", "hh12", "hh", "iddd", "id", "iw", "iyyy", "iyy", "iy", "i", "j", "mi", "mm", "month", "mon", "ms", "of", "p.m.", "pm", "q", "rm",
  "sssss", "ssss", "ss", "tzh", "tzm", "tz", "us", "ww", "w", "y,yyy", "yyyy", "yyy", "yy", "y"];
const DCH_BY_FIRST = new Map();
for (const k of DCH) { const c = k[0]; if (!DCH_BY_FIRST.has(c)) DCH_BY_FIRST.set(c, []); DCH_BY_FIRST.get(c).push(k); }
for (const list of DCH_BY_FIRST.values()) list.sort((a, b) => b.length - a.length);
/** A template as nodes: { kw, fm, th } for a pattern (with its FM prefix and TH suffix), { text } for what is copied. */
function dchParse(fmt, ctx) {
  const out = [];
  let i = 0, fm = false;
  while (i < fmt.length) {
    const rest = fmt.slice(i);
    if (/^FM/i.test(rest)) { fm = true; i += 2; continue; }
    if (/^TM/i.test(rest)) { i += 2; continue; }
    /* the SP (spell mode) suffix is not implemented in PostgreSQL either: it writes the plain number */
    if (/^SP/.test(rest) && out.length && out[out.length - 1].kw) { i += 2; continue; }
    const list = DCH_BY_FIRST.get(fmt[i]);
    const kw = list ? list.find((k) => rest.startsWith(k)) : null;
    if (kw) {
      i += kw.length;
      let th = null;
      if (fmt.startsWith("TH", i) || fmt.startsWith("th", i)) { th = fmt.slice(i, i + 2); i += 2; }
      out.push({ kw, fm, th });
      fm = false;
      continue;
    }
    if (fmt[i] === '"') {
      let j = i + 1, text = "";
      while (j < fmt.length && fmt[j] !== '"') { if (fmt[j] === "\\" && j + 1 < fmt.length) j++; text += fmt[j++]; }
      out.push({ text });
      i = j + 1;
      continue;
    }
    if (fmt[i] === "\\" && fmt[i + 1] === '"') { out.push({ text: '"' }); i += 2; continue; }
    out.push({ text: fmt[i] });
    i++;
  }
  return out;
}
const ordinal = (n, upper) => { const a = Math.abs(n) % 100, b = a % 10; const s = a >= 11 && a <= 13 ? "th" : b === 1 ? "st" : b === 2 ? "nd" : b === 3 ? "rd" : "th"; return upper ? s.toUpperCase() : s; };
const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];
/**
 * A date or time `ms` (UTC) written by a to_char template, exactly as a query would write it, or null for a template
 * this page does not run (what the SQL box offers inside to_char's string, and the example the line shows).
 * @param {number} ms @param {string} template @param {boolean} [utc]
 */
export function dchExample(ms, template, utc = false) {
  try {
    const ctx = { range: null };
    return dchFormat(ms, dchParse(String(template), ctx), utc, ctx);
  } catch (_e) {
    return null;
  }
}

/** to_char(timestamp, template), PostgreSQL's datetime formatting. */
function dchFormat(ms, nodes, tz, ctx) {
  const x = fieldsOf(ms);
  let out = "";
  const num = (n, width, node) => { const t = node.fm ? String(n) : String(Math.abs(n)).padStart(width, "0").replace(/^/, n < 0 ? "-" : ""); return t + (node.th ? ordinal(n, node.th === "TH") : ""); };
  const word = (w, node) => (node.fm ? w : w.padEnd(9, " "));
  const caseOf = (kw, w) => (kw === kw.toUpperCase() ? w.toUpperCase() : kw === kw.toLowerCase() ? w.toLowerCase() : w);
  for (const node of nodes) {
    if (node.text !== undefined) { out += node.text; continue; }
    const kw = node.kw, K = kw.toUpperCase();
    const h12 = x.h % 12 || 12;
    switch (K) {
      case "YYYY": out += num(x.y, 4, node); break;
      case "Y,YYY": out += String(Math.floor(x.y / 1000)) + "," + String(x.y % 1000).padStart(3, "0"); break;
      case "YYY": out += num(x.y % 1000, 3, node); break;
      case "YY": out += num(x.y % 100, 2, node); break;
      case "Y": out += num(x.y % 10, 1, node); break;
      case "IYYY": out += num(isoWeek(ms).year, 4, node); break;
      case "IYY": out += num(isoWeek(ms).year % 1000, 3, node); break;
      case "IY": out += num(isoWeek(ms).year % 100, 2, node); break;
      case "I": out += num(isoWeek(ms).year % 10, 1, node); break;
      case "MM": out += num(x.mo, 2, node); break;
      case "DD": out += num(x.day, 2, node); break;
      case "DDD": out += num(x.doy, 3, node); break;
      case "D": out += num(x.dow + 1, 1, node); break;
      case "ID": out += num(x.dow || 7, 1, node); break;
      case "IDDD": { const w = isoWeek(ms); out += num((w.week - 1) * 7 + (x.dow || 7), 3, node); break; }
      case "HH": case "HH12": out += num(h12, 2, node); break;
      case "HH24": out += num(x.h, 2, node); break;
      case "MI": out += num(x.mi, 2, node); break;
      case "SS": out += num(x.s, 2, node); break;
      case "SSSS": case "SSSSS": out += num(x.h * 3600 + x.mi * 60 + x.s, 1, node); break;
      case "MS": out += num(Math.floor(x.micros / 1000), 3, node); break;
      case "US": out += num(x.micros, 6, node); break;
      case "FF1": case "FF2": case "FF3": case "FF4": case "FF5": case "FF6": { const k = +K[2]; out += String(Math.floor(x.micros / 10 ** (6 - k))).padStart(k, "0"); break; }
      case "AM": case "PM": out += caseOf(kw, x.h < 12 ? "AM" : "PM"); break;
      case "A.M.": case "P.M.": out += caseOf(kw, x.h < 12 ? "A.M." : "P.M."); break;
      case "AD": case "BC": out += caseOf(kw, x.y > 0 ? "AD" : "BC"); break;
      case "A.D.": case "B.C.": out += caseOf(kw, x.y > 0 ? "A.D." : "B.C."); break;
      case "MONTH": out += word(caseOf(kw, MONTHS[x.mo - 1]), node); break;
      case "MON": out += caseOf(kw, MONTHS[x.mo - 1].slice(0, 3)); break;
      case "DAY": out += word(caseOf(kw, DAYS[x.dow]), node); break;
      case "DY": out += caseOf(kw, DAYS[x.dow].slice(0, 3)); break;
      case "Q": out += num(Math.floor((x.mo - 1) / 3) + 1, 1, node); break;
      case "WW": out += num(Math.floor((x.doy - 1) / 7) + 1, 2, node); break;
      case "W": out += num(Math.floor((x.day - 1) / 7) + 1, 1, node); break;
      case "IW": out += num(isoWeek(ms).week, 2, node); break;
      case "CC": out += num(x.y > 0 ? Math.floor((x.y + 99) / 100) : x.y, 2, node); break;
      case "J": out += num(julianDay(ms), 1, node); break;
      case "RM": { const r = caseOf(kw, ROMAN[x.mo - 1]); out += node.fm ? r : r.padEnd(4, " "); break; }
      /* the session's zone is UTC: a timestamptz names it, and the offsets are +00 for any timestamp */
      case "TZ": out += tz ? caseOf(kw, "UTC") : ""; break;
      case "OF": out += "+00"; break;
      case "TZH": out += "+00"; break;
      case "TZM": out += "00"; break;
      case "FX": break;
      default: throw refuse("to_char", ctx.range, "the template pattern " + kw + " is not run");
    }
  }
  return out;
}
/**
 * to_date / to_timestamp(text, template): the template's numeric fields and month names read from the text, as
 * PostgreSQL reads them outside FX mode (blanks skipped before a field, a separator in the template matching any one
 * separator in the text). A field this page cannot read is refused by name.
 */
function dchParseText(text, nodes, ctx) {
  const v = { y: null, mo: 1, day: 1, h: 0, mi: 0, s: 0, micros: 0, pm: null, h12: false };
  let i = 0;
  const bad = (what, width) => err("invalid value \"" + text.slice(i, i + (width || 10)) + "\" for \"" + what + "\"", "cast", ctx.range);
  const digits = (max, what, signed) => {
    while (i < text.length && text[i] === " ") i++;
    const m = new RegExp("^" + (signed ? "[+-]?" : "") + "\\d{1," + max + "}").exec(text.slice(i));
    if (!m) throw bad(what, Math.min(max, 20) === 20 ? what.length : max);
    i += m[0].length;
    return Number(m[0]);
  };
  const name = (list, len, what) => {
    while (i < text.length && text[i] === " ") i++;
    const rest = text.slice(i).toLowerCase();
    const k = list.findIndex((w) => rest.startsWith((len ? w.slice(0, len) : w).toLowerCase()));
    if (k < 0) throw bad(what);
    i += (len ? list[k].slice(0, len) : list[k]).length;
    return k;
  };
  for (let n = 0; n < nodes.length; n++) {
    const node = nodes[n];
    if (node.text !== undefined) {
      if (node.text === " ") { while (i < text.length && text[i] === " ") i++; continue; }
      /* a separator in the template takes one non-letter, non-digit character of the text, if there is one */
      if (i < text.length && !/[\p{L}\p{N}]/u.test(text[i])) i++;
      continue;
    }
    const K = node.kw.toUpperCase();
    const next = nodes[n + 1];
    /* a field followed by another field takes exactly its width; otherwise as many digits as are there */
    const width = (w) => (next && next.kw ? w : 20);
    switch (K) {
      case "YYYY": v.y = digits(width(4), "YYYY"); break;
      case "YY": { const y = digits(2, "YY"); v.y = y < 70 ? 2000 + y : 1900 + y; break; }
      case "MM": v.mo = digits(width(2), "MM"); break;
      case "DD": v.day = digits(width(2), "DD"); break;
      case "HH24": v.h = digits(width(2), "HH24"); break;
      case "HH": case "HH12": v.h = digits(width(2), K); v.h12 = true; break;
      case "MI": v.mi = digits(width(2), "MI"); break;
      case "SS": v.s = digits(width(2), "SS"); break;
      case "MS": { const t = digits(3, "MS"); v.micros += t * 1000; break; }
      case "US": v.micros = digits(6, "US"); break;
      case "MONTH": v.mo = name(MONTHS, 0, node.kw) + 1; break;
      case "MON": v.mo = name(MONTHS, 3, node.kw) + 1; break;
      case "DAY": name(DAYS, 0, node.kw); break;
      case "DY": name(DAYS, 3, node.kw); break;
      case "AM": case "PM": { while (text[i] === " ") i++; const t = text.slice(i, i + 2).toUpperCase(); if (t !== "AM" && t !== "PM") throw bad(node.kw); v.pm = t === "PM"; i += 2; break; }
      case "FX": throw refuse(ctx.name, ctx.range, "FX (exact) template mode is not run");
      default: throw refuse(ctx.name, ctx.range, "reading the template pattern " + node.kw + " is not run");
    }
  }
  if (v.y === null) throw refuse(ctx.name, ctx.range, "a template without a year is not run");
  if (v.h12) { if (v.h < 1 || v.h > 12) throw err("hour \"" + v.h + "\" is invalid for the 12-hour clock", "cast", ctx.range); if (v.pm === true && v.h < 12) v.h += 12; if (v.pm === false && v.h === 12) v.h = 0; }
  if (v.mo < 1 || v.mo > 12 || v.day < 1 || v.day > daysInMonth(v.y, v.mo) || v.h > 24 || v.mi > 59 || v.s > 60) throw err("date/time field value out of range: \"" + text + "\"", "cast", ctx.range);
  return utcDate(v.y, v.mo, v.day) + ((v.h * 60 + v.mi) * 60 + v.s) * 1000 + v.micros / 1000;
}

/** COALESCE / GREATEST / LEAST read every argument at their common type (an unknown literal at the others'). */
function commonOf(types, profile, ctx, what) {
  let ty = null;
  for (const t of types) ty = unify(ty, t, profile, ctx.range, what);
  return !ty || ty.unknown ? T_STRING : ty;
}
function extremeBuild(types, profile, ctx, sign) {
  const type0 = commonOf(types, profile, ctx, String(ctx.name).toUpperCase()), type = type0.t === "null" ? T_STRING : type0;
  const conv = ctx.args.map((a) => wrapCast(a, type, profile, ctx.range)), cmp = comparator(type, type, profile, ctx.range).fn;
  /* NULLs are ignored; all NULL is NULL */
  return { type, row: () => (r) => { let best = null; for (const f of conv) { const v = f(r); if (!isNull(v) && (best === null || cmp(v, best) * sign > 0)) best = v; } return best; } };
}
/**
 * A math function with a double precision form and, where `num` is given, a numeric one (`num(text, ctx)`). A numeric
 * argument of a function that has only the double precision form is cast to it, as PostgreSQL does.
 */
function math(dblFn, num) {
  return { arity: [1], build: (types, _profile, ctx) => {
    if (mathVariant(types, 0, ctx) === "numeric" && num) return { type: T_NUMERIC, fn: (v) => num(decText(v), ctx) };
    const rd = dbl(types[0], ctx);
    return { type: T_DOUBLE, fn: (v) => { const x = rd(v); return finite(dblFn(x, ctx), ctx, x); } };
  } };
}
/** A numeric argument's text: an integer's digits, a numeric's text, an unknown literal read as numeric. */
const numericText = (t, ctx) => (t.unknown ? castFn(T_STRING, T_NUMERIC, null, ctx.range) : decText);
/* a logarithm of zero or of a negative number is PostgreSQL's error, each its own */
const logDomain = (f) => (x, ctx) => { if (x === 0) throw err("cannot take logarithm of zero", "argument", ctx.range); if (x < 0) throw err("cannot take logarithm of a negative number", "argument", ctx.range); return f(x); };
const domain = (ok, what) => (f) => (x, ctx) => { if (!ok(x)) throw err(what, "argument", ctx.range); return f(x); };
/** round / trunc with a number of places: numeric only (PostgreSQL has no double precision form). */
function placesBuild(round) {
  /* ROUND rounds a numeric half away from zero and a double precision half to even (`roundNumeric`, `roundDouble`);
     TRUNC cuts toward zero */
  return (types, profile, ctx) => {
    const num = (v, places) => (round ? roundNumeric(v, places, profile.roundNumeric) : truncNumeric(v, places));
    if (types.length === 2) {
      if (mathVariant(types, 0, ctx) !== "numeric" && !isIntegerType(types[0]) && types[0].t !== "null" && !types[0].unknown) throw noSuch(ctx, types);
      const places = intArg(types, 1, ctx);
      const rd = types[0].unknown ? castFn(T_STRING, T_NUMERIC, null, ctx.range) : decText;
      return { type: T_NUMERIC, fn: (v, n) => num(rd(v), places(n)) };
    }
    if (mathVariant(types, 0, ctx) === "numeric") return { type: T_NUMERIC, fn: (v) => num(decText(v), 0) };
    const rd = dbl(types[0], ctx);
    if (round && profile.roundDouble !== "half-even") throw refuse("round", ctx.range, "ROUND of a double precision is run half to even only");
    return { type: T_DOUBLE, fn: (v) => (round ? roundHalfEven(rd(v)) : Math.trunc(rd(v))) };
  };
}
/** abs, mod, gcd, lcm keep an integer's type; a numeric stays numeric; anything else is double precision. */
function intKeeping(intFn, numFn, dblFn) {
  return (types, profile, ctx) => {
    const t = types.reduce((a, b) => (a && b && a.t === b.t ? a : a && b && isIntegerType(a) && isIntegerType(b) ? (a.t === "bigint" || b.t === "bigint" ? T_BIGINT : T_INT) : null), types[0]);
    if (types.every((x) => isIntegerType(x) || x.t === "null") && t) {
      const ty = types.every((x) => x.t === "smallint") ? T_SMALLINT : types.some((x) => x.t === "bigint") ? T_BIGINT : T_INT;
      const lim = ty.t === "bigint" ? 9223372036854775807n : ty.t === "int" ? 2147483647n : 32767n;
      return { type: ty, fn: (...vs) => { const r = intFn(...vs.map(asBig)); if (r > lim || r < -lim - 1n) throw err(typeText(ty) + " out of range", "overflow", ctx.range); return intResult(r); } };
    }
    if (types.some((x) => x.t === "decimal") || (numFn && !types.some((x) => x.unknown) && types.every((x) => isIntegerType(x) || x.t === "decimal" || x.t === "null"))) {
      if (!numFn) throw noSuch(ctx, types);
      const reads = types.map((x) => (x.unknown ? castFn(T_STRING, T_NUMERIC, profile, ctx.range) : decText));
      return { type: T_NUMERIC, fn: (...vs) => numFn(...vs.map((v, i) => reads[i](v))) };
    }
    if (!dblFn || !types.every((x) => isNumericType(x) || x.unknown || x.t === "null")) throw noSuch(ctx, types);
    const reads = types.map((x) => dbl(x, ctx));
    return { type: types[0].t === "float" && types.length === 1 ? T_FLOAT4 : T_DOUBLE, fn: (...vs) => dblFn(...vs.map((v, i) => reads[i](v))) };
  };
}
const absBig = (a) => (a < 0n ? -a : a);
const gcdBig = (a, b) => { a = absBig(a); b = absBig(b); while (b) [a, b] = [b, a % b]; return a; };
/** A numeric function that is NaN when any argument is NaN or an infinity. */
const numericOrNaN = (f) => (...vs) => (vs.some(numericSpecialOf) ? "NaN" : f(...vs));
const numericOp = (f) => (...vs) => { const ds = vs.map(parseDecimal); const s = Math.max(...ds.map((d) => d.scale)); return decimalString(f(...ds.map((d) => rescale(d.unscaled, d.scale, s))), s); };

/**
 * to_char(number, template): the to_char of the number's type (a smallint is read as an integer), its template read
 * once where it is written, so a template PostgreSQL refuses is refused before any row.
 */
function numberToCharBuild(t, types, ctx) {
  const kind = t.t === "decimal" ? "numeric" : t.t === "bigint" ? "int8" : t.t === "float" ? "float4" : t.t === "double" ? "float8" : "int4";
  const fmt = textArg(types, 1, ctx);
  let cached = null, tpl = null;
  const template = (text) => { if (text !== cached) { tpl = numberTemplate(text, ctx.range); cached = text; } return tpl; };
  if (ctx.args[1].isConst && !isNull(ctx.args[1].fn(0))) template(fmt(ctx.args[1].fn(0)));
  return { type: T_STRING, fn: (v, f) => numberToChar(v, kind, template(fmt(f)), ctx.range) };
}

const T_TEXT_ARRAY = Object.freeze({ t: "array", elem: T_STRING });

/** A pattern construct not run, or a pattern PostgreSQL rejects, as the binder says it for `~` (expr.js bindPattern). */
function regexpProblem(x, ctx) {
  if (x instanceof RegexUnsupported) return new SqlRefusal("regular expression " + x.construct, ctx.range, "the regular expression construct " + x.construct + " is not run yet");
  if (x instanceof RegexInvalid) return err(x.whole ? x.message : "invalid regular expression: " + x.message, "regex", ctx.range);
  return x;
}

/**
 * The pattern of a regexp_ function and its flags, read as PostgreSQL's regexp.c reads them: g asks for every match
 * where the function takes it, the others are the pattern's options (regex.js rxOptions: case, newline-sensitive
 * matching, expanded syntax, a literal pattern), b and e (the basic and extended languages) are refused by name, and a
 * letter PostgreSQL does not know is its error. One compiled matcher is kept per pattern and flags; a constant pattern
 * is read when the call is bound, so a construct not run is refused before any row.
 */
function regexpPattern(ctx, global, patternAt, flagsAt, matchOnly) {
  const name = String(ctx.name).toLowerCase();
  let key = null, made = null;
  const read = (pattern, flags) => {
    const k = pattern + "\u0000" + (flags ?? "");
    if (k === key) return made;
    const options = {};
    let glob = false;
    for (const f of flags ?? "") {
      if (f === "g") glob = true;
      else if (f === "b" || f === "e") throw refuse(name, ctx.range, "the " + (f === "b" ? "basic" : "extended") + " regular expression language (flag " + f + ") is not run");
      else if (rxOptions(options, f)) throw err('invalid regular expression option: "' + f + '"', "argument", ctx.range);
    }
    if (glob && !global) throw err(name + '() does not support the "global" option', "argument", ctx.range);
    try {
      made = { matcher: pgMatcher(pattern, options), glob };
    } catch (x) {
      throw regexpProblem(x, ctx);
    }
    if (!made.matcher.spansRead && !matchOnly) throw regexpBackref(ctx);
    key = k;
    return made;
  };
  const p = ctx.args[patternAt], f = flagsAt === undefined ? null : ctx.args[flagsAt];
  if (p.isConst && !isNull(p.fn(0)) && (!f || (f.isConst && !isNull(f.fn(0))))) read(String(p.fn(0)), f ? String(f.fn(0)) : undefined);
  return read;
}

/** A pattern with a back reference is no finite automaton (regex.js pgMatcher): only whether it matches is read. */
const regexpBackref = (ctx) => refuse(String(ctx.name).toLowerCase(), ctx.range, "a pattern with a back reference is run only where whether it matches is all that is read (~, regexp_like)");

/** The matches of `m` in `text` from code point `from` on, as PostgreSQL's g option finds them: an empty match moves the search one character on. */
function* regexpEach(m, text, from, withCaps) {
  for (let at = from; ; ) {
    const r = m.exec(text, at, withCaps);
    if (!r) return;
    yield r;
    at = r.end === r.start ? r.end + 1 : r.end;
  }
}

/** The text of subexpression k of a match (0 the whole match), null when it took no part. */
const regexpPart = (m, r, k) => {
  const span = k === 0 ? [r.start, r.end] : r.caps[k];
  return span ? m.slice(span[0], span[1]) : null;
};

/** A start position (counted from 1) or a count PostgreSQL checks: its error names the parameter. */
const regexpParam = (v, name, ok, ctx) => {
  if (!ok(v)) throw err('invalid value for parameter "' + name + '": ' + v, "argument", ctx.range);
  return v;
};

/**
 * regexp_replace's replacement as regexp.c reads it: \1 to \9 a subexpression's text (none for one the pattern does not
 * have), \& the whole match, \\ one backslash; any other backslash stays as it is.
 */
function regexpReplacement(text) {
  const parts = [];
  let lit = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i], d = text[i + 1];
    if (c === "\\" && d !== undefined && (/[1-9&]/.test(d) || d === "\\")) {
      if (d === "\\") lit += "\\";
      else {
        if (lit) parts.push(lit);
        lit = "";
        parts.push(d === "&" ? 0 : Number(d));
      }
      i++;
    } else lit += c;
  }
  if (lit) parts.push(lit);
  return parts;
}

/**
 * regexp_replace(source, pattern, replacement [, flags]) and PostgreSQL 16's (source, pattern, replacement, start [, n
 * [, flags]]): the first match from `start`, every match with g or n = 0, or only the n-th, replaced (regexp.c
 * replace_text_regexp).
 */
function regexpReplaceBuild(types, _p, ctx) {
  for (let i = 0; i < 3; i++) textArg(types, i, ctx);
  const startForm = types.length >= 5 || (types.length === 4 && !isText(types[3]));
  const flagsAt = startForm ? (types.length === 6 ? 5 : undefined) : types.length === 4 ? 3 : undefined;
  const start = startForm ? intArg(types, 3, ctx) : null, nth = startForm && types.length >= 5 ? intArg(types, 4, ctx) : null;
  if (flagsAt !== undefined) textArg(types, flagsAt, ctx);
  const read = regexpPattern(ctx, true, 1, flagsAt);
  let repKey = null, rep = null;
  return { type: T_STRING, fn: (...a) => {
    const text = fxText(types, 0, a[0]), { matcher: m, glob } = read(String(a[1]), flagsAt === undefined ? undefined : String(a[flagsAt]));
    if (a[2] !== repKey) { repKey = a[2]; rep = regexpReplacement(fxText(types, 2, a[2])); }
    const from = start ? regexpParam(start(a[3]), "start", (v) => v >= 1, ctx) - 1 : 0;
    const n = nth ? regexpParam(nth(a[4]), "n", (v) => v >= 0, ctx) : glob ? 0 : 1;
    const withCaps = m.groups > 0 && rep.some((x) => typeof x === "number" && x > 0 && x <= m.groups);
    let out = "", done = 0, count = 0;
    for (const r of regexpEach(m, text, from, withCaps)) {
      if (n > 0 && ++count < n) continue;
      out += m.slice(done, r.start);
      for (const x of rep) out += typeof x === "string" ? x : regexpPart(m, r, x) ?? "";
      done = r.end;
      if (n > 0) break;
    }
    return out + m.slice(done, m.length());
  } };
}

/** The n-th match from `start` (PostgreSQL's regexp_instr and regexp_substr), or null. */
function regexpNth(m, text, start, n, withCaps) {
  let count = 0;
  for (const r of regexpEach(m, text, start - 1, withCaps)) if (++count === n) return r;
  return null;
}

/**
 * The arguments regexp_instr and regexp_substr share after the pattern, in order: start, n, [endoption,] flags, subexpr;
 * each optional, each checked as PostgreSQL checks it.
 */
function regexpPositional(types, ctx, withEnd) {
  textArg(types, 0, ctx);
  textArg(types, 1, ctx);
  const at = { start: 2, n: 3, end: withEnd ? 4 : -1, flags: withEnd ? 5 : 4, sub: withEnd ? 6 : 5 };
  const int = (i) => (types.length > i ? intArg(types, i, ctx) : null);
  const readers = { start: int(at.start), n: int(at.n), end: withEnd ? int(at.end) : null, sub: int(at.sub) };
  if (types.length > at.flags) textArg(types, at.flags, ctx);
  const read = regexpPattern(ctx, false, 1, types.length > at.flags ? at.flags : undefined);
  return (a) => {
    const { matcher: m } = read(String(a[1]), types.length > at.flags ? String(a[at.flags]) : undefined);
    const start = readers.start ? regexpParam(readers.start(a[at.start]), "start", (v) => v >= 1, ctx) : 1;
    const n = readers.n ? regexpParam(readers.n(a[at.n]), "n", (v) => v >= 1, ctx) : 1;
    const end = readers.end ? regexpParam(readers.end(a[at.end]), "endoption", (v) => v === 0 || v === 1, ctx) : 0;
    const sub = readers.sub ? regexpParam(readers.sub(a[at.sub]), "subexpr", (v) => v >= 0, ctx) : 0;
    const r = sub > m.groups ? null : regexpNth(m, fxText(types, 0, a[0]), start, n, sub > 0);
    const span = !r ? null : sub === 0 ? [r.start, r.end] : r.caps[sub];
    return { m, span, end };
  };
}

/** The text of argument i: char(n) without its trailing blanks, as textArg reads it. */
const fxText = (types, i, v) => (types[i].fixed ? fxUnpad(String(v)) : String(v));

/**
 * substring(s FROM pattern): the first parenthesized subexpression's text when the pattern has one (null when it took no
 * part), else the whole match; null when nothing matches (regexp.c textregexsubstr). substring(s FROM pattern FOR
 * escape) is the same over SIMILAR TO's pattern made into a regular expression, its #" separators marking the part.
 */
function substringPattern(types, ctx) {
  textArg(types, 0, ctx);
  textArg(types, 1, ctx);
  if (types.length === 3) textArg(types, 2, ctx);
  const similar = types.length === 3;
  const pattern = (p, esc) => {
    if (!similar) return p;
    if (Array.from(esc).length > 1) throw err("invalid escape string", "like", ctx.range);
    try {
      return similarToAre(p, esc);
    } catch (x) {
      throw regexpProblem(x, ctx);
    }
  };
  const lit = (i) => ctx.args[i].isConst && !isNull(ctx.args[i].fn(0));
  let key = null, m = null;
  const read = (p, esc) => {
    const k = p + "\u0000" + esc;
    if (k !== key) {
      try {
        m = pgMatcher(pattern(p, esc), false);
      } catch (x) {
        throw regexpProblem(x, ctx);
      }
      if (!m.spansRead) throw regexpBackref(ctx);
      key = k;
    }
    return m;
  };
  if (lit(1) && (!similar || lit(2))) read(String(ctx.args[1].fn(0)), similar ? String(ctx.args[2].fn(0)) : undefined);
  return { type: T_STRING, fn: (v, p, esc) => {
    const mm = read(String(p), similar ? String(esc) : undefined);
    const r = mm.exec(fxText(types, 0, v), 0, mm.groups > 0);
    return r ? regexpPart(mm, r, mm.groups > 0 ? 1 : 0) : null;
  } };
}

const REGEXP_FUNCS = {
  REGEXP_REPLACE: { arity: [3, 4, 5, 6], build: regexpReplaceBuild },
  /* the first match as text[]: its subexpressions' texts (NULL for one that took no part), or the whole match */
  REGEXP_MATCH: { arity: [2, 3], build: (types, _p, ctx) => {
    textArg(types, 0, ctx);
    textArg(types, 1, ctx);
    if (types[2]) textArg(types, 2, ctx);
    const read = regexpPattern(ctx, false, 1, types[2] ? 2 : undefined);
    return { type: T_TEXT_ARRAY, fn: (v, p, f) => {
      const { matcher: m } = read(String(p), f === undefined ? undefined : String(f));
      const r = m.exec(fxText(types, 0, v), 0, m.groups > 0);
      if (!r) return null;
      return m.groups ? r.caps.slice(1).map((c) => (c ? m.slice(c[0], c[1]) : null)) : [m.slice(r.start, r.end)];
    } };
  } },
  REGEXP_LIKE: { arity: [2, 3], build: (types, _p, ctx) => {
    textArg(types, 0, ctx);
    textArg(types, 1, ctx);
    if (types[2]) textArg(types, 2, ctx);
    const read = regexpPattern(ctx, false, 1, types[2] ? 2 : undefined, true);
    return { type: T_BOOL, fn: (v, p, f) => read(String(p), f === undefined ? undefined : String(f)).matcher.test(fxText(types, 0, v)) };
  } },
  /* the number of matches from `start`, as the g option finds them */
  REGEXP_COUNT: { arity: [2, 3, 4], build: (types, _p, ctx) => {
    textArg(types, 0, ctx);
    textArg(types, 1, ctx);
    const start = types[2] ? intArg(types, 2, ctx) : null;
    if (types[3]) textArg(types, 3, ctx);
    const read = regexpPattern(ctx, false, 1, types[3] ? 3 : undefined);
    return { type: T_INT, fn: (v, p, s, f) => {
      const { matcher: m } = read(String(p), f === undefined ? undefined : String(f));
      const from = start ? regexpParam(start(s), "start", (x) => x >= 1, ctx) - 1 : 0;
      let n = 0;
      for (const _r of regexpEach(m, fxText(types, 0, v), from, false)) n++;
      return n;
    } };
  } },
  /* where the n-th match from `start` begins (or ends, with endoption 1), counted from 1; 0 when there is none */
  REGEXP_INSTR: { arity: [2, 3, 4, 5, 6, 7], build: (types, _p, ctx) => {
    const find = regexpPositional(types, ctx, true);
    return { type: T_INT, fn: (...a) => { const { span, end } = find(a); return span ? span[end] + 1 : 0; } };
  } },
  /* the text of the n-th match from `start` (or of one of its subexpressions), NULL when there is none */
  REGEXP_SUBSTR: { arity: [2, 3, 4, 5, 6], build: (types, _p, ctx) => {
    const find = regexpPositional(types, ctx, false);
    return { type: T_STRING, fn: (...a) => { const { m, span } = find(a); return span ? m.slice(span[0], span[1]) : null; } };
  } },
  /* the text between matches, as text[]; a match that is empty at either end or right after another is passed over */
  REGEXP_SPLIT_TO_ARRAY: { arity: [2, 3], build: (types, _p, ctx) => {
    textArg(types, 0, ctx);
    textArg(types, 1, ctx);
    if (types[2]) textArg(types, 2, ctx);
    const read = regexpPattern(ctx, false, 1, types[2] ? 2 : undefined);
    return { type: T_TEXT_ARRAY, fn: (v, p, f) => {
      const { matcher: m } = read(String(p), f === undefined ? undefined : String(f));
      const text = fxText(types, 0, v), out = [];
      let from = 0, prev = 0;
      for (const r of regexpEach(m, text, 0, false)) {
        if (r.start < m.length() && r.end > prev) {
          out.push(m.slice(from, r.start));
          from = r.end;
        }
        prev = r.end;
      }
      out.push(m.slice(from, m.length()));
      return out;
    } };
  } },
};

const SERIES_MAX = 10000000;
/**
 * generate_series(start, stop [, step]) over integers, bigints and numerics (the step 1 by default), or timestamps with
 * an interval step: each value is the one before plus the step, while it has not passed stop.
 */
function generateSeriesBuild(types, profile, ctx) {
  const range = ctx.range, past = () => refuse("generate_series", range, "generate_series past 10,000,000 rows is not run");
  if (types[0].t === "timestamp" || types[0].t === "date") {
    if (types[0].t === "date" || !types[2] || (types[2].t !== "interval" && !types[2].unknown)) throw refuse("generate_series", range, "generate_series over dates, or timestamps without an interval step, is not run yet");
    /* a string literal is read as the type it stands for there: the first argument's, and an interval for the step */
    const type = types[0].utc ? types[0] : T_TIMESTAMP;
    const [readB, readStep] = [[types[1], type], [types[2], T_INTERVAL]].map(([t, to]) => (t.unknown ? castFn(T_STRING, to, profile, range) : (x) => x));
    return { type, fn: (a, b0, step0) => {
      const b = readB(b0), step = readStep(step0);
      const len = step.months * 30 * 86400000 + step.days * 86400000 + step.ms;
      if (len === 0) throw err("step size cannot equal zero", "argument", range);
      /* as PostgreSQL steps it: Jan 31 + 1 month is Feb 29, then Mar 29 */
      const rows = [];
      for (let t = a; len > 0 ? t <= b : t >= b; t = addInterval(t, step, 1)) {
        if (rows.length >= SERIES_MAX) throw past();
        rows.push(t);
      }
      return rows;
    } };
  }
  if (types.some((t) => t.t === "double" || t.t === "float") || !types.every((t) => isIntegerType(t) || t.t === "decimal" || t.t === "null" || t.unknown)) throw refuse("generate_series", range, "generate_series over " + types.map(typeText).join(", ") + " is not run");
  const numeric = types.some((t) => t.t === "decimal");
  const type = numeric ? T_NUMERIC : types.some((t) => t.t === "bigint") ? T_BIGINT : T_INT;
  return { type, fn: (...vals) => {
    /* the values as decimals at the largest scale among them */
    const parsed = vals.map((v, i) => {
      const text = types[i].unknown ? String(v).trim() : String(v);
      const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
      if (!m) throw err('invalid input syntax for type numeric: "' + text + '"', "cast", range);
      return { u: BigInt((m[1] === "-" ? "-" : "") + ((m[2] || "0") + (m[3] || ""))), s: (m[3] || "").length };
    });
    const scale = numeric ? Math.max(...parsed.map((p) => p.s)) : 0;
    const at = (p) => p.u * pow10(scale - p.s);
    const a = at(parsed[0]), b = at(parsed[1]), step = parsed[2] ? at(parsed[2]) : pow10(scale);
    if (step === 0n) throw err("step size cannot equal zero", "argument", range);
    const rows = [];
    for (let v = a; step > 0n ? v <= b : v >= b; v += step) {
      if (rows.length >= SERIES_MAX) throw past();
      rows.push(numeric ? decimalString(v, scale) : type.t === "bigint" && (v > 9007199254740991n || v < -9007199254740991n) ? v : Number(v));
    }
    return rows;
  } };
}

/**
 * The set-returning functions (`set: true`): a function's value is the list of its rows' values, of the type it names,
 * and a NULL argument makes no rows. A set runs where PostgreSQL reads one: a function in FROM, or a select-list item,
 * which the executor reads as a function in FROM (application/engine/executor/exec.js rxSetItems); anywhere else the binder
 * refuses it by name.
 */
const SET_FUNCS = {
  GENERATE_SERIES: { set: true, arity: [2, 3], build: generateSeriesBuild },
  /* regexp_split_to_table is regexp_split_to_array's elements, a row each */
  REGEXP_SPLIT_TO_TABLE: { set: true, arity: [2, 3], build: (types, profile, ctx) => ({ ...REGEXP_FUNCS.REGEXP_SPLIT_TO_ARRAY.build(types, profile, ctx), type: T_STRING }) },
  /* a row per match (every match with the g flag, else the first), each as regexp_match gives it */
  REGEXP_MATCHES: { set: true, arity: [2, 3], build: (types, _p, ctx) => {
    textArg(types, 0, ctx);
    textArg(types, 1, ctx);
    if (types[2]) textArg(types, 2, ctx);
    const read = regexpPattern(ctx, true, 1, types[2] ? 2 : undefined);
    return { type: T_TEXT_ARRAY, fn: (v, p, f) => {
      const { matcher: m, glob } = read(String(p), f === undefined ? undefined : String(f));
      const rows = [];
      for (const r of regexpEach(m, fxText(types, 0, v), 0, m.groups > 0)) {
        rows.push(m.groups ? r.caps.slice(1).map((c) => (c ? m.slice(c[0], c[1]) : null)) : [m.slice(r.start, r.end)]);
        if (!glob) break;
      }
      return rows;
    } };
  } },
  /* a one-dimensional array's elements, a row each */
  UNNEST: { set: true, arity: [1], build: (types, _p, ctx) => {
    if (types[0].t !== "array") throw types[0].unknown ? err("function unnest(unknown) is not unique", "arity", ctx.range) : noSuch(ctx, types);
    return { type: types[0].elem, fn: (a) => a.slice() };
  } },
};

/** The scalar functions, by PostgreSQL's names. */
export const EX_FUNCS = {
  ...REGEXP_FUNCS,
  ...SET_FUNCS,
  COALESCE: { arity: [-1], min: 1, nullIn: "custom", build: (types, profile, ctx) => {
    /* NULLs alone are text, as PostgreSQL resolves unknowns */
    const type0 = commonOf(types, profile, ctx, "COALESCE"), type = type0.t === "null" ? T_STRING : type0;
    const conv = ctx.args.map((a) => wrapCast(a, type, profile, ctx.range));
    return { type, row: () => (r) => { for (const f of conv) { const v = f(r); if (!isNull(v)) return v; } return null; } };
  } },
  /* NULLIF(a, b): a, or NULL where a = b; the type is a's as the = operator reads it */
  NULLIF: { arity: [2], nullIn: "custom", build: (types, profile, ctx) => {
    const both = isIntegerType(types[0]) && isIntegerType(types[1]);
    const c = comparator(types[0], types[1], profile, ctx.range);
    /* the first argument's type, unless the = operator reads it as a wider one (an integer beside a numeric) */
    const type = types[0].unknown && !types[1].unknown ? (types[1].t === "null" ? T_STRING : types[1]) : both ? types[0] : types[0].t === "null" ? types[1] : types[0].t === "decimal" ? types[0] : c.type.t === "decimal" || c.type.t === "double" ? c.type : types[0];
    const conv = wrapCast(ctx.args[0], type.unknown ? T_STRING : type, profile, ctx.range), g = ctx.args[1].fn;
    return { type: type.unknown ? T_STRING : type, row: () => (r) => { const a = conv(r); if (isNull(a)) return null; const b = g(r); return !isNull(b) && c.fn(ctx.args[0].fn(r), b) === 0 ? null : a; } };
  } },
  GREATEST: { arity: [-1], min: 1, nullIn: "custom", build: (types, profile, ctx) => extremeBuild(types, profile, ctx, 1) },
  LEAST: { arity: [-1], min: 1, nullIn: "custom", build: (types, profile, ctx) => extremeBuild(types, profile, ctx, -1) },

  ABS: { arity: [1], build: intKeeping((a) => absBig(a), (v) => v.replace(/^-/, ""), Math.abs) },
  /* mod and div with NaN or an infinity are the % and / operators' (numeric.c); gcd and lcm of one are NaN */
  MOD: { arity: [2], build: (types, profile, ctx) => intKeeping((a, b) => { if (b === 0n) throw err("division by zero", "divide-by-zero", ctx.range); return a % b; },
    (a, b) => {
      if (numericSpecialOf(a) || numericSpecialOf(b)) return numericSpecialArith("%", a, b, ctx.range);
      if (parseDecimal(b).unscaled === 0n) throw err("division by zero", "divide-by-zero", ctx.range);
      return numericOp((x, y) => x % y)(a, b);
    }, null)(types, profile, ctx) },
  GCD: { arity: [2], build: intKeeping(gcdBig, numericOrNaN(numericOp(gcdBig)), null) },
  LCM: { arity: [2], build: intKeeping((a, b) => (a === 0n || b === 0n ? 0n : absBig((a / gcdBig(a, b)) * b)), numericOrNaN(numericOp((a, b) => (a === 0n || b === 0n ? 0n : absBig((a / gcdBig(a, b)) * b)))), null) },
  /* div(a, b): the quotient of numerics, toward zero, as a numeric of scale 0 */
  DIV: { arity: [2], build: (types, profile, ctx) => {
    for (const t of types) if (!isNumericType(t) && !t.unknown && t.t !== "null") throw noSuch(ctx, types);
    const reads = types.map((t) => (t.unknown ? castFn(T_STRING, T_NUMERIC, profile, ctx.range) : decText));
    return { type: T_NUMERIC, fn: (a, b) => {
      const ta = reads[0](a), tb = reads[1](b);
      if (numericSpecialOf(ta) || numericSpecialOf(tb)) return numericSpecialArith("/", ta, tb, ctx.range);
      const x = parseDecimal(ta), y = parseDecimal(tb);
      if (y.unscaled === 0n) throw err("division by zero", "divide-by-zero", ctx.range);
      const s = Math.max(x.scale, y.scale);
      return String(rescale(x.unscaled, x.scale, s) / rescale(y.unscaled, y.scale, s));
    } };
  } },
  SIGN: { arity: [1], build: (types, _profile, ctx) => (mathVariant(types, 0, ctx) === "numeric"
    ? { type: T_NUMERIC, fn: (v) => { if (numericSpecialOf(v)) return v === "NaN" ? v : v === "Infinity" ? "1" : "-1"; const u = parseDecimal(v).unscaled; return u > 0n ? "1" : u < 0n ? "-1" : "0"; } }
    : { type: T_DOUBLE, fn: (v) => { const x = dbl(types[0], ctx)(v); return x > 0 ? 1 : x < 0 ? -1 : 0; } }) },
  FLOOR: math(Math.floor, (v) => floorNumeric(v, false)),
  CEIL: math(Math.ceil, (v) => floorNumeric(v, true)),
  CEILING: math(Math.ceil, (v) => floorNumeric(v, true)),
  ROUND: { arity: [1, 2], build: placesBuild(true) },
  TRUNC: { arity: [1, 2], build: placesBuild(false) },
  SQRT: math(domain((x) => !(x < 0), "cannot take square root of a negative number")(Math.sqrt), numericSqrt),
  CBRT: math(Math.cbrt),
  EXP: math((x, ctx) => { const r = Math.exp(x); if (r === 0 && isFinite(x)) throw err("value out of range: underflow", "overflow", ctx.range); return r; }, (v, ctx) => numericExp(v, ctx.range)),
  LN: math(logDomain(Math.log), (v, ctx) => numericLn(v, ctx.range)),
  /* log(x) is log(10, x); log(b, x) has only a numeric form, so a double precision argument has no function */
  LOG: { arity: [1, 2], build: (types, profile, ctx) => {
    if (types.length === 1) return EX_FUNCS.LOG10.build(types, profile, ctx);
    for (const t of types) if (!isIntegerType(t) && t.t !== "decimal" && t.t !== "null" && !t.unknown) throw noSuch(ctx, types);
    const reads = types.map((t) => numericText(t, ctx));
    return { type: T_NUMERIC, fn: (b, x) => numericLog(reads[0](b), reads[1](x), ctx.range) };
  } },
  LOG10: math(logDomain(Math.log10), (v, ctx) => numericLog("10", v, ctx.range)),
  /* power has a numeric form, taken when an argument is numeric and none is a float, and a double precision one */
  POWER: { arity: [2], build: (types, _profile, ctx) => {
    for (const t of types) if (!isNumericType(t) && !t.unknown && t.t !== "null") throw noSuch(ctx, types);
    if (types.some((t) => t.t === "decimal") && !types.some((t) => t.t === "double" || t.t === "float")) {
      const reads = types.map((t) => numericText(t, ctx));
      return { type: T_NUMERIC, fn: (x, y) => numericPower(reads[0](x), reads[1](y), ctx.range) };
    }
    const a = dbl(types[0], ctx), b = dbl(types[1], ctx);
    return { type: T_DOUBLE, fn: (x, y) => {
      const p = a(x), q = b(y);
      if (p === 0 && q < 0) throw err("zero raised to a negative power is undefined", "argument", ctx.range);
      if (p < 0 && !Number.isInteger(q)) throw err("a negative number raised to a non-integer power yields a complex result", "argument", ctx.range);
      return finite(p ** q, ctx, p, q);
    } };
  } },
  PI: { arity: [0], build: () => ({ type: T_DOUBLE, fn: () => Math.PI }) },
  SIN: math(Math.sin), COS: math(Math.cos), TAN: math(Math.tan), COT: math((x) => 1 / Math.tan(x)),
  ASIN: math(domain((x) => x >= -1 && x <= 1, "input is out of range")(Math.asin)), ACOS: math(domain((x) => x >= -1 && x <= 1, "input is out of range")(Math.acos)), ATAN: math(Math.atan),
  ATAN2: { arity: [2], build: (types, _profile, ctx) => { mathVariant(types, 0, ctx); mathVariant(types, 1, ctx); const a = dbl(types[0], ctx), b = dbl(types[1], ctx); return { type: T_DOUBLE, fn: (y, x) => Math.atan2(a(y), b(x)) }; } },
  SINH: math(Math.sinh), COSH: math(Math.cosh), TANH: math(Math.tanh), ASINH: math(Math.asinh),
  ACOSH: math(domain((x) => x >= 1, "input is out of range")(Math.acosh)), ATANH: { arity: [1], build: (types, _p, ctx) => { mathVariant(types, 0, ctx); const rd = dbl(types[0], ctx); return { type: T_DOUBLE, fn: (v) => { const x = rd(v); if (x < -1 || x > 1) throw err("input is out of range", "argument", ctx.range); return Math.atanh(x); } }; } },
  DEGREES: math((x) => (x * 180) / Math.PI), RADIANS: math((x) => (x * Math.PI) / 180),
  /* random(): a double in [0, 1), each call site its own sequence (two calls in one row differ, as in PostgreSQL), all
     from the run's seed, so a run and a part's click give the same values (P5, decision 9) */
  RANDOM: { arity: [0], volatile: true, build: (_types, _profile, ctx) => {
    const env = ctx.env || {}, site = env.salt ? env.salt.n++ : 0;
    let s = (Math.imul((Number(env.seed) || 1) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(site + 1, 0xc2b2ae35)) >>> 0 || 1;
    return { type: T_DOUBLE, fn: () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; } };
  } },
  /* NaN and the infinities have no scale (NULL), and trim_scale gives them back as they are */
  SCALE: { arity: [1], build: (types, _profile, ctx) => { numericArg(types, ctx); return { type: T_INT, fn: (v) => (numericSpecialOf(decText(v)) ? null : parseDecimal(decText(v)).scale) }; } },
  MIN_SCALE: { arity: [1], build: (types, _profile, ctx) => { numericArg(types, ctx); return { type: T_INT, fn: (v) => { if (numericSpecialOf(decText(v))) return null; const m = /\.(\d*?)0*$/.exec(decText(v)); return m ? m[1].length : 0; } }; } },
  TRIM_SCALE: { arity: [1], build: (types, _profile, ctx) => { numericArg(types, ctx); return { type: T_NUMERIC, fn: (v) => (numericSpecialOf(decText(v)) ? decText(v) : decText(v).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")) }; } },
  /* width_bucket(x, low, high, count): the bucket of x among count equal ones from low to high (0 below, count + 1
     above); exact over numerics, in double precision otherwise */
  WIDTH_BUCKET: { arity: [4], build: (types, profile, ctx) => {
    const count = intArg(types, 3, ctx), exact = types.slice(0, 3).some((t) => t.t === "decimal") && types.slice(0, 3).every((t) => t.t === "decimal" || isIntegerType(t) || t.unknown || t.t === "null");
    const nan = () => err("operand, lower bound, and upper bound cannot be NaN", "argument", ctx.range);
    const bucketOf = (k, below, above, inside) => {
      if (k <= 0) throw err("count must be greater than zero", "argument", ctx.range);
      if (below) return 0;
      if (above) { if (k >= 2147483647) throw err("integer out of range", "overflow", ctx.range); return k + 1; }
      return inside;
    };
    if (exact) {
      const r = types.slice(0, 3).map((t) => (t.unknown ? castFn(T_STRING, T_NUMERIC, profile, ctx.range) : decText));
      return { type: T_INT, fn: (x, lo, hi, n) => {
        const texts = [r[0](x), r[1](lo), r[2](hi)], k = count(n);
        /* width_bucket_numeric: NaN anywhere is an error, so is an infinite bound; an infinite operand is below or above */
        if (texts.some((t) => numericSpecialOf(t))) {
          if (k <= 0) throw err("count must be greater than zero", "argument", ctx.range);
          if (texts.includes("NaN")) throw nan();
          if (numericSpecialOf(texts[1]) || numericSpecialOf(texts[2])) throw err("lower and upper bounds must be finite", "argument", ctx.range);
          const [a, b] = [texts[1], texts[2]].map(parseDecimal), s = Math.max(a.scale, b.scale), A = rescale(a.unscaled, a.scale, s), B = rescale(b.unscaled, b.scale, s);
          if (A === B) throw err("lower bound cannot equal upper bound", "argument", ctx.range);
          const up = A < B, pos = texts[0] === "Infinity";
          return bucketOf(k, up !== pos, up === pos, 0);
        }
        const [v, a, b] = texts.map(parseDecimal);
        const s = Math.max(v.scale, a.scale, b.scale), V = rescale(v.unscaled, v.scale, s), A = rescale(a.unscaled, a.scale, s), B = rescale(b.unscaled, b.scale, s);
        if (A === B) throw err("lower bound cannot equal upper bound", "argument", ctx.range);
        const up = A < B, below = up ? V < A : V > A, above = up ? V >= B : V <= B;
        const num = (up ? V - A : A - V) * BigInt(k), den = up ? B - A : A - B;
        return bucketOf(k, below, above, below || above ? 0 : Number(num / den) + 1);
      } };
    }
    const r = types.slice(0, 3).map((t) => dbl(t, ctx));
    return { type: T_INT, fn: (x, lo, hi, n) => {
      const v = r[0](x), a = r[1](lo), b = r[2](hi), k = count(n);
      if (Number.isNaN(v) || Number.isNaN(a) || Number.isNaN(b)) throw nan();
      if (!isFinite(a) || !isFinite(b)) throw err("lower and upper bounds must be finite", "argument", ctx.range);
      if (a === b) throw err("lower bound cannot equal upper bound", "argument", ctx.range);
      const up = a < b, below = up ? v < a : v > a, above = up ? v >= b : v <= b;
      /* (x - low) / (high - low) * count, as width_bucket_float8 computes it, kept inside the buckets; when high - low
         overflows a double, every input is halved first (both bounds are finite, so the halves' difference is) */
      const half = !isFinite(b - a), [hv, ha, hb] = half ? [v / 2, a / 2, b / 2] : [v, a, b];
      const inside = below || above ? 0 : Math.min(k, Math.floor(up ? ((hv - ha) / (hb - ha)) * k : ((ha - hv) / (ha - hb)) * k) + 1);
      return bucketOf(k, below, above, inside);
    } };
  } },

  UPPER: { arity: [1], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx); return { type: T_STRING, fn: (v) => caseMap(s(v), true) }; } },
  LOWER: { arity: [1], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx); return { type: T_STRING, fn: (v) => caseMap(s(v), false) }; } },
  INITCAP: { arity: [1], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx); return { type: T_STRING, fn: (v) => initcap(s(v)) } ; } },
  /* LENGTH counts characters (`lengthUnit`); a char(n) is counted without its trailing blanks */
  LENGTH: { arity: [1], build: (types, profile, ctx) => { if (types[0].t === "binary") return { type: T_INT, fn: (v) => v.length }; const s = textArg(types, 0, ctx); if (profile.lengthUnit !== "chars") throw refuse("length", ctx.range, "LENGTH is run in characters only"); return { type: T_INT, fn: (v) => Array.from(s(v)).length }; } },
  CHAR_LENGTH: { arity: [1], build: (types, profile, ctx) => EX_FUNCS.LENGTH.build(types, profile, ctx) },
  CHARACTER_LENGTH: { arity: [1], build: (types, profile, ctx) => EX_FUNCS.LENGTH.build(types, profile, ctx) },
  /* bytes of the UTF-8 text; a char(n) keeps its blanks here */
  OCTET_LENGTH: { arity: [1], build: (types, _p, ctx) => { if (types[0].t === "binary") return { type: T_INT, fn: (v) => v.length }; if (!isText(types[0])) throw noSuch(ctx, types); return { type: T_INT, fn: (v) => UTF8.encode(v).length }; } },
  BIT_LENGTH: { arity: [1], build: (types, _p, ctx) => { if (types[0].t === "binary") return { type: T_INT, fn: (v) => v.length * 8 }; if (!isText(types[0])) throw noSuch(ctx, types); return { type: T_INT, fn: (v) => UTF8.encode(v).length * 8 }; } },
  BTRIM: { arity: [1, 2], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), c = types[1] ? textArg(types, 1, ctx) : null; return { type: T_STRING, fn: (v, chars) => trimChars(s(v), chars === undefined ? " " : c(chars), "both") }; } },
  TRIM: { arity: [1, 2], build: (types, p, ctx) => EX_FUNCS.BTRIM.build(types, p, ctx) },
  LTRIM: { arity: [1, 2], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), c = types[1] ? textArg(types, 1, ctx) : null; return { type: T_STRING, fn: (v, chars) => trimChars(s(v), chars === undefined ? " " : c(chars), "left") }; } },
  RTRIM: { arity: [1, 2], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), c = types[1] ? textArg(types, 1, ctx) : null; return { type: T_STRING, fn: (v, chars) => trimChars(s(v), chars === undefined ? " " : c(chars), "right") }; } },
  /* SUBSTR('abc', 0, 2) is 'a': positions before 1 count against the length (`substrBeforeOne`) */
  SUBSTR: { arity: [2, 3], build: (types, profile, ctx) => {
    /* substring(s FROM pattern [FOR escape]) is the regular expression and SIMILAR forms */
    if (types[1] && types[1].t === "string" && (types.length === 2 || isText(types[2]) || !types[1].unknown)) return substringPattern(types, ctx);
    if (profile.substrBeforeOne !== "count-against-length") throw refuse("substr", ctx.range, "SUBSTR is run as PostgreSQL's only");
    const s = textArg(types, 0, ctx), a = intArg(types, 1, ctx), n = types[2] ? intArg(types, 2, ctx) : null;
    return { type: T_STRING, fn: (v, start, count) => substrChars(s(v), a(start), count === undefined ? undefined : n(count), ctx) };
  } },
  SUBSTRING: { arity: [2, 3], build: (types, profile, ctx) => EX_FUNCS.SUBSTR.build(types, profile, ctx) },
  LEFT: { arity: [2], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), k = intArg(types, 1, ctx); return { type: T_STRING, fn: (v, n) => { const c = Array.from(s(v)), m = k(n); return (m >= 0 ? c.slice(0, m) : c.slice(0, Math.max(0, c.length + m))).join(""); } }; } },
  RIGHT: { arity: [2], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), k = intArg(types, 1, ctx); return { type: T_STRING, fn: (v, n) => { const c = Array.from(s(v)), m = k(n); return (m >= 0 ? c.slice(Math.max(0, c.length - m)) : c.slice(Math.min(c.length, -m))).join(""); } }; } },
  REPLACE: { arity: [3], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), f = textArg(types, 1, ctx), t = textArg(types, 2, ctx); return { type: T_STRING, fn: (v, from, to) => { const x = f(from); return x === "" ? s(v) : s(v).split(x).join(t(to)); } }; } },
  /* concat and concat_ws skip NULLs, and write each value as its output function does */
  CONCAT: { arity: [-1], min: 1, nullIn: "custom", build: (types) => { const outs = types.map(outputText); return { type: T_STRING, row: (fns) => (r) => { let s = ""; for (let i = 0; i < fns.length; i++) { const v = fns[i](r); if (!isNull(v)) s += outs[i](v); } return s; } }; } },
  CONCAT_WS: { arity: [-1], min: 2, nullIn: "custom", build: (types, _p, ctx) => { const sep = textArg(types, 0, ctx); const outs = types.map(outputText); return { type: T_STRING, row: (fns) => (r) => { const d = fns[0](r); if (isNull(d)) return null; const parts = []; for (let i = 1; i < fns.length; i++) { const v = fns[i](r); if (!isNull(v)) parts.push(outs[i](v)); } return parts.join(sep(d)); } }; } },
  REPEAT: { arity: [2], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), k = intArg(types, 1, ctx); return { type: T_STRING, fn: (v, n) => { const m = k(n); if (m * s(v).length > 1073741823) throw err("requested length too large", "argument", ctx.range); return m > 0 ? s(v).repeat(m) : ""; } }; } },
  LPAD: { arity: [2, 3], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), k = intArg(types, 1, ctx), f = types[2] ? textArg(types, 2, ctx) : null; return { type: T_STRING, fn: (v, n, fill) => pad(s(v), k(n), fill === undefined ? " " : f(fill), true) }; } },
  RPAD: { arity: [2, 3], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), k = intArg(types, 1, ctx), f = types[2] ? textArg(types, 2, ctx) : null; return { type: T_STRING, fn: (v, n, fill) => pad(s(v), k(n), fill === undefined ? " " : f(fill), false) }; } },
  /* strpos(s, sub) and POSITION(sub IN s): the character position of the first occurrence, 0 when absent */
  STRPOS: { arity: [2], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), t = textArg(types, 1, ctx); return { type: T_INT, fn: (v, sub) => { const h = s(v), i = h.indexOf(t(sub)); return i < 0 ? 0 : Array.from(h.slice(0, i)).length + 1; } }; } },
  POSITION: { arity: [2], build: (types, p, ctx) => { const b = EX_FUNCS.STRPOS.build([types[1], types[0]], p, ctx); return { type: T_INT, fn: (sub, v) => b.fn(v, sub) }; } },
  /* TRANSLATE(s, from, to) (`translateOrder`): each character of `from` becomes the one at its place in `to`, or goes */
  TRANSLATE: { arity: [3], build: (types, profile, ctx) => {
    if (profile.translateOrder !== "from-to") throw refuse("translate", ctx.range, "TRANSLATE is run as PostgreSQL's only");
    const s = textArg(types, 0, ctx), f = textArg(types, 1, ctx), t = textArg(types, 2, ctx);
    return { type: T_STRING, fn: (v, from, to) => {
      const fs = Array.from(f(from)), ts = Array.from(t(to)), map = new Map();
      fs.forEach((c, i) => { if (!map.has(c)) map.set(c, i < ts.length ? ts[i] : ""); });
      let out = "";
      for (const c of s(v)) out += map.has(c) ? map.get(c) : c;
      return out;
    } };
  } },
  ASCII: { arity: [1], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx); return { type: T_INT, fn: (v) => { const t = s(v); return t.length ? t.codePointAt(0) : 0; } }; } },
  CHR: { arity: [1], build: (types, _p, ctx) => { const k = intArg(types, 0, ctx); return { type: T_STRING, fn: (n) => { const c = k(n); if (c === 0) throw err("null character not permitted", "argument", ctx.range); if (c < 0) throw err("character number must be positive", "argument", ctx.range); if (c > 0x10ffff) throw err("requested character too large for encoding: " + c, "argument", ctx.range); if (c >= 0xd800 && c <= 0xdfff) throw err("requested character not valid for encoding: " + c, "argument", ctx.range); return String.fromCodePoint(c); } }; } },
  REVERSE: { arity: [1], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx); return { type: T_STRING, fn: (v) => Array.from(s(v)).reverse().join("") }; } },
  SPLIT_PART: { arity: [3], build: (types, _p, ctx) => {
    const s = textArg(types, 0, ctx), d = textArg(types, 1, ctx), k = intArg(types, 2, ctx);
    return { type: T_STRING, fn: (v, delim, n) => {
      const i = k(n);
      if (i === 0) throw err("field position must not be zero", "argument", ctx.range);
      const text = s(v), sep = d(delim);
      const parts = sep === "" ? (text === "" ? [] : [text]) : text.split(sep);
      const at = i > 0 ? i - 1 : parts.length + i;
      return at >= 0 && at < parts.length ? parts[at] : "";
    } };
  } },
  STARTS_WITH: { arity: [2], build: (types, _p, ctx) => { const s = textArg(types, 0, ctx), t = textArg(types, 1, ctx); return { type: T_BOOL, fn: (v, p) => s(v).startsWith(t(p)) }; } },
  MD5: { arity: [1], build: (types, _p, ctx) => { if (types[0].t === "binary") return { type: T_STRING, fn: (v) => hexOf(fxMd5(v)) }; const s = textArg(types, 0, ctx); return { type: T_STRING, fn: (v) => hexOf(fxMd5(UTF8.encode(s(v)))) }; } },
  /* to_hex(integer | bigint): two's complement hex of the type's width */
  TO_HEX: { arity: [1], build: (types, _p, ctx) => {
    const t = types[0];
    if (!isIntegerType(t) && t.t !== "null") throw noSuch(ctx, types);
    const bits = t.t === "bigint" ? 64n : 32n;
    return { type: T_STRING, fn: (v) => { let b = asBig(v); if (b < 0n) b += 1n << bits; return b.toString(16); } };
  } },

  NOW: { arity: [0], build: (_types, _p, ctx) => { const now = (ctx.env && ctx.env.now) || {}; const ts = now.timestamp ?? Date.now(); return { type: FX_TIMESTAMPTZ, fn: () => ts }; } },
  EXTRACT: { arity: [2], build: (types, _p, ctx) => {
    if (!ctx.args[0].isConst) throw refuse("extract", ctx.range, "EXTRACT's field must be written in the query");
    /* EXTRACT of a string literal: PostgreSQL cannot tell which type it is */
    if (types[1].unknown) throw err("function pg_catalog.extract(unknown, unknown) is not unique", "type", ctx.range);
    const ty = types[1].t === "null" ? T_TIMESTAMP : types[1];
    if (!["date", "time", "timestamp", "interval"].includes(ty.t)) throw noSuch({ ...ctx, name: "extract" }, [T_STRING, types[1]]);
    const b = deferred(() => extractBuild(ctx.args[0].fn(0), ty, ctx, true), T_NUMERIC);
    return { type: b.type, fn: (_f, v) => b.fn(v) };
  } },
  /* date_part(text, x): EXTRACT's value as a double precision; a date is read as a timestamp */
  DATE_PART: { arity: [2], build: (types, _profile, ctx) => {
    textArg(types, 0, ctx);
    if (!ctx.args[0].isConst) throw refuse("date_part", ctx.range, "date_part's field must be written in the query");
    if (types[1].unknown) throw err("function date_part(unknown, unknown) is not unique", "type", ctx.range);
    const t1 = types[1].t === "date" ? T_TIMESTAMP : types[1];
    if (!["time", "timestamp", "interval", "null"].includes(t1.t)) throw noSuch(ctx, types);
    const b = deferred(() => extractBuild(ctx.args[0].fn(0), t1.t === "null" ? T_TIMESTAMP : t1, ctx, false), T_DOUBLE);
    return { type: T_DOUBLE, fn: (_f, v) => b.fn(v) };
  } },
  /* date_trunc(unit, x): a date is read as a timestamp with time zone (PostgreSQL's preferred), an interval stays one */
  DATE_TRUNC: { arity: [2], build: (types, _profile, ctx) => {
    textArg(types, 0, ctx);
    if (!ctx.args[0].isConst) throw refuse("date_trunc", ctx.range, "date_trunc's unit must be written in the query");
    const word = String(ctx.args[0].fn(0) ?? "").toLowerCase(), unit = TRUNC_UNITS[EXTRACT_ALIASES[word] || word];
    if (types[1].t === "interval") { if (!unit) throw err("unit \"" + word + "\" not recognized for type interval", "field", ctx.range); return { type: T_INTERVAL, fn: (_u, v) => truncInterval(v, unit, ctx) }; }
    if (types[1].unknown) throw err("function date_trunc(unknown, unknown) is not unique", "type", ctx.range);
    const ty = types[1].t === "date" ? FX_TIMESTAMPTZ : types[1];
    if (ty.t !== "timestamp" && ty.t !== "null") throw noSuch(ctx, types);
    /* a unit it does not know is PostgreSQL's error when a row reaches it */
    if (!unit) return { type: ty.t === "null" ? FX_TIMESTAMPTZ : ty, fn: () => { throw err("unit \"" + word + "\" not recognized for type timestamp " + (ty.utc ? "with" : "without") + " time zone", "field", ctx.range); } };
    return { type: ty.t === "null" ? FX_TIMESTAMPTZ : ty, fn: (_u, v) => truncTo(v, unit) };
  } },
  MAKE_DATE: { arity: [3], build: (types, _p, ctx) => {
    const r = [0, 1, 2].map((i) => intArg(types, i, ctx));
    return { type: T_DATE, fn: (y, m, d) => { const Y = r[0](y), M = r[1](m), D = r[2](d); if (Y === 0 || M < 1 || M > 12 || D < 1 || D > daysInMonth(Y < 0 ? Y + 1 : Y, M)) throw err("date field value out of range: " + Y + "-" + String(M).padStart(2, "0") + "-" + String(D).padStart(2, "0"), "argument", ctx.range); return utcDate(Y < 0 ? Y + 1 : Y, M, D); } };
  } },
  MAKE_TIMESTAMP: { arity: [6], build: (types, profile, ctx) => {
    const r = [0, 1, 2, 3, 4].map((i) => intArg(types, i, ctx)), sec = dbl(types[5], ctx);
    return { type: T_TIMESTAMP, fn: (y, mo, d, h, mi, s) => {
      const date = EX_FUNCS.MAKE_DATE.build([T_INT, T_INT, T_INT], profile, ctx).fn(r[0](y), r[1](mo), r[2](d));
      const H = r[3](h), MI = r[4](mi), S = sec(s);
      if (H < 0 || H > 24 || MI < 0 || MI > 59 || S < 0 || S > 60) throw err("time field value out of range: " + String(H).padStart(2, "0") + ":" + String(MI).padStart(2, "0") + ":" + (S < 10 && S >= 0 ? "0" : "") + S, "argument", ctx.range);
      return date + (H * 3600 + MI * 60) * 1000 + Math.round(S * 1e6) / 1000;
    } };
  } },
  /* justify_days moves 30-day runs to months, justify_hours 24-hour runs to days, justify_interval both */
  JUSTIFY_DAYS: { arity: [1], build: (types, _p, ctx) => { if (types[0].t !== "interval" && types[0].t !== "null") throw noSuch(ctx, types); return { type: T_INTERVAL, fn: (iv) => { const m = Math.trunc(iv.days / 30); return interval(iv.months + m, iv.days - m * 30, iv.ms); } }; } },
  JUSTIFY_HOURS: { arity: [1], build: (types, _p, ctx) => { if (types[0].t !== "interval" && types[0].t !== "null") throw noSuch(ctx, types); return { type: T_INTERVAL, fn: (iv) => { let d = iv.days + Math.trunc(iv.ms / DAY_MS), ms = iv.ms % DAY_MS; if (d > 0 && ms < 0) { ms += DAY_MS; d--; } else if (d < 0 && ms > 0) { ms -= DAY_MS; d++; } return interval(iv.months, d, ms); } }; } },
  /* to_char(timestamp | date | interval-less, template): PostgreSQL's datetime template patterns */
  TO_CHAR: { arity: [2], build: (types, _profile, ctx) => {
    const t = types[0];
    if (isNumericType(t)) return numberToCharBuild(t, types, ctx);
    if (t.t === "interval") throw refuse("to_char", ctx.range, "to_char of an interval is not run yet");
    if (t.t !== "timestamp" && t.t !== "date" && t.t !== "null") throw noSuch(ctx, types);
    const fmt = textArg(types, 1, ctx);
    let cachedFmt = null, nodes = null;
    const tz = t.t === "timestamp" && !!t.utc;
    /* a written template is read once, so a pattern this page does not write is refused before any row */
    if (ctx.args[1].isConst && !isNull(ctx.args[1].fn(0))) { cachedFmt = fmt(ctx.args[1].fn(0)); nodes = dchParse(cachedFmt, ctx); }
    return { type: T_STRING, fn: (v, f) => {
      const ft = fmt(f);
      if (ft === "") return null;
      if (ft !== cachedFmt) { const n = dchParse(ft, ctx); nodes = n; cachedFmt = ft; }
      return dchFormat(v, nodes, tz, ctx);
    } };
  } },
  /* to_date(text, template) returns a date (`toDateReturns`) */
  TO_DATE: { arity: [2], build: (types, profile, ctx) => {
    if (profile.toDateReturns !== "date") throw refuse("to_date", ctx.range, "TO_DATE is run as PostgreSQL's only");
    const s = textArg(types, 0, ctx), fmt = textArg(types, 1, ctx);
    return { type: T_DATE, fn: (v, f) => dateOf(dchParseText(s(v), dchParse(fmt(f), ctx), ctx)) };
  } },
  /* to_timestamp(text, template) and to_timestamp(seconds since the epoch): a timestamp with time zone */
  TO_TIMESTAMP: { arity: [1, 2], build: (types, _p, ctx) => {
    if (types.length === 1) {
      const rd = dbl(types[0], ctx);
      if (!isNumericType(types[0]) && !types[0].unknown && types[0].t !== "null") throw noSuch(ctx, types);
      return { type: FX_TIMESTAMPTZ, fn: (v) => { const x = rd(v); if (!isFinite(x)) throw refuse("to_timestamp", ctx.range, "an infinite timestamp is not run"); return Math.round(x * 1e6) / 1000; } };
    }
    const s = textArg(types, 0, ctx), fmt = textArg(types, 1, ctx);
    return { type: FX_TIMESTAMPTZ, fn: (v, f) => dchParseText(s(v), dchParse(fmt(f), ctx), ctx) };
  } },
  /* an array's length along a dimension, and its lower and upper bound there (NULL for a dimension it does not have, and
     for an empty array), its number of dimensions, its bounds as text ([1:2][0:3]), and its number of elements */
  ARRAY_LENGTH: arrayDimFn((dims, _lbs, k) => dims[k]),
  ARRAY_LOWER: arrayDimFn((_dims, lbs, k) => lbs[k]),
  ARRAY_UPPER: arrayDimFn((dims, lbs, k) => lbs[k] + dims[k] - 1),
  ARRAY_NDIMS: { arity: [1], build: (types, _p, ctx) => {
    if (types[0].t !== "array" && types[0].t !== "null") throw noSuch(ctx, types);
    return { type: T_INT, fn: (a) => { const n = arrayShape(a).dims.length; return n || null; } };
  } },
  ARRAY_DIMS: { arity: [1], build: (types, _p, ctx) => {
    if (types[0].t !== "array" && types[0].t !== "null") throw noSuch(ctx, types);
    return { type: T_STRING, fn: (a) => { const { dims, lbs } = arrayShape(a); return dims.length ? dims.map((n, k) => "[" + lbs[k] + ":" + (lbs[k] + n - 1) + "]").join("") : null; } };
  } },
  CARDINALITY: { arity: [1], build: (types, _p, ctx) => {
    if (types[0].t !== "array" && types[0].t !== "null") throw noSuch(ctx, types);
    return { type: T_INT, fn: (a) => a.length };
  } },
};

/* array_length, array_lower, array_upper: `at(dims, lbs, k)` for dimension k + 1 of the array, NULL outside its dimensions */
function arrayDimFn(at) {
  return { arity: [2], build: (types, _p, ctx) => {
    if (types[0].t !== "array" && types[0].t !== "null") throw noSuch(ctx, types);
    const dim = intArg(types, 1, ctx);
    return { type: T_INT, fn: (a, d) => { const { dims, lbs } = arrayShape(a), k = dim(d) - 1; return k >= 0 && k < dims.length ? at(dims, lbs, k) : null; } };
  } };
}

/**
 * SUM's type (PostgreSQL): smallint and integer sum into a bigint, a bigint into a numeric, a numeric into a numeric
 * (exact, at the largest scale of its values), real and double precision into themselves, an interval into an interval.
 */
export function sumType(ty, profile) {
  if (ty.t === "decimal") return T_NUMERIC;
  if (ty.t === "smallint" || ty.t === "int") return profile.sumIntType === "bigint" ? T_BIGINT : T_NUMERIC;
  if (ty.t === "bigint") return profile.sumBigintType === "numeric" ? T_NUMERIC : T_BIGINT;
  if (ty.t === "float") return T_FLOAT4;
  if (ty.t === "interval") return T_INTERVAL;
  return T_DOUBLE;
}
/** AVG's type: a numeric for every integer and numeric (`avgIntType`), double precision for floats, an interval for intervals. */
export function avgType(ty, profile) {
  if (ty.t === "decimal" || isIntegerType(ty)) return profile.avgIntType === "numeric" ? T_NUMERIC : T_DOUBLE;
  if (ty.t === "interval") return T_INTERVAL;
  return T_DOUBLE;
}
/** The argument of SUM, AVG and the statistics: a number (or an interval for SUM and AVG); anything else does not exist. */
function aggArg(name, intervals) {
  return (types, _profile, o) => {
    const t = types[0];
    if (!t) throw err(name.toLowerCase() + "(*) does not exist", "arity", o.range);
    if (t.unknown || (t.t === "string")) throw err("function " + name.toLowerCase() + "(" + (t.unknown ? "unknown" : "text") + ") does not exist", "type", o.range);
    if (!isNumericType(t) && t.t !== "null" && !(intervals && t.t === "interval")) throw err("function " + name.toLowerCase() + "(" + typeText(t) + ") does not exist", "type", o.range);
    return t.t === "null" ? T_INT : t;
  };
}
function sumInit(profile, types) {
  const ty = types[0].t === "null" ? T_INT : types[0];
  const kind = ty.t === "decimal" || isIntegerType(ty) ? "exact" : ty.t === "interval" ? "interval" : "float";
  return { kind, big: 0n, scale: 0, num: 0, iv: interval(0, 0, 0), n: 0, single: ty.t === "float", out: sumType(ty, profile), profile, special: null };
}
/* a numeric NaN or infinity in a sum: NaN stays NaN, and the two infinities together are NaN (numeric_avg_accum) */
const sumSpecial = (was, x) => (was === "NaN" || x === "NaN" || (was && was !== x) ? "NaN" : x);
function sumStep(acc, v) {
  const x = v[0];
  if (isNull(x)) return;
  acc.n++;
  if (acc.kind === "exact" && numericSpecialOf(x)) acc.special = sumSpecial(acc.special, x);
  else if (acc.kind === "exact") {
    const d = typeof x === "string" ? parseDecimal(x) : { unscaled: asBig(x), scale: 0 };
    if (d.scale > acc.scale) { acc.big = rescale(acc.big, acc.scale, d.scale); acc.scale = d.scale; }
    acc.big += rescale(d.unscaled, d.scale, acc.scale);
  } else if (acc.kind === "interval") acc.iv = interval(acc.iv.months + x.months, acc.iv.days + x.days, acc.iv.ms + x.ms);
  /* floats add in row order, as PostgreSQL's float8pl does: finite values that overflow are an error */
  else {
    const a = acc.num, b = Number(x), r = acc.single ? Math.fround(a + b) : a + b;
    if (!isFinite(r) && !Number.isNaN(r) && isFinite(a) && isFinite(b)) throw err("value out of range: overflow", "overflow");
    acc.num = r;
  }
}
function sumResult(acc) {
  if (!acc.n) return null;
  if (acc.special) return acc.special;
  if (acc.kind === "exact") {
    if (acc.out.t === "bigint") { if (acc.big > 9223372036854775807n || acc.big < -9223372036854775808n) throw err("bigint out of range", "overflow"); return intResult(acc.big); }
    return decimalString(acc.big, acc.scale);
  }
  if (acc.kind === "interval") return acc.iv;
  return acc.num;
}
/** AVG: the exact sum over the count by numeric division (at least 16 significant digits), or a float's mean. */
function avgResult(acc) {
  if (!acc.n) return null;
  if (acc.special) return acc.special;
  if (acc.kind === "exact") return numericDivide(decimalString(acc.big, acc.scale), String(acc.n), acc.profile.numericMinSignificant);
  if (acc.kind === "interval") return scaleIntervalAvg(acc.iv, acc.n);
  return acc.num / acc.n;
}
function scaleIntervalAvg(iv, n) {
  const months = Math.trunc(iv.months / n), monthDays = (iv.months / n - months) * 30;
  const days = Math.trunc(iv.days / n + monthDays);
  const rest = (iv.days / n + monthDays - days) * DAY_MS;
  return interval(months, days, Math.round((iv.ms / n + rest) * 1000) / 1000);
}
/**
 * The variance and standard deviation of exact numbers as PostgreSQL's numeric_stddev_internal computes them: from the
 * exact sums of x and x², (N·Σx² − (Σx)²) / (N·(N−1)) (or N·N) at select_div_scale's scale, and its square root at that
 * scale. A float column uses double precision (Youngs-Cramer, as float8_accum).
 */
function statInit(sample, root) {
  return (profile, types) => ({ exact: types[0].t === "decimal" || isIntegerType(types[0]), sample, root, n: 0, sx: 0n, sx2: 0n, scale: 0, fx: 0, fxx: 0, profile });
}
function statStep(acc, v) {
  const x = v[0];
  if (isNull(x)) return;
  acc.n++;
  if (acc.exact && numericSpecialOf(x)) { acc.special = true; return; }
  if (acc.exact) {
    const d = typeof x === "string" ? parseDecimal(x) : { unscaled: asBig(x), scale: 0 };
    if (d.scale > acc.scale) { acc.sx = rescale(acc.sx, acc.scale, d.scale); acc.sx2 = rescale(acc.sx2, 2 * acc.scale, 2 * d.scale); acc.scale = d.scale; }
    const u = rescale(d.unscaled, d.scale, acc.scale);
    acc.sx += u; acc.sx2 += u * u;
    return;
  }
  /* Youngs-Cramer, as float8_accum: the running sum and the sum of squared deviations; an infinite or NaN input makes the
     deviations NaN, and finite inputs that overflow are an error */
  const f = Number(x), oldSx = acc.fx;
  acc.fx += f;
  if (acc.n > 1) {
    const tmp = f * acc.n - acc.fx;
    acc.fxx += (tmp * tmp) / (acc.n * (acc.n - 1));
    if (!isFinite(acc.fx) && !Number.isNaN(acc.fx) || !isFinite(acc.fxx) && !Number.isNaN(acc.fxx)) {
      if (isFinite(oldSx) && isFinite(f)) throw err("value out of range: overflow", "overflow");
      acc.fxx = NaN;
    }
  } else if (!isFinite(f)) acc.fxx = NaN;
}
function statResult(acc) {
  const n = acc.n;
  if (n === 0 || (acc.sample && n <= 1)) return null;
  if (!acc.exact) {
    const v = acc.fxx / (acc.sample ? n - 1 : n);
    return acc.root ? Math.sqrt(v) : v;
  }
  /* a NaN or an infinity among the values makes the answer NaN (once there are enough values for one) */
  if (acc.special) return "NaN";
  const s = acc.scale, N = BigInt(n);
  /* N·Σx² − (Σx)², at scale 2s */
  const num = N * acc.sx2 - acc.sx * acc.sx;
  if (num <= 0n) return "0";
  const den = acc.sample ? N * (N - 1n) : N * N;
  const numText = decimalString(num, 2 * s), denText = den.toString();
  const scale = divScale(parseDecimal(numText), { unscaled: den, scale: 0 }, acc.profile.numericMinSignificant);
  const variance = numericDivideAt(numText, denText, scale);
  /* only the result is held to numeric's range, as make_result does: a variance past it overflows, its root may not */
  const out = parseDecimal(acc.root ? sqrtAt(parseDecimal(variance), scale) : variance);
  return numericChecked(out.unscaled, out.scale);
}
/** a / b at `scale` decimals, rounded half away from zero. */
function numericDivideAt(a, b, scale) {
  const x = parseDecimal(a), y = parseDecimal(b);
  const shift = scale - x.scale + y.scale;
  const num = shift >= 0 ? x.unscaled * pow10(shift) : x.unscaled / pow10(-shift);
  let q = num / y.unscaled;
  const r = num % y.unscaled;
  if ((r < 0n ? -r : r) * 2n >= (y.unscaled < 0n ? -y.unscaled : y.unscaled)) q += (num < 0n) !== (y.unscaled < 0n) ? -1n : 1n;
  return decimalString(q, scale);
}
/* two-argument statistics (corr, covar, regr_*) in double precision, from the Youngs-Cramer sums PostgreSQL keeps */
const covarInit = () => ({ n: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0 });
const isInf = (x) => x === Infinity || x === -Infinity;
/* float8_regr_accum: the sums of a pair (y, x), with its rules for infinities and NaN */
function covarStep(acc, v) {
  if (isNull(v[0]) || isNull(v[1])) return;
  const y = toDouble(v[0]), x = toDouble(v[1]), oldSx = acc.sx, oldSy = acc.sy;
  acc.n++; acc.sx += x; acc.sy += y;
  if (acc.n > 1) {
    const tx = x * acc.n - acc.sx, ty = y * acc.n - acc.sy, scale = 1 / (acc.n * (acc.n - 1));
    acc.sxx += tx * tx * scale; acc.syy += ty * ty * scale; acc.sxy += tx * ty * scale;
    const over = () => err("value out of range: overflow", "overflow");
    if (isInf(acc.sx) || isInf(acc.sxx)) { if (!isInf(oldSx) && !isInf(x)) throw over(); acc.sxx = NaN; }
    if (isInf(acc.sy) || isInf(acc.syy)) { if (!isInf(oldSy) && !isInf(y)) throw over(); acc.syy = NaN; }
    if (isInf(acc.sxy)) { if (!isInf(oldSx) && !isInf(x) && !isInf(oldSy) && !isInf(y)) throw over(); acc.sxy = NaN; }
  } else {
    if (!isFinite(x)) { acc.sxx = NaN; acc.sxy = NaN; }
    if (!isFinite(y)) { acc.syy = NaN; acc.sxy = NaN; }
  }
}
const statType = (name) => (types, profile, o) => { const t = aggArg(name, false)(types, profile, o); return t.t === "decimal" || isIntegerType(t) ? T_NUMERIC : T_DOUBLE; };
const covarType = (name) => (types, _profile, o) => { for (const t of types.slice(0, 2)) if (!isNumericType(t) && t.t !== "null") throw err("function " + name.toLowerCase() + "(" + types.map(typeText).join(", ") + ") does not exist", "type", o.range); return T_DOUBLE; };
const boolAggType = (types, _profile, o) => { if (types[0] && types[0].t !== "boolean" && types[0].t !== "null" && !types[0].unknown) throw err("function " + o.name.toLowerCase() + "(" + typeText(types[0]) + ") does not exist", "type", o.range); return T_BOOL; };
const asBool = (v) => (typeof v === "boolean" ? v : String(v).trim().toLowerCase().startsWith("t"));
const bitAgg = (op) => ({ type: (types, _p, o) => { if (!isIntegerType(types[0]) && types[0].t !== "null") throw err("function " + o.name.toLowerCase() + "(" + typeText(types[0]) + ") does not exist", "type", o.range); return types[0].t === "null" ? T_INT : types[0]; },
  init: () => ({ v: null }), step: (acc, v) => { if (isNull(v[0])) return; const x = asBig(v[0]); acc.v = acc.v === null ? x : op === "and" ? acc.v & x : op === "or" ? acc.v | x : acc.v ^ x; }, result: (acc) => (acc.v === null ? null : intResult(acc.v)) });
const extremeAgg = (sign) => ({
  type: (types, _p, o) => { const t = types[0]; if (t.t === "boolean") throw err("function " + o.name.toLowerCase() + "(boolean) does not exist", "type", o.range); return t.unknown ? T_STRING : t; },
  init: (profile, types) => ({ best: null, cmp: comparator(types[0].unknown ? T_STRING : types[0], types[0].unknown ? T_STRING : types[0], profile).fn }),
  step: (acc, v) => { const x = v[0]; if (isNull(x)) return; if (acc.best === null || acc.cmp(x, acc.best) * sign > 0) acc.best = x; },
  result: (acc) => acc.best,
});
/* percentile_cont: linear between the values at the two nearest places of the ascending order (`at`: place -> value) */
const contPlaces = (n, p) => { const pos = p * (n - 1); return [Math.floor(pos), Math.ceil(pos)]; };
function contAt(at, n, p) {
  const pos = p * (n - 1), lo = Math.floor(pos), hi = Math.ceil(pos);
  return at.get(lo) + (at.get(hi) - at.get(lo)) * (pos - lo);
}
/* percentile_disc: the first value whose cumulative place reaches the fraction; descending, that place counted from the end */
const discPlace = (n, p, desc) => { const i = Math.max(0, Math.ceil(p * n) - 1); return desc ? n - 1 - i : i; };
/* the places every fraction of `fractions` needs (a NULL fraction needs none), checked as atFractions checks them */
function placesOf(fractions, placesAt) {
  const out = [];
  for (const f of Array.isArray(fractions) ? fractions : [fractions]) if (!isNull(f)) out.push(...placesAt(fractionOf(f)));
  return out;
}
const fractionOf = (v, o) => { const p = toDouble(v); if (!(p >= 0 && p <= 1)) throw err("percentile value " + p + " is not between 0 and 1", "argument", o && o.range); return p; };
/* a percentile at one fraction, or at each of an array of them (a NULL fraction gives a NULL) */
const atFractions = (fractions, at) => (Array.isArray(fractions) ? withShape(fractions, fractions.map((f) => (isNull(f) ? null : at(fractionOf(f))))) : at(fractionOf(fractions)));

/** Aggregate functions: name -> { type(argTypes, profile, o) -> resultType, init(profile, types) -> acc, step(acc, values), result(acc) }. */
export const EX_AGGS = {
  COUNT: { type: (_types, profile) => (profile.countType === "bigint" ? T_BIGINT : T_INT), init: () => ({ n: 0 }), step: (acc, v) => { if (v.length === 0 || !isNull(v[0])) acc.n++; }, result: (acc) => acc.n },
  SUM: { type: (types, profile, o) => sumType(aggArg("SUM", true)(types, profile, o), profile), init: sumInit, step: sumStep, result: sumResult },
  /* a real's mean is taken in double precision, as float4_accum does */
  AVG: { type: (types, profile, o) => avgType(aggArg("AVG", true)(types, profile, o), profile), init: (profile, types) => ({ ...sumInit(profile, types), single: false }), step: sumStep, result: avgResult },
  MIN: extremeAgg(-1),
  MAX: extremeAgg(1),
  /* STDDEV and VARIANCE are the sample ones (`stddevDefault`) */
  STDDEV: { type: statType("STDDEV"), init: (profile, types) => statInit(profile.stddevDefault === "sample", true)(profile, types), step: statStep, result: statResult },
  STDDEV_SAMP: { type: statType("STDDEV_SAMP"), init: statInit(true, true), step: statStep, result: statResult },
  STDDEV_POP: { type: statType("STDDEV_POP"), init: statInit(false, true), step: statStep, result: statResult },
  VARIANCE: { type: statType("VARIANCE"), init: (profile, types) => statInit(profile.stddevDefault === "sample", false)(profile, types), step: statStep, result: statResult },
  VAR_SAMP: { type: statType("VAR_SAMP"), init: statInit(true, false), step: statStep, result: statResult },
  VAR_POP: { type: statType("VAR_POP"), init: statInit(false, false), step: statStep, result: statResult },
  CORR: { type: covarType("CORR"), init: covarInit, step: covarStep, result: (acc) => (acc.n < 1 || acc.sxx === 0 || acc.syy === 0 ? null : acc.sxy / Math.sqrt(acc.sxx * acc.syy)) },
  COVAR_SAMP: { type: covarType("COVAR_SAMP"), init: covarInit, step: covarStep, result: (acc) => (acc.n < 2 ? null : acc.sxy / (acc.n - 1)) },
  COVAR_POP: { type: covarType("COVAR_POP"), init: covarInit, step: covarStep, result: (acc) => (acc.n < 1 ? null : acc.sxy / acc.n) },
  REGR_SLOPE: { type: covarType("REGR_SLOPE"), init: covarInit, step: covarStep, result: (acc) => (acc.n < 1 || acc.sxx === 0 ? null : acc.sxy / acc.sxx) },
  REGR_INTERCEPT: { type: covarType("REGR_INTERCEPT"), init: covarInit, step: covarStep, result: (acc) => (acc.n < 1 || acc.sxx === 0 ? null : (acc.sy - (acc.sx * acc.sxy) / acc.sxx) / acc.n) },
  REGR_R2: { type: covarType("REGR_R2"), init: covarInit, step: covarStep, result: (acc) => (acc.n < 1 || acc.sxx === 0 ? null : acc.syy === 0 ? 1 : (acc.sxy * acc.sxy) / (acc.sxx * acc.syy)) },
  REGR_COUNT: { type: (types, profile, o) => (covarType("REGR_COUNT")(types, profile, o), T_BIGINT), init: covarInit, step: covarStep, result: (acc) => acc.n },
  REGR_AVGX: { type: covarType("REGR_AVGX"), init: covarInit, step: covarStep, result: (acc) => (acc.n ? acc.sx / acc.n : null) },
  REGR_AVGY: { type: covarType("REGR_AVGY"), init: covarInit, step: covarStep, result: (acc) => (acc.n ? acc.sy / acc.n : null) },
  REGR_SXX: { type: covarType("REGR_SXX"), init: covarInit, step: covarStep, result: (acc) => (acc.n ? acc.sxx : null) },
  REGR_SYY: { type: covarType("REGR_SYY"), init: covarInit, step: covarStep, result: (acc) => (acc.n ? acc.syy : null) },
  REGR_SXY: { type: covarType("REGR_SXY"), init: covarInit, step: covarStep, result: (acc) => (acc.n ? acc.sxy : null) },
  BOOL_AND: { type: boolAggType, init: () => ({ v: null }), step: (acc, v) => { if (isNull(v[0])) return; const b = asBool(v[0]); acc.v = acc.v === null ? b : acc.v && b; }, result: (acc) => acc.v },
  BOOL_OR: { type: boolAggType, init: () => ({ v: null }), step: (acc, v) => { if (isNull(v[0])) return; const b = asBool(v[0]); acc.v = acc.v === null ? b : acc.v || b; }, result: (acc) => acc.v },
  EVERY: { type: boolAggType, init: () => ({ v: null }), step: (acc, v) => EX_AGGS.BOOL_AND.step(acc, v), result: (acc) => acc.v },
  BIT_AND: bitAgg("and"), BIT_OR: bitAgg("or"), BIT_XOR: bitAgg("xor"),
  /* string_agg(x, delimiter): the values in order with each one's delimiter before it, NULLs skipped */
  STRING_AGG: { ordered: true, type: (types, _p, o) => { if (types[0] && types[0].t === "binary") throw refuse("string_agg", o.range, "string_agg over bytea is not run"); if (types.length !== 2 || !isText(types[0]) || !isText(types[1])) throw err("function string_agg(" + types.map(typeText).join(", ") + ") does not exist", "type", o.range); return T_STRING; },
    init: () => ({ out: null }), step: (acc, v) => { if (isNull(v[0])) return; acc.out = acc.out === null ? String(v[0]) : acc.out + (isNull(v[1]) ? "" : String(v[1])) + String(v[0]); }, result: (acc) => acc.out },
  /* array_agg(x): every value, NULLs too; no rows is NULL. Of arrays, an array of one more dimension: each a sub-array,
     all of the same dimensions and bounds, none NULL or empty (PostgreSQL's errors) */
  ARRAY_AGG: { strict: false, ordered: true, type: (types) => (types[0].t === "array" ? types[0] : { t: "array", elem: types[0].unknown ? T_STRING : types[0] }),
    init: (_profile, types, o) => ({ items: [], of: types && types[0] && types[0].t === "array" ? { n: 0, shape: null, range: o && o.range } : null }),
    step: (acc, v) => {
      const x = isNull(v[0]) ? null : v[0];
      if (!acc.of) { acc.items.push(x); return; }
      if (x === null) throw err("cannot accumulate null arrays", "array", acc.of.range);
      if (!x.length) throw err("cannot accumulate empty arrays", "array", acc.of.range);
      const sh = arrayShape(x), key = sh.dims.join(",") + "/" + sh.lbs.join(",");
      if (acc.of.shape === null) { if (sh.dims.length + 1 > ARRAY_MAXDIM) throw err("number of array dimensions (" + (sh.dims.length + 1) + ") exceeds the maximum allowed (" + ARRAY_MAXDIM + ")", "array", acc.of.range); acc.of.shape = sh; acc.of.key = key; }
      else if (key !== acc.of.key) throw err("cannot accumulate arrays of different dimensionality", "array", acc.of.range);
      acc.of.n++;
      for (const y of x) acc.items.push(y);
    },
    result: (acc) => (!acc.items.length ? null : acc.of ? shapedArray(acc.items.slice(), [acc.of.n, ...acc.of.shape.dims], [1, ...acc.of.shape.lbs]) : acc.items) },
  ANY_VALUE: { type: (types) => (types[0].unknown ? T_STRING : types[0]), init: () => ({ v: null, any: false }), step: (acc, v) => { if (!acc.any && !isNull(v[0])) { acc.v = v[0]; acc.any = true; } }, result: (acc) => acc.v },
  /* the ordered-set aggregates, as WITHIN GROUP (ORDER BY x) gives them: args [x, fraction] */
  PERCENTILE_CONT: { type: (types, _p, o) => { if (types.length < 2) throw err("percentile_cont needs WITHIN GROUP (ORDER BY ...)", "arity", o.range); if (types[0].t === "interval") throw refuse("percentile_cont", o.range, "a percentile of an interval is not run yet"); if (!isNumericType(types[0]) && types[0].t !== "null") throw err("function percentile_cont(double precision ORDER BY " + typeText(types[0]) + ") does not exist", "type", o.range); return types[1].t === "array" ? { t: "array", elem: T_DOUBLE } : T_DOUBLE; },
    init: () => ({ vals: [], p: null }), step: (acc, v) => { if (acc.p === null && !isNull(v[1])) acc.p = v[1]; if (!isNull(v[0])) acc.vals.push(toDouble(v[0])); },
    /* the two values each fraction lies between, found by selection (select.js), not a sort of every value */
    result: (acc) => {
      if (acc.p === null || !acc.vals.length) return null;
      const n = acc.vals.length, frac = (p) => (acc.desc ? 1 - p : p);
      const at = valuesAt(acc.vals, placesOf(acc.p, (p) => contPlaces(n, frac(p))), T_DOUBLE, floatOrder);
      return atFractions(acc.p, (p) => contAt(at, n, frac(p)));
    } },
  /* the first value whose cumulative place reaches the fraction, in the ordering's own type */
  PERCENTILE_DISC: { type: (types, _p, o) => { if (types.length < 2) throw err("percentile_disc needs WITHIN GROUP (ORDER BY ...)", "arity", o.range); const t = types[0].unknown ? T_STRING : types[0]; return types[1].t === "array" ? { t: "array", elem: t } : t; },
    init: (profile, types) => ({ vals: [], p: null, ty: types[0], cmp: comparator(types[0], types[0], profile).fn }), step: (acc, v) => { if (acc.p === null && !isNull(v[1])) acc.p = v[1]; if (!isNull(v[0])) acc.vals.push(v[0]); },
    result: (acc) => {
      if (acc.p === null || !acc.vals.length) return null;
      const n = acc.vals.length, at = valuesAt(acc.vals, placesOf(acc.p, (p) => [discPlace(n, p, acc.desc)]), acc.ty, acc.cmp);
      return atFractions(acc.p, (p) => at.get(discPlace(n, p, acc.desc)));
    } },
  /* mode() WITHIN GROUP (ORDER BY x): the most frequent value, the first in the order on a tie */
  MODE: { type: (types) => (types[0].unknown ? T_STRING : types[0]), init: (profile, types) => ({ counts: new Map(), ty: types[0], cmp: comparator(types[0], types[0], profile).fn }),
    step: (acc, v) => { if (isNull(v[0])) return; const k = valueKey(v[0], acc.ty); const e = acc.counts.get(k); if (e) e.n++; else acc.counts.set(k, { v: v[0], n: 1 }); },
    result: (acc) => { let best = null; for (const e of acc.counts.values()) if (!best || e.n > best.n || (e.n === best.n && acc.cmp(e.v, best.v) * (acc.desc ? -1 : 1) < 0)) best = e; return best ? best.v : null; } },
  /* FIRST_VALUE, LAST_VALUE run over a window's frame (EX_WINDOWS lists them with NTH_VALUE) */
  FIRST_VALUE: { windowOnly: true, type: (types) => types[0], init: () => ({ v: null, any: false }), step: (acc, v) => { if (!acc.any) { acc.v = v[0]; acc.any = true; } }, result: (acc) => acc.v },
  LAST_VALUE: { windowOnly: true, type: (types) => types[0], init: () => ({ v: null }), step: (acc, v) => { acc.v = v[0]; }, result: (acc) => acc.v },
};

/** Window-only functions: name -> { type(argTypes, profile, o), kind: "rank" | "offset" | "value" }; the executor computes them over sorted partitions. */
export const EX_WINDOWS = {
  ROW_NUMBER: { type: () => T_BIGINT, kind: "rank" },
  RANK: { type: () => T_BIGINT, kind: "rank" },
  DENSE_RANK: { type: () => T_BIGINT, kind: "rank" },
  PERCENT_RANK: { type: () => T_DOUBLE, kind: "rank" },
  CUME_DIST: { type: () => T_DOUBLE, kind: "rank" },
  NTILE: { type: () => T_INT, kind: "rank" },
  LAG: { type: (types, profile, o) => (types[2] && types[0] ? unify(types[0], types[2], profile, o.range) : types[0] || T_NULL), kind: "offset" },
  LEAD: { type: (types, profile, o) => (types[2] && types[0] ? unify(types[0], types[2], profile, o.range) : types[0] || T_NULL), kind: "offset" },
  NTH_VALUE: { type: (types) => types[0] || T_NULL, kind: "value" },
};
