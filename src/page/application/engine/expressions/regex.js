// PostgreSQL's regular expressions (the ~ operators, SIMILAR TO, and the regexp_ functions), run by JavaScript's own
// RegExp.
//
// One mechanism: a pattern is read in PostgreSQL's language (an ARE, "advanced regular expression") into a tree and
// written as a JavaScript RegExp that accepts the same strings, or refused by name where the two languages part.
// Whether a string matches does not depend on which match an engine prefers, so `~` is that RegExp's test. A match's
// text does (regexp_replace, regexp_match, substring): there the RegExp only answers whether a piece of the pattern
// matches a span exactly, and `pgMatcher` makes PostgreSQL's choices of span itself (see it), checked against
// PostgreSQL 18.6 on thousands of random patterns and strings.
//
// What PostgreSQL 18.6 does, measured in a UTF8 database with the builtin C.UTF-8 locale (the oracle's): `.` and a
// negated bracket match a newline; `^` and `$` hold at the ends of the string only; \w is [[:alnum:]_], where alnum is a
// letter (Unicode's Alphabetic) or an ASCII digit, and \d is an ASCII digit; \s is Unicode's White_Space; [[:upper:]]
// and [[:lower:]] are Unicode's Uppercase and Lowercase; [[:blank:]] is a space or a tab; ~* folds case one character
// at a time ('ß' is not 'SS'). \b is a backspace and \B a backslash, \y a word boundary and \m, \M a word's start, end.

const RX_WORD = "\\p{Alphabetic}0-9_";
const RX_IN_CLASS = { d: "0-9", D: "\\D", w: RX_WORD, s: "\\p{White_Space}" };
const RX_CLASS = { d: "[0-9]", D: "[^0-9]", w: "[" + RX_WORD + "]", W: "[^" + RX_WORD + "]", s: "\\p{White_Space}", S: "\\P{White_Space}" };
const RX_NAMED = {
  alpha: "\\p{Alphabetic}", digit: "0-9", alnum: "\\p{Alphabetic}0-9", upper: "\\p{Uppercase}", lower: "\\p{Lowercase}",
  space: "\\p{White_Space}", xdigit: "0-9A-Fa-f", blank: " \\t", word: RX_WORD,
};
const RX_AT_START = "(?<![" + RX_WORD + "])(?=[" + RX_WORD + "])", RX_AT_END = "(?<=[" + RX_WORD + "])(?![" + RX_WORD + "])";
const RX_BOUNDARY = { m: RX_AT_START, M: RX_AT_END, y: "(?:" + RX_AT_START + "|" + RX_AT_END + ")", Y: "(?:(?<=[" + RX_WORD + "])(?=[" + RX_WORD + "])|(?<![" + RX_WORD + "])(?![" + RX_WORD + "]))" };
const RX_CONTROL = { a: 7, b: 8, B: 92, e: 27, f: 12, n: 10, r: 13, t: 9, v: 11 };

/** A pattern construct this reading does not take: the caller refuses it by name. */
export class RegexUnsupported extends Error {
  constructor(construct) {
    super(construct);
    this.construct = construct;
  }
}
/** A pattern PostgreSQL itself rejects: the caller raises PostgreSQL's error (`whole` when the message is all of it). */
export class RegexInvalid extends Error {
  constructor(message, whole) {
    super(message);
    this.whole = !!whole;
  }
}

/* one character as JavaScript reads it literally: inside a class `-` is escaped too */
const rxLiteral = (cp, inClass) => {
  const c = String.fromCodePoint(cp);
  if (/[\\^$.*+?()[\]{}|/]/.test(c) || (inClass && c === "-")) return "\\" + c;
  return cp < 32 || cp === 127 ? "\\u{" + cp.toString(16) + "}" : c;
};

/**
 * An escape at `chars[i]` (the character after the backslash): the code point it stands for, with the index after it,
 * or null for one that is not a character (a class, a boundary, a back reference).
 */
