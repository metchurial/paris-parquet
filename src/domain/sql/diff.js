// Lays a statement out one clause to a line (what Tidy writes), and keeps a caret in place when the page rewrites the
// box's text. Nothing here knows about the page's query object; it works on SQL text.

const SCAN = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|<=|>=|<>|!=|\|\||\S/g;
const JOINERS = new Set(["INNER", "LEFT", "RIGHT", "FULL", "CROSS", "JOIN", "NATURAL"]);
const JOIN_TAIL = new Set(["INNER", "LEFT", "RIGHT", "FULL", "CROSS", "OUTER", "NATURAL"]);
const TOP = new Set(["FROM", "WHERE", "HAVING", "LIMIT", "FETCH", "OFFSET", "UNION", "INTERSECT", "EXCEPT"]);
const NO_SPACE_BEFORE = new Set([",", ")", ";", "."]);
const NO_SPACE_AFTER = new Set(["(", "."]);

/**
 * One clause to a line, the way `querySql()` writes it: the select list one item per line under `SELECT`, the joins under
 * `FROM`, each `AND` / `OR` of the `WHERE` on its own indented line, and a closing `;`. Spacing between tokens is kept as it
 * was written (the printers and `querySql` are already consistent), so this only decides where lines break.
 */
export function layoutSql(text) {
  const toks = [];
  SCAN.lastIndex = 0;
  for (let m = SCAN.exec(text); m; m = SCAN.exec(text)) {
    const raw = m[0];
    if (raw.startsWith("--") || raw.startsWith("/*")) continue;
    toks.push({ raw, up: raw.toUpperCase(), gap: m.index > 0 && /\s/.test(text[m.index - 1]) });
  }
  while (toks.length && toks[toks.length - 1].raw === ";") toks.pop();
  let out = "", depth = 0, clause = "", between = false, fresh = true;
  const brk = (indent) => { out = out.replace(/[ \t]+$/, "") + "\n" + indent; fresh = true; };
  toks.forEach((t, i) => {
    const prev = toks[i - 1];
    const word = /^[A-Za-z_]/.test(t.raw);
    if (depth === 0 && word) {
      if (i > 0 && (TOP.has(t.up) || ((t.up === "GROUP" || t.up === "ORDER") && toks[i + 1] && toks[i + 1].up === "BY"))) {
        brk(""); clause = t.up;
      } else if (t.up === "SELECT") clause = "SELECT";
      else if (clause === "FROM" && JOINERS.has(t.up) && !(prev && JOIN_TAIL.has(prev.up))) brk("");
      else if (clause === "WHERE" && t.up === "BETWEEN") between = true;
      else if (clause === "WHERE" && (t.up === "AND" || t.up === "OR")) {
        if (t.up === "AND" && between) between = false;
        else brk("  ");
      }
    }
    if (depth === 0 && t.raw === "," && clause === "SELECT") { out += ","; brk("       "); return; }
    if (t.raw === "(") depth++;
    else if (t.raw === ")") depth = Math.max(0, depth - 1);
    const glue = !prev || fresh || NO_SPACE_BEFORE.has(t.raw) || NO_SPACE_AFTER.has(prev.raw) || !t.gap;
    out += (glue ? "" : " ") + t.raw;
    fresh = false;
  });
  return out.replace(/[ \t]+$/gm, "") + ";";
}

/**
 * The layout tidy uses for any statement: `layoutSql`'s one-clause-a-line, applied at every depth. A parenthesised query
 * (a derived table, a CTE body, an `IN` / `EXISTS` / scalar subquery) is a block of its own, indented two spaces under
 * the line that opens it, its closing parenthesis back at that line's indent; `WITH` puts each CTE on its own lines; a
 * join is a line of its own. Comments are dropped (the statement came from a printer that has none).
 */
