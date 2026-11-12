// PostgreSQL's numeric exp, ln, log and power, with PostgreSQL's digits. Each is numeric.c's own algorithm (exp_var,
// ln_var, log_var, power_var, power_var_int) carried over step for step, with the same working scales, onto exact
// decimals: a value is { u, s }, the integer u times 10^-s, and every rounding step rounds half away from zero at the
// scale numeric.c names, as its mul_var, div_var and round_var do. The scale a result is shown at (its dscale) is
// chosen the way numeric.c chooses it, from NUMERIC_MIN_SIG_DIGITS and the arguments' own scales, so `exp(1.0)` is
// 2.7182818284590452 and `power(2.0, 10)` 1024.0000000000000, as PostgreSQL prints them.
//
// numeric.c works in base 10000: a value's weight is the power of 10000 of its first base-10000 digit, and several of
// its scale choices read that weight or those digits, so `nvNbase` gives them for a decimal.

import { decimalString } from "../../../domain/values/index.js";
import { parseDecimal, pow10, rescale, SqlError } from "./core.js";

const NV_MIN_SIG_DIGITS = 16;
const NV_MAX_DISPLAY_SCALE = 1000;
const NV_MAX_RESULT_SCALE = 2000;
const NV_WEIGHT_MAX = 32767;
/* numeric.c's own constants, as it writes them: rounder than Math.LOG10E and log10(2), and the scales they pick follow them */
// biome-ignore lint/suspicious/noApproximativeNumericConstant: numeric.c's literal, not Math.LOG10E
const NV_LOG10_E = 0.434294481903252;
const NV_LOG10_2 = 0.301029995663981;

/** @typedef {{ u: bigint, s: number }} Dec  the value u * 10^-s (s may be negative while ln reduces a large input) */

const NV_ZERO = { u: 0n, s: 0 }, NV_ONE = { u: 1n, s: 0 }, NV_TWO = { u: 2n, s: 0 };
const NV_POINT_NINE = { u: 9n, s: 1 }, NV_ONE_POINT_ONE = { u: 11n, s: 1 };

/** @param {string} text @returns {Dec} */
const nvDec = (t) => { const d = parseDecimal(t); return { u: d.unscaled, s: d.scale }; };
/** @param {Dec} d @returns {string} */
const nvText = (d) => (d.s >= 0 ? decimalString(d.u, d.s) : decimalString(d.u * pow10(-d.s), 0));
const nvAbs = (x) => (x < 0n ? -x : x);
const nvClamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** x at scale r, rounded half away from zero (round_var) or cut toward zero (trunc_var). */
function nvAt(x, r, mode = "half-away") {
  if (r === x.s) return x;
  if (r > x.s) return { u: x.u * pow10(r - x.s), s: r };
  return { u: rescale(x.u, x.s, r, mode), s: r };
}
function nvCmp(a, b) {
  const s = Math.max(a.s, b.s), x = nvAt(a, s).u, y = nvAt(b, s).u;
  return x < y ? -1 : x > y ? 1 : 0;
}
/* add_var and sub_var: exact, at the larger of the two scales */
const nvAdd = (a, b) => { const s = Math.max(a.s, b.s); return { u: nvAt(a, s).u + nvAt(b, s).u, s }; };
const nvSub = (a, b) => nvAdd(a, { u: -b.u, s: b.s });
/* mul_var: the exact product rounded to r decimals */
const nvMul = (a, b, r) => nvAt({ u: a.u * b.u, s: a.s + b.s }, r);
/** div_var: a / b rounded half away from zero to r decimals. */
function nvDiv(a, b, r) {
  if (b.u === 0n) throw new SqlError("division by zero", "divide-by-zero", null);
  /* a / b = (ua / ub) * 10^(sb - sa); at r decimals the integer is ua * 10^(r + sb - sa) / ub */
  const k = r + b.s - a.s;
  let num = a.u, den = b.u;
  if (k >= 0) num *= pow10(k); else den *= pow10(-k);
  if (den < 0n) { num = -num; den = -den; }
  const q = num / den, rem = nvAbs(num % den);
  return { u: rem * 2n >= den ? (num < 0n ? q - 1n : q + 1n) : q, s: r };
}
const nvDivInt = (a, n, r) => nvDiv(a, { u: BigInt(n), s: 0 }, r);
/* numericvar_to_double_no_overflow: the value's text read as a double */
const nvToDouble = (d) => Number(nvText(d));