function rxEscapedChar(chars, i) {
  const c = chars[i];
  if (c in RX_CONTROL) return { cp: RX_CONTROL[c], next: i + 1 };
  const hex = (from, min, max) => {
    let j = from;
    while (j < chars.length && j - from < max && /[0-9A-Fa-f]/.test(chars[j])) j++;
    if (j - from < min) throw new RegexInvalid("invalid escape \\ sequence");
    return { cp: Number.parseInt(chars.slice(from, j).join(""), 16), next: j };
  };
  if (c === "x") return hex(i + 1, 1, 8);
  if (c === "u") return hex(i + 1, 4, 4);
  if (c === "U") return hex(i + 1, 8, 8);
  if (c === "c" && i + 1 < chars.length) return { cp: chars[i + 1].codePointAt(0) & 31, next: i + 2 };
  if (c === "0") {
    let j = i + 1;
    while (j < chars.length && j - i < 3 && /[0-7]/.test(chars[j])) j++;
    return { cp: Number.parseInt(chars.slice(i, j).join(""), 8), next: j };
  }
  if (/[A-Za-z0-9]/.test(c)) return null;
  return { cp: c.codePointAt(0), next: i + 1 };
}

/**
 * A bracket expression starting at `chars[i]` (the `[`): its JavaScript class and the index after it. `noNewline`: a
 * negated one does not match a newline (newline-sensitive matching).
 */
function rxBracket(chars, i, noNewline) {
  let j = i + 1, out = "[";
  if (chars[j] === "^") { out += "^"; j++; }
  /* a `]` first in the brackets is a member */
  if (chars[j] === "]") { out += "\\]"; j++; }
  for (; j < chars.length && chars[j] !== "]"; j++) {
    const c = chars[j];
    if (c === "[" && chars[j + 1] === ":") {
      const end = chars.indexOf(":", j + 2);
      if (end < 0 || chars[end + 1] !== "]") throw new RegexInvalid("invalid character class");
      const name = chars.slice(j + 2, end).join("");
      if (!(name in RX_NAMED)) throw new RegexUnsupported("[[:" + name + ":]]");
      out += RX_NAMED[name];
      j = end + 1;
    } else if (c === "[" && (chars[j + 1] === "." || chars[j + 1] === "=")) {
      throw new RegexUnsupported("[[" + chars[j + 1] + " " + chars[j + 1] + "]] collating element");
    } else if (c === "\\") {
      const e = chars[j + 1];
      if (e === undefined) throw new RegexInvalid("invalid escape \\ sequence");
      if (e in RX_IN_CLASS) { out += RX_IN_CLASS[e]; j++; continue; }
      const one = rxEscapedChar(chars, j + 1);
      if (!one) throw new RegexUnsupported("\\" + e + " in a bracket expression");
      out += rxLiteral(one.cp, true);
      j = one.next - 1;
    } else out += c === "-" && chars[j + 1] !== "]" && out !== "[" && out !== "[^" ? "-" : rxLiteral(c.codePointAt(0), true);
  }
  if (j >= chars.length) throw new RegexInvalid("brackets [] not balanced");
  return { text: out + (noNewline && out.startsWith("[^") ? "\\n" : "") + "]", next: j + 1 };
}

/* the options regexp.c reads from a function's flags and a pattern's embedded (?...): case, newline-sensitive matching
   (n and its old name m; p for . and brackets only, w for ^ and $ only; s turns it off), expanded syntax (x; t turns it
   off) and a literal pattern (q); b and e, the basic and extended languages, are not run */
const RX_OPTIONS = {
  i: (o) => { o.fold = true; }, c: (o) => { o.fold = false; }, n: (o) => { o.newline = "n"; }, m: (o) => { o.newline = "n"; },
  p: (o) => { o.newline = "p"; }, w: (o) => { o.newline = "w"; }, s: (o) => { o.newline = null; }, x: (o) => { o.expanded = true; },
  t: (o) => { o.expanded = false; }, q: (o) => { o.quote = true; },
};
/** Applies option letters to `o`; returns the first letter it does not know, or null. */
export function rxOptions(o, letters) {
  for (const l of letters) {
    if (!(l in RX_OPTIONS)) return l;
    RX_OPTIONS[l](o);
  }
  return null;
}

