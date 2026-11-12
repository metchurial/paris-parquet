// The order kernels (paris-kernels src/order) as the engine ranks rows: a call's ORDER BY columns are staged into an
// instance of its own exactly as the aggregation kernels stage a column (aggregate.js aggStageColumn), and the kernel
// answers with row numbers. `top` gives a row group's best rows between the bounds, best first (the builder's top-N
// and sorted scroll, whose caller merges the few winners each group sends); `sort` gives every row of a call in order
// (the SQL executor's ORDER BY); `select` gives the rows at a few places of that order (a percentile); `count` is one
// row group's share of a counting pass of radix selection over a whole file (a far jump in a sorted scroll). Every key
// is order-preserving 64-bit words per row (order.h): a number its double's bits, a text its bytes seven at a time,
// or within one call its rank among the call's texts.
//
// Only what the kernel orders exactly as the caller's comparator does is sent: UTF-8 text, and numbers the column
// holds as they are (a key with a page type, the builder's) or that the rows give as JS numbers (a key with a SQL
// type, the executor's, where NaN is a number above every other). Anything else, or text JS reads differently from
// its bytes, gives null: the caller ranks in JS, which stays the oracle.

import { rowsReader } from "../../domain/values/index.js";
import { AGG_DOMAIN, AggDecline, AggFull, AggInstance, aggCuts, aggStageColumn } from "./aggregate.js";
import { KERNEL_STATUS, KERNELS, kernelSays } from "./loader.js";

/* Key (16 bytes) and Top (64 bytes), order.h, as u32 fields */
const ORDER_KEY = { column: 0, flags: 1, upper: 2, lower: 3 };
const ORDER_TOP = { n: 0, sel: 1, selN: 2, nkeys: 3, keys: 4, k: 5, upperTie: 6, lowerTie: 7, reverse: 8, out: 9, rCount: 10, rInside: 11, rDetail: 12 };
/* Pin (16 bytes) and Count (64 bytes), order.h, as u32 fields */
const ORDER_PIN = { column: 0, flags: 1, words: 2, nwords: 3 };
const ORDER_COUNT = { n: 0, sel: 1, selN: 2, nkeys: 3, keys: 4, bits: 5, hist: 6, bounds: 7, gather: 8, gatherCap: 9, rCount: 10 };
const ORDER_DESC = 1, ORDER_NULLS_FIRST = 2, ORDER_NAN_HIGH = 4, ORDER_EXACT = 8;
/* a key with a SQL type orders as PostgreSQL does: NaN above every other number, integers and decimals by value */
const flagsOf = (key) => (key.desc ? ORDER_DESC : 0) | (key.nullsFirst ? ORDER_NULLS_FIRST : 0) | (key.type ? ORDER_NAN_HIGH | ORDER_EXACT : 0);

/**
 * What a column of the page's type `spec` is to the order kernels, or null where only JS orders it: UTF-8 text, or
 * integers and doubles held as they are (the builder compares those by their double, as the kernel does).
 * @param {any} spec
 * @returns {import("./aggregate.js").AggDom | null}
 */
export function orderDomOfSpec(spec) {
  if (!spec || spec.nested) return null;
  if (spec.kind === "string") return spec.utf8 ? { domain: AGG_DOMAIN.text } : null;
  if (spec.kind !== "number" || spec.decimal || !spec.identity) return null;
  return spec.physical === "INT32" || spec.physical === "INT64" ? { domain: AGG_DOMAIN.int } : { domain: AGG_DOMAIN.float };
}

/**
 * What a key of SQL type `type` (application/engine/expressions/core.js) is to the order kernels, read from the JS
 * values the rows give (`rows`, `n` of them), or null where only JS orders it. Small integers, doubles and the temporal
 * types the executor holds as numbers go as doubles; a bigint as an int64 and a numeric as its unscaled integer at one
 * scale (its type's, or for a numeric without one the most decimals its values show), which the kernel orders exactly.
 * A value neither holds (a fraction where an integer was wanted, numeric's NaN or infinities, more digits than 64 bits
 * keep) makes the call decline.
 * @param {any} type
 * @param {any} [rows]
 * @param {number} [n]
 * @returns {import("./aggregate.js").AggDom | null}
 */
