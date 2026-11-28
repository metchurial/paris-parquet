// The literal-masked template of a SQL text (docs/corpus-intelligence.md §2, §3.1): every literal a `?`, every comment
// gone, the layout kept, so what leaves the page for the SQL event log says how a query is written and never a
// value it was written with. It reads the text with PostgreSQL's own lexical rules, since a masker that misreads where a
// string ends would pass the rest of it through:
//
// - '…' with '' inside; E'…' with backslash escapes (\' does not end it); U&'…', B'…', X'…' and N'…';
// - $$…$$ and $tag$…$tag$ (dollar quoting), which may hold quotes, dashes and anything else;
// - -- to the end of the line, and /* … */ nested, as PostgreSQL nests them;
// - numbers: 42, 4.2, .42, 4e2, 0x2A, 0o52, 0b101010, 1_000;
// - "quoted identifiers" (with "" inside) and $1 parameters, which are names and places, not values, and are kept.
//
// A typed literal (DATE '2026-01-01', INTERVAL '1 day') keeps its type's word and masks its text. An IN list of nothing
// but literals is one `?`, so a query asked of 3 values and of 30 is one template. A string, a comment or a dollar quote
// left open runs to the end of the text, as PostgreSQL would read it, and is masked or dropped whole.

/* what starts an unquoted name and what may follow in it ($ among them, as PostgreSQL allows after the first) */
const SQLM_WORD_START = /[A-Za-z_\u0080-￿]/;
const SQLM_WORD = /[A-Za-z0-9_$\u0080-￿]/;
const SQLM_DIGIT = /[0-9]/;
/* PostgreSQL's operator characters; a run of them is one operator, cut before a comment's start */
const SQLM_OP = /[+\-*/<>=~!@#%^&|`?]/;
/* the prefixes a quote takes to make another kind of string literal */
const SQLM_PREFIXED = new Set(["e", "b", "x", "n"]);

/**
 * @typedef {{ kind: "space" | "comment" | "string" | "number" | "word" | "name" | "param" | "op" | "punct", start: number, end: number }} SqlToken
 * `string` is any string literal (a dollar quote and a bit string among them), `word` an unquoted identifier or keyword,
 * `name` a quoted identifier.
 */

/** Where a '…' string that started at `at` (its opening quote) ends, past its closing quote; `escapes`: E'…'. */
function sqlmQuoted(text, at, escapes) {
  let i = at + 1;
  while (i < text.length) {
    const ch = text[i];
    if (escapes && ch === "\\") { i += 2; continue; }
    if (ch === "'") {
      if (text[i + 1] === "'") { i += 2; continue; }
      return i + 1;
    }
    i++;
  }
  return text.length;
}

/** Where a "…" identifier that started at `at` ends. */
function sqlmName(text, at) {
  let i = at + 1;
  while (i < text.length) {
    if (text[i] === '"') {
      if (text[i + 1] === '"') { i += 2; continue; }
      return i + 1;
    }
    i++;
  }
  return text.length;
}

/** The dollar-quote tag that starts at `at` (`$$` or `$tag$`), or null when `$` starts no quote there. */
function sqlmDollarTag(text, at) {
  let i = at + 1;
  if (text[i] === "$") return "$$";
  if (!SQLM_WORD_START.test(text[i] || "")) return null;
  while (i < text.length && /[A-Za-z0-9_\u0080-￿]/.test(text[i])) i++;
  return text[i] === "$" ? text.slice(at, i + 1) : null;
}

/** Where a number that starts at `at` ends (PostgreSQL 16's forms: hex, octal, binary, underscores between digits). */
function sqlmNumber(text, at) {
  let i = at;
  if (text[i] === "0" && /[xXoObB]/.test(text[i + 1] || "") && /[0-9A-Fa-f_]/.test(text[i + 2] || "")) {
    i += 2;
    while (i < text.length && /[0-9A-Fa-f_]/.test(text[i])) i++;
    return i;
  }
  const digits = () => { while (i < text.length && (SQLM_DIGIT.test(text[i]) || (text[i] === "_" && SQLM_DIGIT.test(text[i + 1] || "")))) i++; };
  digits();
  /* 1..10 is a number and a range's dots, not 1. and .10 */
  if (text[i] === "." && text[i + 1] !== ".") { i++; digits(); }
  if (/[eE]/.test(text[i] || "") && (SQLM_DIGIT.test(text[i + 1] || "") || (/[+-]/.test(text[i + 1] || "") && SQLM_DIGIT.test(text[i + 2] || "")))) {
    i += 2;
    digits();
  }
  return i;
}

/** Where a block comment that starts at `at` ends: nested, as PostgreSQL reads them. */
function sqlmBlock(text, at) {
  let depth = 0, i = at;
  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "*") { depth++; i += 2; continue; }
    if (text[i] === "*" && text[i + 1] === "/") {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return text.length;
}

/**
 * The tokens of a SQL text, by PostgreSQL's lexical rules, covering every character once, in order.
 * @param {string} text
 * @returns {SqlToken[]}
 */
export function sqlLexTokens(text) {
  const s = String(text);
  const out = [];
  const push = (kind, start, end) => out.push({ kind, start, end });
  let i = 0;
  while (i < s.length) {
    const ch = s[i], next = s[i + 1] || "";
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      push("space", i, j);
      i = j;
    } else if (ch === "-" && next === "-") {
      let j = s.indexOf("\n", i);
      if (j < 0) j = s.length;
      push("comment", i, j);
      i = j;
    } else if (ch === "/" && next === "*") {
      const j = sqlmBlock(s, i);
      push("comment", i, j);
      i = j;
    } else if (ch === "'") {
      const j = sqlmQuoted(s, i, false);
      push("string", i, j);
      i = j;
    } else if (ch === '"') {
      const j = sqlmName(s, i);
      push("name", i, j);
      i = j;
    } else if (ch === "$") {
      const tag = sqlmDollarTag(s, i);
      if (tag) {
        const close = s.indexOf(tag, i + tag.length);
        const j = close < 0 ? s.length : close + tag.length;
        push("string", i, j);
        i = j;
      } else if (SQLM_DIGIT.test(next)) {
        let j = i + 1;
        while (j < s.length && SQLM_DIGIT.test(s[j])) j++;
        push("param", i, j);
        i = j;
      } else {
        push("punct", i, i + 1);
        i++;
      }
    } else if (SQLM_DIGIT.test(ch) || (ch === "." && SQLM_DIGIT.test(next))) {
      const j = sqlmNumber(s, i);
      push("number", i, j);
      i = j;
    } else if (SQLM_WORD_START.test(ch)) {
      /* E'…', B'…', X'…', N'…' and U&'…' are strings; U&"…" a name */
      const low = ch.toLowerCase();
      if (SQLM_PREFIXED.has(low) && next === "'") {
        const j = sqlmQuoted(s, i + 1, low === "e");
        push("string", i, j);
        i = j;
        continue;
      }
      if (low === "u" && next === "&" && (s[i + 2] === "'" || s[i + 2] === '"')) {
        const j = s[i + 2] === "'" ? sqlmQuoted(s, i + 2, false) : sqlmName(s, i + 2);
        push(s[i + 2] === "'" ? "string" : "name", i, j);
        i = j;
        continue;
      }
      let j = i + 1;
      while (j < s.length && SQLM_WORD.test(s[j])) j++;
      push("word", i, j);
      i = j;
    } else if (SQLM_OP.test(ch)) {
      let j = i + 1;
      while (j < s.length && SQLM_OP.test(s[j]) && !(s[j] === "-" && s[j + 1] === "-") && !(s[j] === "/" && s[j + 1] === "*")) j++;
      push("op", i, j);
      i = j;
    } else if (ch === ":" && next === ":") {
      push("op", i, i + 2);
      i += 2;
    } else {
      push("punct", i, i + 1);
      i++;
    }
  }
  return out;
}