/**
 * A pattern read as PostgreSQL reads it, into a tree: `{ t: "alt", branches }` of `{ t: "seq", items }`, an item being
 * an `atom` (its JavaScript text; `constraint` when it matches no character), a `group` (`cap` its capture number, 0
 * for (?:...), `look` for a lookaround, whose parentheses capture nothing in PostgreSQL), a `quant` (min, max, `lazy`,
 * `fixed` when written {m}) or a `backref`. `options` are a function's flags read by rxOptions (or `true` for case
 * folding alone). Returns the tree, the number of captures, and whether case is folded.
 */
function rxParse(pattern, options) {
  const o = typeof options === "object" && options ? { ...options } : { fold: !!options };
  let text = String(pattern);
  /* the directors: ***= the rest is a literal string, ***: the rest is an ARE */
  if (text.startsWith("***=")) { o.quote = true; text = text.slice(4); }
  else if (!o.quote && text.startsWith("***:")) text = text.slice(4);
  /* embedded options at the very start; b and e (the basic and extended languages) are not run */
  const opts = o.quote ? null : /^\(\?([a-z]+)\)/.exec(text);
  if (opts) {
    const bad = rxOptions(o, opts[1]);
    if (bad) throw new RegexUnsupported("embedded option (?" + bad + ")");
    text = text.slice(opts[0].length);
  }
  if (o.quote) {
    const items = Array.from(text, (c) => ({ t: "atom", js: rxLiteral(c.codePointAt(0)) }));
    return { tree: { t: "alt", branches: [{ t: "seq", items }] }, groups: 0, fold: !!o.fold };
  }
  const fold = !!o.fold, dotNewline = o.newline !== "n" && o.newline !== "p", lineAnchors = o.newline === "n" || o.newline === "w";
  const chars = Array.from(text);
  let i = 0, groups = 0;
  const quantified = (item, min, max, lazy, fixed, text) => {
    if (!item || item.t === "quant" || item.constraint || item.look) throw new RegexInvalid("quantifier operand invalid");
    if (max < min || max > 255 && max !== Infinity) throw new RegexInvalid("invalid repetition count(s)");
    return { t: "quant", atom: item, min, max, lazy, fixed, text };
  };
  /* an RE up to `)` or the end: branches split at `|`; `capturing` is false inside a lookaround */
  const parseRe = (capturing) => {
    const branches = [];
    for (;;) {
      const items = [];
      for (;;) {
        /* expanded syntax: blanks, and a # comment to the end of its line, between the pattern's tokens are not part of it */
        while (o.expanded && i < chars.length && (/\s/.test(chars[i]) || chars[i] === "#")) {
          if (chars[i] === "#") while (i < chars.length && chars[i] !== "\n") i++;
          else i++;
        }
        if (i >= chars.length || chars[i] === "|" || chars[i] === ")") break;
        const c = chars[i];
        const word = c === "[" ? chars.slice(i, i + 7).join("") : "";
        if (word === "[[:<:]]" || word === "[[:>:]]") {
          items.push({ t: "atom", js: word === "[[:<:]]" ? RX_AT_START : RX_AT_END, constraint: true });
          i += 7;
        } else if (c === "[") {
          const b = rxBracket(chars, i, !dotNewline);
          items.push({ t: "atom", js: b.text });
          i = b.next;
        } else if (c === "\\") {
          const e = chars[i + 1];
          if (e === undefined) throw new RegexInvalid("invalid escape \\ sequence");
          if (e in RX_CLASS) { items.push({ t: "atom", js: RX_CLASS[e] }); i += 2; continue; }
          if (e in RX_BOUNDARY) { items.push({ t: "atom", js: RX_BOUNDARY[e], constraint: true }); i += 2; continue; }
          if (e === "A" || e === "Z") { items.push({ t: "atom", js: e === "A" ? "^" : "$", constraint: true }); i += 2; continue; }
          if (/[1-9]/.test(e)) {
            let j = i + 1;
            while (j < chars.length && /[0-9]/.test(chars[j]) && Number(chars.slice(i + 1, j + 1).join("")) <= groups) j++;
            if (j === i + 1) throw new RegexInvalid("invalid backreference number");
            items.push({ t: "backref", n: Number(chars.slice(i + 1, j).join("")) });
            i = j;
            continue;
          }
          const one = rxEscapedChar(chars, i + 1);
          if (!one) throw new RegexInvalid("invalid escape \\ sequence");
          items.push({ t: "atom", js: rxLiteral(one.cp) });
          i = one.next;
        } else if (c === "(") {
          let look = null, cap = 0;
          if (chars[i + 1] === "?") {
            const kind = chars.slice(i + 2, i + 4).join("");
            const head = kind[0] === ":" || kind[0] === "=" || kind[0] === "!" ? "(?" + kind[0] : kind === "<=" || kind === "<!" ? "(?" + kind : null;
            if (!head) throw new RegexUnsupported("(?" + (chars[i + 2] || "") + " group");
            if (head !== "(?:") look = head;
            i += head.length;
          } else {
            i++;
            if (capturing) cap = ++groups;
          }
          const re = parseRe(capturing && !look);
          if (chars[i] !== ")") throw new RegexInvalid("parentheses () not balanced");
          i++;
          items.push({ t: "group", cap, look, re });
        } else if (c === "*" || c === "+" || c === "?" || c === "{") {
          let min, max, fixed = false, text;
          if (c === "{") {
            const close = chars.indexOf("}", i);
            const written = close < 0 ? "" : chars.slice(i, close + 1).join("");
            const bound = /^\{(\d+)(,(\d*))?\}$/.exec(o.expanded ? written.replace(/\s+/g, "") : written);
            if (!bound) throw new RegexInvalid("invalid repetition count(s)");
            min = Number(bound[1]);
            max = bound[2] === undefined ? min : bound[3] === "" ? Infinity : Number(bound[3]);
            fixed = bound[2] === undefined;
            text = bound[0];
            i = close + 1;
          } else {
            [min, max] = c === "*" ? [0, Infinity] : c === "+" ? [1, Infinity] : [0, 1];
            text = c;
            i++;
          }
          const lazy = chars[i] === "?";
          if (lazy) i++;
          items.push(quantified(items.pop(), min, max, lazy, fixed, text + (lazy ? "?" : "")));
        } else {
          /* . ^ $ are the same in both, `]` `}` `/` are themselves; anything else is itself */
          /* newline-sensitive: `.` matches no newline, ^ and $ hold at a line's ends as well */
          if (c === ".") items.push({ t: "atom", js: dotNewline ? "[\\s\\S]" : "[^\\n]" });
          else if (c === "^" || c === "$") items.push({ t: "atom", js: !lineAnchors ? c : c === "^" ? "(?<![^\\n])" : "(?![^\\n])", constraint: true });
          else items.push({ t: "atom", js: c === "]" || c === "}" || c === "/" ? "\\" + c : rxLiteral(c.codePointAt(0)) });
          i++;
        }
      }
      branches.push({ t: "seq", items });
      if (chars[i] !== "|") return { t: "alt", branches };
      i++;
    }
  };
  const tree = parseRe(true);
  if (i < chars.length) throw new RegexInvalid("parentheses () not balanced");
  return { tree, groups, fold };
}

