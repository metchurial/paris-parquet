// What a SQL reads and how its statements are made, for a SQL's repository page, its lineage and the SQLs list:
//
// - `sqlNamesOf`: the tables a script reads and the ones it writes, each a name as written (its parts, each quoted or
//   not), from the SQL front-end's model: the relations after FROM and JOIN at any depth, a CTE's name resolved to the
//   CTE (so never a table) and a CTE nothing reads left out, as PostgreSQL never runs one (a data-modifying CTE always
//   runs); the target of CREATE TABLE / VIEW, INSERT, UPDATE, DELETE and MERGE written, MERGE's USING read; a table the
//   script wrote before never one it reads from elsewhere. A statement the model cannot represent (a data-modifying
//   CTE, INSERT … TABLE) is read by its tokens instead. `sqlTablesOf` is the same as dotted names;
// - `sqlNamesOfText`, `sqlTablesOfText`: the same from the text's tokens alone, where no model is to be had (the lean
//   page, a backend without the front-end): a FROM inside a call's parentheses (`EXTRACT(DOW FROM o.ordered_at)`,
//   `SUBSTRING(s FROM 2)`) and IS DISTINCT FROM never name one, a CTE is in scope where PostgreSQL has it, and comments,
//   strings and dollar-quoted text are never read. Both are held to PostgreSQL's own plan by
//   tests/live/postgres/lineage-oracle.test.js (every TPC-DS query, and the cases that trip a reader up);
// - `sqlPlanOf`: the statements' plan as a graph: its parts (CTEs, derived tables, subqueries), the tables they read and
//   how (FROM, a join's kind, a subquery), each statement's result, layered from the tables to the result.

import { sqlLexTokens } from "./mask.js";

/** A table's name parts as written (`[{ name, quoted }]` or strings) as one dotted name. */
const sqllName = (parts) => parts.map((p) => (typeof p === "string" ? p : p.name)).join(".");
/** Name parts as `{ name, quoted }`. */
const sqllParts = (parts) => parts.map((p) => (typeof p === "string" ? { name: p, quoted: false } : { name: String(p.name), quoted: !!p.quoted }));

/**
 * A table's name as a SQL text writes it: its parts, each `{ name, quoted }`, and `text`, the name as written (a
 * quoted part in its quotes).
 * @typedef {{ parts: { name: string, quoted: boolean }[], text: string }} SqlName
 */
