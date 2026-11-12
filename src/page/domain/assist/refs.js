// What a statement names, read without the SQL front-end: a light scan, the same on every keystroke and well under a
// millisecond, that the page's half of the suggestions leans on. The tables after FROM, JOIN, INTO, UPDATE and
// TABLE with their aliases (A1: the schema is fetched for these), the clause the caret is in (C1: columns are ranked
// for it), and the equality conditions already written before the caret (V3: the values in scope). It is a scan, not a
// parse: what it cannot read it leaves out, and the front-end stays the judge of what the text means.

const AR_NOT_ALIAS = new Set(("where join on group order limit inner left right full cross natural union set values using having offset " +
  "FETCH WINDOW for returning select from as lateral tablesample except intersect with outer and or not default only do when then else end case into " +
  "partition over qualify").toLowerCase().split(" "));
const AR_TABLE_AFTER = new Set(["from", "join", "into", "update", "table"]);
/** The keywords that start a clause of a query block, as the clause they start. */
const AR_CLAUSES = { select: "select", from: "from", where: "where", group: "group-by", having: "having", order: "order-by", on: "on", set: "set", values: "values", limit: "limit", returning: "returning", join: "from" };

/**
 * The tokens of a text: words (an identifier or keyword, `q` when it was double-quoted), strings, numbers and single
 * characters, each with where it starts and ends. Comments are left out; a string not closed yet runs to the end.
 * @param {string} text
 * @returns {{ t: "word" | "str" | "num" | "punct", v: string, q?: boolean, at: number, end: number, open?: boolean }[]}
 */
export function assistTokens(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") { i++; continue; }
    if (c === "-" && text[i + 1] === "-") { const e = text.indexOf("\n", i); i = e < 0 ? n : e + 1; continue; }
    if (c === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === "'" || ((c === "E" || c === "e") && text[i + 1] === "'")) {
      const at = i;
      i += c === "'" ? 1 : 2;
      let v = "", open = true;
      while (i < n) {
        if (text[i] === "'") { if (text[i + 1] === "'") { v += "'"; i += 2; continue; } i++; open = false; break; }
        v += text[i++];
      }
      out.push({ t: "str", v, at, end: i, open });
      continue;
    }
    if (c === "$") {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 64));
      if (m) {
        const e = text.indexOf(m[0], i + m[0].length);
        out.push({ t: "str", v: text.slice(i + m[0].length, e < 0 ? n : e), at: i, end: e < 0 ? n : e + m[0].length, open: e < 0 });
        i = e < 0 ? n : e + m[0].length;
        continue;
      }
    }
    if (c === '"') {
      const at = i;
      i++;
      let v = "";
      while (i < n) {
        if (text[i] === '"') { if (text[i + 1] === '"') { v += '"'; i += 2; continue; } i++; break; }
        v += text[i++];
      }
      out.push({ t: "word", v, q: true, at, end: i });
      continue;
    }
    if (/[A-Za-z_À-￿]/.test(c)) {
      const at = i;
      while (i < n && /[\w$À-￿]/.test(text[i])) i++;
      out.push({ t: "word", v: text.slice(at, i), q: false, at, end: i });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(text[i + 1] || ""))) {
      const at = i;
      while (i < n && /[0-9.eE]/.test(text[i])) i++;
      out.push({ t: "num", v: text.slice(at, i), at, end: i });
      continue;
    }
    out.push({ t: "punct", v: c, at: i, end: i + 1 });
    i++;
  }
  return out;
}

/** A name part as PostgreSQL reads it: quoted as written, bare in lower case. */
const arFold = (w) => (w.q ? w.v : w.v.toLowerCase());
const arKeyword = (w, k) => w && w.t === "word" && !w.q && w.v.toLowerCase() === k;

/**
 * The statement the caret is in: from the `;` before it to the one after it (outside strings and comments).
 * @param {string} text @param {number} caret
 * @returns {{ start: number, end: number, text: string }}
 */
export function assistStatementAt(text, caret) {
  let start = 0, end = text.length;
  for (const t of assistTokens(text)) {
    if (t.t !== "punct" || t.v !== ";") continue;
    if (t.end <= caret) start = t.end;
    else if (t.at >= caret) { end = t.at; break; }
  }
  return { start, end, text: text.slice(start, end) };
}

/**
 * The tables a statement names where a table goes (after FROM, JOIN, INTO, UPDATE or TABLE, and after a comma of a
 * FROM list), each as its parts, its name as written (folded, parts joined by dots), its last part and its alias.
 * A subquery or a function in FROM is not a table and is skipped; what stands inside a subquery is read too.
 * @param {string} statement
 * @returns {{ parts: { name: string, quoted: boolean }[], name: string, last: string, alias: string | null, at: number }[]}
 */