/** The base-10000 digits of |x| without leading or trailing zero digits, and the weight of the first. */
function nvNbase(x) {
  const u = nvAbs(x.u);
  if (u === 0n) return { weight: 0, digits: [] };
  /* the value at a scale that is a whole number of base-10000 digits */
  const s4 = Math.ceil(x.s / 4) * 4;
  let str = (s4 >= x.s ? u * pow10(s4 - x.s) : u / pow10(x.s - s4)).toString();
  str = "0".repeat((4 - (str.length % 4)) % 4) + str;
  const digits = [];
  for (let i = 0; i < str.length; i += 4) digits.push(Number(str.slice(i, i + 4)));
  const weight = digits.length - s4 / 4 - 1;
  let lead = 0;
  while (digits[lead] === 0) lead++;
  let end = digits.length;
  while (digits[end - 1] === 0) end--;
  return { weight: weight - lead, digits: digits.slice(lead, end) };
}
const nvWeightOf = (x) => nvNbase(x).weight;
/* a C int cast of a double: toward zero */
const nvCint = (v) => Math.trunc(v);

/** estimate_ln_dweight: the decimal weight of ln(x), near enough to choose a scale. */
function nvEstimateLnDweight(x) {
  if (x.u <= 0n) return 0;
  if (nvCmp(x, NV_POINT_NINE) >= 0 && nvCmp(x, NV_ONE_POINT_ONE) <= 0) {
    const y = nvNbase(nvSub(x, NV_ONE));
    return y.digits.length ? y.weight * 4 + nvCint(Math.log10(y.digits[0])) : 0;
  }
  const n = nvNbase(x);
  let digits = n.digits[0], dweight = n.weight * 4;
  if (n.digits.length > 1) { digits = digits * 10000 + n.digits[1]; dweight -= 4; }
  return nvCint(Math.log10(Math.abs(Math.log(digits) + dweight * Math.LN10)));
}

/**
 * sqrt_var: the square root of x rounded to r decimals (r may be negative). Like numeric.c it reads only the digits of x
 * that the root's digits depend on, one base-10000 digit more than r needs, and rounds that root.
 */
function nvSqrt(x, r) {
  if (x.u === 0n) return { u: 0n, s: r };
  const w = nvWeightOf(x);
  const resWeight = w >= 0 ? Math.trunc(w / 2) : -(Math.trunc((-w - 1) / 2) + 1);
  const resDigits = Math.max(r + 1 >= 0 ? resWeight + 1 + Math.trunc((r + 4) / 4) : resWeight + 1 - Math.trunc((-r - 1) / 4), 1);
  const srcDigits = Math.max(w + 1 + (resDigits - resWeight - 1) * 2, 1);
  const resScale = (resDigits - resWeight - 1) * 4, srcScale = (srcDigits - w - 1) * 4;
  /* the source cut to its digits, as an integer at twice the root's scale, and its integer square root */
  let n = nvAt(x, srcScale, "down").u;
  n = 2 * resScale >= srcScale ? n * pow10(2 * resScale - srcScale) : n / pow10(srcScale - 2 * resScale);
  return nvAt({ u: nvIsqrt(n), s: resScale }, r);
}
/** The integer square root of a non-negative BigInt. */
export function nvIsqrt(n) {
  if (n < 2n) return n;
  /* a start at or above the root: from a double where n fits one, else from n's bit length (Newton's step then descends) */
  const f = Math.sqrt(Number(n));
  let x = Number.isFinite(f) ? BigInt(Math.floor(f)) : 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  if (x === 0n) x = 1n;
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x && x * x <= n && (x + 1n) * (x + 1n) > n) return x;
    x = y;
  }
}