/** A tree's JavaScript text; `plain` writes every group as (?:...), for a test of whether a part matches a span. */
function rxText(node, plain) {
  switch (node.t) {
    case "alt": return node.branches.map((b) => rxText(b, plain)).join("|");
    case "seq": return node.items.map((x) => rxText(x, plain)).join("");
    case "atom": return node.js;
    case "group": return (node.look || (node.cap && !plain ? "(" : "(?:")) + rxText(node.re, plain) + ")";
    case "quant": return rxText(node.atom, plain) + node.text;
    default: return "\\" + node.n;
  }
}

/**
 * A PostgreSQL regular expression as a JavaScript RegExp that matches the same strings. `insensitive` is ~*.
 * Throws RegexUnsupported for a construct this reading does not take, RegexInvalid for a pattern PostgreSQL rejects.
 */
export function pgRegExp(pattern, insensitive) {
  const { tree, fold } = rxParse(pattern, insensitive);
  return rxCompile(rxText(tree, false), fold ? "iu" : "u");
}
function rxCompile(source, flags) {
  try {
    return new RegExp(source, flags);
  } catch (_e) {
    throw new RegexInvalid("invalid regular expression");
  }
}

/**
 * Whether a node prefers its longest or its shortest match (PostgreSQL's "greediness"): a quantifier `{m}` has its atom's,
 * any other quantifier is greedy unless it ends in `?`, a sequence has its first item's that has one, alternatives are
 * greedy; a character, a constraint and a back reference have none (null).
 */