export function formatSql(text) {
  const toks = [];
  SCAN.lastIndex = 0;
  for (let m = SCAN.exec(text); m; m = SCAN.exec(text)) {
    const raw = m[0];
    if (raw.startsWith("--") || raw.startsWith("/*")) continue;
    toks.push({ raw, up: raw.toUpperCase(), gap: m.index > 0 && /\s/.test(text[m.index - 1]) });
  }
  while (toks.length && toks[toks.length - 1].raw === ";") toks.pop();
  return fmtBlock(toks, 0, toks.length, "") + ";";
}
/** Where the parenthesis opened at `i` closes (the index of its ")"), or the end. */
function fmtClose(toks, i, end) {
  let d = 0;
  for (let k = i; k < end; k++) {
    if (toks[k].raw === "(") d++;
    else if (toks[k].raw === ")" && --d === 0) return k;
  }
  return end;
}
const fmtOpensQuery = (t) => t && (t.up === "SELECT" || t.up === "WITH" || t.up === "VALUES");
function fmtBlock(toks, from, to, pad) {
  let out = "", depth = 0, clause = "", between = false, fresh = true, selectCol = 0;
  const brk = (indent) => { out = out.replace(/[ \t]+$/, "") + "\n" + pad + indent; fresh = true; };
  const lineLen = () => out.length - out.lastIndexOf("\n") - 1;
  for (let i = from; i < to; i++) {
    const t = toks[i], prev = i > from ? toks[i - 1] : null;
    const word = /^[A-Za-z_]/.test(t.raw);
    if (depth === 0 && word) {
      if (i > from && (TOP.has(t.up) || t.up === "SELECT" || ((t.up === "GROUP" || t.up === "ORDER") && toks[i + 1] && toks[i + 1].up === "BY"))) {
        brk(""); clause = t.up;
      } else if (i === from && (t.up === "SELECT" || t.up === "WITH")) clause = t.up;
      else if (clause === "FROM" && JOINERS.has(t.up) && !(prev && JOIN_TAIL.has(prev.up))) brk("");
      else if (clause === "WHERE" && t.up === "BETWEEN") between = true;
      else if ((clause === "WHERE" || clause === "HAVING") && (t.up === "AND" || t.up === "OR")) {
        if (t.up === "AND" && between) between = false;
        else brk("  ");
      }
    }
    if (depth === 0 && t.raw === ",") {
      if (clause === "SELECT") { out += ","; brk(" ".repeat(selectCol)); continue; }
      if (clause === "WITH") { out += ","; brk(""); continue; }
    }
    /* a parenthesised query: its own block, one level in */
    if (t.raw === "(" && fmtOpensQuery(toks[i + 1])) {
      const close = fmtClose(toks, i, to);
      const glue = !prev || fresh || NO_SPACE_AFTER.has(prev.raw);
      out += (glue ? "" : " ") + "(";
      /* one level in from the line that opens it (a WHERE's AND line is itself two in) */
      const at = out.lastIndexOf("\n"), indent = at < 0 ? pad : out.slice(at + 1).match(/^[ \t]*/)[0];
      const inner = fmtBlock(toks, i + 1, close, indent + "  ");
      out = out.replace(/[ \t]+$/, "") + "\n" + indent + "  " + inner + "\n" + indent + ")";
      fresh = false;
      i = close;
      continue;
    }
    if (t.raw === "(") depth++;
    else if (t.raw === ")") depth = Math.max(0, depth - 1);
    const glue = !prev || fresh || NO_SPACE_BEFORE.has(t.raw) || NO_SPACE_AFTER.has(prev.raw) || !t.gap;
    out += (glue ? "" : " ") + t.raw;
    /* the select list lines up under its first item; a block's first line carries no pad yet (its opener adds it) */
    const col = () => lineLen() - (out.lastIndexOf("\n") < 0 ? 0 : pad.length) + 1;
    if (depth === 0 && t.up === "SELECT" && clause === "SELECT") selectCol = col();
    if (depth === 0 && t.up === "DISTINCT" && prev && prev.up === "SELECT") selectCol = col();
    fresh = false;
  }
  return out.replace(/[ \t]+$/gm, "");
}

/**
 * Where a caret goes when `from` is replaced by `to` and only a stretch in the middle differs (the load note above a query,
 * say): a caret before the change stays, one after it moves with the text, one inside it goes to the change's end.
 */
export function mapCaret(from, to, pos) {
  let head = 0;
  const most = Math.min(from.length, to.length);
  while (head < most && from[head] === to[head]) head++;
  let tail = 0;
  while (tail < most - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++;
  if (pos <= head) return pos;
  if (pos >= from.length - tail) return pos + (to.length - from.length);
  return to.length - tail;
}