/** ln_var: the natural logarithm of x > 0 at r decimals. */
function nvLnVar(x0, r, range) {
  if (x0.u === 0n) throw new SqlError("cannot take logarithm of zero", "argument", range);
  if (x0.u < 0n) throw new SqlError("cannot take logarithm of a negative number", "argument", range);
  let x = x0, fact = NV_TWO, nsqrt = 0;
  /* down to 0.9 < x < 1.1 by square roots, each at the digits the rest needs */
  while (nvCmp(x, NV_POINT_NINE) <= 0) { x = nvSqrt(x, r - (nvWeightOf(x) * 4) / 2 + 8); fact = nvMul(fact, NV_TWO, 0); nsqrt++; }
  while (nvCmp(x, NV_ONE_POINT_ONE) >= 0) { x = nvSqrt(x, r - (nvWeightOf(x) * 4) / 2 + 8); fact = nvMul(fact, NV_TWO, 0); nsqrt++; }
  /* ln(x) = 2 (z + z^3/3 + z^5/5 + ...) with z = (x - 1) / (x + 1) */
  const local = r + nvCint((nsqrt + 1) * NV_LOG10_2) + 8;
  let result = nvDiv(nvSub(x, NV_ONE), nvAdd(x, NV_ONE), local);
  let xx = result;
  const z2 = nvMul(result, result, local);
  for (let ni = 3; ; ni += 2) {
    xx = nvMul(xx, z2, local);
    const elem = nvDivInt(xx, ni, local);
    if (elem.u === 0n) break;
    result = nvAdd(result, elem);
    if (nvWeightOf(elem) < nvWeightOf(result) - Math.trunc((local * 2) / 4)) break;
  }
  return nvMul(result, fact, r);
}

/** exp_var: e^x at r decimals. */
function nvExpVar(x0, r, range) {
  let x = x0;
  let val = nvToDouble(x);
  if (Math.abs(val) >= NV_MAX_RESULT_SCALE * 3) {
    if (val > 0) throw new SqlError("value overflows numeric format", "overflow", range);
    return { u: 0n, s: r };
  }
  const dweight = nvCint(val * NV_LOG10_E);
  /* x / 2^n down to |x| <= 0.01, where the series converges fast; the result is squared n times after */
  let ndiv2 = 0;
  if (Math.abs(val) > 0.01) {
    ndiv2 = 1;
    val /= 2;
    while (Math.abs(val) > 0.01) { ndiv2++; val /= 2; }
    x = nvDivInt(x, 2 ** ndiv2, x.s + ndiv2);
  }
  const sig = Math.max(1 + dweight + r + nvCint(ndiv2 * NV_LOG10_2), 0) + 8;
  let local = sig - 1;
  let result = nvAdd(NV_ONE, x);
  let elem = nvDivInt(nvMul(x, x, local), 2, local);
  for (let ni = 2; elem.u !== 0n; ) {
    result = nvAdd(result, elem);
    elem = nvMul(elem, x, local);
    ni++;
    elem = nvDivInt(elem, ni, local);
  }
  while (ndiv2-- > 0) {
    local = Math.max(sig - nvWeightOf(result) * 2 * 4, 0);
    result = nvMul(result, result, local);
  }
  return nvAt(result, r);
}

/** power_var_int: base^n for a whole n that fits in 32 bits, its scale chosen from the result's size. */
function nvPowerInt(base, n, expScale, range) {
  let f = 0;
  const nb = nvNbase(base);
  if (nb.digits.length) {
    let m = nb.digits[0], p = nb.weight * 4;
    for (let i = 1; i < nb.digits.length && i * 4 < 16; i++) { m = m * 10000 + nb.digits[i]; p -= 4; }
    f = n * (Math.log10(m) + p);
  }
  if (f > (NV_WEIGHT_MAX + 1) * 4) throw new SqlError("value overflows numeric format", "overflow", range);
  if (f + 1 < -NV_MAX_DISPLAY_SCALE) return { u: 0n, s: NV_MAX_DISPLAY_SCALE };
  const rscale = nvClamp(Math.max(NV_MIN_SIG_DIGITS - nvCint(f), base.s, expScale), 0, NV_MAX_DISPLAY_SCALE);
  if (n === 0) return { u: pow10(rscale), s: rscale };
  if (n === 1) return nvAt(base, rscale);
  if (n === -1) return nvDiv(NV_ONE, base, rscale);
  if (n === 2) return nvMul(base, base, rscale);
  if (base.u === 0n) {
    if (n < 0) throw new SqlError("division by zero", "divide-by-zero", range);
    return { u: 0n, s: rscale };
  }
  /* by squaring, each product kept to the significant digits the result needs */
  const sig = 1 + rscale + nvCint(f) + nvCint(Math.log(Math.abs(n))) + 8;
  let neg = n < 0, mask = Math.abs(n);
  let prod = base, result = mask & 1 ? base : NV_ONE;
  for (mask = Math.floor(mask / 2); mask > 0; mask = Math.floor(mask / 2)) {
    let local = Math.max(Math.min(sig - 2 * nvWeightOf(prod) * 4, 2 * prod.s), 0);
    prod = nvMul(prod, prod, local);
    if (mask & 1) {
      local = Math.max(Math.min(sig - (nvWeightOf(prod) + nvWeightOf(result)) * 4, prod.s + result.s), 0);
      result = nvMul(prod, result, local);
    }
    if (nvWeightOf(prod) > NV_WEIGHT_MAX || nvWeightOf(result) > NV_WEIGHT_MAX) {
      if (!neg) throw new SqlError("value overflows numeric format", "overflow", range);
      result = NV_ZERO;
      neg = false;
      break;
    }
  }
  return neg ? nvDiv(NV_ONE, result, rscale) : nvAt(result, rscale);
}