export function orderDomOfType(type, rows, n = 0) {
  switch (type && type.t) {
    case "smallint": case "int": case "float": case "double": case "date": case "timestamp": case "time":
      return { domain: AGG_DOMAIN.float, values: true };
    case "bigint": return { domain: AGG_DOMAIN.int, values: true };
    case "decimal": {
      const scale = type.s ?? (rows ? decimalsShown(rows, n) : null);
      return scale === null ? null : { domain: AGG_DOMAIN.dec, scale, values: true };
    }
    case "string": return { domain: AGG_DOMAIN.text, values: true };
    default: return null;
  }
}

/* the most digits after the point that a numeric's values show (texts, integers or BigInts), or null for a value
   written otherwise (an exponent, a fraction held as a double, NaN or an infinity), which JS orders */
function decimalsShown(rows, n) {
  const read = rowsReader(rows);
  let most = 0;
  for (let i = 0; i < n; i++) {
    const v = read(i);
    if (v === null || v === undefined || typeof v === "bigint" || (typeof v === "number" && Number.isSafeInteger(v))) continue;
    if (typeof v !== "string" || !/^[+-]?\d*\.?\d*$/.test(v)) return null;
    const dot = v.indexOf(".");
    if (dot >= 0 && v.length - dot - 1 > most) most = v.length - dot - 1;
  }
  return most;
}

/**
 * Empty buckets for a counting pass: 65,536 counts, and each bucket's least and greatest word as u32 pairs (low half
 * first), the least starting above every word.
 * @returns {import("../../application/ports/order-kernel.js").OrderBuckets}
 */
export function orderBuckets() {
  return { hist: new Uint32Array(65536), lo: new Uint32Array(131072).fill(0xffffffff), hi: new Uint32Array(131072) };
}

/* one call's buckets (counts at u32 index h, then the least words and the greatest at u32 index b) into a pass's */
function mergeBuckets(into, r, h, b) {
  const { hist, lo, hi } = into;
  for (let k = 0; k < 65536; k++) {
    const c = r[h + k];
    if (!c) continue;
    hist[k] += c;
    const l = b + 2 * k, g = b + 131072 + 2 * k, x = 2 * k;
    if (r[l + 1] < lo[x + 1] || (r[l + 1] === lo[x + 1] && r[l] < lo[x])) { lo[x] = r[l]; lo[x + 1] = r[l + 1]; }
    if (r[g + 1] > hi[x + 1] || (r[g + 1] === hi[x + 1] && r[g] > hi[x])) { hi[x] = r[g]; hi[x + 1] = r[g + 1]; }
  }
}

/** A key's domain over a call of `n` rows: from its SQL type (the executor's) or its page type (the builder's). */
const orderDomOf = (key, n) => (key.type ? orderDomOfType(key.type, key.rows, n) : orderDomOfSpec(key.spec));

/**
 * A ranker (application/ports/order-kernel.js) in an instance of its own whose arena may hold `bytes`, or null where
 * the kernels cannot run here or are switched off (KERNELS.off, KERNELS.orderOff). Dropping it gives the memory back.
 * @param {number} bytes
 * @returns {KernelOrder | null}
 */
export function openKernelOrder(bytes) {
  if (KERNELS.off || KERNELS.orderOff) return null;
  const inst = AggInstance.open(bytes);
  if (inst) inst.kernel = "order";
  return inst ? new KernelOrder(inst) : null;
}

/* a ranking call the kernels did not make, said once per call (a row group's): the null that sends its rows to JS */
function orderRefused(status, why) {
  kernelSays("order", status, why, "JavaScript ranks these rows");
  return null;
}

/** Ranking in an instance of its own (AggInstance.open), sized from the memory budget and dropped when done. */
export class KernelOrder {
  /** @param {import("./aggregate.js").AggInstance} inst */
  constructor(inst) {
    this.inst = inst;
  }

  /**
   * The best `k` rows of rows [0, n) (those in `index` when given) between the bounds, best first, and how many rows
   * lie between them. Null where the kernel declines (JS ranks them).
   * @param {import("../../application/ports/order-kernel.js").OrderKey[]} keys
   * @param {number} n
   * @param {Int32Array | Uint32Array | null} index ascending row numbers
   * @param {number} k
   * @param {import("../../application/ports/order-kernel.js").OrderBound | null} [upper]
   * @param {import("../../application/ports/order-kernel.js").OrderBound | null} [lower]
   * @param {boolean} [reverse] rows that tie on every key come last first, and a row's position is n - 1 - its number
   * @returns {{rows: Uint32Array, inside: number} | null}
   */
  top(keys, n, index, k, upper, lower, reverse = false) {
    return this.rank("order_top", keys, n, index, k, upper || null, lower || null, reverse);
  }

