// The values at a few places of an order, for a percentile: PERCENTILE_CONT and PERCENTILE_DISC in SQL, and the
// builder's median and percentiles. A percentile wants one or two values of the order, not all of it, so a long list
// goes to the order kernels' radix selection (order_select: the rows counted by 16 bits of their order-preserving
// words at a time, only the bucket holding the place kept). A short one is sorted in JS, which is also the oracle.

import { openOrderRanker } from "../../ports/index.js";

/* values below which a JS sort is as fast as selecting in the kernels, an instance opened for it included (measured in
   Chromium and WebKit: tests/bench/kernels/results/select.md) */
export const SELECT_KERNEL_MIN = 16384;

/* one instance serves every percentile of a task (a query's groups, one after another) and is dropped when the task
   ends, which gives its memory back: opening one per group would leave many to the garbage collector at once */
let held = null;

/**
 * The rows at `places` of `vals` in ascending order (a stable sort's), from the order kernels; null where they do not
 * take these values.
 * @param {any[] | Float64Array} vals
 * @param {number[]} places
 * @param {object} type the values' SQL type (core.js)
 * @returns {Uint32Array | null}
 */
export function selectRows(vals, places, type) {
  const n = vals.length;
  /* the values staged, their words and the rows the counting keeps (about 24 bytes a value), and for text its views
     and their ranks (about 80 more): a ceiling, which the instance grows toward only as it needs */
  const bytes = 128 * n + 8 * 1048576;
  if (!held || held.bytes < bytes) {
    const first = !held;
    held = { ranker: openOrderRanker(bytes), bytes };
    if (first) setTimeout(() => { held = null; }, 0);
  }
  return held.ranker ? held.ranker.select([{ rows: vals, type, desc: false, nullsFirst: false }], n, null, places) : null;
}

/**
 * The value at each of `places` of `vals` in the order `cmp` gives (a stable sort's: values that tie in the order they
 * come), each place below vals.length.
 * @param {any[] | Float64Array} vals
 * @param {number[]} places
 * @param {object} type the values' SQL type (core.js), which the kernels order them by as `cmp` does
 * @param {(a: any, b: any) => number} cmp
 * @returns {Map<number, any>} place -> value
 */
export function valuesAt(vals, places, type, cmp) {
  const rows = vals.length >= SELECT_KERNEL_MIN ? selectRows(vals, places, type) : null;
  if (rows) return new Map(places.map((p, i) => [p, vals[rows[i]]]));
  const sorted = Array.prototype.slice.call(vals).sort(cmp);
  return new Map(places.map((p) => [p, sorted[p]]));
}

/** Numbers in PostgreSQL's float order: NaN above every other number and equal to itself. */
export const floatOrder = (x, y) => (x !== x ? (y !== y ? 0 : 1) : y !== y ? -1 : x - y);