/** power_var: base^e, through power_var_int when e is a whole number in 32 bits, else exp(e * ln(base)). */
function nvPowerVar(base0, e, range) {
  let base = base0;
  const whole = nvAt(e, 0, "down");
  const integral = nvCmp(whole, e) === 0;
  if (integral && whole.u >= -2147483648n && whole.u <= 2147483647n) return nvPowerInt(base, Number(whole.u), e.s, range);
  if (base.u === 0n) return { u: 0n, s: NV_MIN_SIG_DIGITS };
  let negative = false;
  if (base.u < 0n) {
    if (!integral) throw new SqlError("a negative number raised to a non-integer power yields a complex result", "argument", range);
    negative = (whole.u & 1n) === 1n;
    base = { u: -base.u, s: base.s };
  }
  const lnDweight = nvEstimateLnDweight(base);
  /* a first pass at about 8 digits gives the result's size, and so its scale */
  let local = Math.max(8 - lnDweight, 0);
  let val = nvToDouble(nvMul(nvLnVar(base, local, range), e, local));
  if (Math.abs(val) > NV_MAX_RESULT_SCALE * 3.01) {
    if (val > 0) throw new SqlError("value overflows numeric format", "overflow", range);
    return { u: 0n, s: NV_MAX_DISPLAY_SCALE };
  }
  val *= NV_LOG10_E;
  const rscale = nvClamp(Math.max(NV_MIN_SIG_DIGITS - nvCint(val), base.s, e.s), 0, NV_MAX_DISPLAY_SCALE);
  const sig = Math.max(rscale + nvCint(val), 0);
  local = Math.max(sig - lnDweight + 8, 0);
  const result = nvExpVar(nvMul(nvLnVar(base, local, range), e, local), rscale, range);
  return negative && result.u !== 0n ? { u: -result.u, s: result.s } : result;
}

/* NaN, Infinity or -Infinity, as the engine holds them (core.js numericSpecialOf) */
const nvSpecial = (v) => (v === "NaN" || v === "Infinity" || v === "-Infinity" ? v : null);
/* a numeric's sign, its infinities' too */
const nvSignOf = (v) => (v === "Infinity" ? 1 : v === "-Infinity" ? -1 : Math.sign(Number(nvDec(v).u)));
const nvLogOfNegative = (range) => new SqlError("cannot take logarithm of a negative number", "argument", range);

