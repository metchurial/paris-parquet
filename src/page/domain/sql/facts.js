// A statement's structural facts, read from the SQL front-end's model in metchurial's vocabulary
// (metchurial docs/query-identity.md), so the SQL event log names a query by what it does and not by how it is
// written: alias-, order- and literal-free, and the same for a comma join and its JOIN … ON.
//
// | fact | example | what |
// |---|---|---|
// | `TBL|schema|table` | `TBL|SALES|ORDERS`, `TBL|(no-schema)|ORDERS` | every real table read or written, aliases resolved |
// | `JOINTYPE|type=n` | `JOINTYPE|LEFT=1` | how many joins of each type (JOIN, INNER and a comma are INNER) |
// | `REL|op|t1.c1|t2.c2` | `REL|=|ORDERS.CUST_NO|CUSTOMERS.CUST_NO` | a comparison joining two tables, the pair sorted |
// | `PRED|operand|op` | `PRED|ORDERS.STATUS|IN` | one filter of a WHERE or an ON: what it filters, and how |
// | `GROUPBY|operand` | `GROUPBY|ORDERS.CUST_NO` | one GROUP BY item |
// | `SHAPE|BLOCKS=n` | `SHAPE|BLOCKS=2` | how many query blocks (SELECTs) the statement has |
//
// An operand is TABLE.COLUMN for a qualified column, the bare COLUMN unqualified, FN(…) over a call's column arguments
// (its literals dropped), and EXPR for anything else. A literal never reaches a fact; neither does an alias, the select
// list, HAVING or ORDER BY. Names are upper-cased, as metchurial writes them, whatever the dialect folds to.

const SQLF_FLIP = { "<": ">", ">": "<", "<=": ">=", ">=": "<=" };
const SQLF_COMPARE = new Set(["=", "<>", "!=", "<", "<=", ">", ">=", "<=>"]);

const sqlfName = (p) => String(typeof p === "string" ? p : p && p.name).toUpperCase();

/**
 * The facts of one statement's model, sorted, each once.
 * @param {any} model a statement's model (the front-end's `buildModels`), or null
 * @returns {string[]}
 */