export function assistTableRefs(statement) {
  const toks = assistTokens(statement);
  const out = [];
  /* per depth of parentheses, whether a comma there continues a FROM list */
  const inFrom = [false];
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t === "punct" && t.v === "(") { depth++; inFrom[depth] = false; continue; }
    if (t.t === "punct" && t.v === ")") { if (depth > 0) depth--; continue; }
    if (t.t === "word" && !t.q && AR_CLAUSES[t.v.toLowerCase()] && !/^(join|on)$/i.test(t.v)) inFrom[depth] = t.v.toLowerCase() === "from";
    const lead = t.t === "word" && !t.q && AR_TABLE_AFTER.has(t.v.toLowerCase());
    const comma = t.t === "punct" && t.v === "," && inFrom[depth];
    if (!lead && !comma) continue;
    let j = i + 1;
    if (arKeyword(toks[j], "only") || arKeyword(toks[j], "lateral")) j++;
    if (t.v.toLowerCase() === "table" && !/^(from|join)$/i.test(String((toks[i - 1] || {}).v))) {
      /* TABLE t is a query; CREATE TABLE t / DROP TABLE t name one being made or dropped, not read */
      if (toks[i - 1] && toks[i - 1].t === "word") continue;
    }
    const w0 = toks[j];
    if (!w0 || w0.t !== "word" || (!w0.q && AR_NOT_ALIAS.has(w0.v.toLowerCase()) && w0.v.toLowerCase() !== "default")) continue;
    const parts = [{ name: arFold(w0), quoted: !!w0.q }];
    let k = j + 1;
    while (parts.length < 3 && toks[k] && toks[k].t === "punct" && toks[k].v === "." && toks[k + 1] && toks[k + 1].t === "word") {
      parts.push({ name: arFold(toks[k + 1]), quoted: !!toks[k + 1].q });
      k += 2;
    }
    if (toks[k] && toks[k].t === "punct" && toks[k].v === "(") continue;            /* a function in FROM */
    let alias = null;
    if (arKeyword(toks[k], "as")) k++;
    const a = toks[k];
    if (a && a.t === "word" && (a.q || !AR_NOT_ALIAS.has(a.v.toLowerCase()))) alias = arFold(a);
    out.push({ parts, name: parts.map((p) => p.name).join("."), last: parts[parts.length - 1].name, alias, at: w0.at });
  }
  return out;
}

/**
 * The clause the caret is in, in the query block around it: `select`, `from`, `where`, `group-by`, `having`,
 * `order-by`, `on`, `set`, `values`, `limit`, or `other` before the first keyword. `grouped`: the block has a GROUP BY
 * or an aggregate call before the caret.
 * @param {string} statement @param {number} caret within the statement
 * @returns {{ clause: string, grouped: boolean }}
 */
export function assistClauseAt(statement, caret) {
  const toks = assistTokens(statement.slice(0, caret));
  let depth = 0;
  const stack = [{ clause: "other", grouped: false }];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t === "punct" && t.v === "(") { depth++; stack[depth] = { clause: stack[depth - 1].clause, grouped: false, sub: false }; continue; }
    if (t.t === "punct" && t.v === ")") { if (depth > 0) depth--; continue; }
    if (t.t !== "word" || t.q) continue;
    const k = t.v.toLowerCase();
    const top = stack[depth];
    if (k === "select") top.sub = true;
    if (AR_CLAUSES[k]) top.clause = AR_CLAUSES[k];
    if (k === "group") top.grouped = true;
    if (/^(count|sum|avg|min|max|string_agg|array_agg|bool_and|bool_or|stddev|variance|percentile_cont|percentile_disc|mode)$/.test(k) && toks[i + 1] && toks[i + 1].v === "(") stack.forEach((s, d) => { if (d === depth) s.grouped = true; });
  }
  /* a parenthesis that is only a call's (count(...)) belongs to the clause around it */
  let d = depth;
  while (d > 0 && !stack[d].sub) d--;
  const block = stack[d];
  const grouped = stack.slice(d, depth + 1).some((s) => s.grouped) || block.grouped;
  return { clause: block.clause, grouped };
}

/**
 * The equality conditions written in the WHERE (or ON) the caret is in, before the comparison being typed:
 * `country = 'PT'`, `t.region = 'EU'`, `n = 3`, joined by AND. What the values at the caret are scoped to (V3).
 * @param {string} statement @param {number} caret within the statement
 * @returns {{ qualifier: string | null, column: string, value: string | number }[]}
 */
