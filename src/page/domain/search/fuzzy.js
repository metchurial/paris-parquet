// Fuzzy matching for the page's search, of the fzf family: a query matches a text when its characters appear in
// it in order (a subsequence), and the match is scored by where they fall. Each character matched scores, a gap costs
// (its start more than its length), and a character at a word's start, a camelCase or snake_case start, or right after
// the one before scores a bonus; a text the query begins is worth more, and one it equals more still. A word of five
// letters or more that does not match may still match with one edit (a letter left out, one too many, one wrong, or two
// swapped), for less. What the person opened before is worth a little more (frecency).
//
// It runs on the main thread on every keystroke, over every entry the page has listed: an entry's lower-cased fields
// and words are made once, when it is indexed (`fuzzyEntry`), and an entry is checked as a subsequence (a few indexOf
// calls) before it is scored. The budget is 30 ms for 10,000 entries (tests/unit/page/domain/search).

const FZ_MATCH = 16, FZ_GAP_START = -3, FZ_GAP_EXT = -1;
const FZ_BOUNDARY = 8, FZ_CAMEL = 7, FZ_CONSECUTIVE = 4, FZ_FIRST_MULT = 2;
const FZ_PREFIX = 24, FZ_EXACT = 48;
/** What a match with one edit keeps of its score. */
const FZ_TYPO_KEEP = 0.55;
/** A word must be this long for a typo in it to be forgiven. */
export const FZ_TYPO_MIN = 5;

/* character classes: 0 delimiter or space, 1 lower, 2 upper, 3 digit, 4 anything else */
function fzClass(code) {
  if (code >= 97 && code <= 122) return 1;
  if (code >= 65 && code <= 90) return 2;
  if (code >= 48 && code <= 57) return 3;
  if (code === 32 || code === 95 || code === 45 || code === 46 || code === 47 || code === 58 || code === 44 || code === 59 || code === 124 || code === 9) return 0;
  return code > 127 ? 1 : 4;
}
/** The bonus a character of class `cur` gets after one of class `prev`. */
function fzBonus(prev, cur) {
  if (cur === 0) return 0;
  if (prev === 0 || prev === 4) return FZ_BOUNDARY;
  if ((prev === 1 && cur === 2) || (prev !== 3 && cur === 3)) return FZ_CAMEL;
  return 0;
}

/**
 * Scores `q` (lower-cased) against `text`, whose lower-cased form is `lc`: null when `q` is not a subsequence of it,
 * else its score and the positions matched.
 * @param {string} q
 * @param {string} text
 * @param {string} [lc]
 * @returns {{ score: number, positions: number[] } | null}
 */
export function fuzzyScore(q, text, lc = text.toLowerCase()) {
  const m = q.length, n = lc.length;
  if (!m) return { score: 0, positions: [] };
  if (m > n) return null;
  /* forward: where the first subsequence ends */
  let pi = 0, end = -1;
  for (let i = 0; i < n; i++) {
    if (lc.charCodeAt(i) === q.charCodeAt(pi) && ++pi === m) { end = i + 1; break; }
  }
  if (end < 0) return null;
  /* backward from there: the latest start, so the match is as tight as it can be */
  let start = end - 1;
  pi = m - 1;
  for (let i = end - 1; i >= 0; i--) {
    if (lc.charCodeAt(i) === q.charCodeAt(pi)) {
      if (--pi < 0) { start = i; break; }
    }
  }
  /* a match at a word's start is often a better one than the tightest: the first occurrence of the query's first
     character at a boundary, if a subsequence starts there, is scored too, and the better of the two kept */
  const a = fzScoreSpan(q, text, lc, start, end);
  let best = a;
  const c0 = q.charCodeAt(0);
  for (let i = 0; i <= n - m; i++) {
    if (i === start || lc.charCodeAt(i) !== c0) continue;
    if (i > 0 && fzBonus(fzClass(text.charCodeAt(i - 1)), fzClass(text.charCodeAt(i))) < FZ_BOUNDARY) continue;
    const b = fzScoreFrom(q, text, lc, i);
    if (b && b.score > best.score) best = b;
    break;
  }
  if (lc.startsWith(q)) best.score += m === n ? FZ_EXACT : FZ_PREFIX;
  return best;
}

/** The score of the greedy match of `q` from `from`, or null when it does not match from there. */
function fzScoreFrom(q, text, lc, from) {
  let pi = 0;
  for (let i = from; i < lc.length; i++) if (lc.charCodeAt(i) === q.charCodeAt(pi) && ++pi === q.length) return fzScoreSpan(q, text, lc, from, i + 1);
  return null;
}

/** fzf's calculateScore over [start, end): every character either matches the next of `q` or is a gap. */
function fzScoreSpan(q, text, lc, start, end) {
  let pi = 0, score = 0, inGap = false, consecutive = 0, firstBonus = 0;
  let prev = start > 0 ? fzClass(text.charCodeAt(start - 1)) : 0;
  const positions = [];
  for (let i = start; i < end; i++) {
    const cls = fzClass(text.charCodeAt(i));
    if (pi < q.length && lc.charCodeAt(i) === q.charCodeAt(pi)) {
      positions.push(i);
      score += FZ_MATCH;
      let bonus = fzBonus(prev, cls);
      if (consecutive === 0) firstBonus = bonus;
      else {
        if (bonus >= FZ_BOUNDARY && bonus > firstBonus) firstBonus = bonus;
        bonus = Math.max(bonus, firstBonus, FZ_CONSECUTIVE);
      }
      score += pi === 0 ? bonus * FZ_FIRST_MULT : bonus;
      inGap = false;
      consecutive++;
      pi++;
    } else {
      score += inGap ? FZ_GAP_EXT : FZ_GAP_START;
      inGap = true;
      consecutive = 0;
      firstBonus = 0;
    }
    prev = cls;
  }
  return { score, positions };
}