/**
 * The masked template of a SQL text: literals as `?`, comments dropped, each run of blanks one space, a line break kept
 * with the next line's indent, and an IN list of literals one `?`. Masking a template again gives it back unchanged,
 * which is how the backend tells a template from a text that still holds a value.
 *
 * `normal` is what the template's fingerprint is taken over (`h2`): the same tokens, unquoted words in lower case (as
 * PostgreSQL folds them), one space between each, so layout and the case of keywords never make two templates.
 *
 * @param {string} text
 * @returns {{ template: string, normal: string, literals: number }}
 */
export function sqlMask(text) {
  const s = String(text);
  const toks = sqlLexTokens(s);
  /** the tokens kept, a literal as `?`, each with the blank before it ("", " " or "\n" and an indent) */
  const kept = [];
  /* what lies between two tokens, a comment read as the blank it stands for: a line comment ends a line, a block one is a space */
  let between = "", literals = 0;
  const gapOf = (raw) => {
    if (!raw) return "";
    if (!raw.includes("\n")) return " ";
    return "\n" + raw.slice(raw.lastIndexOf("\n") + 1).replace(/[^\t ]/g, "");
  };
  for (const t of toks) {
    const raw = s.slice(t.start, t.end);
    if (t.kind === "space") { between += raw; continue; }
    if (t.kind === "comment") { between += raw.startsWith("--") ? "\n" : " "; continue; }
    const gap = gapOf(between);
    between = "";
    if (t.kind === "string" || t.kind === "number") {
      literals++;
      kept.push({ kind: "literal", text: "?", gap });
    } else kept.push({ kind: t.kind, text: raw, gap });
  }
  /* IN (?, ?, ?) is IN (?): the list's length is a value too (a `?` already there counts as one) */
  const isLiteral = (k) => k.kind === "literal" || (k.kind === "op" && k.text === "?");
  const out = [];
  for (let i = 0; i < kept.length; i++) {
    const t = kept[i];
    out.push(t);
    if (t.kind !== "word" || t.text.toLowerCase() !== "in" || !kept[i + 1] || kept[i + 1].text !== "(") continue;
    let j = i + 2, only = true;
    while (j < kept.length && kept[j].text !== ")") {
      const expectLiteral = (j - i) % 2 === 0;
      if (expectLiteral ? !isLiteral(kept[j]) : kept[j].text !== ",") { only = false; break; }
      j++;
    }
    if (only && j < kept.length && j > i + 2 && isLiteral(kept[j - 1])) {
      out.push(kept[i + 1], { kind: "literal", text: "?", gap: kept[i + 2].gap }, { ...kept[j], gap: "" });
      i = j;
    }
  }
  let template = "", normal = "";
  for (const [n, t] of out.entries()) {
    template += (n === 0 ? "" : t.gap) + t.text;
    normal += (n === 0 ? "" : " ") + (t.kind === "word" ? t.text.toLowerCase() : t.text);
  }
  return { template, normal, literals };
}