function rxPref(node) {
  switch (node.t) {
    case "alt": return node.branches.length > 1 ? "longer" : rxPref(node.branches[0]);
    case "seq": for (const x of node.items) { const p = rxPref(x); if (p) return p; } return null;
    case "group": return node.look ? null : rxPref(node.re);
    case "quant": return node.fixed ? rxPref(node.atom) : node.lazy ? "shorter" : "longer";
    default: return null;
  }
}
/** True for a node whose parts must be dissected: one that captures or refers back to a capture. */
function rxMessy(node) {
  switch (node.t) {
    case "alt": return node.branches.some(rxMessy);
    case "seq": return node.items.some(rxMessy);
    case "group": return !node.look && (node.cap > 0 || rxMessy(node.re));
    case "quant": return rxMessy(node.atom);
    case "backref": return true;
    default: return false;
  }
}

/* the states of an automaton: one that reads a character, one that goes on to one or two others reading nothing, one
   that holds only where a zero-width test does, and the accepting one */
const RX_CHAR = 0, RX_SPLIT = 1, RX_ASSERT = 2, RX_ACCEPT = 3;
/* an automaton larger than this (a repetition count of a repetition count) is not built */
const RX_STATES_MAX = 50000;

/**
 * A tree as a nondeterministic finite automaton (Thompson's construction), read left to right or, `reversed`, right to
 * left; a character is tested by its atom's JavaScript class and a constraint (^, $, a word boundary, a lookaround) by
 * its own RegExp at the position. Repeats are copies of their atom; preferences play no part in which spans match.
 */