/** Whether `a` and `b` are one edit apart at most (a letter in, out, changed, or two swapped). */
export function fuzzyOneEdit(a, b) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  if (i === la && i === lb) return true;
  if (la === lb) {
    /* one changed, or the two at i swapped */
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return i + 1 < la && a.charCodeAt(i) === b.charCodeAt(i + 1) && a.charCodeAt(i + 1) === b.charCodeAt(i) && a.slice(i + 2) === b.slice(i + 2);
  }
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/**
 * The words of a text, lower-cased, cut at spaces, punctuation and camelCase starts: what a typo is forgiven against.
 * @param {string} text
 */
export function fuzzyWords(text) {
  const out = [];
  for (const part of String(text).split(/[^A-Za-z0-9\u0080-￿]+/)) {
    if (!part) continue;
    out.push(part.toLowerCase());
    const camel = part.split(/(?<=[a-z0-9])(?=[A-Z])/);
    if (camel.length > 1) for (const c of camel) out.push(c.toLowerCase());
  }
  return out;
}

/**
 * An entry made ready to be matched: its fields lower-cased and its words cut once. `fields` are what it is found by,
 * the first (its label) worth the most.
 * @template T
 * @param {T} item
 * @param {string[]} fields
 * @returns {{ item: T, fields: string[], lc: string[], words: string[] }}
 */
export function fuzzyEntry(item, fields) {
  const fs = fields.filter((f) => f !== null && f !== undefined && f !== "").map(String);
  return { item, fields: fs, lc: fs.map((f) => f.toLowerCase()), words: [...new Set(fs.flatMap(fuzzyWords))] };
}

/** How far apart a word's characters may fall in a text and still match: a few times its length. */
const FZ_SPREAD_MAX = (n) => n * 4 + 8;

/** How much of a field's score counts, by its place: the label whole, the rest (path, synonyms) less. */
const FZ_FIELD_WEIGHT = [1, 0.8, 0.7, 0.6];

/** One query word's best score over an entry's fields, with the field and positions; null when none matches. */
function fzToken(t, e) {
  let best = null;
  for (let f = 0; f < e.lc.length; f++) {
    const lc = e.lc[f];
    /* the cheap test first: is it a subsequence at all */
    let at = -1, ok = true;
    for (let i = 0; i < t.length; i++) { at = lc.indexOf(t[i], at + 1); if (at < 0) { ok = false; break; } }
    if (!ok) continue;
    const s = fuzzyScore(t, e.fields[f], lc);
    /* scattered over a long text, a subsequence says nothing: a sentence holds most short words that way */
    if (!s || s.positions[s.positions.length - 1] - s.positions[0] + 1 > FZ_SPREAD_MAX(t.length)) continue;
    const score = s.score * (FZ_FIELD_WEIGHT[f] ?? 0.5);
    if (!best || score > best.score) best = { score, field: f, positions: s.positions };
  }
  return best;
}
/** A query word of five letters or more against the entry's words, one edit allowed: a score, or null. */
function fzTypo(t, e) {
  if (t.length < FZ_TYPO_MIN) return null;
  for (const w of e.words) {
    if (w.length < FZ_TYPO_MIN - 1) continue;
    /* the word itself, or the start of it as long as the query: "ordrs" for "orders", "custmer" for "customers" */
    if (fuzzyOneEdit(t, w) || (w.length > t.length && fuzzyOneEdit(t, w.slice(0, t.length))) || (w.length > t.length + 1 && fuzzyOneEdit(t, w.slice(0, t.length + 1)))) {
      return { score: t.length * FZ_MATCH * FZ_TYPO_KEEP, field: -1, positions: [], typo: true };
    }
  }
  return null;
}

/**
 * How much more what the person opened is worth: by how often and how lately (the half-life a week), as a multiple
 * of the score. `seen` is `{ n, at }` for the entry, or nothing; `now` the time to age it from.
 * @param {{ n: number, at: number } | undefined} seen
 * @param {number} now
 */
export function fuzzyFrecency(seen, now) {
  if (!seen || !seen.n) return 1;
  const weeks = Math.max(0, (now - seen.at) / (7 * 86400000));
  return 1 + Math.min(1, Math.log2(1 + seen.n) * 0.25) * Math.pow(0.5, weeks);
}

/**
 * The entries a query matches, best first: every word of the query must match (as a subsequence of a field, or with
 * one typo for a long word). `frecency(item)` gives what the person opened before, by entry, aged from `now`; `limit`
 * how many to keep.
 * @template T
 * @param {string} query
 * @param {{ item: T, fields: string[], lc: string[], words: string[] }[]} entries
 * @param {{ limit?: number, frecency?: (item: T) => ({ n: number, at: number } | undefined), now?: number }} [o]
 * @returns {{ item: T, score: number, field: number, positions: number[], typo: boolean }[]}
 */
export function fuzzySearch(query, entries, o = {}) {
  const tokens = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const now = o.now ?? 0, out = [];
  for (const e of entries) {
    let score = 0, field = -1, positions = [], typo = false, ok = true;
    for (let k = 0; k < tokens.length; k++) {
      const hit = fzToken(tokens[k], e) || fzTypo(tokens[k], e);
      if (!hit) { ok = false; break; }
      score += hit.score;
      if (hit.typo) typo = true;
      if (k === 0) { field = hit.field; positions = hit.positions; }
    }
    if (!ok) continue;
    if (o.frecency) score *= fuzzyFrecency(o.frecency(e.item), now);
    out.push({ item: e.item, score, field, positions, typo });
  }
  out.sort((a, b) => b.score - a.score);
  return o.limit ? out.slice(0, o.limit) : out;
}