/** A name's parts (`{ name, quoted }` or strings) as an SqlName. */
export function sqlName(parts) {
  const ps = sqllParts(parts);
  return { parts: ps, text: ps.map((p) => (p.quoted ? '"' + p.name.replace(/"/g, '""') + '"' : p.name)).join(".") };
}
/** A name's parts as PostgreSQL folds them: an unquoted part in lower case, a quoted one as written. */
export const sqlNameFolded = (name) => sqllParts(name.parts || name).map((p) => (p.quoted ? p.name : p.name.toLowerCase()));
/** The key two names are the same table by, as PostgreSQL folds them: `"Orders"` is not `orders`, `ORDERS` is. */
export const sqlNameKey = (name) => sqlNameFolded(name).join("\u0000");

/**
 * Walks a statement's model: `rel(name, how, owner)` for each relation it reads (a CTE in scope resolved to its part),
 * `part(kind, name, owner, node)` for a CTE, a derived table or a subquery (returns the part's own owner for what is
 * inside it), so the plan and the tables are one reading of the model.
 */
function sqllWalk(model, top, hooks) {
  const query = (q, owner, scope) => {
    const inner = new Map(scope);
    /* a CTE's own name is in scope inside its body too (a recursive CTE reads itself) */
    const defs = (q.ctes || []).map((c) => {
      const id = hooks.part("cte", String(c.name), owner, c);
      inner.set(sqlNameKey([{ name: String(c.name), quoted: !!c.quoted }]), id);
      return [c, id];
    });
    for (const [c, id] of defs) if (c.query) query(c.query, id, inner);
    for (const k of Object.keys(q)) if (k !== "ctes" && k !== "range" && k !== "origin") any(q[k], owner, inner);
  };
  /* a relation in a FROM list or a join's side: a table, a derived table, a join of two, a table function */
  const relation = (n, owner, scope, how) => {
    if (!n || typeof n !== "object") return;
    if (n.kind === "table" && Array.isArray(n.name)) {
      const name = sqllName(n.name);
      const cte = n.name.length === 1 ? scope.get(sqlNameKey(n.name)) : undefined;
      hooks.rel(cte !== undefined ? { part: cte } : { table: name, parts: sqllParts(n.name), node: n }, how, owner);
      return;
    }
    if (n.kind === "join") {
      relation(n.left, owner, scope, how);
      relation(n.right, owner, scope, (n.joinType || "inner") + " join");
      any(n.on, owner, scope);
      return;
    }
    if (n.kind === "subquery" && n.query) {
      const id = hooks.part("derived", n.alias ? String(n.alias) : "", owner, n);
      hooks.rel({ part: id }, how, owner);
      query(n.query, id, scope);
      return;
    }
    any(n, owner, scope);
  };
  /* anything else: a FROM list, an expression; a subquery in it is a part of its own */
  const any = (n, owner, scope) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { for (const x of n) any(x, owner, scope); return; }
    if (n.kind === "query") { query(n, owner, scope); return; }
    if (n.kind === "select") {
      for (const f of n.from || []) relation(f, owner, scope, "from");
      for (const k of Object.keys(n)) if (k !== "from" && k !== "range" && k !== "origin") any(n[k], owner, scope);
      return;
    }
    /* a scalar subquery, IN (SELECT …), EXISTS (SELECT …), ANY (SELECT …) */
    if (n.query && typeof n.query === "object" && n.query.kind === "query") {
      const id = hooks.part("subquery", "", owner, n);
      hooks.rel({ part: id }, "subquery", owner);
      query(n.query, id, scope);
      for (const k of Object.keys(n)) if (k !== "query" && k !== "range" && k !== "origin") any(n[k], owner, scope);
      return;
    }
    for (const k of Object.keys(n)) if (k !== "range" && k !== "origin") any(n[k], owner, scope);
  };
  const m = model;
  if (!m || typeof m !== "object") return;
  if (m.kind === "query") return query(m, top, new Map());
  if (m.kind === "createTable" || m.kind === "createView") return m.query ? query(m.query, top, new Map()) : undefined;
  if (m.kind === "insert") return m.source ? any(m.source, top, new Map()) : undefined;
  if (m.kind === "update" || m.kind === "delete" || m.kind === "merge") {
    /* UPDATE … FROM and DELETE … USING read their relations as a FROM list does; MERGE … USING its one source */
    for (const k of ["from", "using"]) for (const u of Array.isArray(m[k]) ? m[k] : []) relation(u, top, new Map(), "from");
    if (m.kind === "merge" && m.source) relation(m.source, top, new Map(), "using");
    for (const k of Object.keys(m)) if (!["table", "target", "from", "using", "source", "range", "origin"].includes(k)) any(m[k], top, new Map());
  }
}

/** The name parts of the table a statement makes or changes; null for one that only reads. */
function sqllTargetParts(m) {
  if (!m || typeof m !== "object") return null;
  if ((m.kind === "createTable" || m.kind === "createView") && Array.isArray(m.name)) return m.name;
  if (m.kind === "insert" && Array.isArray(m.table)) return m.table;
  if ((m.kind === "update" || m.kind === "delete") && m.table && Array.isArray(m.table.name)) return m.table.name;
  if (m.kind === "merge" && m.target && Array.isArray(m.target.name)) return m.target.name;
  return null;
}
/** Whether the front-end could not represent some of a statement: its tokens are read instead. */
function sqllUnrepresented(n) {
  if (!n || typeof n !== "object") return false;
  if (Array.isArray(n)) return n.some(sqllUnrepresented);
  if (n.kind === "unrepresentable") return true;
  for (const k of Object.keys(n)) if (k !== "range" && k !== "origin" && sqllUnrepresented(n[k])) return true;
  return false;
}

/**
 * One statement's reads and writes from its model: the tables read by the statement itself or by a part of it that
 * it reaches (a CTE nothing reads is never run, so its tables are not read), in the order they are named.
 * @returns {{ reads: SqlName[], writes: SqlName[] }}
 */
function sqllModelNames(m) {
  let next = 0;
  const reads = [], edges = new Map([["top", []]]);
  sqllWalk(m, "top", {
    part: () => { next++; edges.set(next, []); return next; },
    rel: (r, _how, owner) => {
      if (!edges.has(owner)) edges.set(owner, []);
      if (r.part !== undefined) edges.get(owner).push(r.part);
      else reads.push({ owner, name: sqlName(r.parts) });
    },
  });
  const reached = new Set(["top"]), todo = ["top"];
  while (todo.length) for (const p of edges.get(todo.pop()) || []) if (!reached.has(p)) { reached.add(p); todo.push(p); }
  const target = sqllTargetParts(m);
  return { reads: reads.filter((r) => reached.has(r.owner)).map((r) => r.name), writes: target ? [sqlName(target)] : [] };
}

/** Adds one statement's names to a script's: a read once, unless the script wrote that table before; a write once. */
function sqllMerge(into, got) {
  for (const n of got.reads) { const k = sqlNameKey(n); if (!into.writes.has(k) && !into.reads.has(k)) into.reads.set(k, n); }
  for (const n of got.writes) { const k = sqlNameKey(n); if (!into.writes.has(k)) into.writes.set(k, n); }
}

/**
 * The tables a script reads and writes, from the front-end's model of each statement (`buildModels`' statements, or
 * their models): each once, as written the first time, in the order the script names them. `text`, the script's
 * text, is what a statement the model cannot represent is read from instead (by its `range`); without it, such a
 * statement names nothing.
 * @param {({ model?: any, range?: [number, number] } | any)[]} statements
 * @param {string} [text]
 * @returns {{ reads: SqlName[], writes: SqlName[] }}
 */
export function sqlNamesOf(statements, text = "") {
  const out = { reads: new Map(), writes: new Map() };
  for (const st of statements || []) {
    const m = st && st.model !== undefined ? st.model : st;
    if (!sqllUnrepresented(m)) sqllMerge(out, sqllModelNames(m));
    else if (text && st && Array.isArray(st.range)) for (const got of sqllTokenStatements(String(text).slice(st.range[0], st.range[1]))) sqllMerge(out, got);
  }
  return { reads: [...out.reads.values()], writes: [...out.writes.values()] };
}

/**
 * `sqlNamesOf` as dotted names, as written (a quoted part without its quotes).
 * @param {({ model?: any, range?: [number, number] } | any)[]} statements
 * @param {string} [text]
 * @returns {{ reads: string[], writes: string[] }}
 */
export function sqlTablesOf(statements, text = "") {
  const got = sqlNamesOf(statements, text);
  const dotted = (n) => sqllName(n.parts);
  return { reads: got.reads.map(dotted), writes: got.writes.map(dotted) };
}

/**
 * A script's plan outline, for its repository page's Plan and the workbench's Derive tree alike: each table it reads,
 * each part (a CTE, a derived table, a subquery), each statement's result (the table it makes, or "result"), what each
 * reads and how, and where each is in the text. `layer` is how far a node is from the tables (0), so the graph is drawn
 * in columns, the results last; `in` is the part a part is written in (null for a result or a table). A table a
 * statement made is what a later one reads by its name. With the script's `text`:
 * - `spans`, exactly where the node is: a table every place it is read as a relation (its name, past any alias; a
 *   comma's join too, never a column of the same name, nor a comment or a string: the model's own relations), a CTE its
 *   body, a derived table its parentheses and its alias, a subquery its parentheses, a result its statement's own query
 *   after its CTEs; [start, end) offsets, blanks at either end left out;
 * - `body`, a part's own query (a CTE's body, a derived table's or a subquery's inside its parentheses, a result's
 *   span), null for a table.
 * Each part keeps the model node it came from (`origin`, not enumerable): a CTE's definition, a derived table's
 * relation, a subquery's holder (the scalar subquery, EXISTS, IN or ANY), the very nodes the plan executor makes its
 * parts from (application/engine/executor/exec.js rxMadeOpen), so its runs are matched to the outline's parts.
 * @param {({ model?: any, range?: [number, number] } | any)[]} statements
 * @param {string} [text]
 * @returns {{ nodes: { id: string, kind: "table" | "cte" | "derived" | "subquery" | "result", name: string, reads: { id: string, how: string }[], layer: number, statement: number, range: [number, number] | null, in: string | null, spans: [number, number][], body: [number, number] | null }[] }}
 */
export function sqlPlanOf(statements, text = "") {
  const nodes = [], byId = new Map(), tables = new Map();
  const list = (statements || []).map((st) => ({ m: st && st.model !== undefined ? st.model : st, range: st && Array.isArray(st.range) ? st.range : null })).filter(({ m }) => m && typeof m === "object");
  const add = (n) => { nodes.push(n); byId.set(n.id, n); return n.id; };
  const hide = (n, origin) => Object.defineProperty(n, "origin", { value: origin, enumerable: false });
  const counts = { table: 0, cte: 0, derived: 0, subquery: 0 }, unnamed = new Map();
  const at = sqllPlaces(text);
  const tableNode = (parts) => {
    const name = sqlName(parts), k = sqlNameKey(name);
    if (!tables.has(k)) tables.set(k, add({ id: "t" + ++counts.table, kind: "table", name: name.text, reads: [], layer: 0, statement: -1, range: null, spans: [], body: null }));
    return tables.get(k);
  };
  /* only statements that read something are drawn: a DDL or a plain write of literals has no plan */
  const drawn = list.map((x, i) => ({ ...x, i })).filter(({ m }) => ["query", "createTable", "createView", "insert", "update", "delete", "merge"].includes(m.kind));
  drawn.forEach(({ m, i, range }, k) => {
    const target = sqllTargetParts(m);
    const last = k === drawn.length - 1;
    const where = range || (Array.isArray(m.range) ? m.range : null);
    const result = add({ id: "r" + i, kind: "result", name: target ? sqlName(target).text : last ? "result" : "statement " + (i + 1), reads: [], layer: 0, statement: i, range: where, spans: [], body: null });
    const ctes = [];
    sqllWalk(m, result, {
      part: (kind, name, owner, node) => {
        counts[kind]++;
        /* a part with no name of its own is named after the part it is in: `order_lines · subquery`, then `… 2` */
        let named = name;
        if (!named) {
          const base = (byId.get(owner)?.name || "result") + " · " + (kind === "derived" ? "derived table" : kind);
          const n = (unnamed.get(base) || 0) + 1;
          unnamed.set(base, n);
          named = n > 1 ? base + " " + n : base;
        }
        const n = hide({ id: { cte: "c", derived: "d", subquery: "q" }[kind] + counts[kind], kind, name: named, reads: [], layer: 0, statement: i, range: Array.isArray(node.range) ? node.range : null, owner, spans: [], body: null }, node);
        const part = kind === "cte" ? null : at.partSpan(node);
        if (part) { n.spans.push(part.place); n.body = part.body; }
        if (kind === "cte") ctes.push(n);
        return add(n);
      },
      rel: (r, how, owner) => {
        const id = r.part !== undefined ? r.part : tableNode(r.parts);
        if (r.part === undefined && r.node && Array.isArray(r.node.range)) { const s = at.nameSpan(r.node.range[0]); if (s) byId.get(id).spans.push(s); }
        const from = byId.get(owner);
        if (!from || id === owner || from.reads.some((x) => x.id === id)) return;
        from.reads.push({ id, how });
      },
    });
    /* a CTE's body: the definition of its name in this statement's text whose body holds what the model has a place
       for inside it, else the first of that name not yet taken */
    const taken = new Set();
    for (const c of ctes) {
      const span = at.cteSpan(c.origin, where, taken);
      if (span) c.spans.push(span);
    }
    /* the result: its statement's own query, after the CTEs written at its top */
    if (where) {
      const tops = ctes.filter((c) => c.owner === result && c.spans.length).map((c) => at.after(c.spans[0][1]));
      const s = at.trim([Math.max(where[0], ...tops), where[1]]);
      if (s) byId.get(result).spans.push(s);
    }
    /* what it makes is the table a later statement reads by that name (one read before keeps its own node) */
    if (target) tables.set(sqlNameKey(sqlName(target)), result);
  });
  for (const n of nodes) {
    n.spans.sort((a, b) => a[0] - b[0]);
    if (n.kind !== "table" && !n.body) n.body = n.spans[0] || null;
  }
  /* each node's layer: one past the farthest of what it reads (a recursive CTE's own read is not followed) */
  const seen = new Set();
  const layer = (n) => {
    if (seen.has(n.id)) return n.layer;
    seen.add(n.id);
    n.layer = n.reads.reduce((d, r) => Math.max(d, layer(byId.get(r.id)) + 1), n.kind === "table" ? 0 : 1);
    return n.layer;
  };
  for (const n of nodes) layer(n);
  /* a result nothing else reads stands last, in the last column */
  const end = nodes.reduce((d, n) => Math.max(d, n.layer), 0);
  const read = new Set(nodes.flatMap((n) => n.reads.map((r) => r.id)));
  for (const n of nodes) if (n.kind === "result" && !read.has(n.id)) n.layer = end;
  for (const n of nodes) { n.in = n.owner || null; delete n.owner; }
  return { nodes };
}

/**
 * Returns a node's lineage in a graph of reads: `up`, every node it reads, directly or through another, and `down`,
 * every node that reads it, directly or through another; the node itself is in neither. The workbench's Derive tree
 * marks a part's so, and the repository page's Plan tree a plan node's.
 * @param {Map<string, Iterable<string>>} reads each node's id, and the ids of the nodes it reads
 * @param {string} center the node in focus
 * @returns {{ up: Set<string>, down: Set<string> }}
 */
export function sqlLineageOf(reads, center) {
  const readers = new Map([...reads.keys()].map((id) => [id, new Set()]));
  for (const [id, set] of reads) for (const r of set) readers.get(r)?.add(id);
  const reach = (edges) => {
    const seen = new Set(), todo = [center];
    while (todo.length) for (const n of edges.get(todo.pop()) || []) if (!seen.has(n)) { seen.add(n); todo.push(n); }
    seen.delete(center);
    return seen;
  };
  return { up: reach(reads), down: reach(readers) };
}

/**
 * A plan outline as a tree, the one the repository page's Plan and the workbench's Derive tree both draw: each result
 * nothing reads on top, under each node what it reads, in the order it reads them; a node read twice is whole under its
 * first reader and `dup` (a row that says it is above) under the others.
 * @param {{ nodes: { id: string, kind: string, reads: { id: string }[] }[] }} plan
 * @returns {{ id: string, depth: number, parent: string | null, dup: boolean }[]}
 */
export function sqlPlanTree(plan) {
  const byId = new Map(plan.nodes.map((n) => [n.id, n]));
  const read = new Set(plan.nodes.flatMap((n) => n.reads.map((r) => r.id)));
  const rows = [], seen = new Set();
  const row = (n, depth, parent) => {
    const dup = seen.has(n.id);
    seen.add(n.id);
    rows.push({ id: n.id, depth, parent, dup });
    if (!dup) for (const r of n.reads) { const k = byId.get(r.id); if (k) row(k, depth + 1, n.id); }
  };
  for (const n of plan.nodes) if (n.kind === "result" && !read.has(n.id)) row(n, 0, null);
  return rows;
}

/** The first place the model keeps inside a node (a relation's, a subquery's), or -1. */
function sqllFirstAt(node) {
  let lo = -1;
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { for (const x of n) walk(x); return; }
    if (Array.isArray(n.range) && (lo < 0 || n.range[0] < lo)) lo = n.range[0];
    for (const k of Object.keys(n)) if (k !== "range" && k !== "origin") walk(n[k]);
  };
  walk(node);
  return lo;
}

/**
 * Where a plan's nodes are in a text, by its tokens and the model's own places: never by a name looked for, so a
 * column, a comment or a string is never taken for a table. Every answer is [start, end) offsets, or null.
 */
function sqllPlaces(text) {
  const s = String(text || "");
  const t = sqllTokens(s);
  const { toks, ch, low, ident, part, cteOpen } = t;
  /* each parenthesis's partner */
  const close = new Map(), opens = [];
  for (let i = 0; i < toks.length; i++) {
    if (ch(toks[i]) === "(") opens.push(i);
    else if (ch(toks[i]) === ")" && opens.length) close.set(opens.pop(), i);
  }
  /* the first token at or after a place */
  const index = (pos) => { let lo = 0, hi = toks.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (toks[mid].start < pos) lo = mid + 1; else hi = mid; } return lo; };
  const trim = (span) => {
    if (!span) return null;
    let [a, b] = span;
    while (a < b && /\s/.test(s[a])) a++;
    while (b > a && /\s/.test(s[b - 1])) b--;
    return b > a ? [a, b] : null;
  };
  const query = (o) => ch(toks[o]) === "(" && close.has(o) && (SQLL_QUERY.has(low(toks[o + 1])) || SQLL_WRITES.has(low(toks[o + 1])));
  const inside = (o) => trim([toks[o].end, toks[close.get(o)].start]);
  /* where parentheses open (the index of the "(" token), or -1: the first holding a query from a to b */
  const queryIn = (a, b) => { for (let o = index(a); o < toks.length && toks[o].start < b; o++) if (query(o)) return o; return -1; };
  /* the first at or after a place */
  const parenAt = (pos) => { for (let o = index(pos); o < toks.length; o++) if (ch(toks[o]) === "(") return close.has(o) ? o : -1; return -1; };
  /* the innermost around a place that come right after one of `words` (IN, ANY, ALL, SOME) */
  const around = (pos, words) => {
    let best = -1;
    for (const [o, c] of close) if (toks[o].start < pos && toks[c].start >= pos && words.has(low(toks[o - 1])) && (best < 0 || toks[o].start > toks[best].start)) best = o;
    return best;
  };
  /* every CTE defined in the text: its name's key and its body's parentheses */
  const ctes = [], cteCloses = new Set();
  for (let i = 0; i < toks.length; i++) {
    const prev = low(toks[i - 1]);
    if (!ident(toks[i]) || !(prev === "with" || prev === "recursive" || (ch(toks[i - 1]) === "," && cteCloses.has(i - 2)))) continue;
    const open = cteOpen(i);
    if (open < 0 || !close.has(open)) continue;
    ctes.push({ key: sqlNameKey(sqlName([part(toks[i])])), open });
    cteCloses.add(close.get(open));
  }
  return {
    trim,
    /* past a place's token (a body's closing parenthesis) */
    after: (pos) => { const i = index(pos); return i + 1 < toks.length ? toks[i + 1].start : s.length; },
    /* a relation's name at a place, without its alias */
    nameSpan: (pos) => {
      let i = index(pos);
      if (low(toks[i]) === "only" && ident(toks[i + 1])) i++;
      if (!ident(toks[i])) return null;
      const a = toks[i].start;
      while (ch(toks[i + 1]) === "." && ident(toks[i + 2])) i += 2;
      return [a, toks[i].end];
    },
    /* a derived table's or a subquery's own parentheses: a derived table's and a scalar subquery's open where the model
       places it (`(SELECT …) alias`, LATERAL before it), EXISTS's right after its keyword; an IN's and an ANY's are the
       ones after their keyword around the first place the model keeps inside the query (or, with none kept there, the
       first after the IN's left side). `place` is the part as it stands (its parentheses, and a derived table's alias
       after them), `body` its query inside them; null when there is none */
    partSpan: (node) => {
      const quantified = node.kind === "in" || node.kind === "quantified";
      const first = sqllFirstAt(node.query);
      const o = !quantified && Array.isArray(node.range) ? parenAt(node.range[0])
        : first >= 0 ? around(first, node.kind === "in" ? SQLL_IN : SQLL_ANY)
          : node.expr && Array.isArray(node.expr.range) ? queryIn(node.expr.range[1], s.length) : -1;
      if (o < 0) return null;
      const end = node.kind === "subquery" && node.alias && Array.isArray(node.range) ? Math.max(toks[close.get(o)].end, node.range[1]) : toks[close.get(o)].end;
      const body = inside(o), place = trim([toks[o].start, end]);
      return body && place ? { body, place } : null;
    },
    /* a CTE's body: of the definitions of its name in the statement, the one around what the model keeps inside it,
       else the first not taken yet */
    cteSpan: (def, where, taken) => {
      const key = sqlNameKey(sqlName([def.quoted ? { name: String(def.name), quoted: true } : String(def.name)]));
      const mine = ctes.filter((c) => c.key === key && (!where || (toks[c.open].start >= where[0] && toks[c.open].start < where[1])));
      const first = sqllFirstAt(def.query);
      const hit = (first >= 0 && mine.find((c) => toks[c.open].start < first && toks[close.get(c.open)].start >= first && !taken.has(c.open))) || mine.find((c) => !taken.has(c.open));
      if (!hit) return null;
      taken.add(hit.open);
      return inside(hit.open);
    },
  };
}

/** A text's tokens without blanks and comments, and what the readings below ask of them. */
function sqllTokens(text) {
  const s = String(text || "");
  const toks = sqlLexTokens(s).filter((x) => x.kind !== "space" && x.kind !== "comment");
  const low = (x) => (x && x.kind === "word" ? s.slice(x.start, x.end).toLowerCase() : "");
  const ch = (x) => (x && x.kind === "punct" ? s[x.start] : "");
  const ident = (x) => !!x && (x.kind === "word" || x.kind === "name");
  const bare = (x) => (x.kind === "name" ? s.slice(x.start + 1, x.end - 1) : s.slice(x.start, x.end));
  /* a name's part as `{ name, quoted }`: a quoted one's doubled quotes made one */
  const part = (x) => (x.kind === "name" ? { name: bare(x).replace(/""/g, '"'), quoted: true } : { name: bare(x), quoted: false });
  /* the index past a balanced parenthesis that opens at i */
  const past = (i) => { let d = 0; for (let j = i; j < toks.length; j++) { if (ch(toks[j]) === "(") d++; else if (ch(toks[j]) === ")" && --d === 0) return j + 1; } return toks.length; };
  /* after a CTE's name at i, `[(columns)] AS [[NOT] MATERIALIZED] (` and a query (or a write): the index of that "(", else -1 */
  const cteOpen = (i) => {
    let j = i + 1;
    if (ch(toks[j]) === "(") j = past(j);
    if (low(toks[j]) !== "as") return -1;
    j++;
    if (low(toks[j]) === "not") j++;
    if (low(toks[j]) === "materialized") j++;
    return ch(toks[j]) === "(" && (SQLL_QUERY.has(low(toks[j + 1])) || SQLL_WRITES.has(low(toks[j + 1]))) ? j : -1;
  };
  return { toks, low, ch, ident, bare, part, past, cteOpen };
}

/* words after which a parenthesis holds a query or a list, never a call's arguments */
const SQLL_NOT_CALL = new Set(["from", "join", "in", "exists", "as", "any", "all", "some", "lateral", "select", "where", "on", "and", "or", "not", "union", "intersect", "except", "with", "values", "using", "having", "by", "then", "else", "when", "case", "materialized", "into", "set", "returning"]);
/* words that end a FROM list at its level (ON and USING go on to a join's condition, after which a comma or a JOIN
   goes on with the list) */
const SQLL_ENDS_FROM = new Set(["where", "group", "order", "having", "limit", "offset", "FETCH", "WINDOW", "for", "union", "intersect", "except", "select", "set", "returning", "into", "values"].map((w) => w.toLowerCase()));
/* words between FROM or JOIN and the relation */
const SQLL_SKIP = new Set(["only", "lateral"]);
const SQLL_QUERY = new Set(["select", "with", "values", "table"]);
/* what a data-modifying CTE's body starts with */
const SQLL_WRITES = new Set(["insert", "update", "delete", "merge"]);
/* the words before TABLE when it is a query (`… UNION TABLE t`) */
const SQLL_SET = new Set(["union", "intersect", "except", "all", "distinct"]);
/* the words right before an IN's and an ANY's (ALL's, SOME's) query in parentheses */
const SQLL_IN = new Set(["in"]);
const SQLL_ANY = new Set(["any", "all", "some"]);

/**
 * Each statement of a text, read by its tokens: the tables it reads and the ones it writes. A statement is read level
 * by level (a parenthesis is a level): FROM and JOIN start a FROM list, whose every comma, and every JOIN after a
 * join's ON or USING, names a relation; a parenthesis is a call's (skipped: `EXTRACT(… FROM x)`), a subquery or a
 * join of its own. A CTE is in scope from its name on, at its level and inside it; what a CTE nothing reaches reads
 * is never run, as PostgreSQL never runs it (a data-modifying CTE always runs). The target of INSERT INTO, UPDATE,
 * DELETE FROM, MERGE INTO and CREATE TABLE / VIEW is written; DELETE's USING and MERGE's USING are read.
 * @returns {{ reads: SqlName[], writes: SqlName[] }[]}
 */
function sqllTokenStatements(text) {
  const t = sqllTokens(text);
  const out = [];
  let from = 0, depth = 0;
  for (let i = 0; i <= t.toks.length; i++) {
    const c = i < t.toks.length ? t.ch(t.toks[i]) : ";";
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && (depth === 0 || i === t.toks.length)) {
      if (i > from) out.push(sqllTokenStatement(t, from, i));
      from = i + 1;
      depth = 0;
    }
  }
  return out;
}

