// The planner's side of the relational engine (P5, decisions 6 to 8): the capability
// manifest, the walkers that read a statement model before it runs (column
// references, subqueries, CTE uses), the zone-shaped filter extracted from a
// WHERE for pushdown, the VALUES reader the front-end does not model yet, and
// `bindStatement`, a dry run of the interpreter in application/engine/executor/exec.js that reports
// refusals and output columns without reading a row.

import { foldName } from "../../../domain/sql/index.js";
import { bindExpr, EX_AGGS, EX_FUNCS, EX_WINDOWS, isNull, literalValue, newScope, SqlRefusal, T_STRING } from "../expressions/index.js";
import { dryRunQuery } from "./exec.js";

/** What the front-end can model but this engine does not run, with the assist labels to keep out of suggestions. */
export const PLAN_REFUSED = {
  "lateral-view": "LATERAL VIEW is not run yet",
  "group-by-all": "GROUP BY ALL is not run yet",
  qualify: "QUALIFY is not run yet",
  "ignore-nulls": "IGNORE NULLS is not PostgreSQL",
  tablesample: "TABLESAMPLE is not run",
  pivot: "PIVOT is not run by the plan executor",
};
const PLAN_CONSTRUCTS = ["select", "where", "groupBy", "having", "distinct", "orderBy", "limit", "offset", "cte", "subquery-from", "subquery-in", "subquery-exists", "subquery-scalar",
  "subquery-correlated", "rollup", "cube", "grouping-sets", "cte-recursive", "within-group",
  "join-inner", "join-left", "join-right", "join-full", "join-cross", "join-using", "join-natural", "join-semi", "join-anti", "join-lateral", "alias-columns", "union", "union-all", "intersect", "intersect-all", "except", "except-all", "window", "values", "distinct-on", "fetch-with-ties",
  "named-window", "generate-series", "case", "cast", "in", "between", "like", "ilike", "regex", "similar-to", "is-null", "is-truth", "arithmetic", "concat", "not", "and", "or", "register", "duration", "aggregate-filter", "aggregate-order"];
const PLAN_EXCLUDE = ["QUALIFY", "TABLESAMPLE", "PIVOT", "IGNORE NULLS"];

/** The engine's capability manifest for a profile (P5, decision 8): the assist layer's `asCapabilities` derives from it. */
export function engineCapabilities(profile) {
  const constructs = {};
  for (const c of PLAN_CONSTRUCTS) constructs[c] = "implemented";
  for (const c of Object.keys(PLAN_REFUSED)) constructs[c] = "refused";
  const functions = {};
  if (profile) {
    for (const name of Object.keys(EX_FUNCS)) functions[name] = "implemented";
    for (const name of Object.keys(EX_AGGS)) functions[name] = "implemented";
    for (const name of Object.keys(EX_WINDOWS)) functions[name] = "implemented";
  }
  return {
    profile: profile ? profile.id : null,
    constructs,
    operators: ["=", "<>", "!=", "<", "<=", ">", ">=", "IS DISTINCT FROM", "IS NOT DISTINCT FROM", "AND", "OR", "NOT", "IN", "NOT IN", "BETWEEN", "NOT BETWEEN", "LIKE", "NOT LIKE", "ILIKE", "NOT ILIKE", "~", "~*", "!~", "!~*", "SIMILAR TO", "NOT SIMILAR TO", "IS NULL", "IS NOT NULL", "IS TRUE", "IS FALSE", "IS UNKNOWN", "EXISTS", "ANY", "ALL", "||", "+", "-", "*", "/", "%"],
    functions,
    exclude: PLAN_EXCLUDE.slice(),
  };
}

/** Every expression node of a select's clauses, in order (items, where, groupBy, having), plus the query's orderBy. */
export function selectExprs(sel, query) {
  const out = [];
  for (const it of sel.items || []) out.push(it.expr);
  for (const e of sel.distinctOn || []) out.push(e);
  if (sel.where) out.push(sel.where);
  for (const g of sel.groupBy || []) out.push(g);
  if (sel.having) out.push(sel.having);
  if (query) for (const o of query.orderBy || []) out.push(o.expr);
  return out;
}

