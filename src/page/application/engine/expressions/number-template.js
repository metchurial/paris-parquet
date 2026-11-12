// to_char of a number, as PostgreSQL's formatting.c writes it: a template of number patterns (9 0 . , D G S MI PL SG PR
// FM V EEEE RN TH, and B C SP, which write nothing) and literal text, read once into nodes and a description of the
// number's shape (`NUMDesc_prepare`), then written by one processor (`NUM_processor`'s to_char side). The number is
// first made into its digits the way each to_char does it (numeric_to_char, int4_to_char, int8_to_char, float4_to_char,
// float8_to_char), rounded to the template's decimals, with `#`s where it has more digits before the point than the
// template. D and G are `.` and `,` (the en_US and C locales agree); L, the locale's currency symbol, is refused by name,
// since the page has no monetary locale.

import { decimalString } from "../../../domain/values/index.js";
import { parseDecimal, pow10, rescale, SqlError, SqlRefusal } from "./core.js";

/* each pattern by its first character, in formatting.c's NUM_keywords order: the first that the text starts with wins */
const NT_KEYWORDS = [",", ".", "0", "9", "B", "C", "D", "EEEE", "FM", "G", "L", "MI", "PL", "PR", "RN", "SG", "SP", "S", "TH", "V",
  "b", "c", "d", "eeee", "fm", "g", "l", "mi", "pl", "pr", "rn", "sg", "sp", "s", "th", "v"];
/* a pattern's id: the upper-case spelling, except rn and th, which write lower case */
const ntIdOf = (kw) => (kw === "rn" || kw === "th" ? kw : kw.toUpperCase());

/** @typedef {{ pre: number, post: number, multi: number, zeroStart: number, zeroEnd: number, lsign: "" | "pre" | "post", preLsignNum: number, f: Set<string> }} NumDesc */

const ntSyntax = (message) => new SqlError(message, "syntax", null);

/** NUMDesc_prepare: what one pattern adds to the description, and the combinations PostgreSQL refuses. */
function ntPrepare(num, id) {
  const f = num.f;
  if (f.has("EEEE") && id !== "EEEE") throw ntSyntax('"EEEE" must be the last pattern used');
  switch (id) {
    case "9":
      if (f.has("PR")) throw ntSyntax('"9" must be ahead of "PR"');
      if (f.has("V")) num.multi++;
      else if (f.has("DECIMAL")) num.post++;
      else num.pre++;
      break;
    case "0":
      if (f.has("PR")) throw ntSyntax('"0" must be ahead of "PR"');
      if (!f.has("ZERO") && !f.has("DECIMAL")) { f.add("ZERO"); num.zeroStart = num.pre + 1; }
      if (!f.has("DECIMAL")) num.pre++;
      else num.post++;
      num.zeroEnd = num.pre + num.post;
      break;
    case "B":
      if (num.pre === 0 && num.post === 0 && !f.has("ZERO")) f.add("BLANK");
      break;
    case "D":
    case ".":
      if (f.has("DECIMAL")) throw ntSyntax("multiple decimal points");
      if (f.has("V")) throw ntSyntax('cannot use "V" and decimal point together');
      f.add("DECIMAL");
      break;
    case "FM": f.add("FM"); break;
    case "S":
      if (f.has("S")) throw ntSyntax('cannot use "S" twice');
      if (f.has("PL") || f.has("MI") || f.has("PR")) throw ntSyntax('cannot use "S" and "PL"/"MI"/"SG"/"PR" together');
      if (!f.has("DECIMAL")) { num.lsign = "pre"; num.preLsignNum = num.pre; f.add("S"); }
      else if (num.lsign === "") { num.lsign = "post"; f.add("S"); }
      break;
    case "MI":
      if (f.has("S")) throw ntSyntax('cannot use "S" and "MI" together');
      f.add("MI");
      break;
    case "PL":
      if (f.has("S")) throw ntSyntax('cannot use "S" and "PL" together');
      f.add("PL");
      break;
    case "SG":
      if (f.has("S")) throw ntSyntax('cannot use "S" and "SG" together');
      f.add("MI");
      f.add("PL");
      break;
    case "PR":
      if (f.has("S") || f.has("PL") || f.has("MI")) throw ntSyntax('cannot use "PR" and "S"/"PL"/"MI"/"SG" together');
      f.add("PR");
      break;
    case "RN":
    case "rn":
      if (f.has("RN")) throw ntSyntax('cannot use "RN" twice');
      f.add("RN");
      break;
    case "V":
      if (f.has("DECIMAL")) throw ntSyntax('cannot use "V" and decimal point together');
      f.add("V");
      break;
    case "EEEE":
      if (f.has("EEEE")) throw ntSyntax('cannot use "EEEE" twice');
      if (["BLANK", "FM", "S", "PR", "MI", "PL", "RN", "V"].some((x) => f.has(x))) throw ntSyntax('"EEEE" is incompatible with other formats');
      f.add("EEEE");
      break;
    default: break;
  }
  if (f.has("RN") && [...f].some((x) => x !== "RN" && x !== "FM")) throw ntSyntax('"RN" is incompatible with other formats');
}

