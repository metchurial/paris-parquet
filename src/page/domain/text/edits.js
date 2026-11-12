// Edits of a text, pure: the small edits that make one text into another, a list of edits applied to a text, and where
// a position of the text goes when edits are applied. The SQL editor's text (the port in application/ports) is
// edited and listened to in these edits, whichever text model keeps it.
//
// An edit is `{ at, remove, insert }`: `remove` UTF-16 units from index `at`, then `insert` typed there (the editor's
// indexes, which count a character outside the Basic Multilingual Plane as two). A list of edits applies in order, each
// at an index of the text the edits before it left.

/**
 * @typedef {{ at: number, remove?: number, insert?: string }} TextEdit
 */

/**
 * Returns the edits that make text `a` into text `b`, the last place first, so that each one's index holds in `a` and
 * in the text the edits before it left alike. The common start and end are kept. Between them, when the lines are as
 * many on both sides (commenting or uncommenting lines, indenting them, a replace over many of them), each line is
 * matched with its counterpart and only what differs in it is replaced, so uncommenting 2,000 lines is 2,000 small
 * edits, not the whole text removed and typed again. Otherwise what lies between is one edit. No edit for equal texts.
 *
 * @param {string} a
 * @param {string} b
 * @returns {{ at: number, remove: number, insert: string }[]}
 */
export function textEdits(a, b) {
  a = String(a);
  b = String(b);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  if (start === a.length - end && start === b.length - end) return [];
  const whole = [{ at: start, remove: a.length - start - end, insert: b.slice(start, b.length - end) }];
  /* out to whole lines: their start lies in the common start, their end in the common end, so both texts agree there */
  /* (lastIndexOf reads a negative index as 0, so a change from the text's first character is said apart) */
  const from = start > 0 ? a.lastIndexOf("\n", start - 1) + 1 : 0;
  const lineEnd = a.indexOf("\n", a.length - end);
  const keep = lineEnd < 0 ? 0 : a.length - lineEnd;
  const linesA = a.slice(from, a.length - keep).split("\n"), linesB = b.slice(from, b.length - keep).split("\n");
  if (linesA.length < 2 || linesA.length !== linesB.length) return whole;
  const edits = [];
  let at = from;
  for (let i = 0; i < linesA.length; i++) {
    const x = linesA[i], y = linesB[i];
    if (x !== y) {
      let p = 0;
      while (p < x.length && p < y.length && x[p] === y[p]) p++;
      let q = 0;
      while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
      edits.push({ at: at + p, remove: x.length - p - q, insert: y.slice(p, y.length - q) });
    }
    at += x.length + 1;
  }
  return edits.reverse();
}

/**
 * Returns `text` with `edits` applied, in order.
 *
 * @param {string} text
 * @param {TextEdit[]} edits
 * @returns {string}
 * @throws {RangeError} if an edit lies outside the text it applies to
 */
export function applyEdits(text, edits) {
  let out = String(text);
  for (const e of edits) {
    const remove = e.remove || 0;
    if (!(e.at >= 0 && e.at + remove <= out.length)) throw new RangeError("an edit at " + e.at + " removing " + remove + " lies outside a text of " + out.length);
    out = out.slice(0, e.at) + (e.insert || "") + out.slice(e.at + remove);
  }
  return out;
}

/**
 * Returns where `position` of a text is once `edits` are applied to it, in order: a position before an edit stays, one
 * after it moves by what the edit added or took away, and one inside a removed stretch goes to the end of what was
 * typed in its place. Text typed exactly at the position goes after it with `bias` "before" (a caret stays where it
 * was), and before it with "after".
 *
 * @param {number} position
 * @param {TextEdit[]} edits
 * @param {"before" | "after"} [bias]
 * @returns {number}
 */
export function mapPosition(position, edits, bias = "before") {
  let p = position;
  for (const e of edits) {
    const remove = e.remove || 0, insert = (e.insert || "").length;
    if (p < e.at || (p === e.at && (remove > 0 || bias === "before"))) continue;
    p = p >= e.at + remove ? p - remove + insert : e.at + insert;
  }
  return p;
}