  /**
   * The first `k` rows of rows [0, n) (those in `index` when given) in order, rows that tie on every key in the order
   * they come. Null where the kernel declines (JS sorts them).
   * @param {import("../../application/ports/order-kernel.js").OrderKey[]} keys
   * @param {number} n
   * @param {Int32Array | Uint32Array | null} index ascending row numbers
   * @param {number} k
   * @returns {{rows: Uint32Array, inside: number} | null}
   */
  sort(keys, n, index, k) {
    return this.rank("order_sort", keys, n, index, k, null, null, false);
  }

  /**
   * The row at each of `places` in the order of rows [0, n) (those in `index` when given), as order_sort would put
   * them, found by counting rather than sorting. Null where the kernel declines (JS sorts them).
   * @param {import("../../application/ports/order-kernel.js").OrderKey[]} keys
   * @param {number} n
   * @param {Int32Array | Uint32Array | null} index ascending row numbers
   * @param {number[]} places each below the rows ranked
   * @returns {Uint32Array | null}
   */
  select(keys, n, index, places) {
    const got = this.rank("order_select", keys, n, index, places.length, null, null, false, places);
    return got ? got.rows : null;
  }

  /** Empty buckets for a counting pass (orderBuckets). */
  buckets() {
    return orderBuckets();
  }

  /**
   * One call's share of a counting pass of radix selection (order.h Count): of rows [0, n) (those in `index`), those
   * whose words begin with the pins, how many; with `into`, how the next 16 bits of their next word fall and each
   * bucket's least and greatest word, merged into it; with `gather`, which rows they are. Null where the kernel declines.
   * @param {import("../../application/ports/order-kernel.js").OrderKey[]} keys every key up to the one being counted
   * @param {number} n
   * @param {Int32Array | Uint32Array | null} index ascending row numbers
   * @param {import("../../application/ports/order-kernel.js").OrderPins} pins
   * @param {import("../../application/ports/order-kernel.js").OrderBuckets | null} into
   * @param {number} [gather] at most how many rows to gather (0: none)
   * @returns {{count: number, rows: Uint32Array | null} | null}
   */
  count(keys, n, index, pins, into, gather = 0) {
    const doms = keys.map((key) => orderDomOf(key, n));
    if (doms.some((d) => !d)) return null;
    const cuts = new Set();
    for (let j = 0; j < keys.length; j++) if (!doms[j].values) aggCuts(cuts, keys[j].rows, n);
    if (cuts.size) return null;
    const inst = this.inst, nk = keys.length;
    try {
      const desc = inst.block(16 * nk), cp = inst.block(64), cols = inst.block(64 * nk);
      const h = into ? inst.block(4 * 65536) : 0, bd = into ? inst.block(16 * 65536) : 0, g = gather ? inst.block(4 * gather) : 0;
      for (let j = 0; j < nk; j++) {
        const c = cols + 64 * j;
        aggStageColumn(inst, c, keys[j].rows, doms[j], 0, n);
        const words = pins.words[j] || [];
        const fixed = j === nk - 1 && pins.bits ? [...words, pins.partial] : words;
        const w = inst.put(BigUint64Array.from(fixed.length ? fixed : [0n]));
        const u32 = inst.arena.u32(), i = (desc >> 2) + 4 * j;
        u32[i + ORDER_PIN.column] = c;
        u32[i + ORDER_PIN.flags] = flagsOf(keys[j]);
        u32[i + ORDER_PIN.words] = w;
        u32[i + ORDER_PIN.nwords] = words.length;
      }
      const sel = index ? inst.put(index instanceof Uint32Array ? index : new Uint32Array(index.buffer, index.byteOffset, index.length)) : 0;
      const u32 = inst.arena.u32(), i = cp >> 2;
      u32.fill(0, i, i + 16);
      u32[i + ORDER_COUNT.n] = n;
      u32[i + ORDER_COUNT.sel] = sel;
      u32[i + ORDER_COUNT.selN] = index ? index.length : 0;
      u32[i + ORDER_COUNT.nkeys] = nk;
      u32[i + ORDER_COUNT.keys] = desc;
      u32[i + ORDER_COUNT.bits] = pins.bits;
      u32[i + ORDER_COUNT.hist] = h;
      u32[i + ORDER_COUNT.bounds] = bd;
      u32[i + ORDER_COUNT.gather] = g;
      u32[i + ORDER_COUNT.gatherCap] = gather;
      const status = inst.ex.order_count(cp);
      if (status !== KERNEL_STATUS.ok) return orderRefused(status, "order_count refused " + n + " rows");
      const r = inst.arena.u32(), count = r[i + ORDER_COUNT.rCount];
      if (into && count) mergeBuckets(into, r, h >> 2, bd >> 2);
      return { count, rows: gather ? inst.arena.copyOut(Uint32Array, g, count) : null };
    } catch (e) {
      /* a full arena was said where it was found (kernelAggRefusal); a value the kernels do not take is said here */
      if (e instanceof AggDecline) return orderRefused(KERNEL_STATUS.decline, e.message);
      if (e instanceof AggFull) return null;
      throw e;
    } finally {
      inst.unstage();
    }
  }