export function assistScopeConditions(statement, caret) {
  const toks = assistTokens(statement.slice(0, caret));
  let from = -1;
  for (let i = toks.length - 1; i >= 0; i--) {
    const t = toks[i];
    if (t.t === "word" && !t.q && /^(where|on|having)$/i.test(t.v)) { from = i + 1; break; }
    if (t.t === "word" && !t.q && /^(select|from|group|order|or)$/i.test(t.v)) return [];
  }
  if (from < 0) return [];
  const out = [];
  for (let i = from; i + 2 < toks.length; i++) {
    let q = null, c = toks[i], k = i + 1;
    if (!c || c.t !== "word") continue;
    if (toks[k] && toks[k].v === "." && toks[k + 1] && toks[k + 1].t === "word") { q = arFold(c); c = toks[k + 1]; k += 2; }
    if (!toks[k] || toks[k].v !== "=" || !toks[k + 1]) continue;
    const v = toks[k + 1];
    /* the comparison being typed is the last one: its value is still open, or nothing follows it */
    if (k + 1 === toks.length - 1) break;
    if (v.t === "str" && !v.open) out.push({ qualifier: q, column: arFold(c), value: v.v });
    else if (v.t === "num") out.push({ qualifier: q, column: arFold(c), value: Number(v.v) });
    i = k + 1;
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * Every literal a statement compares a column with: `col = 'v'`, `t.col = 3`, `col IN ('a', 'b')`, anywhere in it.
 * What a run chose in its value slots, before the page decides which of them it may share.
 * @param {string} statement
 * @returns {{ qualifier: string | null, column: string, value: string | number }[]}
 */
export function assistLiterals(statement) {
  const toks = assistTokens(statement);
  const out = [];
  for (let i = 0; i < toks.length && out.length < 32; i++) {
    let q = null, c = toks[i], k = i + 1;
    if (!c || c.t !== "word") continue;
    if (toks[k] && toks[k].v === "." && toks[k + 1] && toks[k + 1].t === "word") { q = arFold(c); c = toks[k + 1]; k += 2; }
    const lit = (t) => (t && t.t === "str" && !t.open ? t.v : t && t.t === "num" ? Number(t.v) : undefined);
    if (toks[k] && toks[k].v === "=" && lit(toks[k + 1]) !== undefined) { out.push({ qualifier: q, column: arFold(c), value: lit(toks[k + 1]) }); i = k + 1; continue; }
    if (arKeyword(toks[k], "in") && toks[k + 1] && toks[k + 1].v === "(") {
      for (let j = k + 2; j < toks.length && toks[j].v !== ")"; j++) if (lit(toks[j]) !== undefined) out.push({ qualifier: q, column: arFold(c), value: lit(toks[j]) });
    }
  }
  return out;
}

const AR_AGGREGATES = /^(count|sum|avg|min|max|string_agg|array_agg|bool_and|bool_or|stddev|variance|percentile_cont|percentile_disc|mode)$/i;
/**
 * The items of the statement's first select list, each as written, with its alias and, for an aggregate call, the
 * function: what ORDER BY in a grouped query offers first.
 * @param {string} statement
 * @returns {{ text: string, alias: string | null, aggregate: string | null }[]}
 */
export function assistSelectItems(statement) {
  const toks = assistTokens(statement);
  const start = toks.findIndex((t) => arKeyword(t, "select"));
  if (start < 0) return [];
  const out = [];
  let depth = 0, from = start + 1;
  const flush = (to) => {
    const part = toks.slice(from, to);
    if (!part.length) return;
    let alias = null, end = part.length;
    const last = part[part.length - 1], prev = part[part.length - 2];
    if (part.length > 1 && last.t === "word" && prev && (arKeyword(prev, "as") || prev.v === ")")) { alias = arFold(last); end = arKeyword(prev, "as") ? part.length - 2 : part.length - 1; }
    const body = part.slice(0, end);
    if (!body.length) return;
    const text = statement.slice(body[0].at, body[body.length - 1].end);
    const agg = body[0].t === "word" && !body[0].q && AR_AGGREGATES.test(body[0].v) && body[1] && body[1].v === "(" ? body[0].v.toLowerCase() : null;
    out.push({ text, alias, aggregate: agg });
  };
  for (let i = start + 1; i < toks.length; i++) {
    const t = toks[i];
    if (t.v === "(") depth++;
    else if (t.v === ")") depth--;
    else if (depth === 0 && t.v === ",") { flush(i); from = i + 1; }
    else if (depth === 0 && t.t === "word" && !t.q && /^(from|where|group|order|limit|having|union|into)$/i.test(t.v)) { flush(i); return out; }
  }
  flush(toks.length);
  return out;
}
