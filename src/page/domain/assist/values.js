// A column's values, kept for prefix lookup while a value is typed: the most frequent first, and, for a column
// with many values, a sorted sample searched by prefix. Case-insensitive and accent-folded, so `'par` finds `París`
// and `'por` finds `Porto`; ranked by frequency, ties broken by length and then the text.
//
// The memory is bounded per column: at most VI_KEEP values (the most frequent), each one string and two numbers.

/** Values a column's index keeps at most. */
export const VI_KEEP = 4096;

/** A text as it is compared while typing: lower case, accents taken off (NFD, combining marks dropped). */
export function assistFold(s) {
  return String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/**
 * An index of a column's values. `values` are [{ value, count }], counts exact or estimated; `total` is the rows the
 * counts are out of (for the share the line says), `complete` whether these are all the values there are, and
 * `tier` which source answered (pg_stats, dictionary, sample, ...).
 * @param {{ value: string | number | boolean, count?: number }[]} values
 * @param {{ total?: number, complete?: boolean, tier?: string, distinct?: number, approx?: boolean }} [about]
 */
export function newValueIndex(values, about = {}) {
  const seen = new Map();
  for (const v of values) {
    if (v.value === null || v.value === undefined) continue;
    const k = String(v.value);
    const had = seen.get(k);
    if (had) had.count += v.count || 0;
    else seen.set(k, { value: v.value, text: k, fold: assistFold(k), count: v.count || 0 });
  }
  const byCount = [...seen.values()].sort(viOrder).slice(0, VI_KEEP);
  const byFold = byCount.slice().sort((a, b) => (a.fold < b.fold ? -1 : a.fold > b.fold ? 1 : 0));
  return {
    byCount, byFold, total: about.total ?? byCount.reduce((n, v) => n + v.count, 0), complete: !!about.complete && seen.size <= VI_KEEP,
    tier: about.tier || "data", distinct: about.distinct ?? seen.size, approx: !!about.approx,
  };
}
/** Most frequent first; then the shorter; then by text. */
function viOrder(a, b) {
  return b.count - a.count || a.text.length - b.text.length || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0);
}

/**
 * The values starting with `prefix` (folded), best first, at most `k`: a binary search of the sorted sample, then
 * the matches by frequency. With no prefix, the most frequent.
 * @param {ReturnType<typeof newValueIndex>} index
 * @param {string} [prefix]
 * @param {number} [k]
 * @returns {{ value: any, text: string, count: number }[]}
 */
export function valueLookup(index, prefix, k = 20) {
  if (!index) return [];
  const p = assistFold(prefix || "");
  if (!p) return index.byCount.slice(0, k);
  const a = index.byFold;
  let lo = 0, hi = a.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid].fold < p) lo = mid + 1; else hi = mid; }
  const hits = [];
  for (let i = lo; i < a.length && a[i].fold.startsWith(p); i++) hits.push(a[i]);
  return hits.sort(viOrder).slice(0, k);
}

/** Another index's values folded into this one (a prefix query's answer into pg_stats'), the larger count kept. */
export function valueIndexMerge(index, values, about = {}) {
  const all = new Map(index.byCount.map((v) => [v.text, { value: v.value, count: v.count }]));
  for (const v of values) {
    const k = String(v.value), had = all.get(k);
    if (!had || (v.count || 0) > had.count) all.set(k, { value: v.value, count: v.count || 0 });
  }
  return newValueIndex([...all.values()], { total: about.total ?? index.total, complete: false, tier: about.tier || index.tier, distinct: index.distinct, approx: index.approx });
}

/** About how many bytes an index holds: its strings (two bytes a character, twice: as written and folded) and per-value overhead. */
export function valueIndexBytes(index) {
  let n = 0;
  for (const v of index.byCount) n += 2 * (v.text.length + v.fold.length) + 64;
  return n + 16 * index.byFold.length;
}