  /** One call of `fn` (order_top, order_sort or order_select) over the keys staged as Columns; `places` fills `out` first. */
  rank(fn, keys, n, index, k, upper, lower, reverse, places = null) {
    const doms = keys.map((key) => orderDomOf(key, n));
    if (doms.some((d) => !d)) return null;
    const cuts = new Set();
    for (let j = 0; j < keys.length; j++) if (!doms[j].values) aggCuts(cuts, keys[j].rows, n);
    if (cuts.size) return null;
    const inst = this.inst, total = index ? index.length : n, keep = places ? k : Math.max(0, Math.min(k, total));
    try {
      const nk = keys.length;
      const desc = inst.block(16 * nk), top = inst.block(64), out = inst.block(4 * Math.max(1, keep));
      const cols = inst.block(64 * nk * (1 + (upper ? 1 : 0) + (lower ? 1 : 0)));
      let at = cols;
      for (let j = 0; j < nk; j++) {
        const key = keys[j], c = at;
        at += 64;
        aggStageColumn(inst, c, key.rows, doms[j], 0, n);
        let up = 0, lo = 0;
        if (upper) { up = at; at += 64; aggStageColumn(inst, up, [upper.values[j]], { ...doms[j], values: true }, 0, 1); }
        if (lower) { lo = at; at += 64; aggStageColumn(inst, lo, [lower.values[j]], { ...doms[j], values: true }, 0, 1); }
        const u32 = inst.arena.u32(), i = (desc >> 2) + 4 * j;
        u32[i + ORDER_KEY.column] = c;
        u32[i + ORDER_KEY.flags] = flagsOf(key);
        u32[i + ORDER_KEY.upper] = up;
        u32[i + ORDER_KEY.lower] = lo;
      }
      const sel = index ? inst.put(index instanceof Uint32Array ? index : new Uint32Array(index.buffer, index.byteOffset, index.length)) : 0;
      if (places) inst.arena.u32().set(places, out >> 2);
      const u32 = inst.arena.u32(), i = top >> 2;
      u32.fill(0, i, i + 16);
      u32[i + ORDER_TOP.n] = n;
      u32[i + ORDER_TOP.sel] = sel;
      u32[i + ORDER_TOP.selN] = index ? index.length : 0;
      u32[i + ORDER_TOP.nkeys] = nk;
      u32[i + ORDER_TOP.keys] = desc;
      u32[i + ORDER_TOP.k] = keep;
      u32[i + ORDER_TOP.upperTie] = upper ? upper.tie : 0;
      u32[i + ORDER_TOP.lowerTie] = lower ? lower.tie : 0;
      u32[i + ORDER_TOP.reverse] = reverse ? 1 : 0;
      u32[i + ORDER_TOP.out] = out;
      /* text JS reads differently, an arena too small or inputs the kernel will not take: JS ranks these rows */
      const status = inst.ex[fn](top);
      if (status !== KERNEL_STATUS.ok) return orderRefused(status, fn + " refused " + n + " rows, " + keep + " kept");
      const r = inst.arena.u32();
      return { rows: inst.arena.copyOut(Uint32Array, out, r[i + ORDER_TOP.rCount]), inside: r[i + ORDER_TOP.rInside] };
    } catch (e) {
      /* a full arena was said where it was found (kernelAggRefusal); a value the kernels do not take is said here */
      if (e instanceof AggDecline) return orderRefused(KERNEL_STATUS.decline, e.message);
      if (e instanceof AggFull) return null;
      throw e;
    } finally {
      inst.unstage();
    }
  }
}