/** One statement's reads and writes, its tokens from a to b (see sqllTokenStatements). */
function sqllTokenStatement(t, a, b) {
  const { toks, low, ch, ident, part, cteOpen } = t;
  const nameAt = (j) => {
    if (!ident(toks[j])) return null;
    const parts = [part(toks[j])];
    while (ch(toks[j + 1]) === "." && ident(toks[j + 2])) { parts.push(part(toks[j + 2])); j += 2; }
    return { name: sqlName(parts), end: j };
  };
  /* who reads what: 0 the statement, a CTE's body its own number; a CTE read from another is an edge */
  let parts = 0;
  const edges = new Map([[0, new Set()]]), always = new Set([0]);
  const reads = [], writes = [];
  const level = (owner, more = {}) => ({ call: false, from: false, owner, ctes: new Map(), cteClose: -1, dml: "", inserting: false, created: false, cte: false, ...more });
  const stack = [level(0)];
  let pendingCte = null, pendingGroup = -1;
  const cteIn = (key) => { for (let k = stack.length - 1; k >= 0; k--) if (stack[k].ctes.has(key)) return stack[k].ctes.get(key); return undefined; };
  const read = (name, top) => {
    const cte = name.parts.length === 1 ? cteIn(sqlNameKey(name)) : undefined;
    if (cte !== undefined) edges.get(top.owner).add(cte);
    else reads.push({ owner: top.owner, name });
  };
  /* the relation at j of a FROM list: a table read (or a CTE); a join in parentheses read from inside; a subquery or a
     table function nothing here */
  const take = (j, top) => {
    while (SQLL_SKIP.has(low(toks[j]))) j++;
    if (ch(toks[j]) === "(") { if (!SQLL_QUERY.has(low(toks[j + 1]))) pendingGroup = j; return; }
    if (!ident(toks[j]) || SQLL_QUERY.has(low(toks[j])) || (low(toks[j]) === "rows" && low(toks[j + 1]) === "from")) return;
    const n = nameAt(j);
    if (ch(toks[n.end + 1]) !== "(") read(n.name, top);
  };
  /* the table a write names at j (past ONLY): written; the index of its last part */
  const target = (j) => {
    while (low(toks[j]) === "only") j++;
    const n = nameAt(j);
    if (!n) return j - 1;
    writes.push(n.name);
    return n.end;
  };
  /* a statement's head: its first word, the first in parentheses (a CTE's body), or the first after its CTEs */
  const head = (i, top) => i === a || ch(toks[i - 1]) === "(" || (ch(toks[i - 1]) === ")" && top.cteClose === i - 1);
  /* CREATE [OR REPLACE] [TEMP | TEMPORARY | UNLOGGED] [MATERIALIZED] TABLE | VIEW [IF NOT EXISTS] at i: its name's index, else -1 */
  const created = (i) => {
    let j = i + 1;
    while (/^(or|replace|temp|temporary|unlogged|materialized|local|global|recursive)$/.test(low(toks[j]))) j++;
    if (low(toks[j]) !== "table" && low(toks[j]) !== "view") return -1;
    j++;
    return low(toks[j]) === "if" ? j + 3 : j;
  };
  for (let i = a; i < b; i++) {
    const x = toks[i], c = ch(x), top = stack[stack.length - 1];
    if (c === "(") {
      if (pendingCte && pendingCte.open === i) {
        if (SQLL_WRITES.has(low(toks[i + 1]))) always.add(pendingCte.id);
        stack.push(level(pendingCte.id, { cte: true }));
        pendingCte = null;
      } else if (pendingGroup === i) {
        pendingGroup = -1;
        stack.push(level(top.owner, { from: "list" }));
        take(i + 1, stack[stack.length - 1]);
      } else {
        const before = i > a ? toks[i - 1] : null;
        const call = !!before && (before.kind === "name" || (before.kind === "word" && !SQLL_NOT_CALL.has(low(before)))) && !SQLL_QUERY.has(low(toks[i + 1]));
        stack.push(level(top.owner, { call }));
      }
      continue;
    }
    if (c === ")") {
      if (stack.length > 1 && stack.pop().cte) stack[stack.length - 1].cteClose = i;
      continue;
    }
    if (top.call) continue;
    if (c === ",") {
      if (top.from) { top.from = "list"; take(i + 1, top); }
      continue;
    }
    if (!ident(x)) continue;
    const w = low(x), prev = i > a ? low(toks[i - 1]) : "";
    /* a CTE: `name [(columns)] AS [[NOT] MATERIALIZED] (`, after WITH [RECURSIVE] or after the comma after another */
    if (prev === "with" || prev === "recursive" || (ch(toks[i - 1]) === "," && top.cteClose === i - 2)) {
      const open = cteOpen(i);
      if (open >= 0) {
        edges.set(++parts, new Set());
        top.ctes.set(sqlNameKey(sqlName([part(x)])), parts);
        pendingCte = { open, id: parts };
        i = open - 1;
        continue;
      }
    }
    if (head(i, top)) {
      if (w === "insert" && low(toks[i + 1]) === "into") { i = target(i + 2); top.inserting = true; continue; }
      if (w === "update") { i = target(i + 1); continue; }
      if (w === "delete" && low(toks[i + 1]) === "from") { i = target(i + 2); top.dml = "delete"; continue; }
      if (w === "merge" && low(toks[i + 1]) === "into") { i = target(i + 2); top.dml = "merge"; continue; }
      if (w === "create" && created(i) >= 0) { i = target(created(i)); top.created = true; continue; }
      if (w === "table") { take(i + 1, top); continue; }
    }
    /* TABLE t as a query: after INSERT's target, a set operation, or CREATE … AS */
    if (w === "table" && (top.inserting || SQLL_SET.has(prev) || (prev === "as" && top.created))) { take(i + 1, top); continue; }
    if (w === "select" || w === "values" || w === "default") top.inserting = false;
    if (w === "using") {
      if (top.dml === "delete") { top.dml = ""; top.from = "list"; take(i + 1, top); }
      else if (top.dml === "merge") { top.dml = ""; take(i + 1, top); }
      else if (top.from) top.from = "cond";
      continue;
    }
    if (w === "on") { if (top.from) top.from = "cond"; continue; }
    if (SQLL_ENDS_FROM.has(w)) { top.from = false; continue; }
    if (w !== "from" && w !== "join") continue;
    /* IS [NOT] DISTINCT FROM compares two values */
    if (w === "from" && prev === "distinct") continue;
    top.from = "list";
    take(i + 1, top);
  }
  const reached = new Set(always), todo = [...always];
  while (todo.length) for (const p of edges.get(todo.pop()) || []) if (!reached.has(p)) { reached.add(p); todo.push(p); }
  return { reads: reads.filter((r) => reached.has(r.owner)).map((r) => r.name), writes };
}

/**
 * The tables a SQL text reads and writes by its tokens alone, where no model is to be had (sqllTokenStatements, read
 * as `sqlNamesOf` reads a script): each once, as written the first time, in the order the script names them.
 * @param {string} text
 * @returns {{ reads: SqlName[], writes: SqlName[] }}
 */
export function sqlNamesOfText(text) {
  const out = { reads: new Map(), writes: new Map() };
  for (const got of sqllTokenStatements(text)) sqllMerge(out, got);
  return { reads: [...out.reads.values()], writes: [...out.writes.values()] };
}

/**
 * The tables a SQL text reads by its tokens (`sqlNamesOfText`'s reads), as dotted names as written.
 * @param {string} text
 * @returns {string[]}
 */
export const sqlTablesOfText = (text) => sqlNamesOfText(text).reads.map((n) => sqllName(n.parts));