function rxAutomaton(root, reversed, flags) {
  const kind = [], test = [], out1 = [], out2 = [];
  const add = (k, t) => {
    if (kind.length >= RX_STATES_MAX) throw new RegexUnsupported("a pattern whose repeats make more than " + RX_STATES_MAX + " states");
    kind.push(k);
    test.push(t);
    out1.push(-1);
    out2.push(-1);
    return kind.length - 1;
  };
  const link = (ends, to) => { for (const [s, slot] of ends) (slot === 1 ? out1 : out2)[s] = to; };
  const empty = () => { const s = add(RX_SPLIT, null); return { start: s, ends: [[s, 1]] }; };
  const chain = (frags) => frags.reduce((f, g) => { link(f.ends, g.start); return { start: f.start, ends: g.ends }; });
  const one = (k, t) => { const s = add(k, t); return { start: s, ends: [[s, 1]] }; };
  const build = (node) => {
    switch (node.t) {
      case "alt": {
        const frags = node.branches.map(build);
        let start = frags.at(-1).start;
        for (let k = frags.length - 2; k >= 0; k--) {
          const s = add(RX_SPLIT, null);
          out1[s] = frags[k].start;
          out2[s] = start;
          start = s;
        }
        return { start, ends: frags.flatMap((f) => f.ends) };
      }
      case "seq": {
        const items = reversed ? [...node.items].reverse() : node.items;
        return items.length ? chain(items.map(build)) : empty();
      }
      case "atom": {
        const r = node.constraint ? new RegExp(node.js, flags + "y") : new RegExp("^(?:" + node.js + ")$", flags);
        if (node.constraint) return one(RX_ASSERT, (str, cu) => { r.lastIndex = cu; return r.test(str); });
        /* a character's answer is kept: a text repeats its characters, and a Unicode class is slow to ask */
        const seen = new Map();
        return one(RX_CHAR, (c) => {
          let v = seen.get(c);
          if (v === undefined) {
            v = r.test(c);
            seen.set(c, v);
          }
          return v;
        });
      }
      case "group": {
        if (!node.look) return build(node.re);
        const r = new RegExp(rxText(node, false), flags + "y");
        return one(RX_ASSERT, (str, cu) => { r.lastIndex = cu; return r.test(str); });
      }
      case "quant": {
        const frags = [];
        for (let k = 0; k < node.min; k++) frags.push(build(node.atom));
        if (node.max === Infinity) {
          const s = add(RX_SPLIT, null), f = build(node.atom);
          out1[s] = f.start;
          link(f.ends, s);
          frags.push({ start: s, ends: [[s, 2]] });
        } else {
          for (let k = node.min; k < node.max; k++) {
            const s = add(RX_SPLIT, null), f = build(node.atom);
            out1[s] = f.start;
            frags.push({ start: s, ends: [[s, 2], ...f.ends] });
          }
        }
        return frags.length ? chain(frags) : empty();
      }
      default:
        throw new RegexUnsupported("a back reference in a pattern whose match is read");
    }
  };
  const f = build(root);
  link(f.ends, add(RX_ACCEPT, null));
  return { kind, test, out1, out2, start: f.start, mark: new Int32Array(kind.length), gen: 0 };
}

/**
 * A pattern that finds matches as PostgreSQL finds them (regexec.c), where a match's text and its subexpressions'
 * depend on which match an engine prefers. JavaScript's own search finds where the first match starts; from there the
 * choices are made here, by PostgreSQL's rules, over finite automata of the pattern's parts (as PostgreSQL's engine
 * makes them over its DFAs):
 *
 * - a match ends as far right as one can, or as near, by the whole pattern's preference;
 * - a sequence is split from the left, each part taking the longest (or shortest, by its own preference) span the rest
 *   can still follow, where a part is a run of items that capture nothing (cut where the preference changes) or one
 *   item that does; alternatives take the first that matches their span; x{m,n} (m >= 1) that captures is x{m-1,n-1}
 *   then x, x* and x{0,n} are repeats each the longest (or shortest) the rest can follow, so a capture reports the last
 *   repeat, and an empty span is one empty repeat if x can match nothing and prefers the longest.
 *
 * Where a part may end is one pass of its automaton from where it starts, where the rest may start one pass of the
 * rest's reversed automaton from where it ends; a pass stops when no state is left, so a choice costs the length of the
 * text it is about times the size of the pattern. A pattern with a back reference is no finite automaton: its matches
 * are not read here (the caller refuses them by name), and whether it matches at all is the RegExp's test.
 */