/**
 * A number template read once: its nodes (a pattern's id, or literal text) and its description. A template that
 * PostgreSQL refuses raises its error; L is refused by name.
 * @param {string} text
 * @param {any} range
 */
export function numberTemplate(text, range) {
  /** @type {NumDesc} */
  const num = { pre: 0, post: 0, multi: 0, zeroStart: 0, zeroEnd: 0, lsign: "", preLsignNum: 0, f: new Set() };
  const nodes = [];
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; ) {
    const rest = chars.slice(i, i + 4).join("");
    const kw = NT_KEYWORDS.find((k) => k[0] === chars[i] && rest.startsWith(k));
    if (kw) {
      const id = ntIdOf(kw);
      if (id === "L") throw new SqlRefusal("function to_char", range, "the template pattern L (the locale's currency symbol) is not run: the page has no monetary locale");
      try { ntPrepare(num, id); } catch (e) { if (e instanceof SqlError) e.range = range; throw e; }
      nodes.push({ id });
      i += kw.length;
    } else if (chars[i] === '"') {
      /* a quoted literal: a backslash takes the next character as it is */
      for (i++; i < chars.length; i++) {
        if (chars[i] === '"') { i++; break; }
        if (chars[i] === "\\" && i + 1 < chars.length) i++;
        nodes.push({ text: chars[i] });
      }
    } else {
      if (chars[i] === "\\" && chars[i + 1] === '"') i++;
      nodes.push({ text: chars[i] });
      i++;
    }
  }
  return { nodes, num };
}

const NT_ROMAN = [["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX"], ["", "X", "XX", "XXX", "XL", "L", "LX", "LXX", "LXXX", "XC"], ["", "C", "CC", "CCC", "CD", "D", "DC", "DCC", "DCCC", "CM"]];
/** int_to_roman: 1 to 3999 in Roman numerals, 15 `#` otherwise. */
function ntRoman(n) {
  if (n > 3999 || n < 1) return "#".repeat(15);
  const d = String(n).split("").reverse().map(Number);
  return "M".repeat(d[3] || 0) + NT_ROMAN[2][d[2] || 0] + NT_ROMAN[1][d[1] || 0] + NT_ROMAN[0][d[0]];
}