export function sqlFactsOf(model) {
  if (!model || typeof model !== "object") return [];
  const facts = new Set(), joins = new Map();
  let blocks = 0;
  const join = (type) => joins.set(type, (joins.get(type) || 0) + 1);
  const table = (parts) => {
    const names = (parts || []).map(sqlfName);
    if (!names.length) return null;
    const name = names[names.length - 1];
    facts.add("TBL|" + (names.length > 1 ? names[names.length - 2] : "(no-schema)") + "|" + name);
    return name;
  };

  /** A column's table in `scope` (alias or name to the table's name), or its own qualifier upper-cased. */
  const columnOf = (e, scope) => {
    const q = e.qualifier && e.qualifier.length ? sqlfName(e.qualifier[e.qualifier.length - 1]) : null;
    const name = sqlfName(e.name);
    if (!q) return { table: null, text: name };
    const t = scope.get(q) || q;
    return { table: t, text: t + "." + name };
  };
  const operand = (e, scope) => {
    if (!e || typeof e !== "object") return "EXPR";
    if (e.kind === "column") return columnOf(e, scope).text;
    if (e.kind === "call") {
      const cols = [];
      const gather = (x) => {
        if (!x || typeof x !== "object") return;
        if (Array.isArray(x)) { for (const y of x) gather(y); return; }
        if (x.kind === "column") { cols.push(columnOf(x, scope).text); return; }
        if (x.kind === "subquery" || x.kind === "query") return;
        for (const k of Object.keys(x)) if (k !== "range" && k !== "raw") gather(x[k]);
      };
      gather(e.args);
      return sqlfName(e.name) + "(" + cols.join(",") + ")";
    }
    if (e.kind === "cast" || e.kind === "unary") return operand(e.kind === "cast" ? e.expr : e.operand, scope);
    return "EXPR";
  };
  const isColumn = (e) => e && e.kind === "column";

  /** One atom of a condition: a REL when it compares columns of two tables, else a PRED. */
  const atom = (e, scope) => {
    if (!e || typeof e !== "object") return;
    const not = (op, neg) => (neg ? "NOT " : "") + op;
    switch (e.kind) {
      case "binary": {
        if (!SQLF_COMPARE.has(e.op)) { facts.add("PRED|EXPR|" + String(e.op).toUpperCase()); return; }
        const op = e.op === "!=" ? "<>" : e.op;
        if (isColumn(e.left) && isColumn(e.right)) {
          const a = columnOf(e.left, scope), b = columnOf(e.right, scope);
          if (a.table && b.table && a.table !== b.table) {
            facts.add(a.text <= b.text ? "REL|" + op + "|" + a.text + "|" + b.text : "REL|" + (SQLF_FLIP[op] || op) + "|" + b.text + "|" + a.text);
            return;
          }
        }
        const side = isColumn(e.left) || e.left?.kind === "call" ? e.left : isColumn(e.right) || e.right?.kind === "call" ? e.right : e.left;
        facts.add("PRED|" + operand(side, scope) + "|" + op);
        return;
      }
      case "in": facts.add("PRED|" + operand(e.expr, scope) + "|" + not("IN", e.negated)); return;
      case "between": facts.add("PRED|" + operand(e.expr, scope) + "|" + not("BETWEEN", e.negated)); return;
      case "like": facts.add("PRED|" + operand(e.expr, scope) + "|" + not(e.syntax === "regex" ? "REGEX" : e.syntax === "similar" ? "SIMILAR" : e.insensitive ? "ILIKE" : "LIKE", e.negated)); return;
      case "isNull": facts.add("PRED|" + operand(e.expr, scope) + "|" + (e.negated ? "IS NOT NULL" : "IS NULL")); return;
      case "isTruth": facts.add("PRED|" + operand(e.expr, scope) + "|IS " + (e.negated ? "NOT " : "") + String(e.truth).toUpperCase()); return;
      case "exists": facts.add("PRED|SUBQUERY|" + not("EXISTS", e.negated)); return;
      case "quantified": facts.add("PRED|" + operand(e.expr, scope) + "|" + e.op + " " + String(e.quantifier).toUpperCase()); return;
      default: facts.add("PRED|" + operand(e, scope) + "|EXPR");
    }
  };
  /** A condition split at AND, OR and NOT into its atoms. */
  const condition = (e, scope) => {
    if (!e || typeof e !== "object") return;
    if (e.kind === "binary" && (e.op === "and" || e.op === "or")) { condition(e.left, scope); condition(e.right, scope); return; }
    if (e.kind === "unary" && e.op === "not") { condition(e.operand, scope); return; }
    atom(e, scope);
  };

  /** The relations of a FROM: their names into `scope`, their joins counted, their ON conditions read. */
  const relation = (r, scope, ctes, pending) => {
    if (!r || typeof r !== "object") return;
    if (r.kind === "table") {
      const names = (r.name || []).map(sqlfName);
      const last = names[names.length - 1];
      const own = names.length === 1 && ctes.has(last) ? last : table(r.name);
      if (own) {
        scope.set(own, own);
        if (r.alias) scope.set(sqlfName(r.alias), own);
      }
      return;
    }
    if (r.kind === "join") {
      relation(r.left, scope, ctes, pending);
      relation(r.right, scope, ctes, pending);
      join(r.joinType === "cross" ? "CROSS" : String(r.joinType || "inner").toUpperCase());
      if (r.on) pending.push(r.on);
      return;
    }
    if (r.kind === "subquery") {
      query(r.query, scope, ctes);
      if (r.alias) scope.set(sqlfName(r.alias), sqlfName(r.alias));
      return;
    }
    if (r.kind === "tableFunction" || r.kind === "values") {
      if (r.alias) scope.set(sqlfName(r.alias), sqlfName(r.alias));
      expressions(r, scope, ctes);
    }
  };
  /** The query blocks inside expressions (IN (SELECT …), EXISTS, scalar subqueries): their facts are the statement's. */
  const expressions = (x, scope, ctes) => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { for (const y of x) expressions(y, scope, ctes); return; }
    if (x.kind === "query") { query(x, scope, ctes); return; }
    for (const k of Object.keys(x)) if (k !== "range" && k !== "raw" && k !== "origin") expressions(x[k], scope, ctes);
  };
  const select = (b, outer, ctes) => {
    blocks++;
    const scope = new Map(outer), pending = [];
    const from = b.from || [];
    for (const r of from) relation(r, scope, ctes, pending);
    for (let i = 1; i < from.length; i++) join("INNER");
    for (const on of pending) condition(on, scope);
    if (b.where) condition(b.where, scope);
    for (const g of b.groupBy || []) {
      const items = g.kind === "rollup" || g.kind === "cube" ? g.items.flatMap((x) => (x.kind === "row" ? x.items : [x])) : g.kind === "groupingSets" ? g.sets.flat() : [g];
      for (const it of items) facts.add("GROUPBY|" + operand(it, scope));
    }
    expressions([b.items, b.where, b.having, b.distinctOn], scope, ctes);
  };
  const body = (b, scope, ctes) => {
    if (!b || typeof b !== "object") return;
    if (b.kind === "select") select(b, scope, ctes);
    else if (b.kind === "setop") { body(b.left, scope, ctes); body(b.right, scope, ctes); }
    else if (b.kind === "values") { blocks++; expressions(b.rows, scope, ctes); }
  };
  function query(q, scope, ctes) {
    if (!q || typeof q !== "object") return;
    const inner = new Set(ctes);
    for (const c of q.ctes || []) inner.add(sqlfName(c.name));
    for (const c of q.ctes || []) query(c.query, scope, inner);
    body(q.body, scope, inner);
    expressions([q.orderBy, q.limit], scope, inner);
  }
  /** A write: its target is a table it touches, its WHERE filters it, its source is read like any query. */
  const target = (t, scope) => {
    const parts = Array.isArray(t) ? t : t && t.name;
    const own = table(parts);
    if (own) {
      scope.set(own, own);
      if (t && t.alias) scope.set(sqlfName(t.alias), own);
    }
  };
  const none = new Set(), scope = new Map();
  switch (model.kind) {
    case "query": query(model, scope, none); break;
    case "insert":
      target(model.table, scope);
      if (model.source && model.source.kind === "query") query(model.source, scope, none);
      else if (model.source) { blocks++; expressions(model.source.rows, scope, none); }
      break;
    case "update": case "delete": {
      target(model.table, scope);
      const pending = [];
      for (const r of model.from || model.using || []) relation(r, scope, none, pending);
      for (const on of pending) condition(on, scope);
      if (model.where) condition(model.where, scope);
      expressions([model.set, model.where], scope, none);
      break;
    }
    case "merge": {
      target(model.target, scope);
      const pending = [];
      relation(model.source, scope, none, pending);
      for (const on of pending) condition(on, scope);
      condition(model.on, scope);
      break;
    }
    case "createTable": case "createView":
      target(model.name, scope);
      if (model.query) query(model.query, scope, none);
      break;
    case "drop": case "truncate": case "cache": case "uncache":
      target(model.name || model.table, scope);
      if (model.query) query(model.query, scope, none);
      break;
    default:
      return [];
  }
  for (const [type, n] of joins) facts.add("JOINTYPE|" + type + "=" + n);
  facts.add("SHAPE|BLOCKS=" + blocks);
  return [...facts].sort();
}