export function pgMatcher(pattern, options) {
  const { tree, groups, fold } = rxParse(pattern, options);
  const flags = fold ? "iu" : "u";
  const whole = rxText(tree, false);
  const search = rxCompile(whole, fold ? "giu" : "gu");
  const backref = JSON.stringify(tree).includes('"backref"');
  const automata = new Map();
  const automaton = (node, reversed) => {
    const key = (reversed ? "<" : ">") + rxText(node, true);
    let a = automata.get(key);
    if (!a) {
      a = rxAutomaton(node, reversed, flags);
      automata.set(key, a);
    }
    return a;
  };
  let text = "", chars = [], bounds = [0], n = 0;
  /* the positions a pass of automaton `m` from `from` toward `limit` (step +1 or -1) accepts at, in the order met */
  const run = (m, from, limit, step, firstOnly) => {
    const accepts = [];
    let cur = [];
    const close = (list, p) => {
      const g = ++m.gen, out = [], stack = [...list];
      while (stack.length) {
        const s = stack.pop();
        if (s < 0 || m.mark[s] === g) continue;
        m.mark[s] = g;
        const k = m.kind[s];
        if (k === RX_SPLIT) stack.push(m.out2[s], m.out1[s]);
        else if (k === RX_ASSERT) { if (m.test[s](text, bounds[p])) stack.push(m.out1[s]); }
        else out.push(s);
      }
      return out;
    };
    cur = close([m.start], from);
    for (let p = from; ; p += step) {
      if (cur.some((s) => m.kind[s] === RX_ACCEPT)) {
        accepts.push(p);
        if (firstOnly) break;
      }
      if (p === limit) break;
      const c = chars[step > 0 ? p : p - 1], next = [];
      for (const s of cur) if (m.kind[s] === RX_CHAR && m.test[s](c)) next.push(m.out1[s]);
      if (!next.length) break;
      cur = close(next, p + step);
    }
    return accepts;
  };
  /* the end of `left` from a, before `right` to b exactly: the longest or the shortest by `pref`, at least `least` */
  const split = (pref, left, right, a, b, least = a) => {
    const starts = new Set(run(automaton(right, true), b, a, -1, false));
    let best = -1;
    for (const e of run(automaton(left, false), a, b, 1, false)) {
      if (e < least || !starts.has(e)) continue;
      if (pref === "shorter") return e;
      best = e;
    }
    return best;
  };
  const matches = (node, a, b) => run(automaton(node, false), a, b, 1, false).includes(b);
  let caps = null;
  const dissectRe = (node, a, b) => {
    if (node.branches.length === 1) return dissectSeq(node.branches[0].items, a, b);
    const branch = node.branches.find((x) => matches(x, a, b));
    if (branch) dissectSeq(branch.items, a, b);
  };
  /* a sequence as PostgreSQL's parts: runs of items that capture nothing, each item that does, and each item whose
     preference differs from that of the run before it (which ends the run) */
  const dissectSeq = (items, a, b) => {
    const parts = [];
    let run = null;
    for (const x of items) {
      const pref = rxPref(x);
      if (rxMessy(x) || (run && run.pref && pref && pref !== run.pref)) {
        parts.push({ items: [x], pref, messy: rxMessy(x) });
        run = null;
      } else if (run) {
        run.items.push(x);
        run.pref = run.pref || pref;
      } else {
        run = { items: [x], pref, messy: false };
        parts.push(run);
      }
    }
    if (!parts.some((p) => p.messy)) return;
    for (let k = 0; k < parts.length; k++) {
      const end = k < parts.length - 1 ? split(parts[k].pref, { t: "seq", items: parts[k].items }, { t: "seq", items: parts.slice(k + 1).flatMap((p) => p.items) }, a, b) : b;
      if (parts[k].messy) dissectItem(parts[k].items[0], a, end);
      a = end;
    }
  };
  const repeat = (node, min, max) => ({ t: "quant", atom: node.atom, min, max, text: "{" + min + "," + (max === Infinity ? "" : max) + "}" });
  const dissectItem = (node, a, b) => {
    if (node.t === "group") {
      if (node.cap) caps[node.cap] = [a, b];
      dissectRe(node.re, a, b);
    } else if (node.t === "quant") {
      if (node.min === 1 && node.max === 1) return dissectItem(node.atom, a, b);
      if (node.max === 0) return;
      if (node.min > 0) {
        /* x{m,n} is x{m-1,n-1} then x, the first part's span by the quantifier's preference (or its atom's, for {m}) */
        return dissectItem(node.atom, split(rxPref(node), repeat(node, node.min - 1, node.max - 1), node.atom, a, b), b);
      }
      /* x* and x{0,n} repeat x, each repeat the longest (or, for an x that prefers it, the shortest) span the rest can
         still follow; an empty span is no repeat for an x that prefers the shortest, else one if x can match nothing */
      if (a === b) return rxPref(node.atom) !== "shorter" && matches(node.atom, a, a) ? dissectItem(node.atom, a, a) : undefined;
      let from = a;
      for (let k = 1; from < b; k++) {
        const to = split(rxPref(node.atom), node.atom, repeat(node, 0, node.max - k), from, b, from + 1);
        if (to === b) return dissectItem(node.atom, from, b);
        from = to;
      }
    }
  };
  const read = (str) => {
    if (str === text) return;
    text = str;
    chars = Array.from(str);
    bounds = [0];
    for (const c of chars) bounds.push(bounds.at(-1) + c.length);
    n = chars.length;
  };
  return {
    groups,
    /** False for a pattern with a back reference: whether it matches is all that is read of it. */
    spansRead: !backref,
    /** Whether the pattern matches somewhere in `str`. */
    test(str) {
      search.lastIndex = 0;
      return search.test(str);
    },
    /**
     * The first match in `str` at or after code point `from`: { start, end, caps } in code points, caps[k] the span of
     * subexpression k or null (read only when `withCaps`), or null when there is none.
     */
    exec(str, from, withCaps) {
      if (backref) throw new RegexUnsupported("a back reference in a pattern whose match is read");
      read(str);
      if (from > n) return null;
      search.lastIndex = bounds[from];
      const m = search.exec(str);
      if (!m) return null;
      let start = from;
      while (bounds[start] < m.index) start++;
      const ends = run(automaton(tree, false), start, n, 1, rxPref(tree) === "shorter");
      const end = rxPref(tree) === "shorter" ? ends[0] : ends.at(-1);
      caps = new Array(groups + 1).fill(null);
      if (withCaps && groups) dissectRe(tree, start, end);
      return { start, end, caps };
    },
    /** The text of code points [a, b) of the last string matched. */
    slice: (a, b) => text.slice(bounds[a], bounds[b]),
    /** The number of code points of the last string matched. */
    length: () => n,
  };
}