/** exp of a numeric's text: at least 16 significant digits, and no fewer decimals than the argument (numeric_exp). */
export function numericExp(v, range) {
  if (nvSpecial(v)) return v === "-Infinity" ? "0" : v;
  const x = nvDec(v);
  const val = nvClamp(nvToDouble(x) * NV_LOG10_E, -NV_MAX_RESULT_SCALE, NV_MAX_RESULT_SCALE);
  return nvText(nvExpVar(x, nvClamp(Math.max(NV_MIN_SIG_DIGITS - nvCint(val), x.s), 0, NV_MAX_DISPLAY_SCALE), range));
}
/** ln of a numeric's text (numeric_ln). */
export function numericLn(v, range) {
  if (nvSpecial(v)) { if (v === "-Infinity") throw nvLogOfNegative(range); return v; }
  const x = nvDec(v);
  return nvText(nvLnVar(x, nvClamp(Math.max(NV_MIN_SIG_DIGITS - nvEstimateLnDweight(x), x.s), 0, NV_MAX_DISPLAY_SCALE), range));
}
/** log(b, x) of two numerics' texts (numeric_log, log_var); log(x) and log10(x) are log(10, x). */
export function numericLog(b, v, range) {
  if (nvSpecial(b) || nvSpecial(v)) {
    if (b === "NaN" || v === "NaN") return "NaN";
    const sb = nvSignOf(b), sv = nvSignOf(v);
    if (sb < 0 || sv < 0) throw nvLogOfNegative(range);
    if (sb === 0 || sv === 0) throw new SqlError("cannot take logarithm of zero", "argument", range);
    /* log(Inf, Inf) is Inf / Inf; log(Inf, x) is 0; log(b, Inf) is Inf */
    if (b === "Infinity") return v === "Infinity" ? "NaN" : "0";
    return "Infinity";
  }
  const base = nvDec(b), x = nvDec(v);
  /* ln_var raises for zero and negative input, the number's before the base's */
  for (const d of [base, x]) if (d.u <= 0n) nvLnVar(d, 0, range);
  const baseDweight = nvEstimateLnDweight(base), xDweight = nvEstimateLnDweight(x), dweight = xDweight - baseDweight;
  const rscale = nvClamp(Math.max(NV_MIN_SIG_DIGITS - dweight, base.s, x.s), 0, NV_MAX_DISPLAY_SCALE);
  const lnBase = nvLnVar(base, Math.max(rscale + dweight - baseDweight + 8, 0), range);
  const lnX = nvLnVar(x, Math.max(rscale + dweight - xDweight + 8, 0), range);
  return nvText(nvDiv(lnX, lnBase, rscale));
}
/** power(a, b) of two numerics' texts (numeric_power). */
export function numericPower(a, b, range) {
  if (nvSpecial(a) || nvSpecial(b)) return nvSpecialPower(a, b, range);
  const base = nvDec(a), e = nvDec(b);
  if (base.u === 0n && e.u < 0n) throw new SqlError("zero raised to a negative power is undefined", "argument", range);
  return nvText(nvPowerVar(base, e, range));
}

/** power with NaN or an infinity: POSIX pow's rules, as numeric_power follows them. */
function nvSpecialPower(a, b, range) {
  const isOne = (v) => !nvSpecial(v) && nvCmp(nvDec(v), NV_ONE) === 0;
  const isZero = (v) => !nvSpecial(v) && nvDec(v).u === 0n;
  /* NaN ^ 0 and 1 ^ NaN are 1; anything else with a NaN is NaN */
  if (a === "NaN") return isZero(b) ? "1" : "NaN";
  if (b === "NaN") return isOne(a) ? "1" : "NaN";
  const s1 = nvSignOf(a), s2 = nvSignOf(b);
  /* numeric_is_integral: an infinity counts as a whole number */
  const integral = (v) => (nvSpecial(v) ? v !== "NaN" : nvCmp(nvAt(nvDec(v), 0, "down"), nvDec(v)) === 0);
  if (s1 === 0 && s2 < 0) throw new SqlError("zero raised to a negative power is undefined", "argument", range);
  if (s1 < 0 && !integral(b)) throw new SqlError("a negative number raised to a non-integer power yields a complex result", "argument", range);
  if (isOne(a) || s2 === 0) return "1";
  if (s1 === 0 && s2 > 0) return "0";
  if (nvSpecial(b)) {
    if (!nvSpecial(a) && nvCmp(nvDec(a), { u: -1n, s: 0 }) === 0) return "1";
    /* |a| > 1 with +Infinity, or |a| < 1 with -Infinity, is Infinity; the other two are 0 */
    const big = nvSpecial(a) ? true : nvCmp({ u: nvAbs(nvDec(a).u), s: nvDec(a).s }, NV_ONE) > 0;
    return big === s2 > 0 ? "Infinity" : "0";
  }
  if (a === "Infinity") return s2 > 0 ? "Infinity" : "0";
  /* -Infinity: 0 for a negative power, -Infinity for an odd whole one, Infinity otherwise */
  if (s2 < 0) return "0";
  return !nvSpecial(b) && integral(b) && (nvAt(nvDec(b), 0, "down").u & 1n) === 1n ? "-Infinity" : "Infinity";
}
