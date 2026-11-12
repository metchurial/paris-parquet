/**
 * The order kernels (paris-kernels src/order) as the engine ranks with them: a ranker over one call's ORDER BY columns
 * at a time (a row group's for the builder, a relation's for the SQL executor), in an instance of its own. Bootstrap
 * installs the kernels' implementation (infrastructure/kernels/order.js); where none is installed, or it gives null,
 * the engine ranks in JavaScript.
 */

/**
 * One ORDER BY key of a call: the column's rows over the call and its type, and how it sorts in the order wanted. The
 * type is the column's page type (`spec`, the builder's: its comparator's order) or a SQL type (`type`, the executor's:
 * PostgreSQL's order, where NaN is a number above every other, read from the JS values the rows give).
 * @typedef {{ rows: any, spec?: object, type?: object, desc: boolean, nullsFirst: boolean }} OrderKey
 */

/**
 * A bound on the rows a call keeps: the bound row's value under each key, and `tie`, the first row of the call that a
 * row tying it on every key does not come before (an upper bound) or does come after (a lower bound).
 * @typedef {{ values: unknown[], tie: number }} OrderBound
 */

/**
 * What a counting pass of radix selection has fixed so far (domain/statistics/radix.js wordSelect): the words of each
 * key's value (order-preserving 64-bit words, paris-kernels src/order/order.h), the last key's whole ones, and the top `bits`
 * bits of its next word, `partial`.
 * @typedef {{ words: bigint[][], bits: number, partial: bigint }} OrderPins
 */

/**
 * What a counting pass gathers over its calls: how many rows fall in each bucket of the next 16 bits, and each
 * bucket's least and greatest word, as u32 pairs (low half first). infrastructure/kernels/order.js orderBuckets makes
 * an empty one.
 * @typedef {{ hist: Uint32Array, lo: Uint32Array, hi: Uint32Array }} OrderBuckets
 */

/**
 * Ranks calls in one kernel instance. `top` answers the best `k` rows of rows [0, n) (those in `index`) strictly
 * between the bounds, best first, and how many rows lie between them; `sort` the first `k` of those rows in order;
 * `select` the row at each of `places` in that order; `count` one call's share of a counting pass (merging into
 * `into` how the next 16 bits fall, or gathering up to `gather` rows). Each gives null where the kernels do not order these
 * columns exactly as the caller's comparator does.
 * @typedef {{
 *   top(keys: OrderKey[], n: number, index: Int32Array | Uint32Array | null, k: number, upper?: OrderBound | null, lower?: OrderBound | null): { rows: Uint32Array, inside: number } | null,
 *   sort(keys: OrderKey[], n: number, index: Int32Array | Uint32Array | null, k: number): { rows: Uint32Array, inside: number } | null,
 *   select(keys: OrderKey[], n: number, index: Int32Array | Uint32Array | null, places: number[]): Uint32Array | null,
 *   count(keys: OrderKey[], n: number, index: Int32Array | Uint32Array | null, pins: OrderPins, into: OrderBuckets | null, gather?: number): { count: number, rows: Uint32Array | null } | null,
 *   buckets(): OrderBuckets
 * }} OrderRanker
 */

const installed = { open: /** @type {((bytes: number) => OrderRanker | null) | null} */ (null) };

/**
 * Installs how a ranker is made (bootstrap does, with the kernels').
 * @param {((bytes: number) => OrderRanker | null) | null} open makes a ranker whose instance may hold `bytes`, or null
 */
export function installOrderRanker(open) {
  installed.open = open;
}

/**
 * A ranker whose instance may hold `bytes`, or null: none installed, or the kernels cannot run here.
 * @param {number} bytes
 * @returns {OrderRanker | null}
 */
export function openOrderRanker(bytes) {
  return installed.open ? installed.open(bytes) : null;
}