/**
 * A SIMILAR TO pattern as the regular expression PostgreSQL makes of it (regexp.c `similar_escape`): `%` any text, `_`
 * one character, `.` `^` `$` and the backslash themselves, a parenthesis a group that captures nothing, the escape
 * character (a backslash unless ESCAPE names another; ESCAPE '' has none; the caller checks it is one character) takes
 * the next character as it is (one that ends the pattern is dropped); the whole string must match. Two escaped double
 * quotes (#") cut the pattern in three, the middle part what substring(s SIMILAR pattern ESCAPE e) returns:
 * ^(?:first){1,1}?(middle){1,1}(?:last)$, the first part as short as it can be and the middle as long.
 */
export function similarToAre(pattern, escapeChar) {
  const chars = Array.from(String(pattern));
  const esc = escapeChar === undefined ? "\\" : escapeChar;
  let out = "", inClass = 0, quotes = 0;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (esc && c === esc && !inClass) {
      const n = chars[++i];
      /* an escape character that ends the pattern escapes nothing, and PostgreSQL drops it */
      if (n === undefined) break;
      if (n === '"') {
        if (quotes === 2) throw new RegexInvalid("SQL regular expression may not contain more than two escape-double-quote separators", true);
        out += quotes++ === 0 ? "){1,1}?(" : "){1,1}(?:";
        continue;
      }
      if (/[A-Za-z0-9]/.test(n)) throw new RegexUnsupported("SIMILAR TO with an escaped letter or digit");
      out += "\\" + n;
    } else if (inClass) {
      if (c === "]" && !/\[\^?$/.test(out)) inClass--;
      out += c;
    } else if (c === "[") {
      inClass++;
      out += c;
    } else if (c === "(") out += "(?:";
    else if (c === "\\" || c === "." || c === "^" || c === "$") out += "\\" + c;
    else if (c === "%") out += ".*";
    else if (c === "_") out += ".";
    else out += c;
  }
  return "^(?:" + out + ")$";
}

/** A SIMILAR TO pattern as a JavaScript RegExp that matches the strings PostgreSQL's translation does. */
export function similarToRegExp(pattern, escapeChar) {
  return pgRegExp(similarToAre(pattern, escapeChar), false);
}