/** Walks an expression tree, calling `visit(node)`; a false return stops descending. Does not enter subqueries. */
export function walkExpr(node, visit) {
  if (!node || typeof node !== "object") return;
  if (visit(node) === false) return;
  switch (node.kind) {
    case "binary": walkExpr(node.left, visit); walkExpr(node.right, visit); break;
    case "unary": walkExpr(node.operand, visit); break;
    case "cast": walkExpr(node.expr, visit); break;
    case "case": if (node.operand) walkExpr(node.operand, visit); for (const w of node.whens || []) { walkExpr(w.when, visit); walkExpr(w.result, visit); } if (node.else) walkExpr(node.else, visit); break;
    case "call":
      for (const a of node.args || []) walkExpr(a, visit);
      for (const k of node.withinGroup || []) walkExpr(k.expr, visit);
      for (const k of node.orderBy || []) walkExpr(k.expr, visit);
      if (node.filter) walkExpr(node.filter, visit);
      if (node.over) { for (const p of node.over.partitionBy || []) walkExpr(p, visit); for (const o of node.over.orderBy || []) walkExpr(o.expr, visit); }
      break;
    case "in": walkExpr(node.expr, visit); for (const x of node.list || []) walkExpr(x, visit); break;
    case "between": walkExpr(node.expr, visit); walkExpr(node.low, visit); walkExpr(node.high, visit); break;
    case "like": walkExpr(node.expr, visit); walkExpr(node.pattern, visit); if (node.escape) walkExpr(node.escape, visit); break;
    case "isNull": case "isTruth": case "extract": walkExpr(node.expr, visit); break;
    case "quantified": walkExpr(node.expr, visit); if (node.array) walkExpr(node.array, visit); break;
    case "position": walkExpr(node.needle, visit); walkExpr(node.haystack, visit); break;
    case "trim": walkExpr(node.expr, visit); if (node.chars) walkExpr(node.chars, visit); break;
    case "array": case "row": for (const x of node.items || []) walkExpr(x, visit); break;
    case "subscript": walkExpr(node.expr, visit); for (const k of ["index", "lower", "upper"]) if (node[k]) walkExpr(node[k], visit); break;
    case "atTimeZone": walkExpr(node.expr, visit); walkExpr(node.zone, visit); break;
    case "duration": walkExpr(node.value, visit); break;
    default: break;
  }
}

/** The subquery nodes (Query models) inside an expression tree, with the node that holds each. */
export function subqueriesOf(node) {
  const out = [];
  walkExpr(node, (n) => {
    if (n.kind === "in" && n.query) out.push({ holder: n, query: n.query, kind: "in" });
    else if (n.kind === "exists") out.push({ holder: n, query: n.query, kind: "exists" });
    else if (n.kind === "quantified" && n.query) out.push({ holder: n, query: n.query, kind: "quantified" });
    else if (n.kind === "array" && n.query) throw new SqlRefusal("array-subquery", n.range || null, "ARRAY(subquery) is not run");
    else if (n.kind === "subquery") out.push({ holder: n, query: n.query, kind: "scalar" });
  });
  return out;
}

/** The lower-cased column names an expression refers to, and whether it holds a star. */
export function columnNamesOf(node, into) {
  const names = into || new Set();
  walkExpr(node, (n) => {
    if (n.kind === "column") names.add(n.name.toLowerCase());
    if (n.kind === "star") names.add("*");
  });
  return names;
}

/** How many times a query (and its nested queries) reads the table `name`. */
export function countTableUses(query, name, profile) {
  let n = 0;
  const key = foldName(name, false, profile);
  const rel = (r) => {
    if (!r) return;
    if (r.kind === "table") { const last = r.name[r.name.length - 1]; const nm = typeof last === "string" ? last : last.name; if (r.name.length === 1 && foldName(nm, !!(last && last.quoted), profile) === key) n++; }
    else if (r.kind === "join") { rel(r.left); rel(r.right); }
    else if (r.kind === "subquery") q(r.query);
  };
  const body = (b) => {
    if (!b) return;
    if (b.kind === "select") { for (const f of b.from || []) rel(f); for (const e of selectExprs(b)) for (const s of subqueriesOf(e)) q(s.query); }
    else if (b.kind === "setop") { body(b.left); body(b.right); }
  };
  /* a query that defines a CTE of the same name reads that one, not the table: its own reads are not counted */
  const q = (qq) => {
    if (!qq) return;
    if ((qq.ctes || []).some((c) => foldName(c.name, !!c.quoted, profile) === key)) return;
    for (const c of qq.ctes || []) q(c.query);
    body(qq.body);
    for (const o of qq.orderBy || []) for (const s of subqueriesOf(o.expr)) q(s.query);
  };
  q(query);
  return n;
}

/** The last part of a table name as text, and its quoting. */
export function namePart(part) {
  return typeof part === "string" ? { name: part, quoted: false } : { name: part.name, quoted: !!part.quoted };
}
export function nameText(parts) {
  return (parts || []).map((p) => namePart(p).name).join(".");
}

