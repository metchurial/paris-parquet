// Slices of hash buckets (the key-first memo, phase K item 3): phase K counts what each of the 1,024 buckets of key
// hashes holds, and packing the buckets into slices that each fit the budget gives the exact number of passes before
// any payload is read. An aggregate's slice is a set of groups; a join's is a set of keys on both sides, so a key's
// rows meet in the one pass that holds its bucket.

/**
 * Packs buckets of the given sizes into as few slices as each hold at most `capacity`, the largest first, each into the
 * lightest slice so far (longest processing time first).
 * @param {ArrayLike<number>} sizes per bucket
 * @param {number} capacity
 * @param {number} maxSlices the most passes a query may take
 * @returns {{table: Uint16Array, P: number, total: number, load: Float64Array} | null} each bucket's slice and the
 *   slices' loads, or null when a bucket alone, or the whole, does not fit in maxSlices slices
 */
export function packBuckets(sizes, capacity, maxSlices) {
  let total = 0;
  const order = [];
  for (let b = 0; b < sizes.length; b++) if (sizes[b] > 0) { order.push(b); total += sizes[b]; }
  order.sort((x, y) => sizes[y] - sizes[x]);
  if (order.length && sizes[order[0]] > capacity) return null;
  for (let P = Math.max(2, Math.ceil(total / capacity)); P <= maxSlices; P++) {
    const load = new Float64Array(P), table = new Uint16Array(sizes.length);
    let fits = true;
    for (const b of order) {
      let k = 0;
      for (let j = 1; j < P; j++) if (load[j] < load[k]) k = j;
      load[k] += sizes[b];
      table[b] = k;
      if (load[k] > capacity) { fits = false; break; }
    }
    if (fits) return { table, P, total, load };
  }
  return null;
}