/* C's rint: to the nearest whole number, half to even */
const ntRint = (x) => { const r = Math.round(x); return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r; };
/* a double as the exact fraction num / den (both BigInt, den a power of two) */
function ntExactOf(x) {
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, Math.abs(x));
  const hi = buf.getUint32(0), lo = buf.getUint32(4);
  const exp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  if (exp) mant |= 1n << 52n;
  const e = (exp || 1) - 1075;
  return e >= 0 ? { num: mant << BigInt(e), den: 1n } : { num: mant, den: 1n << BigInt(-e) };
}
/* num / den rounded to an integer, half to even (C's printf rounds the exact value so) */
function ntRoundEven(num, den) {
  const q = num / den, r = num % den;
  return r * 2n > den || (r * 2n === den && q % 2n === 1n) ? q + 1n : q;
}
/** C's "%.Nf" of a double: its exact value rounded half to even at N decimals. */
export function printfFixed(x, n) {
  /* PostgreSQL's own snprintf writes NaN and Infinity so */
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "NaN" : x < 0 ? "-Infinity" : "Infinity";
  const { num, den } = ntExactOf(x);
  const neg = x < 0 || Object.is(x, -0);
  return (neg ? "-" : "") + decimalString(ntRoundEven(num * pow10(n), den), n);
}
/** C's "%+.Ne" of a double: a sign, one digit, N decimals, and an exponent of at least two digits. */
export function printfExp(x, n) {
  const neg = x < 0 || Object.is(x, -0);
  if (x === 0) return (neg ? "-" : "+") + decimalString(0n, n) + "e+00";
  const { num, den } = ntExactOf(x);
  let e = Math.floor(Math.log10(Math.abs(x)));
  /* the digits: |x| / 10^(e - n), rounded; the estimate of e is corrected by one when it is off */
  const digits = (k) => (k - n >= 0 ? ntRoundEven(num, den * pow10(k - n)) : ntRoundEven(num * pow10(n - k), den));
  let d = digits(e);
  if (d < pow10(n)) d = digits(--e);
  if (d >= pow10(n + 1)) d = digits(++e);
  if (d >= pow10(n + 1)) { d /= 10n; e++; }
  return (neg ? "-" : "+") + decimalString(d, n) + "e" + (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(2, "0");
}
/** numeric_out_sci: a numeric's text as a significand of `scale` decimals (rounded half away from zero) and an exponent. */
function ntNumericSci(text, scale) {
  const d = parseDecimal(text);
  const u = d.unscaled < 0n ? -d.unscaled : d.unscaled;
  const e = u === 0n ? 0 : u.toString().length - 1 - d.scale;
  /* value / 10^e at `scale` decimals */
  const sig = rescale(d.unscaled, d.scale + e, Math.max(scale, 0), "half-away");
  return decimalString(sig, Math.max(scale, 0)) + "e" + (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(2, "0");
}

/** The digits of a number as a to_char writes them: its text without a sign, padded, or `#`s where it overflows. */
function ntDigitsOf(numstr, num) {
  const dot = numstr.indexOf(".");
  const preLen = dot >= 0 ? dot : numstr.length;
  if (preLen < num.pre) return { numstr, pad: num.pre - preLen };
  if (preLen > num.pre) return { numstr: "#".repeat(num.pre) + "." + "#".repeat(num.post), pad: 0 };
  return { numstr, pad: 0 };
}

/**
 * to_char(value, template) of a number: `kind` is "numeric" (a decimal's text), "int4" (an integer or smallint),
 * "int8" (a bigint), "float4" or "float8".
 * @param {any} value
 * @param {"numeric" | "int4" | "int8" | "float4" | "float8"} kind
 * @param {{ nodes: any[], num: NumDesc }} tpl
 * @param {any} range
 */
export function numberToChar(value, kind, tpl, range) {
  const num = { ...tpl.num, f: new Set(tpl.num.f) };
  const f = num.f;
  let numstr, pad = 0, sign = "";
  /* numeric's NaN and infinities: written as their text where a number would be, `#`s where it overflows */
  const special = kind === "numeric" && (value === "NaN" || value === "Infinity" || value === "-Infinity") ? value : null;
  if (f.has("RN")) {
    let n;
    if (special) n = null;
    else if (kind === "numeric") { const d = parseDecimal(value); n = rescale(d.unscaled, d.scale, 0, "half-away"); }
    else if (kind === "float4" || kind === "float8") n = Number.isFinite(value) ? BigInt(ntRint(value)) : null;
    else n = BigInt(value);
    numstr = ntRoman(n !== null && n >= -2147483648n && n <= 2147483647n ? Number(n) : 2147483647);
  } else if (f.has("EEEE")) {
    if (special) numstr = " " + "#".repeat(num.pre) + "." + "#".repeat(num.post + 4);
    else if (kind === "numeric" || kind === "int8") {
      const t = ntNumericSci(String(value), num.post);
      numstr = t.startsWith("-") ? t : " " + t;
    } else if (!Number.isFinite(Number(value))) {
      numstr = " " + "#".repeat(num.pre) + "." + "#".repeat(num.post + 4);
    } else {
      const t = printfExp(Number(value), num.post);
      numstr = t[0] === "+" ? " " + t.slice(1) : t;
    }
  } else {
    let text;
    if (special) {
      if (f.has("V")) num.pre += num.multi;
      text = special;
    } else if (kind === "numeric") {
      let d = parseDecimal(value);
      if (f.has("V")) { d = { unscaled: d.unscaled * pow10(num.multi), scale: d.scale }; num.pre += num.multi; }
      text = decimalString(rescale(d.unscaled, d.scale, num.post, "half-away"), num.post);
    } else if (kind === "int4" || kind === "int8") {
      let v = BigInt(value);
      if (f.has("V")) {
        /* PostgreSQL 18.6 multiplies an integer's 32 bits as they wrap (2147483647 with 99V99 is -100), a bigint's checked */
        if (kind === "int4" && num.multi > 9) throw new SqlRefusal("function to_char", range, "V with more than 9 digits over an integer is not run");
        v *= pow10(num.multi);
        if (kind === "int4") v = BigInt.asIntN(32, v);
        else if (v > 9223372036854775807n || v < -9223372036854775808n) throw new SqlError("bigint out of range", "overflow", range);
        num.pre += num.multi;
      }
      text = v.toString() + (num.post ? "." + "0".repeat(num.post) : "");
    } else {
      let x = Number(value);
      if (f.has("V")) { x = kind === "float4" ? Math.fround(x * Math.fround(10 ** num.multi)) : x * 10 ** num.multi; num.pre += num.multi; }
      /* a float has at most 6 (real) or 15 (double precision) significant digits to show */
      const dig = kind === "float4" ? 6 : 15, whole = printfFixed(Math.abs(x), 0).length;
      if (whole >= dig) num.post = 0;
      else if (whole + num.post > dig) num.post = dig - whole;
      text = printfFixed(x, num.post);
    }
    sign = text.startsWith("-") ? "-" : "+";
    const r = ntDigitsOf(sign === "-" ? text.slice(1) : text, num);
    numstr = r.numstr;
    pad = r.pad;
  }
  return ntProcessor(tpl.nodes, num, numstr, pad, sign, range);
}

/** get_th: the English ordinal suffix of the number's last digits. */
function ntOrdinal(number, upper, range) {
  const last = number[number.length - 1];
  if (!/[0-9]/.test(last)) throw new SqlError('"' + number + '" is not a number', "cast", range);
  const teen = number.length > 1 && number[number.length - 2] === "1";
  const s = teen ? "th" : last === "1" ? "st" : last === "2" ? "nd" : last === "3" ? "rd" : "th";
  return upper ? s.toUpperCase() : s;
}

/** NUM_processor, writing: each node in turn, the number's digits and sign placed as the description says. */
function ntProcessor(nodes, num, number, outPreSpaces, sign, range) {
  const f = num.f;
  const fm = f.has("FM");
  if (num.zeroStart) num.zeroStart--;
  if (f.has("EEEE")) return number;
  let signWrote;
  if (f.has("PL") || f.has("MI")) signWrote = !(f.has("PL") && !f.has("MI"));
  else {
    if (sign !== "-" && fm) f.delete("PR");
    signWrote = sign === "+" && fm && !f.has("S");
    if (num.lsign === "pre" && num.pre === num.preLsignNum) num.lsign = "post";
  }
  let numCount = num.post + num.pre - 1;
  /* in fill mode the decimals end at the last one that is not 0, or at the last a 0 pattern asks for */
  let lastRelevant = null;
  if (fm && f.has("DECIMAL")) {
    const dot = number.indexOf(".");
    if (dot >= 0) {
      lastRelevant = dot;
      for (let p = dot + 1; p < number.length; p++) if (number[p] !== "0") lastRelevant = p;
      if (num.zeroEnd > outPreSpaces) {
        const lastZero = Math.min(number.length - 1, num.zeroEnd - outPreSpaces);
        if (lastRelevant < lastZero) lastRelevant = lastZero;
      }
    }
  }
  if (!signWrote && outPreSpaces === 0) numCount++;
  let out = "", p = 0, numIn = false, numCurr = 0;
  const zero = f.has("ZERO");
  const predecSpace = () => !zero && p === 0 && number[0] === "0" && num.post !== 0;
  const relevantDot = () => lastRelevant !== null && number[lastRelevant] === ".";
  const part = (id) => {
    if (f.has("RN")) return;
    numIn = false;
    if (!signWrote && (numCurr >= outPreSpaces || (zero && num.zeroStart === numCurr)) && (!predecSpace() || relevantDot())) {
      if (f.has("S")) {
        if (num.lsign === "pre") { out += sign === "-" ? "-" : "+"; signWrote = true; }
      } else if (f.has("PR")) { out += sign === "+" ? " " : "<"; signWrote = true; }
      else if (sign === "+") { if (!fm) out += " "; signWrote = true; }
      else if (sign === "-") { out += "-"; signWrote = true; }
    }
    if (numCurr < outPreSpaces && (num.zeroStart > numCurr || !zero)) {
      if (!fm) out += " ";
    } else if (zero && numCurr < outPreSpaces && num.zeroStart <= numCurr) {
      out += "0";
      numIn = true;
    } else {
      if (number[p] === ".") out += ".";
      else if (lastRelevant !== null && p > lastRelevant && id !== "0") { /* a trailing 0 fill mode drops */ }
      else if (predecSpace()) {
        if (!fm) out += " ";
        else if (relevantDot()) out += "0";
      } else {
        out += p < number.length ? number[p] : "\0";
        numIn = true;
      }
      if (p < number.length) p++;
    }
    let end = numCount + (outPreSpaces ? 1 : 0) + (f.has("DECIMAL") ? 1 : 0);
    if (lastRelevant !== null && lastRelevant === p) end = numCurr;
    if (numCurr + 1 === end) {
      if (signWrote && f.has("PR")) out += sign === "+" ? " " : ">";
      else if (f.has("S") && num.lsign === "post") out += sign === "-" ? "-" : "+";
    }
    numCurr++;
  };
  for (const n of nodes) {
    if (n.text !== undefined) { out += n.text; continue; }
    switch (n.id) {
      case "9": case "0": case ".": case "D": part(n.id); break;
      case ",": case "G": out += numIn ? "," : fm ? "" : " "; break;
      case "RN": case "rn": { const r = n.id === "rn" ? number.slice(p).toLowerCase() : number.slice(p); out += fm ? r : r.padStart(15); break; }
      case "TH": case "th":
        if (!f.has("RN") && number[0] !== "#" && sign !== "-" && !f.has("DECIMAL")) out += ntOrdinal(number, n.id === "TH", range);
        break;
      case "MI": out += sign === "-" ? "-" : fm ? "" : " "; break;
      case "PL": out += sign === "+" ? "+" : fm ? "" : " "; break;
      /* SG writes the sign itself; a Roman numeral has none, a NUL that ends PostgreSQL's text there */
      case "SG": out += sign || "\0"; break;
      default: break;
    }
  }
  /* PostgreSQL writes into a C string: a NUL it wrote (a digit read past the number's end) ends the text */
  const nul = out.indexOf("\0");
  return nul >= 0 ? out.slice(0, nul) : out;
}