const ZONE_PRED = { "=": "eq", "<>": "ne", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge" };

/**
 * The AND-ed conjuncts of a WHERE that compare one column with one literal, as the zone engine's
 * filter clauses (`{ ci, pred, value, valueTo, linker }` over `table.cols`), so `planScan` can
 * skip row groups by statistics. Anything else in the WHERE simply gets no plan: never a wrong skip.
 */
export function zoneFilters(where, cols, profile) {
  if (!where) return [];
  const conj = [];
  const split = (n) => { if (n.kind === "binary" && String(n.op).toLowerCase() === "and") { split(n.left); split(n.right); } else conj.push(n); };
  split(where);
  const out = [];
  const colIndex = (node) => {
    if (node.kind !== "column") return -1;
    const key = foldName(node.name, node.quoted, profile);
    let hit = -1;
    for (let ci = 0; ci < cols.length; ci++) {
      if (cols[ci].partKey !== undefined) continue;
      const nm = foldName(cols[ci].name, false, profile);
      if (nm === key || cols[ci].name === node.name) { if (hit >= 0) return -1; hit = ci; }
    }
    return hit;
  };
  const literalText = (node) => {
    if (node.kind !== "literal" || node.type === "null" || node.type === "boolean") return null;
    if (node.kind === "literal" && node.type === "number") return String(node.value);
    return String(node.value);
  };
  for (const c of conj) {
    if (c.kind === "binary" && ZONE_PRED[c.op]) {
      let ci = colIndex(c.left), lit = literalText(c.right), pred = ZONE_PRED[c.op];
      if (ci < 0 && colIndex(c.right) >= 0) { ci = colIndex(c.right); lit = literalText(c.left); pred = { lt: "gt", le: "ge", gt: "lt", ge: "le" }[pred] || pred; }
      if (ci < 0 || lit === null) continue;
      const spec = cols[ci].spec;
      if (spec.kind === "string" && c.right.type !== "string" && c.left.type !== "string") continue;
      if (spec.kind === "number" && spec.decimal) continue;          /* decimal statistics compare as text in the reader; leave them alone */
      out.push({ id: "p" + out.length, ci, pred, value: lit, valueTo: null, linker: "AND" });
    } else if (c.kind === "isNull") {
      const ci = colIndex(c.expr);
      if (ci >= 0) out.push({ id: "p" + out.length, ci, pred: c.negated ? "notnull" : "null", value: "", valueTo: null, linker: "AND" });
    } else if (c.kind === "between" && !c.negated) {
      const ci = colIndex(c.expr), lo = literalText(c.low), hi = literalText(c.high);
      if (ci >= 0 && lo !== null && hi !== null && !(cols[ci].spec.kind === "number" && cols[ci].spec.decimal)) out.push({ id: "p" + out.length, ci, pred: "between", value: lo, valueTo: hi, linker: "AND" });
    }
  }
  return out;
}

/** A LIMIT / OFFSET operand as a non-negative integer. */
export function constantInt(node, profile, what) {
  if (!node) return null;
  if (node.kind === "literal") { const v = literalValue(node, profile, node.range).value; if (typeof v === "number" && Number.isInteger(v) && v >= 0) return v; if (typeof v === "bigint" && v >= 0n) return Number(v); }
  /* a column here can only be an outer query's (PostgreSQL refuses the query's own): a LIMIT that changes with the outer
     row is not run */
  let column = null;
  walkExpr(node, (n) => { if (n.kind === "column" && !column) column = n; });
  if (column) throw new SqlRefusal(what, node.range, what + " that reads a column of an outer query (" + column.name + ") is not run");
  const scope = newScope({ cols: [], n: 0 }, profile);
  const b = bindExpr(node, scope, { mode: "scalar" });
  const v = b.fn(0);
  if (isNull(v)) throw new SqlRefusal(what, node.range, what + " must be a number, not NULL");
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new SqlRefusal(what, node.range, what + " must be a whole number, not " + String(v));
  return n;
}

/**
 * Binds a statement model without reading data: a dry run of the interpreter that resolves every
 * name, types every expression and collects refusals. Semantic errors (an unknown column, an
 * ambiguity, a bad arity) propagate as thrown SqlError; refusals come back in `unsupported`.
 */
export function bindStatement(model, catalog, profile, env) {
  const unsupported = [];
  if (!model || model.kind !== "query") {
    const kind = model ? model.kind : "statement";
    unsupported.push({ construct: kind, range: (model && model.range) || null, why: kind === "insert" || kind === "update" || kind === "delete" ? "a write statement runs through the script layer, not the query executor" : "not a query" });
    return { plan: null, outputs: [], unsupported };
  }
  try {
    const dry = dryRunQuery(model, catalog, profile, env || {});
    return { plan: dry.plan, outputs: dry.relation.cols.map((c) => ({ name: c.name, type: c.type || T_STRING })), estimatedBytes: dry.estimatedBytes, unsupported };
  } catch (e) {
    if (e instanceof SqlRefusal) { unsupported.push(e.toJSON()); return { plan: null, outputs: [], unsupported }; }
    throw e;
  }
}
