// The plan executor (P5, decisions 1, 2, 6 and 7): an interpreter over the
// front-end's statement model that materialises relations stage by stage --
// scan (one row group at a time, the WHERE fused in), join, aggregate, having,
// window, project, distinct, sort, limit, set operations, CTEs and subqueries.
// It is written as generators: every asynchronous point (a row-group read, a
// yield to the page) is a `yield`, so the same code runs as a real, awaited
// execution and as a synchronous dry run that binds every name, types every
// expression, adds up the memory estimates and reports refusals without
// reading a row (`bindStatement` in application/engine/executor/plan.js).

import { transferPays } from "../../../domain/join/index.js";
import { foldName } from "../../../domain/sql/index.js";
import { arraySegment, batchRows, ColumnBatch, columnRowsOf, computedRows, rowsGather, rowsOf, rowsReader } from "../../../domain/values/index.js";
import { AGG_DOMAIN, AGG_FOLD_SINGLE, AGG_FOLD_TOTAL, AGG_OP, AGG_STATE_OVERFLOW, AggDecline, AggFull, AggInstance, aggDomOfSpec, KernelAgg } from "../../../infrastructure/kernels/aggregate.js";
import { BLOOM_BITS_PER_KEY, JOIN_NONE, joinDomOfType, KernelBloom, KernelJoinKeys } from "../../../infrastructure/kernels/join.js";
import { KERNELS } from "../../../infrastructure/kernels/loader.js";
import { bitsToIndex, PRED_SELECT_SHARE, predicateBits, predicateIndex } from "../../../infrastructure/kernels/predicates.js";
import { groupSelection, loadMore, readGroupMatch, readSelected } from "../../../infrastructure/sources/columns.js";
import { newTable } from "../../../infrastructure/sources/dataset.js";
import { databaseOf, openOrderRanker } from "../../ports/index.js";
import { chooseKeyAccess, wholeReadRefusal } from "../../use-cases/index.js";
import { groupsAhead, rowsBytes } from "../budget/index.js";
import { bindExpr, bindPredicate, castFn, commonType, comparator, compareValues, dateOf, EX_AGGS, EX_FUNCS, exprName, isNull, keyTypeOf, lockingConflict, lockingName, newScope, nodeSig, relationBytes, SqlError, SqlRefusal, scopeColumn, specToType, T_BIGINT, T_NULL, T_STRING, typeText, typeToSpec, valueKey, wholeRowOf } from "../expressions/index.js";
import { chunkBounds, planScan } from "../scan/index.js";
import {columnNamesOf, constantInt, countTableUses, namePart, nameText, 
  PLAN_REFUSED, selectExprs, subqueriesOf, walkExpr, zoneFilters,
} from "./plan.js";

const RX_MB = 1024 * 1024;
/* under a megabyte in kB, so a small budget and what went over it are not both "1 MB" */
const rxBytesText = (n) => (n >= 1024 * RX_MB ? (n / (1024 * RX_MB)).toFixed(1) + " GB" : n >= RX_MB ? Math.round(n / RX_MB) + " MB" : Math.max(1, Math.round(n / 1024)) + " kB");
const rxNum = (n) => Number(n).toLocaleString("en-US");
const RX_DEFAULT_BUDGET = 512 * RX_MB;

function rxContext(catalog, profile, env, dry) {
  const e = env || {};
  const ts = e.now && e.now.timestamp !== undefined ? e.now.timestamp : Date.now();
  const now = { timestamp: ts, date: e.now && e.now.date !== undefined ? e.now.date : dateOf(ts), time: e.now && e.now.time !== undefined ? e.now.time : ts - dateOf(ts) };
  return {
    catalog, profile, env: e, dry, now,
    budget: typeof e.budget === "function" ? e.budget() : e.budget || RX_DEFAULT_BUDGET,
    estimated: 0, peak: 0, lastTick: 0,
    report: { steps: [], registers: { date: now.date, timestamp: now.timestamp }, timeZone: e.timeZone || profile.timeZone || "UTC", profile: profile.label, collation: profile.collation, estimatedBytes: 0, peakBytes: 0, intermediates: [] },
    /* the relations the statement is made of (CTEs, derived tables, subqueries), nested as they nest in the text; the page lists them under the result */
    made: [],
    /* uuid() counts its call sites per run, so running the statement again (a part's click) gives the same values */
    salt: { n: 0 },
    /* the order kernels' ranker for this run's ORDER BYs, opened at the first that uses it (one instance a run: opening
       one per ORDER BY would hold one wasm memory each until they are collected) */
    order: { ranker: undefined },
  };
}

/** Runs a generator to completion, awaiting every yielded promise. */
async function rxDrive(gen) {
  let r = gen.next();
  for (;;) {
    if (r.done) return r.value;
    let v;
    try { v = await r.value; } catch (e) { r = gen.throw(e); continue; }
    r = gen.next(v);
  }
}
/** Runs a generator synchronously; a dry run never yields a promise. */
function rxDriveSync(gen) {
  let r = gen.next();
  while (!r.done) {
    if (r.value && typeof r.value.then === "function") throw new Error("a dry run reached an asynchronous step");
    r = gen.next(r.value);
  }
  return r.value;
}

/** A yield point between batches: honours cancel, lets the page breathe. */
function* rxTick(ctx, text, fraction) {
  if (ctx.dry) return;
  if (ctx.env.signal && ctx.env.signal.aborted) throw new SqlError("cancelled", "cancelled");
  if (text && ctx.env.onProgress) ctx.env.onProgress(text, fraction);
  const t = performance.now();
  if (t - ctx.lastTick > 40) {
    ctx.lastTick = t;
    yield ctx.env.tick ? ctx.env.tick() : new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const rxRel = (cols, n, est) => ({ cols, n, est: est === undefined ? n : est });
/** A relation of the same columns with no rows: the dry run's currency. */
function rxSchemaOf(rel, est) {
  return rxRel(rel.cols.map((c) => ({ ...c, rows: [] })), 0, est === undefined ? rel.est : est);
}
function rxCol(name, type0, extra) {
  /* an unknown literal, or NULL, that becomes a column is text, as PostgreSQL resolves it; a set operation still reads
     it as the literal it was (`rawType`), so SELECT NULL UNION SELECT 1 is an integer column */
  const raw = type0 && (type0.unknown || type0.t === "null");
  return { name, type: raw ? T_STRING : type0, spec: typeToSpec(raw ? T_STRING : type0), rows: [], nullable: true, qualifiers: [], ...(raw ? { rawType: type0 } : {}), ...(extra || {}) };
}
/** Whether values of type `a` are already values of type `b`, so no cast is needed between them. */
function rxSameType(a, b) {
  if (a.t !== b.t) return false;
  if (a.t === "decimal") return a.p === b.p && a.s === b.s;
  if (a.t === "string") return !a.fixed === !b.fixed && (!b.n || a.n === b.n);
  if (a.t === "timestamp") return !a.utc === !b.utc;
  return true;
}
/**
 * Accounts a materialised relation against the budget (or, in a dry run, its estimate). The run checks each relation
 * as it is made; the dry run estimates the same thing: the relation, plus what the statement holds until it ends
 * (class "retain": a CTE's rows, a subquery's result), not every intermediate added together.
 */
function rxCharge(rel, what, ctx, cls) {
  if (ctx.dry) {
    if (cls === "stream" || ctx.report.unknownGroups) return;
    const bytes = relationBytes({ cols: rel.cols, n: rel.est || 0 });
    if (cls === "retain") ctx.retained = (ctx.retained || 0) + bytes;
    ctx.estimated = Math.max(ctx.estimated, (ctx.retained || 0) + (cls === "retain" ? 0 : bytes));
    ctx.report.estimatedBytes = ctx.estimated;
    if (ctx.estimated > ctx.budget) throw new SqlRefusal("memory", null, "this statement needs about " + rxBytesText(ctx.estimated) + " (" + what + "), over this page's " + rxBytesText(ctx.budget) + " memory budget");
    return;
  }
  const bytes = relationBytes(rel);
  if (bytes > ctx.peak) { ctx.peak = bytes; ctx.report.peakBytes = bytes; }
  if (bytes > ctx.budget) throw new SqlRefusal("memory", null, what + " produced " + rxNum(rel.n) + " rows of " + rel.cols.length + " columns, about " + rxBytesText(bytes) + ", over this page's " + rxBytesText(ctx.budget) + " memory budget");
}
function rxStep(ctx, op, rel, t0, extra) {
  const s = { op, rows: ctx.dry ? rel.est : rel.n, ms: ctx.dry ? 0 : Math.round(performance.now() - t0), ...(extra || {}) };
  ctx.report.steps.push(s);
  return s;
}
/**
 * Rows a relation can hand to anyone who reads it as an array: a typed array becomes the row adapter over it (whose
 * map, say, makes a plain array, where a typed array's would make a typed one), anything else stays as it is.
 */
const rxAsRows = (rows) => (ArrayBuffer.isView(rows) ? rowsOf([arraySegment(rows)]) : rows);
/**
 * Gathers rows `idx` of a relation into a new one (cols shared by name and type). Each column keeps its representation
 * (rowsGather): rows read from batches, a kernel's answer, stay an index over the batches.
 */
function rxGather(rel, idx, ctx, est) {
  if (ctx.dry) return rxSchemaOf(rel, est);
  /* one index for every column read from batches */
  const at = !(idx instanceof Int32Array) && rel.cols.some((c) => columnRowsOf(c.rows)) ? Int32Array.from(idx) : idx;
  return rxRel(rel.cols.map((c) => ({ ...c, rows: rowsGather(c.rows, at) })), idx.length);
}
function rxRowKey(fns, types, r) {
  let k = "";
  for (let i = 0; i < fns.length; i++) k += valueKey(fns[i](r), types[i]) + "\u0001";
  return k;
}
/** Reads a key of `from` as `keyType`, for hashing both join sides alike. */
function rxKeyReader(from, keyType, profile, range) {
  if (from.t === keyType.t && from.t !== "decimal") return (v) => v;
  if (from.t === "null") return () => null;
  return castFn(from, keyType, profile, range);
}

function rxCatalogWith(parent, ctes, ctx, fallbackRange, recursiveWith) {
  const entries = new Map();
  for (const c of ctes || []) {
    const key = foldName(c.name, !!c.quoted, ctx.profile);
    if (entries.has(key)) throw new SqlError("the CTE name " + c.name + " is defined twice in one WITH", "cte", c.range || (c.query && c.query.range) || null);
    /* an inner WITH may define a name an enclosing one has: the inner one is read where it is in scope */
    /* a CTE of WITH RECURSIVE that reads itself is recursive; without RECURSIVE its own name is not in its scope, and
       reads whatever an enclosing scope calls that */
    const recursive = !!recursiveWith && countTableUses(c.query, c.name, ctx.profile) > 0;
    entries.set(key, { kind: "cte", name: c.name, def: c, query: c.query, columns: c.columns || null, cache: null, dryCache: null, uses: 0, index: entries.size, made: null, recursive, working: null, range: fallbackRange || null });
  }
  const catalog = {
    resolve(parts) {
      if (parts && parts.length === 1) {
        const p = namePart(parts[0]);
        const hit = entries.get(foldName(p.name, p.quoted, ctx.profile));
        /* a CTE sees the ones before it in its WITH, never itself or the ones after; a recursive one sees itself (its
           previous level's rows) while its recursive part runs */
        if (hit && (catalog.evaluating === null || hit.index < catalog.evaluating || (hit.working && hit.index === catalog.evaluating))) return hit;
      }
      return parent ? parent.resolve(parts) : null;
    },
    parent,
    cteIndex: new Map([...entries.entries()].map(([k, e]) => [k.toLowerCase(), e.index])),
    evaluating: null,            /* the index of the CTE whose body is running: later siblings are not visible to it */
  };
  return catalog;
}


/**
 * A from-plan node: { kind: "scan", entry, alias, schema } (a source scanned later, so a WHERE can fuse into
 * it), or { kind: "rel", rel, alias } (already a relation). Both carry `schema`: the relation's columns.
 */
function* rxFromNode(node, ctx, outerScope) {
  switch (node.kind) {
    case "table": {
      const entry = ctx.catalog ? ctx.catalog.resolve(node.name) : null;
      const text = nameText(node.name);
      if (!entry) throw new SqlError((ctx.catalog && ctx.catalog.why && ctx.catalog.why(node.name)) || "no table named " + text, "unknown-table", node.range);
      const alias = node.alias || namePart(node.name[node.name.length - 1]).name;
      /* `t AS x(a, b)` renames the table's columns, in order */
      const own = node.columns && node.columns.length ? node.columns : null;
      if (entry.kind === "cte" || entry.kind === "view") {
        const rel = yield* rxTableExpression(entry, ctx, outerScope);
        const rename = entry.kind === "cte" ? entry.columns : entry.columnNames || null;
        return { kind: "rel", rel: own ? rxAliased(rxAliased(rel, alias, rename), alias, own) : rxAliased(rel, alias, rename), alias, schema: null };
      }
      /* a result sent to the database whole holds its first rows only until Load more reaches its end */
      if (entry.table && entry.table.pushMore && !entry.table.pushMore.done()) {
        throw new SqlRefusal("partial result", node.range, text + " holds the first " + rxNum(entry.table.rowsLoaded) + " rows of a query the database answered, not all of them; load all of it first, or read the database's tables in this query instead");
      }
      const rel0 = entry.relation || (entry.table && entry.dataset && !entry.dataset.parts.length ? rxRel(entry.table.cols.map((c) => ({ name: c.name, type: specToType(c.spec, c.leaf), spec: c.spec, rows: c.rows, nullable: true, qualifiers: [] })), entry.table.rowsLoaded) : null);
      /* a temp table's rows may be a file's read by CREATE TABLE AS: its columns are the table's now, named by SQL */
      const fileOwn = !!rel0 && rxFileOwn(entry);
      const rel = rel0 && rel0.cols.some((c) => !c.anyCase !== !fileOwn) ? rxRel(rel0.cols.map((c) => ({ ...c, anyCase: fileOwn })), rel0.n, rel0.est) : rel0;
      if (rel) return { kind: "rel", rel: rxAliased(rel, alias, own), alias, schema: null };
      if (!entry.dataset) throw new SqlError("the table " + text + " has no data behind it", "unknown-table", node.range);
      return { kind: "scan", entry, alias, name: text, range: node.range, schema: null, columns: own };
    }
    case "subquery": {
      if (node.lateral) return { kind: "lateral", node, alias: node.alias || null, schema: null };
      const alias = node.alias || "__derived";
      const body = node.query && node.query.body;
      if (body && body.kind === "values") {
        const rel = rxValues(body.rows, node.range, ctx);
        return { kind: "rel", rel: rxAliased(rel, alias, node.columns || null), alias, schema: null };
      }
      const made = rxMadeOpen(ctx, "derived", node.alias || null, node.range, { from: node });
      const rel = yield* rxMaking(ctx, made, rxQuery(node.query, ctx, outerScope), node.columns);
      return { kind: "rel", rel: rxAliased(rel, alias, node.columns || null), alias, schema: null };
    }
    case "join": return { kind: "join", node, alias: null, schema: null };
    /* a relation the executor made itself (never from SQL text) */
    case "hostRel": return { kind: "rel", rel: node.rel, alias: null, schema: null };
    /* `FROM VALUES (1, 'a'), (2, 'b') AS t(id, name)` */
    case "values": {
      const rel = rxValues(node.rows, node.range, ctx);
      const alias = node.alias || null;
      return { kind: "rel", rel: alias || node.columns ? rxAliased(rel, alias, node.columns || null) : rel, alias, schema: null };
    }
    /* a function in FROM may read the items before it, as if it were written LATERAL (PostgreSQL's rule) */
    case "tableFunction": return { kind: "lateral", node, alias: node.alias || null, schema: null };
    case "unrepresentable": {
      const c = String(node.construct || "table expression");
      if (/LATERAL/i.test(c)) throw new SqlRefusal("join-lateral", node.range, "the front-end could not model this LATERAL item: " + String(node.text || "").slice(0, 80));
      const key = /TABLESAMPLE/i.test(c) ? "tablesample" : null;
      throw new SqlRefusal(key || c, node.range, key ? PLAN_REFUSED[key] : "the front-end could not model this table expression: " + c);
    }
    default: throw new SqlRefusal(node.kind || "table expression", node.range, "a " + node.kind + " in FROM is not run");
  }
}
/**
 * Records a relation the statement is made of (a CTE, a view, a derived table, a subquery), nested under whatever is
 * being made right now, with its path in that nesting. The rows are not kept: the report says what was made and how
 * many rows it had; `env.capture = path` runs the statement again and hands back exactly that part (RxCaptured).
 * A part that failed is marked `failed` (and so is every part it was being made for); the parts made before it keep
 * their counts. `origin` (not enumerable) is the model node the part came from.
 */
class RxCaptured extends Error { constructor(rel) { super("captured"); this.rel = rel; } }
function rxMadeOpen(ctx, kind, name, range, origin) {
  if (ctx.dry) return null;
  const stack = ctx.made;
  const siblings = stack.length ? stack[stack.length - 1].children : ctx.report.intermediates;
  const node = { kind, name, range: range || null, rows: null, children: [], path: (stack.length ? stack[stack.length - 1].path + "/" : "") + siblings.length };
  if (origin) Object.defineProperty(node, "origin", { value: origin, enumerable: false });
  siblings.push(node);
  stack.push(node);
  return node;
}
/** Closes a part with its relation (null: it did not finish); `columns` is the part's own column list (`cte(a, b)`, `AS d(a, b)`). */
function rxMadeClose(ctx, node, rel, columns) {
  if (!node) return;
  node.rows = rel ? rel.n : null;
  const stack = ctx.made;
  if (stack[stack.length - 1] === node) stack.pop();
  if (!rel) return;
  const own = columns && columns.length === rel.cols.length ? rxAliased(rel, null, columns) : rel;
  if (ctx.env.onPart) ctx.env.onPart(node, own);
  if (ctx.env.capture && ctx.env.capture === node.path) throw new RxCaptured(own);
}
/** Runs `gen` as the part `made`: closed with its relation, or marked failed when it throws (a capture is not a failure). */
function* rxMaking(ctx, made, gen, columns) {
  let rel;
  try { rel = yield* gen; } catch (e) {
    if (made && !(e instanceof RxCaptured || (e && e.cause instanceof RxCaptured))) made.failed = true;
    rxMadeClose(ctx, made, null);
    throw e;
  }
  rxMadeClose(ctx, made, rel, columns);
  return rel;
}
/**
 * A recursive CTE: its starting part (the UNION's branches that do not read it) runs once, then its recursive part runs
 * again and again over the rows the level before it made, until a level makes none. The columns are the starting
 * part's, and every level is cast to them; UNION (not ALL) keeps a row once across all levels. PostgreSQL has no limit
 * (a recursion that never ends runs until the statement times out), so the page refuses past RX_RECURSION_LEVELS levels
 * rather than run on. Memory is charged at every level.
 */
const RX_RECURSION_LEVELS = 100000;
function* rxRecursive(entry, ctx, outerScope) {
  const profile = ctx.profile, q = entry.query, range = (q && q.range) || entry.range;
  const refuse = (why) => { throw new SqlRefusal("cte-recursive", range, why); };
  if (q.limit || (q.orderBy && q.orderBy.length)) refuse("ORDER BY or LIMIT on a recursive CTE's own query is not run yet");
  const branches = [];
  let op = null;
  const flat = (b) => {
    if (b && b.kind === "setop" && b.op === "union" && (op === null || op === (b.all ? "all" : "distinct"))) { op = b.all ? "all" : "distinct"; flat(b.left); flat(b.right); } else branches.push(b);
  };
  flat(q.body);
  if (!op) throw new SqlError("recursive query \"" + entry.name + "\" does not have the form non-recursive-term UNION [ALL] recursive-term", "cte", range);
  const reads = (b) => countTableUses({ kind: "query", body: b, ctes: [] }, entry.name, profile) > 0;
  const starts = branches.filter((b) => !reads(b)), steps = branches.filter(reads);
  if (reads(branches[0])) throw new SqlError("recursive reference to query \"" + entry.name + "\" must not appear within its non-recursive term", "cte", range);
  if (!starts.length) refuse("every part of " + entry.name + " reads itself: there is no starting part");
  /* PostgreSQL: the recursive term reads the CTE once, not inside EXCEPT or INTERSECT, nor on the side of an outer join
     that may have no row */
  const bad = (what) => { throw new SqlError("recursive reference to query \"" + entry.name + "\" must not appear " + what, "cte", range); };
  if (steps.reduce((n, b) => n + countTableUses({ kind: "query", body: b, ctes: [] }, entry.name, profile), 0) > 1) bad("more than once");
  for (const b of steps) {
    if (b.kind === "setop" && b.op !== "union") bad("within " + String(b.op).toUpperCase());
    const relReads = (r) => r && countTableUses({ kind: "query", body: { kind: "select", items: [], from: [r] }, ctes: [] }, entry.name, profile) > 0;
    const joins = (r) => {
      if (!r || r.kind !== "join") return;
      const jt = String(r.joinType || "inner").toLowerCase();
      if ((jt === "left" && relReads(r.right)) || (jt === "right" && relReads(r.left)) || (jt === "full" && (relReads(r.left) || relReads(r.right)))) bad("within an outer join");
      joins(r.left); joins(r.right);
    };
    if (b.kind === "select") for (const f of b.from || []) joins(f);
  }
  /* PostgreSQL: the recursive term may not aggregate or group */
  for (const b of steps) {
    const sel = b.kind === "select" ? b : null;
    const aggregates = sel && (sel.items || []).some((it) => { let hit = false; walkExpr(it.expr, (n) => { if (n.kind === "call" && !n.over && EX_AGGS[String(n.name).toUpperCase()]) hit = true; }); return hit; });
    if (aggregates) throw new SqlError("aggregate functions are not allowed in a recursive query's recursive term", "cte", range);
    if (sel && sel.groupBy && sel.groupBy.length) throw new SqlError("GROUP BY in a recursive query's recursive term is not allowed", "cte", range);
  }
  const union = (list) => list.reduce((a, b) => (a ? { kind: "setop", op: "union", all: op === "all", left: a, right: b } : b), null);
  const asQuery = (b) => ({ kind: "query", ctes: q.ctes || [], recursive: !!q.recursive, body: b, orderBy: [], limit: null, range });
  const start = yield* rxQuery(asQuery(union(starts)), ctx, outerScope);
  if (ctx.dry) return start;
  const types = start.cols.map((c) => c.type);
  const keyTypes = types.map((t) => keyTypeOf(t, profile));
  const seen = op === "distinct" ? new Set() : null;
  const keyOf = (rel, r) => { let k = ""; for (let i = 0; i < rel.cols.length; i++) k += valueKey(rel.cols[i].rows[r], keyTypes[i]) + "\u0001"; return k; };
  const outCols = start.cols.map((c) => ({ ...c, rows: [] }));
  const add = (rel) => {
    const idx = [];
    for (let r = 0; r < rel.n; r++) { if (seen) { const k = keyOf(rel, r); if (seen.has(k)) continue; seen.add(k); } idx.push(r); }
    for (let i = 0; i < outCols.length; i++) for (const r of idx) outCols[i].rows.push(rel.cols[i].rows[r] ?? null);
    return rxRel(rel.cols.map((c, i) => ({ ...start.cols[i], rows: idx.map((r) => c.rows[r] ?? null) })), idx.length);
  };
  let working = add(start);
  for (let level = 1; working.n > 0; level++) {
    if (level > RX_RECURSION_LEVELS) refuse(entry.name + " was still making rows after " + RX_RECURSION_LEVELS + " levels: stopped rather than run on (PostgreSQL has no limit)");
    entry.working = working;
    let step;
    try { step = yield* rxQuery(asQuery(union(steps)), ctx, outerScope); } finally { entry.working = null; }
    if (step.cols.length !== types.length) throw new SqlError("the recursive part of " + entry.name + " gives " + step.cols.length + " columns, the starting part " + types.length, "cte", range);
    /* the column types are the starting part's: a recursive part that would widen one is an error, as in PostgreSQL */
    step.cols.forEach((c, i) => {
      const all = commonType(types[i], c.type || T_NULL, profile);
      if (c.type && c.type.t !== "null" && (!all || !rxSameType(all, types[i]))) throw new SqlError("recursive query \"" + entry.name + "\" column " + (i + 1) + " has type " + typeText(types[i]) + " in non-recursive term but type " + typeText(all || c.type) + " overall", "cte", range);
    });
    const cast = step.cols.map((c, i) => (c.type.t === types[i].t && (types[i].t !== "decimal" || (c.type.p === types[i].p && c.type.s === types[i].s)) ? null : castFn(c.type || T_NULL, types[i], profile, range)));
    const fitted = cast.some(Boolean) ? rxRel(step.cols.map((c, i) => ({ ...c, rows: cast[i] ? Array.from(c.rows, (v) => (isNull(v) ? null : cast[i](v))) : c.rows })), step.n) : step;
    working = add(fitted);
    rxCharge(rxRel(outCols, outCols[0] ? outCols[0].rows.length : 0), "the recursive CTE " + entry.name, ctx, "all");
    yield* rxTick(ctx, "recursive CTE " + entry.name + ": level " + level, 0);
  }
  return rxRel(outCols, outCols[0] ? outCols[0].rows.length : 0);
}
/* a later reader gets the cached rows and no node of its own: the read is kept on the reader, so the page knows every
   part that reads a CTE made under another */
function rxMadeRead(ctx, entry) {
  if (ctx.dry || !entry.made) return;
  const reader = ctx.made[ctx.made.length - 1];
  if (!reader || reader === entry.made) return;
  reader.reads = reader.reads || [];
  if (!reader.reads.includes(entry.made.path)) reader.reads.push(entry.made.path);
}
/** A CTE or view as a relation: a CTE read more than once is materialised once. */
function* rxTableExpression(entry, ctx, outerScope) {
  /* inside its own recursive part a recursive CTE is the rows its previous level made */
  if (entry.working) return entry.working;
  entry.uses = (entry.uses || 0) + 1;
  const cacheKey = ctx.dry ? "dryCache" : "cache";
  if (entry[cacheKey]) { rxMadeRead(ctx, entry); return entry[cacheKey]; }
  const owner = entry.kind === "cte" ? ctx.catalog : null;
  const was = owner ? owner.evaluating : null;
  if (owner) owner.evaluating = entry.index;
  /* a view is a part too, made again at every read (it is not cached), with what it is made of under it */
  const made = rxMadeOpen(ctx, entry.kind, entry.name, entry.kind === "cte" ? entry.query && entry.query.range : entry.range || null, entry.kind === "cte" ? { def: entry.def } : { view: entry });
  if (made && entry.kind === "cte") entry.made = made;
  /* a view's body reads the session's tables: the statement's own CTEs are not in its scope, even under the same name */
  let root = ctx.catalog;
  if (entry.kind === "view") while (root && root.parent) root = root.parent;
  const within = entry.kind === "view" ? { ...ctx, catalog: root } : ctx;
  let rel;
  const body = entry.recursive ? rxRecursive(entry, within, outerScope) : rxQuery(entry.query, within, entry.kind === "view" ? null : outerScope);
  try { rel = yield* rxMaking(ctx, made, body, entry.kind === "cte" ? entry.columns : entry.columnNames); } finally { if (owner) owner.evaluating = was; entry.working = null; }
  if (entry.kind === "cte") { entry[cacheKey] = rel; rxCharge(rel, "the CTE " + entry.name, ctx, "retain"); }
  /* a view is a table made by SQL: its columns are named as PostgreSQL names them, whatever they were read from */
  if (entry.kind === "view" && rel.cols.some((c) => c.anyCase)) return rxRel(rel.cols.map((c) => ({ ...c, anyCase: false })), rel.n, rel.est);
  return rel;
}
/**
 * Whether a catalog entry is an open file (or a table the page holds as one): its columns' names come from outside SQL,
 * so an unquoted name finds them without regard to case (`anyCase`, application/engine/expressions/expr.js
 * scopeColumn). A table made by SQL, a database's table and a shared table are named as PostgreSQL names them.
 */
function rxFileOwn(entry) {
  return entry.kind === "source" && !entry.database && !entry.lake && !(entry.dataset && databaseOf(entry.dataset));
}
/** The same relation seen under an alias, its columns optionally renamed (a column a list renames is named by SQL). */
function rxAliased(rel, alias, columns) {
  /* the list may name fewer columns than there are: the rest keep their names (PostgreSQL) */
  const visible = rel.cols.filter((c) => !c.hidden).length;
  if (columns && columns.length > visible) throw new SqlError("table \"" + alias + "\" has " + visible + " columns available but " + columns.length + " columns specified", "column-list");
  return rxRel(rel.cols.map((c, i) => ({ ...c, name: columns && i < columns.length ? columns[i] : c.name, qualifiers: alias ? [alias] : [], hidden: false, anyCase: !!c.anyCase && !(columns && i < columns.length) })), rel.n, rel.est);
}

/**
 * A function in FROM: a set-returning function's rows (application/engine/expressions/funcs.js SET_FUNCS: generate_series,
 * unnest, regexp_matches, regexp_split_to_table), or any other function's value as one row, in one column named after
 * the function (or the alias), WITH ORDINALITY adding `ordinality`. Its arguments are constants of the statement, or of
 * the row of the items before it that it is run for (`outer`, LATERAL).
 */
function rxTableFunction(node, ctx, outer) {
  const call = node.call;
  const scope = newScope(rxRel([], 1), ctx.profile, { outer });
  const bound = bindExpr(call, scope, { mode: "scalar", setReturning: true, now: ctx.now, subResults: new Map(), seed: ctx.env.seed, salt: ctx.salt, timeZone: ctx.report.timeZone });
  const value = ctx.dry ? null : bound.fn(0);
  const rows = ctx.dry ? [] : !bound.set ? [value] : isNull(value) ? [] : value;
  const cols = [rxCol(String(call.name).toLowerCase(), bound.type.t === "null" ? T_STRING : bound.type, { rows })];
  if (node.ordinality) cols.push(rxCol("ordinality", T_BIGINT, { rows: rows.map((_v, i) => i + 1) }));
  return rxRel(cols, rows.length);
}

/**
 * LATERAL, and a function in FROM (which PostgreSQL reads as LATERAL): an item that may read the rows of the items
 * before it. It runs once for each distinct combination of the values it reads from them, those values bound as
 * constants (the binder's `lateralOf` scope, application/engine/expressions/expr.js), and each run's rows join back
 * to the rows they were made for through a hidden run number on both sides, beside the join's own ON: an inner join,
 * a comma, or a LEFT JOIN whose rows with no run rows (or none ON keeps) get NULLs. An item that reads nothing before
 * it runs once, as any other. PostgreSQL refuses a reference from the right side of a RIGHT or FULL join.
 */
const RX_LATERAL_RUNS = 100000;
let rxLateralJoins = 0;
function* rxLateralJoin(joinType, left, fn, onNode, using, extra, used, ctx, outerScope) {
  const t0 = performance.now();
  const profile = ctx.profile, node = fn.node, range = node.range || null;
  /* the row the item is run for: one row of the left side's columns, whose columns it reads are recorded */
  const row = rxRel(left.cols.map((c) => ({ ...c, rows: [null] })), 1);
  const rowScope = newScope(row, profile, { outer: outerScope });
  rowScope.lateral = new Set();
  /* the items before a parenthesized join are of the same FROM as the ones in it: a name in both is ambiguous there */
  if (node.kind === "join") rowScope.lateralFrom = true;
  /* a run made for its shape alone (no row read), which also finds the columns it reads */
  const quiet = (base) => ({ ...base, report: { ...base.report, steps: [], intermediates: [] }, made: [] });
  const shape = yield* rxLateralItem(node, { ...quiet(ctx), dry: true, estimated: 0, retained: 0, budget: Infinity }, rowScope);
  const reads = [...rowScope.lateral].sort((a, b) => a - b);
  if (!reads.length) return yield* rxJoin(joinType, { kind: "rel", rel: left, alias: null }, { kind: "rel", rel: yield* rxLateralItem(node, ctx, outerScope), alias: null }, onNode, using, extra, used, ctx, outerScope);
  if (joinType === "right" || joinType === "full") {
    const by = left.cols[reads[0]], table = (by.qualifiers && by.qualifiers[0]) || by.name;
    throw new SqlError("invalid reference to FROM-clause entry for table \"" + table + "\"", "lateral", range);
  }
  /* the run numbers' hidden names are new for every lateral join of the statement, nested ones included */
  const seq = ++rxLateralJoins;
  const lName = "__lateral" + seq + "_l", rName = "__lateral" + seq + "_r";
  const runOf = new Array(ctx.dry ? 0 : left.n);
  const firstRow = [];
  /* a column's rows may be held as a batch: read through rowsReader */
  const readers = reads.map((ci) => { const at = rowsReader(left.cols[ci].rows); return (r) => at(r) ?? null; });
  if (!ctx.dry) {
    /* the runs: rows that read the same values (exactly the same, so 1.0 and 1.00 are two) share one */
    const runs = new Map();
    for (let r = 0; r < left.n; r++) {
      let key = "";
      for (const at of readers) key += rxExactKey(at(r)) + "\u0001";
      let k = runs.get(key);
      if (k === undefined) {
        k = firstRow.length;
        if (k >= RX_LATERAL_RUNS) throw new SqlRefusal("join-lateral", range, "LATERAL is run once for each distinct row it reads; this one would run more than " + rxNum(RX_LATERAL_RUNS) + " times");
        runs.set(key, k);
        firstRow.push(r);
      }
      runOf[r] = k;
    }
  }
  const runCol = [];
  /* every run's rows, one after another: the item as a part of the statement, made of all its runs */
  function* runs() {
    const outCols = shape.cols.map((c) => ({ ...c, rows: [] }));
    const run = quiet(ctx);
    for (let k = 0; k < firstRow.length; k++) {
      for (let j = 0; j < reads.length; j++) row.cols[reads[j]].rows[0] = readers[j](firstRow[k]);
      const rel = yield* rxLateralItem(node, run, rowScope);
      for (let i = 0; i < outCols.length; i++) { const src = rowsReader(rel.cols[i].rows); for (let r = 0; r < rel.n; r++) { const v = src(r); outCols[i].rows.push(v === undefined ? null : v); } }
      for (let r = 0; r < rel.n; r++) runCol.push(k);
      if ((k & 255) === 255) yield* rxTick(ctx, "LATERAL: " + rxNum(k + 1) + " of " + rxNum(firstRow.length) + " runs", (k + 1) / firstRow.length);
    }
    return rxRel(outCols, runCol.length, ctx.dry ? shape.est : runCol.length);
  }
  const made = rxMadeOpen(ctx, "derived", node.alias || null, node.range, { from: node });
  const items = yield* rxMaking(ctx, made, runs());
  const right = rxRel([...items.cols, rxCol(rName, T_BIGINT, { rows: runCol, hidden: true })], items.n, items.est);
  const leftRun = rxRel([...left.cols, rxCol(lName, T_BIGINT, { rows: runOf, hidden: true })], left.n, left.est);
  rxCharge(right, "LATERAL", ctx, "all");
  rxStep(ctx, "lateral", right, t0, { where: ctx.dry ? "once per row read" : rxNum(firstRow.length) + " runs" });
  const same = { kind: "binary", op: "=", left: { kind: "column", name: lName }, right: { kind: "column", name: rName } };
  const on = onNode ? { kind: "binary", op: "and", left: same, right: onNode } : same;
  return yield* rxJoin(joinType === "cross" ? "inner" : joinType, { kind: "rel", rel: leftRun, alias: null }, { kind: "rel", rel: right, alias: null }, on, using, extra, used, ctx, outerScope);
}
/** A lateral item with nothing before it to read: run once, as any other item. */
function* rxLateralAlone(fn, ctx, outerScope) {
  if (fn.kind !== "lateral") return fn;
  return { kind: "rel", rel: yield* rxLateralItem(fn.node, ctx, outerScope), alias: fn.alias, schema: null };
}
/** One run of a lateral item (a subquery or a function in FROM) with `outer` as its outer scope, named by its alias. */
function* rxLateralItem(node, ctx, outer) {
  /* a function's one column is named after its alias when no column list names it (PostgreSQL's rule for a function
     returning a scalar): generate_series(1, 3) g has a column g */
  /* a parenthesized join run for a row of the items before it (rxMaterialise) */
  if (node.kind === "join") return yield* rxMaterialise({ kind: "join", node, alias: null, schema: null, need: new Set(["*"]) }, ctx, null, outer);
  if (node.kind === "tableFunction") {
    const rel = rxAliased(rxTableFunction(node, ctx, outer), node.alias || String(node.call.name).toLowerCase(), node.columns || (node.alias ? [node.alias] : null));
    /* a select-list set's own item (rxSetItems): read by its qualified name only, not by * */
    return node.hidden ? rxRel(rel.cols.map((c) => ({ ...c, hidden: true })), rel.n, rel.est) : rel;
  }
  const alias = node.alias || "__derived";
  const body = node.query && node.query.body;
  if (body && body.kind === "values" && !(node.query.orderBy && node.query.orderBy.length) && !node.query.limit) return rxAliased(rxValues(body.rows, node.range, ctx, outer), alias, node.columns || null);
  const made = rxMadeOpen(ctx, "derived", node.alias || null, node.range, { from: node });
  const rel = yield* rxMaking(ctx, made, rxQuery(node.query, ctx, outer), node.columns);
  return rxAliased(rel, alias, node.columns || null);
}
/** A key that tells two values apart exactly as they are held (1.0 and 1.00, 0 and -0 are different keys). */
function rxExactKey(v) {
  if (v === null || v === undefined) return "N";
  if (typeof v === "number") return Object.is(v, -0) ? "n-0" : "n" + v;
  if (typeof v === "bigint") return "b" + v;
  if (typeof v === "string") return "s" + v;
  if (typeof v === "boolean") return v ? "t" : "f";
  if (v instanceof Uint8Array) return "x" + Array.from(v, (x) => x.toString(16).padStart(2, "0")).join("");
  return "j" + JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() + "n" : x));
}

/** A VALUES table from the model's rows: each column takes the type its values have in common. */
function rxValues(rows, range, ctx, outer) {
  if (!rows || !rows.length) throw new SqlRefusal("values", range, "VALUES has no rows");
  const width = rows[0].length;
  const scope = newScope(rxRel([], 1), ctx.profile, { outer });
  const bound = rows.map((row, ri) => {
    if (row.length !== width) throw new SqlError("VALUES row " + (ri + 1) + " has " + row.length + " values, the first has " + width, "values", range);
    return row.map((node) => {
      return bindExpr(node, scope, { mode: "scalar", now: ctx.now, subResults: new Map(), seed: ctx.env.seed, salt: ctx.salt, timeZone: ctx.report.timeZone });
    });
  });
  const cols = [];
  for (let c = 0; c < width; c++) {
    let type = null;
    for (const row of bound) type = type ? (commonType(type, row[c].type, ctx.profile) || (() => { throw new SqlError("VALUES types " + typeText(type) + " and " + typeText(row[c].type) + " cannot be matched", "values", range); })()) : row[c].type;
    /* a column of NULLs and unknown literals only is text, as PostgreSQL resolves it */
    if (!type || type.t === "null" || type.unknown) type = T_STRING;
    const name = "column" + (c + 1);
    const rows = [];
    if (!ctx.dry) for (const row of bound) { const b = row[c]; const cast = b.type.t === type.t && !b.type.unknown && (type.t !== "decimal" || (b.type.p === type.p && b.type.s === type.s)) ? (x) => x : castFn(b.type, type, ctx.profile, range); const val = b.fn(0); rows.push(isNull(val) ? null : cast(val)); }
    cols.push(rxCol(name, type, { rows }));
  }
  return rxRel(cols, ctx.dry ? 0 : rows.length, rows.length);
}

/** Columns of a from-node as a schema relation (no rows), for binding before a scan runs. */
function rxNodeSchema(fn) {
  if (fn.kind === "rel") return fn.rel;
  return fn.schema;
}

/** Prepares a scan's schema: the needed columns of the source under the alias. */
function rxScanSchema(fn, needNames) {
  const entry = fn.entry, dataset = entry.dataset;
  const table = newTable(dataset);
  /* `FROM t AS x(a, b)` names every column of t: all of them are read, under the new names */
  if (fn.columns && fn.columns.length !== table.cols.length) throw new SqlError("the column list of " + fn.alias + " names " + fn.columns.length + " columns, the table has " + table.cols.length, "column-list", fn.range);
  /* the alias read as a value (its whole row) needs every column */
  const all = needNames.has("*") || !!fn.columns || (!!fn.alias && needNames.has(String(fn.alias).toLowerCase()));
  const cis = [];
  for (let ci = 0; ci < table.cols.length; ci++) {
    const c = table.cols[ci];
    if (all || needNames.has(c.name.toLowerCase())) cis.push(ci);
  }
  fn.table = table;
  fn.cis = cis;
  fn.schema = rxRel(cis.map((ci) => {
    const c = table.cols[ci], type = specToType(c.spec, c.leaf);
    return { name: fn.columns ? fn.columns[ci] : c.name, type, spec: c.spec, rows: [], nullable: true, qualifiers: [fn.alias], hidden: false, span: rxValueSpan(dataset, c, type), anyCase: !fn.columns && rxFileOwn(entry) };
  }), 0, dataset.numRows || 0);
  return fn.schema;
}
/**
 * How many different values an integer or date column can hold at most, from its row groups' statistics: the values
 * from the least to the greatest, and NULL. A GROUP BY on it makes no more groups than that, whatever the rows (the dry
 * run's estimate; the run counts the real ones). Undefined when a row group has no statistics for it.
 */
function rxValueSpan(dataset, col, type) {
  if (!/^(tinyint|smallint|int|bigint|date)$/.test(type.t) || col.partKey !== undefined) return undefined;
  /* a database table's pages are counted when it is first read, and its scans do not go by them */
  if (databaseOf(dataset)) return undefined;
  let lo = Infinity, hi = -Infinity, nulls = false;
  try {
    for (const part of dataset.parts) {
      const leaf = part.leafByPath ? part.leafByPath.get(col.key) : null;
      if (!leaf || !part.meta || !part.meta.rowGroups) return undefined;
      for (const rg of part.meta.rowGroups) {
        const chunk = rg.columns.find((x) => x.meta && x.meta.path.join("\u0001") === col.key);
        const b = chunk ? chunkBounds(chunk, leaf, col.spec) : null;
        if (!b) return undefined;
        if (b.nulls == null || b.nulls > 0) nulls = true;
        if (b.lo === null || b.hi === null) { if (b.values != null && b.nulls === b.values) continue; return undefined; }
        lo = Math.min(lo, Number(b.lo)); hi = Math.max(hi, Number(b.hi));
      }
    }
  } catch (_e) { return undefined; }
  if (!(hi >= lo)) return nulls ? 1 : 0;
  return hi - lo + 1 + (nulls ? 1 : 0);
}

/** A WHERE as a predicate program for the kernels, or null: none fits, or the switch for the per-row path is on. */
function rxPredicate(where, scope, env, opts) {
  return KERNELS.predOff ? null : bindPredicate(where, scope, env, opts);
}

/** The first `count` set bits of a bitmap, the rest cleared (a LIMIT reached inside a row group). */
function rxFirstBits(bits, count) {
  const out = new Uint8Array(bits.length);
  let k = 0;
  for (let i = 0; i < bits.length && k < count; i++) {
    let b = bits[i];
    while (b && k < count) { const low = b & -b; out[i] |= low; b &= b - 1; k++; }
  }
  return out;
}

/**
 * Survivors of the rows read through `ranges` (null: the whole group), as a selection of the row group's own rows.
 * @returns {{bits: Uint8Array, count: number}}
 */
function rxGroupSelection(bits, count, read, ranges, numRows) {
  if (!ranges) return { bits, count };
  const out = new Uint8Array((numRows + 7) >> 3);
  let k = 0;
  for (const [a, b] of ranges) {
    for (let r = a; r < b && k < read; r++, k++) if ((bits[k >> 3] >> (k & 7)) & 1) out[r >> 3] |= 1 << (r & 7);
  }
  return { bits: out, count };
}

/** The rows of `rows` whose bit is set, in order, as a plain array. */
function rxPick(rows, bits, count) {
  const read = rowsReader(rows), out = new Array(count);
  let k = 0;
  for (let i = 0; i < bits.length && k < count; i++) {
    let b = bits[i];
    while (b) { const v = read((i << 3) + (31 - Math.clz32(b & -b))); out[k++] = v === undefined ? null : v; b &= b - 1; }
  }
  return out;
}

/**
 * Runs a scan: one row group at a time, the fused WHERE applied per batch, only the needed columns kept. What is above
 * the scan says how much of the file it reads and holds (`opts`):
 *   stopAt  a LIMIT with nothing above it that needs every row: the read stops at that many rows kept, and with
 *           nothing to test it reads no further into the last row group than it needs;
 *   each    a GROUP BY folds each kept row as it is read (`each(r)`, the row of the batch `scope.rel` is then): none is held;
 *   batch   the same, a row group at a time (`batch(rel, n, index)`: the batch's rows, and those kept, ascending, or null
 *           for every row): the aggregation kernels fold a batch in one call;
 *   keep    a join reads this side through the other side's keys: a row no key matches is dropped as it is read, and
 *           `zone` (the least and the greatest key) lets the statistics rule whole row groups out.
 */
function* rxScan(fn, filter, ctx, opts) {
  const o = opts || {};
  /* a fold reads every kept row and holds none: by the row (each) or by the batch (batch) */
  const folding = !!(o.each || o.batch);
  const t0 = performance.now();
  const { entry, table, cis } = fn;
  const dataset = entry.dataset;
  const schema = fn.schema;
  const stopAt = o.stopAt === undefined || o.stopAt === null ? Infinity : o.stopAt;
  if (!ctx.dry && databaseOf(dataset)) return yield* rxScanDatabase(fn, filter, ctx, o, t0);
  if (ctx.dry) {
    /* a table read through keys it holds once each (its primary key) keeps no more rows than there are keys */
    const most = Math.min(stopAt, o.atMost === undefined ? Infinity : o.atMost);
    const held = most < schema.est ? rxSchemaOf(schema, most) : schema;
    rxCharge(held, "reading " + fn.name, ctx, folding ? "stream" : "all");
    rxStep(ctx, "scan", held, t0, { where: fn.name + ", " + rxNum(dataset.numGroups || 0) + " row groups" });
    return held;
  }
  table.need = new Set(cis);
  let skipped = 0, planned = null;
  const zf = (filter && filter.whereNode ? zoneFilters(filter.whereNode, table.cols, ctx.profile) : []).concat(o.zone || []).map((z, i) => ({ ...z, id: "p" + i }));
  if (zf.length) {
    try { planned = yield planScan(dataset, { filters: zf }, table); } catch (_e) { planned = null; }
    if (planned) { table.plan = planned.keep; skipped = planned.total - planned.kept; }
  }
  const groups = groupsAhead(dataset, table, Infinity);
  let rows = 0;
  for (const g of groups) rows += g.rows;
  let keep = o.keep ? o.keep.fn : null, bloom = o.keep ? o.keep.bloom || null : null;
  const narrows = !!filter || !!keep;
  if (!narrows && !folding) {
    const bytes = rowsBytes(dataset, table, cis, Math.min(rows, stopAt));
    if (bytes > ctx.budget) throw new SqlRefusal("memory", fn.range, "reading every row of " + fn.name + " would take about " + rxBytesText(bytes) + " once decoded, over this page's " + rxBytesText(ctx.budget) + " memory budget");
  }
  const outCols = schema.cols.map((c) => ({ ...c, rows: [] }));
  const out = rxRel(outCols, 0);
  const scopes = [...new Set([filter && filter.scope, o.keep && o.keep.scope, o.scope].filter(Boolean))];
  const test = filter ? filter.fn : null;
  /* the WHERE as a predicate program the kernels run; under a LIMIT only one the kernels run whole, since a part
     only JS evaluates would be asked about rows past the LIMIT that the per-row test never reaches */
  const program = filter && filter.program && !(stopAt < Infinity && filter.program.jsNodes) ? filter.program : null;
  /* selection pushdown (the key-first memo, phases K and P): the WHERE's columns are read first and decided, then the
     other columns only for the rows that passed, and not at all for a row group none passed */
  const kept = program ? schema.cols.map((_c, k) => k).filter((k) => !program.columns.has(k)) : [];
  const push = !!program && !program.jsNodes && program.columns.size > 0 && dataset.parts.every((p) => p.kind !== "delimited") &&
    (kept.length > 0 || program.root.kind === "col");
  /* a WHERE that is one column's predicate (x = 'a', x IN (...), x LIKE 'a%'): phase K may read that column as verdicts */
  const matchK = push && program.root.kind === "col" ? program.root.ci : -1;
  let n = 0, matched = 0, read = 0, tested = 0, passed = 0;
  for (let gi = 0; gi < groups.length && matched < stopAt; gi++) {
    const g = groups[gi];
    yield* rxTick(ctx, "reading " + fn.name + ": row group " + (gi + 1) + " of " + groups.length, gi / Math.max(1, groups.length));
    let batchRel, bn, pass = null;
    if (push) {
      const kb = newTable(dataset);
      kb.plan = table.plan; kb.need = new Set([...program.columns].map((k) => cis[k])); kb.nextPart = g.pi; kb.nextGroup = g.gi;
      /* the rows of the group this read takes: the plan's ranges less the deleted rows (an Iceberg file's survivors),
         so the k-th row read maps back to the group row the other columns are read at */
      const rg = dataset.parts[g.pi].meta.rowGroups[g.gi], ranges = groupSelection(dataset, table, g.pi, g.gi);
      if (ranges === undefined) continue;
      /* one dictionary column's predicate over a whole row group: its pages are read straight into verdicts */
      let r = null, relK = null, kn = rg.numRows;
      if (matchK >= 0 && !ranges) r = yield readGroupMatch(dataset, g.pi, g.gi, kb.cols[cis[matchK]], program);
      read++;
      if (!r) {
        yield loadMore(dataset, kb, 1);
        kn = kb.rowsLoaded;
        if (!kn) continue;
        relK = rxRel(cis.map((ci, k) => ({ ...schema.cols[k], rows: program.columns.has(k) ? kb.cols[ci].rows : [] })), kn);
        for (const sc of scopes) sc.rel = relK;
        r = predicateBits(program, relK.cols, kn);
      }
      n += kn;
      if (!r.count) continue;
      const count = Math.min(r.count, keep || folding ? r.count : stopAt - matched);
      const local = count < r.count ? rxFirstBits(r.bits, count) : r.bits;
      const sel = rxGroupSelection(local, count, kn, ranges, rg.numRows);
      /* the WHERE's columns were read as rows, or (a match) not at all: then they are read for the survivors too */
      const want = relK ? kept : schema.cols.map((_c, k) => k);
      const others = yield readSelected(dataset, g.pi, g.gi, kb.cols, want.map((k) => cis[k]), sel);
      const at = new Map(want.map((k, x) => [k, others[x]]));
      batchRel = rxRel(cis.map((_ci, k) => ({ ...schema.cols[k], rows: at.has(k) ? at.get(k) : rxPick(relK.cols[k].rows, local, count) })), count);
      bn = count;
    } else {
      const batch = newTable(dataset);
      batch.plan = table.plan; batch.need = table.need; batch.nextPart = g.pi; batch.nextGroup = g.gi;
      const partial = !narrows && !folding && !table.plan && stopAt - matched < g.rows;
      if (partial) batch.slice = true;
      yield loadMore(dataset, batch, partial ? stopAt - matched : 1);
      read++;
      bn = batch.rowsLoaded;
      if (!bn) continue;
      n += bn;
      batchRel = rxRel(cis.map((ci, k) => ({ ...schema.cols[k], rows: batch.cols[ci].rows })), bn);
      if (program) {
        for (const sc of scopes) sc.rel = batchRel;
        const r = predicateBits(program, batchRel.cols, bn);
        /* a selection vector where few rows passed; the bitmap read as it is otherwise */
        pass = r.count < bn * PRED_SELECT_SHARE ? { idx: bitsToIndex(r.bits, bn, r.count) } : { bits: r.bits, count: r.count };
      }
    }
    for (const sc of scopes) sc.rel = batchRel;
    const rowTest = push || program ? null : test;
    if (keep && bloom) {
      /* the other side's keys' Bloom filter first: only the rows it passes are asked the exact key set */
      const idx = pass ? pass.idx || bitsToIndex(pass.bits, bn, pass.count) : null;
      const t = bloom.filter.test(bloom.cis.map((k) => batchRel.cols[k].rows), bn, idx, bloom.doms);
      bloom.tested += idx ? idx.length : bn;
      bloom.passed += t.passed;
      KERNELS.counts.bloomRows += idx ? idx.length : bn;
      KERNELS.counts.bloomPassed += t.passed;
      pass = { idx: bitsToIndex(t.bits, bn, t.passed) };
      /* LIP: a filter that keeps nearly every row costs a test a row and saves nothing */
      if (!transferPays(bloom.tested, bloom.passed)) bloom = null;
    }
    if (o.batch && !keep) {
      /* the batch is folded whole: the kept rows as a list (the WHERE's bitmap or its per-row test), none when all are */
      let idx = null;
      if (pass) idx = pass.idx || bitsToIndex(pass.bits, bn, pass.count);
      else if (rowTest) {
        const kept = [];
        for (let r = 0; r < bn; r++) if (rowTest(r) === true) kept.push(r);
        idx = Int32Array.from(kept);
      }
      matched += idx ? idx.length : bn;
      o.batch(batchRel, bn, idx);
      continue;
    }
    if (rowTest || pass || keep || o.each) {
      const readers = batchRel.cols.map((c) => rowsReader(c.rows));
      const visit = (r) => {
        if (keep) { tested++; if (!keep(r)) return; passed++; }
        matched++;
        if (o.each) { o.each(r); return; }
        for (let k = 0; k < outCols.length; k++) { const v = readers[k](r); outCols[k].rows.push(v === undefined ? null : v); }
      };
      if (pass && pass.idx) {
        for (let i = 0; i < pass.idx.length && matched < stopAt; i++) if (!rowTest || rowTest(pass.idx[i]) === true) visit(pass.idx[i]);
      } else if (pass) {
        const bits = pass.bits;
        for (let r = 0; r < bn && matched < stopAt; r++) if ((bits[r >> 3] >> (r & 7)) & 1) visit(r);
      } else {
        for (let r = 0; r < bn && matched < stopAt; r++) {
          if (rowTest && rowTest(r) !== true) continue;
          visit(r);
        }
      }
      /* keys that drop next to nothing are not worth testing every row against: the join finds the same pairs without */
      if (keep && tested >= 20000 && passed > tested * 0.9) keep = null;
    } else {
      const take = Math.min(bn, stopAt - matched);
      for (let k = 0; k < outCols.length; k++) {
        const src = rowsReader(batchRel.cols[k].rows), dst = outCols[k].rows;
        for (let r = 0; r < take; r++) { const v = src(r); dst.push(v === undefined ? null : v); }
      }
      matched += take;
    }
    if (!folding) { out.n = matched; rxCharge(out, "reading " + fn.name, ctx, "all"); }
  }
  out.n = folding ? 0 : matched;
  out.est = matched;
  const by = (filter ? ["the WHERE"] : []).concat(o.keep ? ["the join's keys"] : []).join(" and ");
  rxStep(ctx, "scan", folding ? rxRel(out.cols, matched) : out, t0, { where: fn.name + ", " + (read < groups.length ? rxNum(read) + " of " + rxNum(groups.length) + " row groups read, stopped at the LIMIT" : rxNum(groups.length) + " row groups read") + (skipped ? ", " + rxNum(skipped) + " skipped by statistics" : "") + (by ? ", " + rxNum(matched) + " of " + rxNum(n) + " rows kept by " + by : "") + (folding ? ", " + (o.folded || "folded") + " as they were read" : ""),
    /* the row groups as numbers, for the SQL event log */
    groupsRead: read, groupsSkipped: skipped });
  return out;
}

/**
 * A scan of a database table for a query that also reads files (P8, decision 5): the database is asked for the needed
 * columns only, under the conjuncts of the WHERE it can run as the engine does, and through the join's keys when the
 * other side is known (`o.keys`: a key set as `= ANY($1)` or the range the keys span, as chooseKeyAccess decides). Rows
 * arrive one fetch at a time and go through the same per-row work as a file's row group: the whole WHERE, the join's
 * key test, the fold of an aggregate. A read with nothing to narrow it and nothing folding it is refused up front when
 * the table's estimated rows would not fit the budget.
 */
function* rxScanDatabase(fn, filter, ctx, o, t0) {
  const { entry, table, cis } = fn;
  const dataset = entry.dataset, db = databaseOf(dataset);
  const schema = fn.schema;
  const stopAt = o.stopAt === undefined || o.stopAt === null ? Infinity : o.stopAt;
  const keep0 = o.keep ? o.keep.fn : null;
  const narrows = !!filter || !!keep0;
  if (!narrows && !o.each) {
    const rowBytes = relationBytes({ cols: schema.cols, n: 1 }) - 64 * schema.cols.length;
    const why = wholeReadRefusal({ name: fn.name, rows: Math.min(dataset.numRows || 0, stopAt), rowBytes, budget: ctx.budget });
    if (why) throw new SqlRefusal("memory", fn.range, why);
  }
  let access = { mode: "scan" };
  const keys = o.keys || null;
  if (keys) access = chooseKeyAccess({ keys: keys.values.length, indexed: dataset.relation.indexed.has(keys.column), tableRows: dataset.numRows || 0, range: keys.range || null });
  const request = {
    dataset, columns: cis.map((ci) => table.cols[ci].name), where: filter && filter.whereNode ? filter.whereNode : null,
    keys: keys ? { column: keys.column, values: keys.values } : null, range: keys && keys.range ? { column: keys.column, lo: keys.range.lo, hi: keys.range.hi } : null,
    access, limit: !narrows && !o.each && Number.isFinite(stopAt) ? stopAt : null,
  };
  const reads = db.scan(request);
  const it = reads[Symbol.asyncIterator]();
  const outCols = schema.cols.map((c) => ({ ...c, rows: [] }));
  const out = rxRel(outCols, 0);
  const scopes = [...new Set([filter && filter.scope, o.keep && o.keep.scope, o.scope].filter(Boolean))];
  const test = filter ? filter.fn : null;
  let keep = keep0, n = 0, matched = 0, tested = 0, passed = 0, batches = 0;
  try {
    while (matched < stopAt) {
      yield* rxTick(ctx, "reading " + fn.name + " from the database: " + rxNum(n) + " rows so far", 0);
      const step = yield it.next();
      if (step.done) break;
      const batch = step.value, bn = batch.n;
      batches++;
      const batchRel = rxRel(schema.cols.map((c, k) => ({ ...c, rows: batch.columns[k] })), bn);
      for (const sc of scopes) sc.rel = batchRel;
      for (let r = 0; r < bn && matched < stopAt; r++) {
        if (test && test(r) !== true) continue;
        if (keep) { tested++; if (!keep(r)) continue; passed++; }
        matched++;
        if (o.each) { o.each(r); continue; }
        for (let k = 0; k < outCols.length; k++) { const v = batchRel.cols[k].rows[r]; outCols[k].rows.push(v === undefined ? null : v); }
      }
      if (keep && tested >= 20000 && passed > tested * 0.9) keep = null;
      n += bn;
      if (!o.each) { out.n = matched; rxCharge(out, "reading " + fn.name, ctx, "all"); }
    }
  } finally {
    /* a LIMIT met, or a failure: the cursor is closed and its connection given back */
    yield it.return();
  }
  out.n = o.each ? 0 : matched;
  out.est = matched;
  const rep = reads.report;
  const by = (filter ? ["the WHERE"] : []).concat(o.keep ? ["the join's keys"] : []).join(" and ");
  const where = fn.name + ", read from the database " + db.label + ": " + rep.access + (rep.pushed.length ? "; pushed " + rep.pushed.join(" AND ") : "") +
    "; " + rxNum(rep.statements) + " statement" + (rep.statements === 1 ? "" : "s") + ", " + rxNum(rep.rows) + " rows and " + rxBytesText(rep.bytes) + " came back in " + rxNum(batches) + " fetch" + (batches === 1 ? "" : "es") +
    (by ? ", " + rxNum(matched) + " of " + rxNum(n) + " rows kept by " + by : "") + (o.each ? ", " + (o.folded || "folded") + " as they were read" : "");
  rxStep(ctx, "scan", o.each ? rxRel(out.cols, matched) : out, t0, { where, database: { name: db.label, sql: rep.sql.slice(0, 3), statements: rep.statements, pushed: rep.pushed, access: rep.access, rows: rep.rows, bytes: rep.bytes } });
  return out;
}

const RX_JOIN_ALL = new Set(["inner", "left", "right", "full", "cross", "semi", "anti"]);
const RX_NATURAL = { natural: true };
const RX_NONDETERMINISTIC = new Set(["RAND", "RANDN", "RANDOM", "RANDSTR", "UNIFORM", "UUID", "SHUFFLE"]);

/**
 * Splits a condition into its AND-ed conjuncts. A condition that every branch of an OR has is taken out of the OR as
 * a conjunct of its own, as the engines do (`(a.k = b.k AND x) OR (a.k = b.k AND y)` is `a.k = b.k AND (x OR y)`, in
 * three-valued logic too), so it can be a join key or a correlated subquery's equality.
 */
function rxConjuncts(node, into) {
  const out = into || [];
  if (!node) return out;
  const op = node.kind === "binary" ? String(node.op).toLowerCase() : "";
  if (op === "and") { rxConjuncts(node.left, out); rxConjuncts(node.right, out); return out; }
  const factored = op === "or" ? rxFactorOr(node) : null;
  if (!factored) { out.push(node); return out; }
  for (const c of factored.common) rxConjuncts(c, out);
  if (factored.rest) out.push(factored.rest);
  return out;
}
const rxSig = (node) => JSON.stringify(node, (k, v) => (k === "range" || k === "raw" ? undefined : v));
function rxFactorOr(node) {
  const branches = [];
  const flat = (n) => { if (n.kind === "binary" && String(n.op).toLowerCase() === "or") { flat(n.left); flat(n.right); } else branches.push(n); };
  flat(node);
  const parts = branches.map((b) => {
    const list = [];
    const split = (n) => { if (n.kind === "binary" && String(n.op).toLowerCase() === "and") { split(n.left); split(n.right); } else list.push(n); };
    split(b);
    return list.map((c) => ({ c, sig: subqueriesOf(c).length ? null : rxSig(c) }));
  });
  const seen = new Set();
  const common = parts[0].filter((x) => x.sig && !seen.has(x.sig) && seen.add(x.sig) && parts.every((p) => p.some((y) => y.sig === x.sig)));
  if (!common.length) return null;
  const sigs = new Set(common.map((x) => x.sig));
  const rests = parts.map((p) => rxAndAll(p.filter((y) => !sigs.has(y.sig)).map((y) => y.c)));
  /* a branch that is only the common part leaves the OR true once the common part holds */
  const rest = rests.some((r) => !r) ? null : { ...rests.reduce((acc, r) => ({ kind: "binary", op: "or", left: acc, right: r })), range: node.range };
  return { common: common.map((x) => x.c), rest };
}
/* Whether a condition binds over this scope alone: a name that is not this scope's own does not, even where the outer
   query has one by that name (in `x IN (SELECT ... FROM a, b WHERE a.k = b.k)` over an outer `a`, `k = b.k` read
   against `b` is not `b`'s and not correlated: it is the other side's); it stays in the WHERE for the full scope. */
function rxTryBind(node, scope, env) {
  try { return bindExpr(node, scope, env); } catch (e) {
    if (e instanceof SqlError && (e.code === "unknown-column" || e.code === "ambiguous-column")) return null;
    if (e instanceof SqlRefusal && e.construct === "correlated subquery" && scope.outer && !scope.correlate) return null;
    throw e;
  }
}

/**
 * Executes a join between two from-nodes. `extra` are WHERE conjuncts that may become keys of an
 * inner or cross join; the ones used are marked `used = true` so the caller drops them from the WHERE.
 */
function* rxJoin(joinType, leftNode, rightNode, onNode, using, extra, used, ctx, outerScope) {
  const t0 = performance.now();
  const profile = ctx.profile;
  if (!RX_JOIN_ALL.has(joinType)) throw new SqlRefusal("join-" + joinType, onNode ? onNode.range : null, "a " + joinType.toUpperCase() + " join is not run");
  /* an inner join's WHERE conjuncts on one side alone filter that side before the join (a scan reads them as its own
     WHERE): a condition on both sides then never sees a row the WHERE already excludes */
  const pushable = extra && (joinType === "inner" || joinType === "cross");
  const leftFilter = pushable ? rxSideFilter(leftNode, extra, used, ctx, outerScope) : null, rightFilter = pushable ? rxSideFilter(rightNode, extra, used, ctx, outerScope) : null;
  const [left, right] = yield* rxJoinSides(joinType, leftNode, rightNode, leftFilter, rightFilter, onNode, using, pushable ? extra.filter((c) => !used.has(c)) : [], ctx, outerScope);
  /* NATURAL: USING the names both sides have, in the left side's order; none is a cross join */
  if (using === RX_NATURAL) {
    const rightNames = new Set(right.cols.filter((c) => !c.hidden).map((c) => c.name.toLowerCase()));
    using = [...new Set(left.cols.filter((c) => !c.hidden && rightNames.has(c.name.toLowerCase())).map((c) => c.name))];
  }
  const scopeL = newScope(left, profile, { outer: outerScope }), scopeR = newScope(right, profile, { outer: outerScope });
  const env = { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: ctx.subResults || new Map() };
  const keys = [];          /* { l: bound over left, r: bound over right, keyType } */
  const residual = [];      /* conjunct nodes evaluated per candidate pair */
  const usingCols = [];
  if (using && using.length) {
    for (const name of using) {
      const el = scopeColumn(scopeL, name, null, false, null), er = scopeColumn(scopeR, name, null, false, null);
      const bl = bindExpr({ kind: "column", name }, scopeL, env), br = bindExpr({ kind: "column", name }, scopeR, env);
      keys.push({ l: bl, r: br, keyType: comparator(bl.type, br.type, profile, null).type, text: name });
      usingCols.push({ name, li: el.ci, ri: er.ci });
    }
  }
  const conj = rxConjuncts(onNode);
  const fromWhere = new Set();
  if (extra && (joinType === "inner" || joinType === "cross")) for (const c of extra) if (!used.has(c) && !subqueriesOf(c).length) { conj.push(c); fromWhere.add(c); }
  /* the combined relation the residual runs on, and the output layout */
  const usingL = new Set(usingCols.map((u) => u.li)), usingR = new Set(usingCols.map((u) => u.ri));
  const layout = [];       /* { side: "u"|"l"|"r", li?, ri?, col } */
  /* a USING column is one merged column for `k` and `*`, while `nt1.k` and `nt2.k` (and `nt2.*`) still see each side's own */
  for (const u of usingCols) layout.push({ side: "u", li: u.li, ri: u.ri, col: { ...left.cols[u.li], name: u.name, qualifiers: [], hidden: false, usingSide: false, type: commonType(left.cols[u.li].type, right.cols[u.ri].type, profile) || left.cols[u.li].type } });
  left.cols.forEach((c, li) => { layout.push({ side: "l", li, col: usingL.has(li) ? { ...c, hidden: true, usingSide: true } : { ...c } }); });
  right.cols.forEach((c, ri) => { layout.push({ side: "r", ri, col: usingR.has(ri) ? { ...c, hidden: true, usingSide: true } : { ...c } }); });
  const comb = rxRel(layout.map((x) => ({ ...x.col, rows: [] })), 0, 0);
  const scratch = rxRel(comb.cols.map((c) => ({ ...c, rows: [null] })), 1);
  const scopeC = newScope(scratch, profile, { outer: outerScope });
  /* a condition with a subquery in it (EXISTS, IN, a scalar one) is kept apart: it runs once the pairs are known */
  const subConj = conj.filter((c) => subqueriesOf(c).length > 0);
  for (const c of conj) {
    if (subConj.includes(c)) continue;
    if (c.kind === "binary" && c.op === "=") {
      let bl = rxTryBind(c.left, scopeL, env), br = bl ? rxTryBind(c.right, scopeR, env) : null;
      if (!(bl && br)) { const bl2 = rxTryBind(c.right, scopeL, env), br2 = bl2 ? rxTryBind(c.left, scopeR, env) : null; if (bl2 && br2) { bl = bl2; br = br2; } else { bl = null; } }
      if (bl && br && !bl.isConst && !br.isConst) { keys.push({ l: bl, r: br, keyType: comparator(bl.type, br.type, profile, c.range).type, text: exprName(c.left, profile, 0) + " = " + exprName(c.right, profile, 0) }); if (fromWhere.has(c)) used.add(c); continue; }
    }
    if (fromWhere.has(c)) {
      /* a WHERE conjunct that binds on one side alone stays in the WHERE; one that needs a table not joined yet waits for it */
      if (rxTryBind(c, scopeL, env) || rxTryBind(c, scopeR, env)) continue;
      if (!rxTryBind(c, scopeC, env)) continue;
      used.add(c);
    }
    residual.push(c);
  }
  let residualFn = null, residualRefs = null;
  if (residual.length) {
    const bound = residual.map((c) => bindExpr(c, scopeC, env));
    residualRefs = new Set();
    for (const b of bound) for (const ci of b.refs) residualRefs.add(ci);
    const fns = bound.map((b) => b.fn);
    residualFn = (li, ri) => {
      for (const k of residualRefs) { const x = layout[k]; scratch.cols[k].rows[0] = x.side === "r" ? (ri < 0 ? null : right.cols[x.ri].rows[ri]) : (li < 0 ? null : left.cols[x.li].rows[li]); }
      for (let i = 0; i < fns.length; i++) if (fns[i](0) !== true) return false;
      return true;
    };
  }
  const where = (joinType === "semi" || joinType === "anti" ? "LEFT " : "") + joinType.toUpperCase() + " JOIN" + (keys.length ? " on " + keys.map((k) => k.text).join(" and ") : residual.length ? " (nested loop)" : " (cross)");
  /* LEFT SEMI / LEFT ANTI: the left side's rows that have a match (have none), each once, with the left side's columns only */
  const filtering = joinType === "semi" || joinType === "anti";
  const leftOnly = () => rxRel(left.cols.map((c) => ({ ...c, rows: [] })), 0, 0);
  const stepInfo = { type: joinType, keys: keys.map((k) => k.text), residual: residual.length > 0, using: usingCols.map((u) => u.name) };
  if (ctx.dry) {
    /* a comma join whose WHERE gave it a key runs as an inner hash join, and is estimated as one */
    const est = filtering ? left.est : joinType === "cross" && !keys.length ? left.est * right.est : joinType === "inner" || joinType === "cross" ? Math.max(left.est, right.est) : left.est + right.est;
    const out = rxSchemaOf(filtering ? leftOnly() : comb, est);
    rxCharge(rxSchemaOf(keys.length ? (left.est <= right.est ? left : right) : left, Math.min(left.est, right.est)), "the join's build side", ctx, "all");
    rxCharge(out, "the join " + where, ctx, "all");
    rxStep(ctx, "join", out, t0, { where, ...stepInfo });
    return out;
  }
  /* pairs of row indexes, -1 for a missing side */
  const L = [], R = [];
  const keyTypes = keys.map((k) => k.keyType);
  /* the join kernels pair a keyed join's rows: true when they made L and R, false where they declined, null where
     they were not tried */
  const kernelJoin = !subConj.length && keys.length ? yield* rxJoinKernel(joinType, keys, left, right, residualFn, ctx, comb, where, L, R) : null;
  if (subConj.length) {
    /* the ON has a condition with a subquery: the pairs the keys and the other conditions keep are made first; the
       subqueries run over those pairs (a correlated one keyed by the pairs' own values, as in a WHERE); a pair is kept
       when every such condition is true; only then does the join type decide what an unmatched row becomes */
    const PL = [], PR = [];
    if (keys.length) {
      const read = (b) => { const r = rxKeyReader(b.type, keyTypes[keys.findIndex((k) => k.l === b || k.r === b)], profile, null); const f = b.fn; return (i) => { const v = f(i); return isNull(v) ? null : r(v); }; };
      const bFns = keys.map((k) => read(k.r)), pFns = keys.map((k) => read(k.l));
      const map = new Map();
      for (let r = 0; r < right.n; r++) {
        let key = "", nul = false;
        for (let i = 0; i < bFns.length; i++) { const v = bFns[i](r); if (v === null) { nul = true; break; } key += valueKey(v, keyTypes[i]) + "\u0001"; }
        if (nul) continue;
        const bucket = map.get(key);
        if (bucket) bucket.push(r); else map.set(key, [r]);
      }
      for (let l = 0; l < left.n; l++) {
        let key = "", nul = false;
        for (let i = 0; i < pFns.length; i++) { const v = pFns[i](l); if (v === null) { nul = true; break; } key += valueKey(v, keyTypes[i]) + "\u0001"; }
        const bucket = nul ? null : map.get(key);
        if (bucket) for (const r of bucket) if (!residualFn || residualFn(l, r)) { PL.push(l); PR.push(r); }
        if ((l & 65535) === 65535) yield* rxTick(ctx, "join: probing " + rxNum(l) + " of " + rxNum(left.n) + " rows", l / left.n);
      }
    } else {
      const pairs = left.n * right.n;
      if (pairs * 16 > ctx.budget) throw new SqlRefusal("memory", null, "the join would compare " + rxNum(left.n) + " x " + rxNum(right.n) + " rows (" + rxNum(pairs) + " pairs), over this page's " + rxBytesText(ctx.budget) + " memory budget; add a join key");
      for (let l = 0; l < left.n; l++) for (let r = 0; r < right.n; r++) if (!residualFn || residualFn(l, r)) { PL.push(l); PR.push(r); }
    }
    const cand = rxRel(layout.map((x) => {
      const rows = new Array(PL.length), src = rowsReader(x.side === "r" ? right.cols[x.ri].rows : left.cols[x.li].rows), at = x.side === "r" ? PR : PL;
      for (let i = 0; i < PL.length; i++) { const v = src(at[i]); rows[i] = v === undefined ? null : v; }
      return { ...x.col, rows };
    }), PL.length);
    rxCharge(cand, "the join's pairs", ctx, "all");
    const candScope = newScope(cand, profile, { outer: outerScope });
    candScope.made = true;
    const results = new Map(ctx.subResults || []);
    for (const c of subConj) {
      for (const sq of subqueriesOf(c)) {
        if (results.has(sq.query)) continue;
        if (rxOuterRefs(sq.query, candScope, ctx)) {
          const res = yield* rxCorrelated(sq, candScope, ctx);
          res.scope = candScope;
          results.set(sq.query, res);
        } else {
          const rel = yield* rxQuery(sq.query, ctx, outerScope);
          rxCharge(rel, "a subquery", ctx, "retain");
          results.set(sq.query, rel);
        }
      }
    }
    const tests = subConj.map((c) => bindExpr(c, candScope, { ...env, subResults: results }).fn);
    const hitL = new Uint8Array(left.n), hitR = new Uint8Array(right.n);
    for (let i = 0; i < PL.length; i++) {
      let ok = true;
      for (const f of tests) if (f(i) !== true) { ok = false; break; }
      if (!ok) continue;
      hitL[PL[i]] = 1; hitR[PR[i]] = 1;
      if (!filtering) { L.push(PL[i]); R.push(PR[i]); }
    }
    if (filtering) { for (let l = 0; l < left.n; l++) if (!!hitL[l] === (joinType === "semi")) { L.push(l); R.push(-1); } }
    if (joinType === "left" || joinType === "full") for (let l = 0; l < left.n; l++) if (!hitL[l]) { L.push(l); R.push(-1); }
    if (joinType === "right" || joinType === "full") for (let r = 0; r < right.n; r++) if (!hitR[r]) { L.push(-1); R.push(r); }
  } else if (keys.length && kernelJoin) {
    /* the join kernels numbered the keys and paired the rows (rxJoinKernel) */
  } else if (keys.length) {
    if (kernelJoin === null) KERNELS.counts.joinJs++;
    /* hash the build side: the right for LEFT/FULL (unmatched left rows fall out of the probe), the left for RIGHT, the smaller otherwise */
    const buildRight = joinType === "left" || joinType === "full" || filtering ? true : joinType === "right" ? false : relationBytes(right) <= relationBytes(left);
    const build = buildRight ? right : left, probe = buildRight ? left : right;
    const bFns = keys.map((k) => { const b = buildRight ? k.r : k.l; const read = rxKeyReader(b.type, k.keyType, profile, null); const f = b.fn; return (r) => { const v = f(r); return isNull(v) ? null : read(v); }; });
    const pFns = keys.map((k) => { const b = buildRight ? k.l : k.r; const read = rxKeyReader(b.type, k.keyType, profile, null); const f = b.fn; return (r) => { const v = f(r); return isNull(v) ? null : read(v); }; });
    const map = new Map();
    for (let r = 0; r < build.n; r++) {
      let key = "", nul = false;
      for (let i = 0; i < bFns.length; i++) { const v = bFns[i](r); if (v === null) { nul = true; break; } key += valueKey(v, keyTypes[i]) + "\u0001"; }
      if (nul) continue;
      const bucket = map.get(key);
      if (bucket) bucket.push(r); else map.set(key, [r]);
      if ((r & 65535) === 65535) yield* rxTick(ctx, "join: hashing " + rxNum(r) + " of " + rxNum(build.n) + " rows", (r / build.n) * 0.4);
    }
    const matchedBuild = joinType === "full" ? new Uint8Array(build.n) : null;
    const outerProbe = joinType === "left" || joinType === "right" || joinType === "full";
    for (let r = 0; r < probe.n; r++) {
      let key = "", nul = false;
      for (let i = 0; i < pFns.length; i++) { const v = pFns[i](r); if (v === null) { nul = true; break; } key += valueKey(v, keyTypes[i]) + "\u0001"; }
      const bucket = nul ? null : map.get(key);
      let hit = false;
      if (filtering) {
        if (bucket) for (const b of bucket) if (!residualFn || residualFn(r, b)) { hit = true; break; }
        if (hit === (joinType === "semi")) { L.push(r); R.push(-1); }
        continue;
      }
      if (bucket) {
        for (const b of bucket) {
          const li = buildRight ? r : b, ri = buildRight ? b : r;
          if (residualFn && !residualFn(li, ri)) continue;
          L.push(li); R.push(ri); hit = true;
          if (matchedBuild) matchedBuild[b] = 1;
        }
      }
      if (!hit && outerProbe) { if (buildRight) { L.push(r); R.push(-1); } else { L.push(-1); R.push(r); } }
      if ((r & 65535) === 65535) yield* rxTick(ctx, "join: probing " + rxNum(r) + " of " + rxNum(probe.n) + " rows", 0.4 + (r / probe.n) * 0.5);
      if ((L.length & 262143) === 262143) rxCharge(rxRel(comb.cols, L.length), "the join " + where, ctx, "all");
    }
    if (matchedBuild) for (let b = 0; b < build.n; b++) if (!matchedBuild[b]) { L.push(-1); R.push(b); }
  } else {
    const pairs = left.n * right.n;
    const bytes = pairs * (residual.length ? 16 : 8) + relationBytes({ cols: comb.cols, n: joinType === "cross" || !residual.length ? pairs : Math.min(pairs, left.n + right.n) });
    if (bytes > ctx.budget) throw new SqlRefusal("memory", null, "the join would compare " + rxNum(left.n) + " x " + rxNum(right.n) + " rows (" + rxNum(pairs) + " pairs, about " + rxBytesText(bytes) + "), over this page's " + rxBytesText(ctx.budget) + " memory budget; add a join key");
    const matchedR = joinType === "full" ? new Uint8Array(right.n) : null;
    for (let li = 0; li < left.n; li++) {
      let hit = false;
      if (filtering) {
        for (let ri = 0; ri < right.n && !hit; ri++) if (!residualFn || residualFn(li, ri)) hit = true;
        if (hit === (joinType === "semi")) { L.push(li); R.push(-1); }
        continue;
      }
      for (let ri = 0; ri < right.n; ri++) {
        if (residualFn && !residualFn(li, ri)) continue;
        L.push(li); R.push(ri); hit = true;
        if (matchedR) matchedR[ri] = 1;
      }
      if (!hit && (joinType === "left" || joinType === "full")) { L.push(li); R.push(-1); }
      if ((li & 1023) === 1023) yield* rxTick(ctx, "join: row " + rxNum(li) + " of " + rxNum(left.n), li / left.n);
    }
    if (joinType === "right") { const seen = new Uint8Array(right.n); for (const ri of R) if (ri >= 0) seen[ri] = 1; for (let ri = 0; ri < right.n; ri++) if (!seen[ri]) { L.push(-1); R.push(ri); } }
    if (matchedR) for (let ri = 0; ri < right.n; ri++) if (!matchedR[ri]) { L.push(-1); R.push(ri); }
  }
  const n = L.length;
  if (filtering) {
    const out = rxRel(left.cols.map((c) => { const src = rowsReader(c.rows), rows = new Array(n); for (let i = 0; i < n; i++) { const v = src(L[i]); rows[i] = v === undefined ? null : v; } return { ...c, rows }; }), n);
    rxCharge(out, "the join " + where, ctx, "all");
    rxStep(ctx, "join", out, t0, { where: where + ": " + rxNum(left.n) + " x " + rxNum(right.n) + " rows in, " + rxNum(n) + " out", ...stepInfo });
    return out;
  }
  rxCharge(rxRel(comb.cols, n), "the join " + where, ctx, "all");
  const cols = layout.map((x) => {
    const out = new Array(n);
    if (x.side === "l") { const src = rowsReader(left.cols[x.li].rows); for (let i = 0; i < n; i++) { const li = L[i]; const v = li < 0 ? null : src(li); out[i] = v === undefined ? null : v; } }
    else if (x.side === "r") { const src = rowsReader(right.cols[x.ri].rows); for (let i = 0; i < n; i++) { const ri = R[i]; const v = ri < 0 ? null : src(ri); out[i] = v === undefined ? null : v; } }
    else { const sl = rowsReader(left.cols[x.li].rows), sr = rowsReader(right.cols[x.ri].rows); for (let i = 0; i < n; i++) { const li = L[i], ri = R[i]; let v = li < 0 ? null : sl(li); if (isNull(v) && ri >= 0) v = sr(ri); out[i] = v === undefined ? null : v; } }
    return { ...x.col, rows: out };
  });
  const out = rxRel(cols, n);
  rxStep(ctx, "join", out, t0, { where: where + ": " + rxNum(left.n) + " x " + rxNum(right.n) + " rows in, " + rxNum(n) + " out", ...stepInfo });
  return out;
}

/**
 * A keyed join in the join kernels: the build side's keys numbered in a key table of its own arena, the probe
 * side's looked up there, and the pairs made from row ids grouped by key, in exactly the order the JS join makes them
 * (probe rows in order, each key's build rows in order), so the relation is the same. The keys are read as the JS join
 * reads them (each side's bound expression, cast to the key type) and compared as valueKey compares them: NULL matches
 * nothing, -0 is 0, NaN is NaN. Returns true with L and R filled; false where the kernels declined (a type they do not
 * key, text that is not its bytes' own, a full arena), and the JS join runs instead.
 */
function* rxJoinKernel(joinType, keys, left, right, residualFn, ctx, comb, where, L, R) {
  if (KERNELS.joinOff) return null;
  const doms = keys.map((k) => joinDomOfType(k.keyType));
  if (doms.some((d) => !d)) return null;
  const profile = ctx.profile;
  const filtering = joinType === "semi" || joinType === "anti";
  const buildRight = joinType === "left" || joinType === "full" || filtering ? true : joinType === "right" ? false : relationBytes(right) <= relationBytes(left);
  const build = buildRight ? right : left, probe = buildRight ? left : right;
  const keyRows = (rel, side) => keys.map((k) => {
    const b = side === "r" ? k.r : k.l, read = rxKeyReader(b.type, k.keyType, profile, null), f = b.fn, out = new Array(rel.n);
    for (let r = 0; r < rel.n; r++) { const v = f(r); out[r] = isNull(v) ? null : read(v); }
    return out;
  });
  const inst = AggInstance.open(Math.min(1020 * 1048576, Math.floor(ctx.budget * 0.6)));
  if (!inst) return null;
  let bg, pg, K;
  try {
    const table = new KernelJoinKeys(inst, doms);
    bg = table.build(keyRows(build, buildRight ? "r" : "l"), build.n);
    yield* rxTick(ctx, "join: " + rxNum(build.n) + " rows keyed in the kernels", 0.4);
    pg = table.probe(keyRows(probe, buildRight ? "l" : "r"), probe.n);
    K = table.keys();
  } catch (e) {
    if (e instanceof AggDecline || e instanceof AggFull) { KERNELS.counts.joinDecline++; return false; }
    throw e;
  }
  /* each key's build rows, ascending (a counting sort by key number) */
  const start = new Uint32Array(K + 1);
  for (let r = 0; r < build.n; r++) if (bg[r] !== JOIN_NONE) start[bg[r] + 1]++;
  for (let k = 0; k < K; k++) start[k + 1] += start[k];
  const at = start.slice(0, K), rows = new Uint32Array(start[K]);
  for (let r = 0; r < build.n; r++) if (bg[r] !== JOIN_NONE) rows[at[bg[r]]++] = r;
  const matchedBuild = joinType === "full" ? new Uint8Array(build.n) : null;
  const outerProbe = joinType === "left" || joinType === "right" || joinType === "full";
  for (let r = 0; r < probe.n; r++) {
    const g = pg[r];
    const lo = g === JOIN_NONE ? 0 : start[g], hi = g === JOIN_NONE ? 0 : start[g + 1];
    let hit = false;
    if (filtering) {
      for (let x = lo; x < hi; x++) if (!residualFn || residualFn(r, rows[x])) { hit = true; break; }
      if (hit === (joinType === "semi")) { L.push(r); R.push(-1); }
      continue;
    }
    for (let x = lo; x < hi; x++) {
      const b = rows[x], li = buildRight ? r : b, ri = buildRight ? b : r;
      if (residualFn && !residualFn(li, ri)) continue;
      L.push(li); R.push(ri); hit = true;
      if (matchedBuild) matchedBuild[b] = 1;
    }
    if (!hit && outerProbe) { if (buildRight) { L.push(r); R.push(-1); } else { L.push(-1); R.push(r); } }
    if ((r & 65535) === 65535) yield* rxTick(ctx, "join: probing " + rxNum(r) + " of " + rxNum(probe.n) + " rows", 0.4 + (r / probe.n) * 0.5);
    if ((L.length & 262143) === 262143) rxCharge(rxRel(comb.cols, L.length), "the join " + where, ctx, "all");
  }
  if (matchedBuild) for (let b = 0; b < build.n; b++) if (!matchedBuild[b]) { L.push(-1); R.push(b); }
  KERNELS.counts.joinKernel++;
  return true;
}

/** Which sides of a join lose nothing when a row whose key the other side does not have is dropped before the join: l, r. */
const RX_REDUCIBLE = { inner: "lr", cross: "lr", left: "r", right: "l", semi: "lr", anti: "r", full: "" };
/** Past this many rows the other side's keys are not gathered to read a file through: the join hashes them itself. */
const RX_KEYS_MAX = 1000000;
/**
 * Both sides of a join as relations. When one side is a file not read yet, the other side is made first and the file
 * is read through its keys (the ON's equalities, and the WHERE's for an inner join): a row whose key no row of the
 * other side has is dropped as it is read, and a row group whose statistics put every key out of its range is not
 * read at all. No pair the join would make is lost: such a row has no partner, and the join type is one that drops it
 * (RX_REDUCIBLE). The keys are compared exactly as the join compares them (rxKeyReader, valueKey).
 */
function* rxJoinSides(joinType, leftNode, rightNode, leftFilter, rightFilter, onNode, using, extra, ctx, outerScope) {
  const profile = ctx.profile;
  const can = RX_REDUCIBLE[joinType] || "";
  const viaL = leftNode.kind === "scan" && can.includes("l"), viaR = rightNode.kind === "scan" && can.includes("r");
  if (ctx.dry && (viaL || viaR)) {
    /* a database table joined on its primary key is read through the other side's keys, one row per key at most: the
       dry run sizes it by the other side, as the run will read it */
    const dbSide = [viaL && leftNode, viaR && rightNode].find((x) => x && rxOnPrimaryKey(x, x === leftNode ? rightNode : leftNode, onNode, using, extra, ctx, outerScope));
    if (dbSide) {
      const readLeft = dbSide === leftNode;
      const other = yield* rxMaterialise(readLeft ? rightNode : leftNode, ctx, readLeft ? rightFilter : leftFilter, outerScope);
      const read = yield* rxScan(dbSide, readLeft ? leftFilter : rightFilter, ctx, { atMost: other.est });
      return readLeft ? [read, other] : [other, read];
    }
  }
  if (ctx.dry || (!viaL && !viaR)) {
    const l = yield* rxMaterialise(leftNode, ctx, leftFilter, outerScope);
    return [l, yield* rxMaterialise(rightNode, ctx, rightFilter, outerScope)];
  }
  /* the file read through the keys is the bigger one; a side its own WHERE narrows counts as the smaller */
  const weight = (node, filter) => { const sc = rxNodeSchema(node); return (sc ? sc.est : 0) * (filter ? 0.1 : 1); };
  const readLeft = viaL && (!viaR || weight(leftNode, leftFilter) >= weight(rightNode, rightFilter));
  const file = readLeft ? leftNode : rightNode, fileFilter = readLeft ? leftFilter : rightFilter;
  const other = yield* rxMaterialise(readLeft ? rightNode : leftNode, ctx, readLeft ? rightFilter : leftFilter, outerScope);
  const pair = (rel) => (readLeft ? [rel, other] : [other, rel]);
  if (other.n > RX_KEYS_MAX || other.n > file.schema.est) return pair(yield* rxScan(file, fileFilter, ctx));
  /* the equalities between the two sides, bound the way the join binds them */
  const scopeF = newScope(file.schema, profile, { outer: outerScope }), scopeO = newScope(other, profile, { outer: outerScope });
  const env = { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: new Map() };
  const fixed = (node) => { let ok = true; walkExpr(node, (x) => { if (x.kind === "call" && RX_NONDETERMINISTIC.has(String(x.name).toUpperCase())) ok = false; }); return ok; };
  const keys = [];
  const key = (nf, no, range) => {
    const bf = rxTryBind(nf, scopeF, env), bo = bf ? rxTryBind(no, scopeO, env) : null;
    if (!bf || !bo || bf.isConst || bo.isConst) return false;
    try { keys.push({ f: bf, o: bo, keyType: comparator(bf.type, bo.type, profile, range).type, plain: nf.kind === "column" }); } catch (_e) { return false; }
    return true;
  };
  if (Array.isArray(using)) for (const u of using) { const name = typeof u === "string" ? u : u.name; if (name) key({ kind: "column", name }, { kind: "column", name }, null); }
  for (const c of rxConjuncts(onNode).concat(extra || [])) {
    if (c.kind !== "binary" || c.op !== "=" || subqueriesOf(c).length || !fixed(c)) continue;
    if (!key(c.left, c.right, c.range)) key(c.right, c.left, c.range);
  }
  if (!keys.length) return pair(yield* rxScan(file, fileFilter, ctx));
  const reader = (b, keyType) => { const read = rxKeyReader(b.type, keyType, profile, null), f = b.fn; return (r) => { const v = f(r); return isNull(v) ? null : read(v); }; };
  const keyTypes = keys.map((k) => k.keyType);
  const keyOf = (fns) => (r) => {
    let text = "";
    for (let i = 0; i < fns.length; i++) { const v = fns[i](r); if (v === null) return null; text += valueKey(v, keyTypes[i]) + "\u0001"; }
    return text;
  };
  const otherKey = keyOf(keys.map((k) => reader(k.o, k.keyType))), fileKey = keyOf(keys.map((k) => reader(k.f, k.keyType)));
  const have = new Set();
  /* a database table read through the keys is sent the values of one key that is a column of it as it is stored */
  const dbKey = databaseOf(file.entry.dataset) ? keys.find((k) => k.plain && k.f.ci !== undefined) : null;
  const dbValues = dbKey ? new Set() : null;
  /* the range of a key that is a number column of the file as it is stored: what its row groups' statistics are tested against */
  const ranges = keys.map((k) => {
    const col = k.f.ci !== undefined ? file.table.cols[file.cis[k.f.ci]] : null;
    return col && col.partKey === undefined && col.spec && col.spec.kind === "number" && !col.spec.decimal ? { ci: file.cis[k.f.ci], fn: k.o.fn, lo: null, hi: null, ok: true } : null;
  });
  for (let r = 0; r < other.n; r++) {
    const text = otherKey(r);
    if (text === null) continue;
    have.add(text);
    if (dbValues) { const v = dbKey.o.fn(r); if (!isNull(v)) dbValues.add(v); }
    for (const g of ranges) {
      if (!g || !g.ok) continue;
      const v = g.fn(r);
      if (typeof v !== "number" && typeof v !== "bigint") { g.ok = false; continue; }
      if (g.lo === null || v < g.lo) g.lo = v;
      if (g.hi === null || v > g.hi) g.hi = v;
    }
    if ((r & 65535) === 65535) yield* rxTick(ctx, "join: gathering the keys of " + rxNum(other.n) + " rows", r / other.n);
  }
  if (!have.size) {
    /* no key at all on the other side: no row of the file can have a partner, and none is read */
    const none = rxRel(file.schema.cols.map((c) => ({ ...c, rows: [] })), 0);
    rxStep(ctx, "scan", none, performance.now(), { where: file.name + ", not read: the other side of the join has no key to match" });
    return pair(none);
  }
  const zone = ranges.filter((g) => g && g.ok && g.lo !== null).map((g) => ({ ci: g.ci, pred: "between", value: String(g.lo), valueTo: String(g.hi), linker: "AND" }));
  let dbKeys = null;
  if (dbKey) {
    const ci = file.cis[dbKey.f.ci], g = ranges[keys.indexOf(dbKey)];
    dbKeys = { column: file.table.cols[ci].name, values: [...dbValues], range: g && g.ok && g.lo !== null ? { lo: g.lo, hi: g.hi } : null };
  }
  const bloom = dbKeys ? null : rxKeyBloom(keys, file, other);
  return pair(yield* rxScan(file, fileFilter, ctx, { keep: { scope: scopeF, fn: (r) => { const text = fileKey(r); return text !== null && have.has(text); }, bloom }, zone, keys: dbKeys }));
}

/**
 * Predicate transfer into a join's file side (the key-first memo, phase K item 4): a Bloom filter of the other side's
 * keys, in the kernels, that a row group's key columns are tested against before the exact key set is asked, so most rows
 * with no partner go for a test a row in the kernels instead of a key's text made in JS. Only where every key is a column
 * of both sides the kernels key alike (as the join itself pairs them); null otherwise, and the exact test does it all.
 */
function rxKeyBloom(keys, file, other) {
  if (KERNELS.joinOff || !keys.every((k) => k.plain && k.f.ci !== undefined && k.o.ci !== undefined && other.cols[k.o.ci])) return null;
  const doms = keys.map((k) => joinDomOfType(k.keyType));
  if (doms.some((d) => !d)) return null;
  /* the file's own column read as stored when that is the key's domain already (its batches staged straight), else as values */
  const fileDoms = keys.map((k, i) => {
    const own = aggDomOfSpec(file.table.cols[file.cis[k.f.ci]].spec);
    return own && own.domain === doms[i].domain && (own.domain !== AGG_DOMAIN.dec || own.scale === doms[i].scale) && !own.transform ? own : doms[i];
  });
  const inst = AggInstance.open(Math.ceil((Math.max(1, other.n) * BLOOM_BITS_PER_KEY) / 8) + 8 * 1048576);
  if (!inst) return null;
  try {
    const filter = new KernelBloom(inst, doms.map((d) => ({ domain: d.domain, scale: d.scale || 0 })), other.n);
    filter.add(keys.map((k) => other.cols[k.o.ci].rows), other.n, null, doms);
    return { filter, cis: keys.map((k) => k.f.ci), doms: fileDoms, tested: 0, passed: 0 };
  } catch (e) {
    if (e instanceof AggDecline || e instanceof AggFull) return null;
    throw e;
  }
}

/**
 * Whether a from-node is a database table the join's equalities (ON, USING, the WHERE's for an inner join) match on its
 * primary key, a plain column of it, against the other side: each key of the other side then finds one row at most.
 */
function rxOnPrimaryKey(node, otherNode, onNode, using, extra, ctx, outerScope) {
  const ds = node.entry && node.entry.dataset;
  if (!databaseOf(ds) || !ds.relation.key || !node.schema) return false;
  const key = ds.relation.key.name;
  const at = node.cis.findIndex((ci) => node.table.cols[ci].name === key);
  if (at < 0) return false;
  const otherSchema = rxNodeSchema(otherNode);
  if (Array.isArray(using)) return using.some((u) => (typeof u === "string" ? u : u.name) === key) && !!otherSchema;
  if (!otherSchema) return false;
  const scopeN = newScope(node.schema, ctx.profile, { outer: outerScope }), scopeO = newScope(otherSchema, ctx.profile, { outer: outerScope });
  const env = { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: new Map() };
  const onKey = (a, b) => {
    if (!a || a.kind !== "column") return false;
    const bn = rxTryBind(a, scopeN, env), bo = bn ? rxTryBind(b, scopeO, env) : null;
    return !!bn && !!bo && !bo.isConst && bn.ci === at;
  };
  for (const c of rxConjuncts(onNode).concat(extra || [])) {
    if (c.kind === "binary" && c.op === "=" && (onKey(c.left, c.right) || onKey(c.right, c.left))) return true;
  }
  return false;
}

/**
 * The WHERE conjuncts that read only this from-node's columns (no subquery, not constant), bound over its schema as
 * a filter for rxMaterialise; they are marked used. Null when there are none or the node's columns are not known.
 */
function rxSideFilter(fn, extra, used, ctx, outerScope) {
  const schema = fn.kind === "scan" ? fn.schema : fn.kind === "rel" ? fn.rel : null;
  if (!schema) return null;
  const scope = newScope(schema, ctx.profile, { outer: outerScope });
  const env = { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: new Map(), seed: ctx.env.seed, timeZone: ctx.report.timeZone };
  const mine = [], fns = [];
  for (const c of extra) {
    if (used.has(c) || subqueriesOf(c).length) continue;
    const b = rxTryBind(c, scope, env);
    if (!b || b.isConst || b.type.t !== "boolean") continue;
    mine.push(c); fns.push(b.fn);
  }
  if (!mine.length) return null;
  for (const c of mine) used.add(c);
  const fnAll = fns.length === 1 ? fns[0] : (r) => { let out = true; for (const f of fns) { const v = f(r); if (v !== true) { if (v === false) return false; out = null; } } return out; };
  return { fn: fnAll, scope, whereNode: rxAndAll(mine), program: rxPredicate(mine, scope, env) };
}

/** A from-node as a relation: scans run here (with `filter` fused when given), joins run recursively. */
function* rxMaterialise(fn, ctx, filter, outerScope, extra, used) {
  if (fn.kind === "rel") {
    if (!filter || ctx.dry) return fn.rel;
    filter.scope.rel = fn.rel;
    if (filter.program) return rxGather(fn.rel, predicateIndex(filter.program, fn.rel.cols, fn.rel.n), ctx);
    const idx = [];
    for (let r = 0; r < fn.rel.n; r++) if (filter.fn(r) === true) idx.push(r);
    return rxGather(fn.rel, idx, ctx);
  }
  if (fn.kind === "scan") return yield* rxScan(fn, filter, ctx);
  if (fn.kind === "lateral") return yield* rxMaterialise(yield* rxLateralAlone(fn, ctx, outerScope), ctx, filter, outerScope);
  if (fn.kind === "join") {
    const j = fn.node;
    const leftNode = yield* rxLateralAlone(yield* rxFromNode(j.left, ctx, outerScope), ctx, outerScope);
    /* a parenthesized join that holds a LATERAL item may read the items before it: it is run as a lateral item itself */
    const rightNode = j.right.kind === "join" && rxHoldsLateral(j.right) ? { kind: "lateral", node: j.right, alias: null, schema: null } : yield* rxFromNode(j.right, ctx, outerScope);
    for (const x of [leftNode, rightNode]) if (x.kind === "scan") rxScanSchema(x, fn.need || new Set(["*"]));
    if (leftNode.kind === "join") leftNode.need = fn.need;
    if (rightNode.kind === "join") rightNode.need = fn.need;
    if (rightNode.kind === "lateral") {
      const left = yield* rxMaterialise(leftNode, ctx, null, outerScope);
      return yield* rxLateralJoin(j.joinType || "inner", left, rightNode, j.on, j.natural ? RX_NATURAL : j.using, extra, used || new Set(), ctx, outerScope);
    }
    return yield* rxJoin(j.joinType || "inner", leftNode, rightNode, j.on, j.natural ? RX_NATURAL : j.using, extra, used || new Set(), ctx, outerScope);
  }
  throw new SqlRefusal("table expression", null, "a " + fn.kind + " is not run");
}

/** True when a join holds a LATERAL item (a lateral subquery or a function in FROM) at any depth. */
function rxHoldsLateral(node) {
  if (node.kind === "join") return rxHoldsLateral(node.left) || rxHoldsLateral(node.right);
  return node.kind === "tableFunction" || (node.kind === "subquery" && !!node.lateral);
}

function* rxGroup(cur, scope, keyNodes, aggs, ctx, env, stream) {
  const t0 = performance.now();
  const profile = ctx.profile;
  const keys = keyNodes.map((k) => ({ ...k, bound: bindExpr(k.node, scope, env) }));
  const keyFns = keys.map((k) => k.bound.fn), keyTypes = keys.map((k) => keyTypeOf(k.bound.type, profile));
  const aggCols = aggs.map((a) => rxCol(exprName(a.node, profile, 0), a.type, { hidden: true }));
  const outCols = keys.map((k, i) => rxCol(k.name || exprName(k.node, profile, i + 1), k.bound.type, { qualifiers: k.qualifier ? [k.qualifier] : (k.node.kind === "column" && k.bound.ci !== undefined ? scope.entries[k.bound.ci].qualifiers : []) })).concat(aggCols);
  /* no more groups than rows, nor than the keys' values can make (rxValueSpan) */
  let span = keys.length ? 1 : 0;
  for (const k of keys) {
    const c = k.node.kind === "column" && k.bound.ci !== undefined ? scope.rel.cols[k.bound.ci] : null;
    span = c && c.span !== undefined && c.name.toLowerCase() === String(k.node.name).toLowerCase() ? span * c.span : Infinity;
  }
  const out = rxRel(outCols, 0, keys.length ? Math.min(cur.est, span) : 1);
  if (ctx.dry) {
    if (stream) yield* rxScan(stream.fn, stream.filter, ctx, { each: () => {} });
    /* rows folded as they are read: how many groups they make is not known before they are (as many as the rows at
       most, which is no estimate), nor is anything made from them. The dry run stops estimating there, unless the
       statistics bound the groups; the run measures every relation it makes, and refuses on what it has */
    if (stream && span === Infinity) ctx.report.unknownGroups = true;
    rxCharge(out, "GROUP BY", ctx, "groups");
    rxStep(ctx, "aggregate", out, t0);
    return out;
  }
  /* the aggregation kernels take the shapes they fold exactly as below; anything else, or a value they decline,
     is folded here (reading the source again if the kernels had started on it) */
  const kplan = rxAggKernelPlan(keys, aggs, scope, profile, stream);
  if (kplan) {
    const done = yield* rxGroupKernel(cur, scope, aggs, ctx, stream, kplan, outCols, out, t0);
    if (done) { KERNELS.counts.aggKernel++; return done; }
    KERNELS.counts.aggDecline++;
    for (const c of outCols) c.rows = [];
  } else KERNELS.counts.aggJs++;
  const groups = new Map();
  const list = [];
  const argFns = aggs.map((a) => a.args.map((b) => b.fn));
  const argTypes = aggs.map((a) => a.args.map((b) => b.type));
  const argKeyTypes = argTypes.map((ts) => ts.map((t) => keyTypeOf(t, profile)));
  const single = keys.length === 0;
  /* FILTER (WHERE c) feeds an aggregate only the rows where c is true; an aggregate's own ORDER BY holds its rows (with
     their sort keys) until the group is complete, then feeds them in that order */
  const filters = aggs.map((a) => (a.filter ? a.filter.fn : null));
  const orders = aggs.map((a) => (a.order && a.order.length ? a.order : null));
  const newGroup = (r) => {
    const g = { keys: keyFns.map((f) => f(r)), accs: aggs.map((a, i) => a.agg.init(profile, argTypes[i])), seen: aggs.map((a) => (a.distinct ? new Set() : null)), held: orders.map((o) => (o ? [] : null)) };
    list.push(g);
    return g;
  };
  if (single) newGroup(0);
  const fold = (r) => {
    let g;
    if (single) g = list[0];
    else {
      const key = rxRowKey(keyFns, keyTypes, r);
      g = groups.get(key);
      if (!g) { g = newGroup(r); groups.set(key, g); }
    }
    for (let i = 0; i < aggs.length; i++) {
      if (filters[i] && filters[i](r) !== true) continue;
      const fns = argFns[i];
      const vals = new Array(fns.length);
      for (let j = 0; j < fns.length; j++) vals[j] = fns[j](r);
      if (orders[i]) { g.held[i].push({ vals, keys: orders[i].map((o) => o.fn(r)) }); continue; }
      if (g.seen[i]) { if (fns.length && isNull(vals[0]) && aggs[i].agg.strict !== false) continue; const k = vals.map((v, j) => valueKey(v, argKeyTypes[i][j])).join("\u0001"); if (g.seen[i].has(k)) continue; g.seen[i].add(k); }
      aggs[i].agg.step(g.accs[i], vals);
    }
  };
  /* the held rows of an ordered aggregate, sorted (stably) by its ORDER BY and fed to it */
  const feedHeld = (g, i) => {
    const keyCmp = rxComparator(orders[i].map((o, k) => ({ fn: (x) => x.keys[k], type: o.type, desc: o.direction === "desc", nullsFirst: rxNullsFirst(o, profile) })));
    const held = g.held[i].map((x, at) => ({ x, at })).sort((p, q) => keyCmp(p.x, q.x) || p.at - q.at);
    for (const { x } of held) {
      if (g.seen[i]) { if (x.vals.length && isNull(x.vals[0]) && aggs[i].agg.strict !== false) continue; const k = x.vals.map((v, j) => valueKey(v, argKeyTypes[i][j])).join("\u0001"); if (g.seen[i].has(k)) continue; g.seen[i].add(k); }
      aggs[i].agg.step(g.accs[i], x.vals);
    }
  };
  if (stream) {
    /* a file not read yet: its rows are folded into their groups as each row group is read, and none is held */
    let folded = 0;
    yield* rxScan(stream.fn, stream.filter, ctx, { scope, each: (r) => { fold(r); if ((++folded & 32767) === 0) rxCharge(rxRel(outCols, list.length), "GROUP BY", ctx, "groups"); } });
  } else for (let r = 0; r < cur.n; r++) {
    fold(r);
    if ((r & 32767) === 32767) { yield* rxTick(ctx, "grouping: " + rxNum(r) + " of " + rxNum(cur.n) + " rows, " + rxNum(list.length) + " groups", r / cur.n); rxCharge(rxRel(outCols, list.length), "GROUP BY", ctx, "groups"); }
  }
  for (const g of list) {
    for (let i = 0; i < aggs.length; i++) if (orders[i]) feedHeld(g, i);
    for (let i = 0; i < keys.length; i++) outCols[i].rows.push(g.keys[i] === undefined ? null : g.keys[i]);
    for (let i = 0; i < aggs.length; i++) { const v = aggs[i].agg.result(g.accs[i]); outCols[keys.length + i].rows.push(v === undefined ? null : v); }
  }
  out.n = list.length; out.est = out.n;
  rxCharge(out, "GROUP BY", ctx, "groups");
  rxStep(ctx, "aggregate", out, t0, { where: rxNum(list.length) + " groups" });
  return out;
}

/* what the kernels may fold a column as: from the file's own type where it reads as one (its storage is then read as
   it is stored), else from its SQL type, whose values are then read as the JS values the rows give (`values`) */
function rxAggDom(col, type) {
  const own = col && col.spec ? aggDomOfSpec(col.spec) : null;
  if (own) return own;
  switch (type && type.t) {
    case "smallint": case "int": case "bigint": return { domain: AGG_DOMAIN.int, values: true };
    case "float": case "double": case "date": case "timestamp": case "time": return { domain: AGG_DOMAIN.float, values: true };
    case "decimal": return type.s === null || type.s === undefined ? null : { domain: AGG_DOMAIN.dec, scale: type.s, precision: type.p || 38, values: true };
    case "string": return type.fixed || type.padded ? null : { domain: AGG_DOMAIN.text, values: true };
    case "boolean": return { domain: AGG_DOMAIN.bool, values: true };
    default: return null;
  }
}
const RX_KERNEL_STATS = new Set(["STDDEV", "STDDEV_SAMP", "STDDEV_POP", "VARIANCE", "VAR_SAMP", "VAR_POP"]);

/**
 * How rxGroup folds in the kernels, or null where it folds in JS: every key a column of the relation, and every
 * aggregate one of COUNT, SUM, AVG, MIN, MAX, the standard deviations and variances, COUNT(DISTINCT) and MODE() WITHIN
 * GROUP (ascending), over one column, with no FILTER and no ORDER BY of its own, of a type the kernels read. A database
 * source's rows stay with the per-row fold (they arrive as fetches, not row groups).
 */
function rxAggKernelPlan(keys, aggs, scope, profile, stream) {
  if (KERNELS.aggOff || keys.length > 15 || aggs.length > 64) return null;
  if (stream && databaseOf(stream.fn.entry.dataset)) return null;
  const colOf = (b, node) => (b && b.ci !== undefined && node && node.kind === "column" && scope.rel.cols[b.ci] ? b.ci : -1);
  const keyCis = [], keyDoms = [];
  for (const k of keys) {
    const ci = colOf(k.bound, k.node);
    if (ci < 0) return null;
    const ty = keyTypeOf(k.bound.type, profile);
    if (ty.padded) return null;
    const d = rxAggDom(scope.rel.cols[ci], ty);
    if (!d) return null;
    keyCis.push(ci);
    keyDoms.push(d);
  }
  const folds = [], uses = [];
  for (const a of aggs) {
    if (a.filter || a.order) return null;
    const types = a.args.map((b) => b.type);
    if (a.star) { if (a.name !== "COUNT") return null; uses.push({ kind: "rows" }); continue; }
    if (a.args.length !== 1) return null;
    const ci = colOf(a.args[0], a.node.withinGroup ? a.node.withinGroup[0].expr : a.node.args[0]);
    if (ci < 0) return null;
    const dom = rxAggDom(scope.rel.cols[ci], types[0]);
    if (!dom) return null;
    const add = (op, flags) => { folds.push({ op, dom, flags: flags || 0, ci }); return folds.length - 1; };
    if (a.distinct) {
      if (a.name !== "COUNT") return null;
      uses.push({ kind: "count", f: add(AGG_OP.distinct) });
      continue;
    }
    const name = a.name, acc0 = name === "COUNT" ? null : a.agg.init(profile, types);
    if (name === "COUNT") uses.push({ kind: "count", f: add(AGG_OP.nonNull) });
    else if (name === "SUM" || name === "AVG") {
      if (acc0.kind === "exact") { if (dom.domain !== AGG_DOMAIN.int && dom.domain !== AGG_DOMAIN.dec) return null; uses.push({ kind: "sum", exact: true, f: add(AGG_OP.sumExact) }); }
      else if (acc0.kind === "float") { if (dom.domain === AGG_DOMAIN.text || (dom.domain === AGG_DOMAIN.dec && dom.precision > 15)) return null; uses.push({ kind: "sum", f: add(AGG_OP.sumOrdered, acc0.single ? AGG_FOLD_SINGLE : 0) }); }
      else return null;
    } else if (RX_KERNEL_STATS.has(name)) {
      if (acc0.exact) { if (dom.domain !== AGG_DOMAIN.int && dom.domain !== AGG_DOMAIN.dec) return null; uses.push({ kind: "stat", exact: true, f: add(AGG_OP.sumSqExact) }); }
      else { if (dom.domain === AGG_DOMAIN.text || (dom.domain === AGG_DOMAIN.dec && dom.precision > 15)) return null; uses.push({ kind: "stat", f: add(AGG_OP.youngs) }); }
    } else if (name === "MIN" || name === "MAX") {
      if (dom.domain === AGG_DOMAIN.bool) return null;
      uses.push({ kind: "best", f: add(name === "MIN" ? AGG_OP.min : AGG_OP.max, AGG_FOLD_TOTAL) });
    } else if (name === "MODE" && !acc0.desc && a.node.name === "MODE") {
      if (dom.domain === AGG_DOMAIN.bool) return null;
      uses.push({ kind: "mode", f: add(AGG_OP.mode, AGG_FOLD_TOTAL) });
    } else return null;
  }
  return { keyCis, keyDoms, folds, uses };
}

/**
 * rxGroup's fold in the kernels: the source's row groups (or the relation's rows) folded a batch at a time into an
 * arena of their own, then read back as column batches (rxKernelRows), so the answer holds no JS value per group. Null
 * when the kernels decline (a value they cannot take as JS reads it, an exact sum past 128 bits, a float sum that
 * overflowed, an arena that filled): rxGroup folds in JS.
 */
function* rxGroupKernel(cur, scope, aggs, ctx, stream, plan, outCols, out, t0) {
  const inst = AggInstance.open(Math.min(1020 * 1048576, Math.floor(ctx.budget * 0.6)));
  if (!inst) return null;
  const profile = ctx.profile;
  let agg;
  try {
    agg = new KernelAgg(inst, { keys: plan.keyDoms, folds: plan.folds.map((f) => ({ op: f.op, dom: f.dom, flags: f.flags })) });
    const feed = (rel, n, idx) => agg.feed(plan.keyCis.map((ci) => rel.cols[ci].rows), plan.folds.map((f) => rel.cols[f.ci].rows), n, idx);
    if (stream) {
      yield* rxScan(stream.fn, stream.filter, ctx, { scope, folded: "folded in the kernels", batch: (rel, n, idx) => { feed(rel, n, idx); rxCharge(rxRel(outCols, agg.groups()), "GROUP BY", ctx, "groups"); } });
    } else if (cur.n) feed(cur, cur.n, null);
  } catch (e) {
    if (e instanceof AggDecline || e instanceof AggFull) return null;
    throw e;
  }
  const G = agg.groups();
  try {
    for (let k = 0; k < plan.keyCis.length; k++) outCols[k].rows = rxAsRows(batchRows(agg.keyBatch(k), null, { identity: true, text: true }));
    const rows = agg.rowCounts(), nk = plan.keyCis.length;
    for (let i = 0; i < aggs.length; i++) outCols[nk + i].rows = rxAsRows(rxKernelRows(aggs[i], plan.uses[i], plan, agg, rows, G, profile));
  } catch (e) {
    if (e instanceof AggDecline) return null;
    throw e;
  }
  out.n = G;
  out.est = G;
  rxCharge(out, "GROUP BY", ctx, "groups");
  rxStep(ctx, "aggregate", out, t0, { where: rxNum(G) + " groups" });
  return out;
}

/** Counts as rows: the 32 bits read as int32 when every count fits, else as doubles. */
function rxCountRows(c) {
  for (let g = 0; g < c.length; g++) if (c[g] > 0x7fffffff) return Float64Array.from(c);
  return new Int32Array(c.buffer, c.byteOffset, c.length);
}
const rxI128 = (w, g) => (w[2 * g + 1] << 64n) + BigInt.asUintN(64, w[2 * g]);

/**
 * One aggregate of a kernel fold as rows, each group's value the one the aggregate's own `result`
 * (application/engine/expressions/funcs.js) gives its state, so the per-row fold and the kernels answer alike.
 * Where that value is the state itself (a count, a double, an exact sum, a minimum or mode), the rows are the state's
 * typed arrays read as a column batch; where it is worked out in BigInt (an exact average or deviation), it is worked
 * out from them when its row is first read, and kept: a sort reads a row many times.
 */
function rxKernelRows(a, u, plan, agg, counts, G, profile) {
  const types = a.args.map((b) => b.type), f = u.f === undefined ? null : plan.folds[u.f], at = f ? agg.foldAt[u.f] : 0;
  const scale = f && f.dom.domain === AGG_DOMAIN.dec ? f.dom.scale || 0 : 0;
  const worked = (fill) => {
    let kept = null;
    return computedRows(G, (g) => {
      if (!kept) kept = new Array(G);
      if (kept[g] !== undefined) return kept[g];
      const acc = a.agg.init(profile, types);
      fill(acc, g);
      const v = a.agg.result(acc);
      kept[g] = v === undefined ? null : v;
      return kept[g];
    });
  };
  /* the groups with no value (no row summed, too few for a sample) as a validity bitmap, null when every group has one */
  const presentWhere = (absent) => {
    let bits = null;
    for (let g = 0; g < G; g++) {
      if (!absent(g)) continue;
      if (!bits) { bits = new Uint8Array((G + 7) >> 3); bits.fill(255); }
      bits[g >> 3] &= ~(1 << (g & 7));
    }
    return bits;
  };
  const doubles = (values, validity) => batchRows(new ColumnBatch({ kind: "f64", length: G, values, validity }), null, { identity: true });
  switch (u.kind) {
    case "rows": return rxCountRows(counts);
    case "count": return rxCountRows(agg.u32At(at));
    case "best": case "mode": return batchRows(agg.valueBatch(at, f.dom), null, { identity: true, text: true });
    default: break;
  }
  const n = agg.u32At(at), flags = agg.u32At(at + 4);
  for (let g = 0; g < G; g++) if (flags[g] & AGG_STATE_OVERFLOW) throw new AggDecline("an exact sum past 128 bits, or a float sum that overflowed");
  const acc0 = a.agg.init(profile, types);
  if (u.kind === "stat") {
    if (u.exact) {
      const sx = agg.i128At(at + 16), sx2 = agg.i128At(at + 32);
      return worked((acc, g) => { acc.n = n[g]; acc.sx = rxI128(sx, g); acc.sx2 = rxI128(sx2, g); acc.scale = scale; });
    }
    /* statResult over doubles: the squared deviations over n (or n - 1 for a sample), and the root of that */
    const fxx = agg.f64At(at + 16), out = new Float64Array(G);
    for (let g = 0; g < G; g++) if (n[g] && !(acc0.sample && n[g] <= 1)) { const v = fxx[g] / (acc0.sample ? n[g] - 1 : n[g]); out[g] = acc0.root ? Math.sqrt(v) : v; }
    return doubles(out, presentWhere((g) => !n[g] || (acc0.sample && n[g] <= 1)));
  }
  const validity = presentWhere((g) => !n[g]);
  if (!u.exact) {
    /* sumResult and avgResult over doubles: the sum, or the sum over the count */
    const sum = agg.f64At(at + 8);
    if (a.name === "AVG") for (let g = 0; g < G; g++) sum[g] = n[g] ? sum[g] / n[g] : 0;
    return doubles(sum, validity);
  }
  const w = agg.i128At(at + 16);
  if (a.name === "AVG") return worked((acc, g) => { if (n[g]) { acc.n = n[g]; acc.big = rxI128(w, g); acc.scale = scale; } });
  if (acc0.out.t !== "bigint") return batchRows(new ColumnBatch({ kind: "i128", length: G, values: w, validity, scale }), null);
  /* a bigint total: its low 64 bits, where the high word is the low word's sign; where it is not, the aggregate's own
     result raises PostgreSQL's error */
  const w32 = new Int32Array(w.buffer, w.byteOffset, 4 * G), lo = new BigInt64Array(G), lo32 = new Int32Array(lo.buffer);
  for (let g = 0; g < G; g++) {
    const sign = w32[4 * g + 1] >> 31;
    if (n[g] && (w32[4 * g + 2] !== sign || w32[4 * g + 3] !== sign)) { const acc = a.agg.init(profile, types); acc.n = n[g]; acc.big = rxI128(w, g); a.agg.result(acc); }
    lo32[2 * g] = w32[4 * g];
    lo32[2 * g + 1] = w32[4 * g + 1];
  }
  return batchRows(new ColumnBatch({ kind: "i64", length: G, values: lo, validity }), null);
}

/**
 * A GROUP BY list as grouping sets: `a, ROLLUP(b, c)` is the sets (a, b, c), (a, b), (a); CUBE is every subset;
 * GROUPING SETS lists them; a parenthesised row counts as one element. Several of these combine as their cartesian
 * product, as in PostgreSQL. Returns the distinct key expressions in first-seen order, and `sets` as lists of
 * their indexes (null when the list has no ROLLUP, CUBE or GROUPING SETS: a plain GROUP BY). Repeated sets are kept:
 * each one groups, as both engines do.
 */
function rxGroupingSets(groupBy, ordinal) {
  if (!groupBy.some((g) => g.kind === "rollup" || g.kind === "cube" || g.kind === "groupingSets")) return { exprs: groupBy, sets: null };
  const exprs = [], sigs = new Map();
  const idx = (e0) => { const e = ordinal ? ordinal(e0) : e0; const k = nodeSig(e); if (!sigs.has(k)) { sigs.set(k, exprs.length); exprs.push(e); } return sigs.get(k); };
  const flat = (x) => (x && x.kind === "row" ? x.items : [x]);
  let sets = [[]];
  for (const g of groupBy) {
    let options;
    if (g.kind === "rollup") { const parts = g.items.map(flat); options = []; for (let k = parts.length; k >= 0; k--) options.push(parts.slice(0, k).flat()); }
    else if (g.kind === "cube") { const parts = g.items.map(flat); options = []; for (let m = (1 << parts.length) - 1; m >= 0; m--) options.push(parts.filter((_p, i) => m & (1 << (parts.length - 1 - i))).flat()); }
    else if (g.kind === "groupingSets") options = g.sets.map((set) => set.flatMap(flat));
    else options = [[g]];
    for (const o of options) for (const e of o) if (e.kind === "rollup" || e.kind === "cube" || e.kind === "groupingSets") throw new SqlRefusal("grouping-sets", e.range || g.range, "a ROLLUP, CUBE or GROUPING SETS inside another is not run yet");
    const next = [];
    for (const s of sets) for (const o of options) next.push(s.concat(o));
    sets = next;
  }
  return { exprs, sets: sets.map((s) => [...new Set(s.map(idx))]) };
}

/**
 * GROUP BY over grouping sets: one grouping per set, the keys a set leaves out NULL in its rows, all rows together,
 * and a hidden last column with the set's bitmask (bit i set when key i is left out) for GROUPING and GROUPING_ID.
 */
function* rxGroupSets(cur, scope, keyNodes, sets, aggs, ctx, env) {
  const t0 = performance.now();
  const K = keyNodes.length;
  const parts = [];
  /* over no rows, a set with keys makes no groups; the empty set still makes its grand total (`groupingSetsOnEmpty`) */
  const noGrandTotal = !ctx.dry && cur.n === 0 && ctx.profile.groupingSetsOnEmpty === "none" && sets.some((s) => s.length > 0);
  for (const set of sets) {
    if (noGrandTotal && !set.length) continue;
    parts.push({ set, rel: yield* rxGroup(cur, scope, set.map((i) => keyNodes[i]), aggs, ctx, env) });
  }
  /* each key's column as the first set that has it types it; a key no set groups by still has a type */
  const keyCols = keyNodes.map((k, i) => {
    const hit = parts.find((p) => p.set.includes(i));
    if (hit) { const c = hit.rel.cols[hit.set.indexOf(i)]; return { ...c, rows: [], nullable: true }; }
    const b = bindExpr(k.node, scope, env);
    return rxCol(k.name || exprName(k.node, ctx.profile, i + 1), b.type, {});
  });
  const aggCols = aggs.map((_a, j) => ({ ...parts[0].rel.cols[parts[0].set.length + j], rows: [] }));
  const gid = rxCol("__grouping", T_BIGINT, { hidden: true });
  const cols = [...keyCols, ...aggCols, gid];
  const out = rxRel(cols, 0, parts.reduce((n, p) => n + p.rel.est, 0));
  if (ctx.dry) { rxCharge(out, "GROUP BY", ctx, "groups"); rxStep(ctx, "aggregate", out, t0); return out; }
  for (const { set, rel } of parts) {
    let mask = 0;
    for (let i = 0; i < K; i++) if (!set.includes(i)) mask += 2 ** i;
    const read = rel.cols.map((c) => rowsReader(c.rows));
    for (let r = 0; r < rel.n; r++) {
      for (let i = 0; i < K; i++) { const at = set.indexOf(i); keyCols[i].rows.push(at < 0 ? null : read[at](r) ?? null); }
      for (let j = 0; j < aggs.length; j++) aggCols[j].rows.push(read[set.length + j](r) ?? null);
      gid.rows.push(mask);
    }
  }
  out.n = gid.rows.length; out.est = out.n;
  rxCharge(out, "GROUP BY", ctx, "groups");
  rxStep(ctx, "aggregate", out, t0, { where: rxNum(sets.length) + " grouping sets, " + rxNum(out.n) + " groups" });
  return out;
}

function* rxWindows(cur, _scope, entries, ctx) {
  const t0 = performance.now();
  const profile = ctx.profile;
  const newCols = entries.map((w) => rxCol(exprName(w.node, profile, 0), w.type, { hidden: true }));
  const out = rxRel(cur.cols.concat(newCols), cur.n, cur.est);
  if (ctx.dry) { rxCharge(out, "window functions", ctx, "all"); rxStep(ctx, "window", out, t0); return out; }
  for (let wi = 0; wi < entries.length; wi++) {
    const w = entries[wi];
    const rows = new Array(cur.n).fill(null);
    const pFns = w.partitionBy.map((b) => b.fn), pTypes = w.partitionBy.map((b) => keyTypeOf(b.type, profile));
    const parts = new Map();
    for (let r = 0; r < cur.n; r++) {
      const key = pFns.length ? rxRowKey(pFns, pTypes, r) : "";
      const p = parts.get(key);
      if (p) p.push(r); else parts.set(key, [r]);
    }
    const cmp = rxComparator(w.orderBy.map((o) => ({ fn: o.fn, type: o.type, desc: o.direction === "desc", nullsFirst: rxNullsFirst(o, profile) })));
    const peers = w.orderBy.length ? (a, b) => rxOrderEqual(w.orderBy, a, b) : () => true;
    const frame = w.frame;
    const name = w.name;
    let done = 0;
    for (const idx of parts.values()) {
      if (w.orderBy.length) idx.sort(cmp);
      const n = idx.length;
      const kind = w.win.aggregate ? "agg" : w.win.kind;
      if (kind === "rank") rxRankWindow(name, w, idx, peers, rows);
      else if (kind === "offset") {
        /* the offset and the default are read at each row; a NULL offset gives NULL */
        const offFn = w.args[1] ? w.args[1].fn : () => 1, f = w.args[0].fn, sign = name === "LAG" ? -1 : 1;
        const def = w.args[2] ? (w.args[2].type.t === w.type.t ? w.args[2].fn : (r) => { const v = w.args[2].fn(r); return isNull(v) ? null : castFn(w.args[2].type, w.type, profile, w.node.range)(v); }) : () => null;
        for (let i = 0; i < n; i++) { const o = offFn(idx[i]); if (isNull(o)) { rows[idx[i]] = null; continue; } const j = i + sign * Number(o); rows[idx[i]] = j >= 0 && j < n ? f(idx[j]) : def(idx[i]); }
      } else {
        /* aggregates and NTH_VALUE over a frame */
        if (frame.invalid) throw new SqlError(frame.invalid, "window-frame", w.node.range);
        const positions = rxFramePositions(frame, idx, w, peers);
        if (kind === "value") {
          const f = w.args[0].fn, k = Number(w.args[1].fn(idx[0]));
          if (!(k > 0)) throw new SqlError("argument of nth_value must be greater than zero", "window", w.node.range);
          for (let i = 0; i < n; i++) {
            let seen = 0, at = -1;
            positions(i, (p) => { if (++seen === k) { at = p; return true; } return false; });
            rows[idx[i]] = at >= 0 ? f(idx[at]) : null;
          }
        }
        else {
          const agg = w.win.aggregate, argFns = w.args.map((b) => b.fn), argTypes = w.args.map((b) => b.type);
          /* a frame from the partition's start to the current row (or its last peer), nothing excluded: one running fold */
          const running = frame.start.kind === "unbounded" && (frame.end.kind === "current") && !w.distinct && !frame.exclude;
          if (running) {
            const acc = agg.init(profile, argTypes);
            let i = 0;
            while (i < n) {
              let j = i;
              while (j + 1 < n && frame.unit !== "rows" && peers(idx[j], idx[j + 1])) j++;
              for (let k = i; k <= j; k++) agg.step(acc, argFns.map((f) => f(idx[k])));
              const v = agg.result(acc);
              for (let k = i; k <= j; k++) rows[idx[k]] = v === undefined ? null : v;
              i = j + 1;
            }
          } else {
            for (let i = 0; i < n; i++) {
              const acc = agg.init(profile, argTypes), seen = w.distinct ? new Set() : null;
              positions(i, (k) => {
                const vals = argFns.map((f) => f(idx[k]));
                if (seen) { const key = vals.map((v, j) => valueKey(v, keyTypeOf(argTypes[j], profile))).join("\u0001"); if (seen.has(key)) return false; seen.add(key); }
                agg.step(acc, vals);
                return false;
              });
              const v = agg.result(acc);
              rows[idx[i]] = v === undefined ? null : v;
            }
          }
        }
      }
      done += n;
      if ((done & 32767) < n) yield* rxTick(ctx, "window " + name + ": " + rxNum(done) + " of " + rxNum(cur.n) + " rows", done / cur.n);
    }
    newCols[wi].rows = rows;
  }
  rxCharge(out, "window functions", ctx, "all");
  rxStep(ctx, "window", out, t0, { where: entries.map((w) => w.name).join(", ") });
  return out;
}
function rxRankWindow(name, w, idx, peers, rows) {
  const n = idx.length;
  const cast = (v) => v;
  if (name === "ROW_NUMBER") { for (let i = 0; i < n; i++) rows[idx[i]] = cast(i + 1); return; }
  if (name === "NTILE") {
    const k0 = w.args[0].fn(idx[0]);
    if (isNull(k0)) { for (let i = 0; i < n; i++) rows[idx[i]] = null; return; }
    const k = Number(k0);
    if (!(k > 0)) throw new SqlError("argument of ntile must be greater than zero", "window", w.node.range);
    const base = Math.floor(n / k), extra = n % k;
    let i = 0;
    for (let b = 1; b <= k && i < n; b++) { const size = base + (b <= extra ? 1 : 0); for (let j = 0; j < size && i < n; j++, i++) rows[idx[i]] = cast(b); }
    return;
  }
  let rank = 1, dense = 0;
  for (let i = 0; i < n; i++) {
    if (i === 0 || !peers(idx[i - 1], idx[i])) { rank = i + 1; dense++; }
    if (name === "RANK") rows[idx[i]] = cast(rank);
    else if (name === "DENSE_RANK") rows[idx[i]] = cast(dense);
    else if (name === "PERCENT_RANK") rows[idx[i]] = n > 1 ? (rank - 1) / (n - 1) : 0;
    else if (name === "CUME_DIST") { let j = i; while (j + 1 < n && peers(idx[j], idx[j + 1])) j++; rows[idx[i]] = (j + 1) / n; }
  }
}
/**
 * For a sorted partition, the frame of the row at position i, visited in order: `positions(i, visit)` calls visit(p)
 * for each position p of the frame until visit returns true. The frame is a run [start, end] of positions (start > end:
 * empty) less what EXCLUDE takes out of it: the current row, its peer group, or its peer group but itself. A ROWS
 * offset counts rows, a GROUPS offset peer groups; a RANGE offset reaches the rows whose key is within it of the
 * current row's, a row with a NULL key has its NULL peers for a frame, and a row with a key never reaches the NULL ones.
 */
function rxFramePositions(frame, idx, w, peers) {
  const n = idx.length;
  const key = frame.unit === "range" && frame.keyKind ? w.orderBy[0] : null;
  const keyAt = key ? (i) => { const v = key.fn(idx[i]); return isNull(v) ? null : Number(v); } : null;
  const desc = !!key && key.direction === "desc";
  /* the peer groups, numbered in order: group[i] is position i's, first[g] and last[g] a group's ends */
  const group = new Int32Array(n), first = [], last = [];
  for (let i = 0; i < n; i++) {
    if (i === 0 || (frame.unit === "rows" && !frame.exclude) || !peers(idx[i - 1], idx[i])) { first.push(i); last.push(i); }
    group[i] = first.length - 1;
    last[last.length - 1] = i;
  }
  const G = first.length;
  /* the rows with a key, a run between the NULL ones (all at one end, as sorted) */
  let lo = 0, hi = n - 1;
  if (keyAt) { while (lo < n && keyAt(lo) === null) lo++; while (hi >= 0 && keyAt(hi) === null) hi--; }
  /* the first (isStart) or last position in [lo, hi] that is inside the frame */
  const edge = (inside, isStart) => {
    let a = lo, b = hi;
    if (isStart) { let r = hi + 1; while (a <= b) { const m = (a + b) >> 1; if (inside(m)) { r = m; b = m - 1; } else a = m + 1; } return r; }
    let r = lo - 1;
    while (a <= b) { const m = (a + b) >> 1; if (inside(m)) { r = m; a = m + 1; } else b = m - 1; }
    return r;
  };
  const side = (b, i, isStart) => {
    switch (b.kind) {
      case "unbounded": return 0;
      case "unboundedF": return n - 1;
      case "current":
        if (frame.unit === "rows") return i;
        return isStart ? first[group[i]] : last[group[i]];
      case "preceding": case "following": {
        const off = b.kind === "preceding" ? -b.n : b.n;
        if (frame.unit === "rows") return isStart ? Math.max(0, i + off) : Math.min(n - 1, i + off);
        if (frame.unit === "groups") {
          const g = group[i] + off;
          if (isStart) return g < 0 ? 0 : g >= G ? n : first[g];
          return g >= G ? n - 1 : g < 0 ? -1 : last[g];
        }
        if (!keyAt) throw new SqlRefusal("window frame", null, "a RANGE frame with an offset needs one numeric or date ORDER BY key");
        const k = keyAt(i);
        if (k === null) return isStart ? first[group[i]] : last[group[i]];
        /* in_range: the key against the current one moved by the offset (subtracted for PRECEDING, added under DESC);
           the start bound keeps keys at or past it, the end bound keys at or before it */
        const sub = (b.kind === "preceding") !== desc, less = isStart === desc;
        return edge((p) => rxInRange(keyAt(p), k, b.n, sub, less), isStart);
      }
      default: return i;
    }
  };
  const ex = frame.exclude;
  return (i, visit) => {
    const s = side(frame.start, i, true), e = side(frame.end, i, false);
    /* the excluded run [xs, xe], and whether the current row stays in it (EXCLUDE TIES) */
    const xs = ex === "current" ? i : ex ? first[group[i]] : 1, xe = ex === "current" ? i : ex ? last[group[i]] : 0, keep = ex === "ties";
    for (let p = s; p <= e; p++) {
      if (p >= xs && p <= xe && !(keep && p === i)) continue;
      if (visit(p)) return;
    }
  };
}

/**
 * PostgreSQL's in_range for a number key (in_range_float8_float8, in_range_numeric_numeric): whether `val` is at or past
 * (`less`: at or before) `base` minus (`sub`) or plus `offset`. NaN sorts after every number and equals itself, so the
 * offset never moves past it; an infinite base moved by an infinite offset toward the other side reaches every key.
 */
function rxInRange(val, base, offset, sub, less) {
  if (Number.isNaN(val)) return Number.isNaN(base) || !less;
  if (Number.isNaN(base)) return less;
  if (offset === Infinity && !Number.isFinite(base) && (sub ? base > 0 : base < 0)) return true;
  const sum = sub ? base - offset : base + offset;
  return less ? val <= sum : val >= sum;
}

function rxNullsFirst(o, profile) {
  if (o.nulls) return o.nulls === "first";
  return (o.direction === "desc" ? profile.nullsDesc : profile.nullsAsc) === "first";
}
/** A comparator over row indexes for keys [{ fn, type, desc, nullsFirst }], stable by index. */
function rxComparator(keys) {
  return (a, b) => {
    for (const k of keys) {
      const x = k.fn(a), y = k.fn(b);
      const xn = isNull(x), yn = isNull(y);
      if (xn || yn) { if (xn && yn) continue; return (xn ? -1 : 1) * (k.nullsFirst ? 1 : -1); }
      const c = compareValues(x, y, k.type);
      if (c) return k.desc ? -c : c;
    }
    return a - b;
  };
}
function rxOrderEqual(orderBy, a, b) {
  for (const o of orderBy) {
    const x = o.fn(a), y = o.fn(b);
    if (isNull(x) || isNull(y)) { if (isNull(x) && isNull(y)) continue; return false; }
    if (compareValues(x, y, o.type) !== 0) return false;
  }
  return true;
}
/** The first `k` row indexes under `cmp`, with a bounded heap when that is much less than n. */
function rxTopK(n, cmp, k) {
  if (k >= n / 4) { const idx = new Array(n); for (let i = 0; i < n; i++) idx[i] = i; idx.sort(cmp); return idx.slice(0, k); }
  const heap = [];                        /* max-heap on cmp: the root is the worst of the kept */
  const up = (i) => { while (i > 0) { const p = (i - 1) >> 1; if (cmp(heap[i], heap[p]) > 0) { [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; } else break; } };
  const down = (i) => { for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && cmp(heap[l], heap[m]) > 0) m = l; if (r < heap.length && cmp(heap[r], heap[m]) > 0) m = r; if (m === i) break; [heap[i], heap[m]] = [heap[m], heap[i]]; i = m; } };
  for (let i = 0; i < n; i++) {
    if (heap.length < k) { heap.push(i); up(heap.length - 1); }
    else if (cmp(i, heap[0]) < 0) { heap[0] = i; down(0); }
  }
  return heap.sort(cmp);
}

/**
 * WINDOW w AS (...) and OVER w / OVER (w ORDER BY ...): each named window is written into the calls that use it, as
 * PostgreSQL copies it: the base gives its PARTITION BY and ORDER BY; a call that names a base may add an ORDER BY only
 * where the base has none, and a frame only where the base has none.
 */
/**
 * Set-returning functions in the select list (SELECT a, generate_series(1, a) FROM t): each row makes a row per value
 * they return. One call in a select that neither groups nor has window functions is the same select over its FROM with
 * the call as a function item after it, which reads the items before it (LATERAL), the call read as that item's one
 * hidden column; so is one a GROUP BY names (GROUP BY 1 over it), which PostgreSQL computes before grouping. Otherwise
 * PostgreSQL runs them after grouping, aggregates and window functions, side by side (ProjectSet): each call becomes a
 * `setRef` the select computes in its step 7b (rxProjectSet), and the row is repeated as many times as the call with
 * the most values gives, the shorter ones NULL. A call under CASE or COALESCE, or in an aggregate's or a window
 * function's arguments, is PostgreSQL's error; one inside another's arguments is left for the binder to refuse.
 */
const rxIsSet = (n) => !!n && n.kind === "call" && !n.over && !!EX_FUNCS[String(n.name).toUpperCase()] && !!EX_FUNCS[String(n.name).toUpperCase()].set;
function rxHoldsSet(node) {
  let hit = false;
  walkExpr(node, (n) => { if (rxIsSet(n)) hit = true; return !hit; });
  return hit;
}
function rxSetItems(sel) {
  const calls = [];
  let grouped = !!((sel.groupBy && sel.groupBy.length) || sel.having);
  const notIn = (what, n) => { throw new SqlError("set-returning functions are not allowed in " + what, "set-returning", n.range || sel.range || null); };
  for (const it of sel.items || []) walkExpr(it.expr, (n) => {
    if (n.kind === "case") { if (rxHoldsSet(n)) notIn("CASE", n); return false; }
    if (n.kind !== "call") return true;
    const name = String(n.name).toUpperCase();
    if (n.over || EX_AGGS[name]) {
      grouped = true;
      if ((n.args || []).some(rxHoldsSet) || (n.filter && rxHoldsSet(n.filter)) || (n.orderBy || []).some((o) => rxHoldsSet(o.expr))) throw new SqlError((n.over ? "window" : "aggregate") + " function calls cannot contain set-returning function calls", "set-returning", n.range || null);
      return false;
    }
    if (name === "COALESCE") { if ((n.args || []).some(rxHoldsSet)) notIn("COALESCE", n); return false; }
    if (rxIsSet(n)) { calls.push(n); return false; }
    return true;
  });
  if (!calls.length) return sel;
  const range = calls[0].range || sel.range || null;
  const items0 = sel.items;
  /* a GROUP BY that names a call's item (by position or name) or holds a call: those calls run before grouping */
  const keyed = grouped && (sel.groupBy || []).some((g) => {
    if (rxHoldsSet(g)) return true;
    if (g.kind === "literal" && g.type === "number" && /^\d+$/.test(String(g.value))) { const it = items0[+g.value - 1]; return !!it && rxHoldsSet(it.expr); }
    if (g.kind === "column" && !g.qualifier) return items0.some((it) => it.alias && String(it.alias).toLowerCase() === String(g.name).toLowerCase() && rxHoldsSet(it.expr));
    return false;
  });
  if (keyed && calls.length > 1) throw new SqlRefusal("set-returning functions", calls[1].range || range, "a set-returning function a GROUP BY names, beside another one, is not run");
  /* the call's own item and the nodes above it are new; everything else is the select's own */
  const swapper = (to) => {
    const swap = (n) => {
      const k = calls.indexOf(n);
      if (k >= 0) return to(n, k);
      if (!n || typeof n !== "object") return n;
      const out = Array.isArray(n) ? n.map(swap) : Object.fromEntries(Object.entries(n).map(([key, v]) => [key, swap(v)]));
      return Object.keys(out).some((key) => out[key] !== n[key]) ? out : n;
    };
    return swap;
  };
  const rename = (swap) => sel.items.map((it) => { const expr = swap(it.expr); return expr === it.expr ? it : { ...it, alias: it.alias || exprName(it.expr), expr }; });
  if (calls.length === 1 && (!grouped || keyed)) {
    const column = { kind: "column", name: "v", qualifier: ["__set"], range };
    const swap = swapper(() => column);
    const item = { kind: "tableFunction", call: calls[0], alias: "__set", columns: ["v"], hidden: true, range };
    return { ...sel, items: rename(swap), groupBy: keyed ? (sel.groupBy || []).map(swap) : sel.groupBy, from: [...(sel.from || []), item] };
  }
  const swap = swapper((call, index) => ({ kind: "setRef", index, call, range: call.range }));
  return { ...sel, items: rename(swap), projectSet: calls.length };
}

function rxNamedWindows(sel, query) {
  const defs = new Map();
  for (const w of sel.windows || []) {
    const key = String(w.name).toLowerCase();
    if (defs.has(key)) throw new SqlError("window \"" + w.name + "\" is already defined", "window", w.range || null);
    defs.set(key, resolve(w.spec, w.range));
  }
  function resolve(spec, range) {
    if (!spec || !spec.name) return spec;
    const base = defs.get(String(spec.name).toLowerCase());
    if (!base) throw new SqlError("window \"" + spec.name + "\" does not exist", "window", range || null);
    /* OVER w is the window itself, frame and all */
    const own = Object.keys(spec).filter((k) => k !== "name" && k !== "range" && spec[k] !== undefined && !(Array.isArray(spec[k]) && !spec[k].length));
    if (!own.length) return base;
    if (spec.partitionBy && spec.partitionBy.length) throw new SqlError("cannot override PARTITION BY clause of window \"" + spec.name + "\"", "window", range || null);
    if (spec.orderBy && spec.orderBy.length && base.orderBy && base.orderBy.length) throw new SqlError("cannot override ORDER BY clause of window \"" + spec.name + "\"", "window", range || null);
    if (base.frameSpec || base.frame) throw new SqlError("cannot copy window \"" + spec.name + "\" because it has a frame clause", "window", range || null);
    const { name: _n, ...rest } = spec;
    return { ...rest, partitionBy: base.partitionBy || [], orderBy: spec.orderBy && spec.orderBy.length ? spec.orderBy : base.orderBy || [] };
  }
  if (!defs.size && !selectExprs(sel, query).some((e) => { let named = false; walkExpr(e, (n) => { if (n.kind === "call" && n.over && n.over.name) named = true; }); return named; })) return { sel, orderBy: query ? query.orderBy || [] : [] };
  const fix = (node) => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(fix);
    if (node.kind === "query") return node;
    const out = {};
    for (const k of Object.keys(node)) out[k] = k === "range" ? node[k] : fix(node[k]);
    if (node.kind === "call" && node.over && node.over.name) out.over = resolve(node.over, node.range);
    return out;
  };
  return { sel: { ...sel, items: (sel.items || []).map((it) => ({ ...it, expr: fix(it.expr) })) }, orderBy: (query ? query.orderBy || [] : []).map((o) => ({ ...o, expr: fix(o.expr) })) };
}

function* rxSelect(sel0, query, ctx, outerScope) {
  const profile = ctx.profile;
  const t0 = performance.now();
  const named = rxNamedWindows(rxSetItems(sel0), query);
  const sel = named.sel;
  const items = sel.items || [];
  const orderBy = named.orderBy;
  /* 1. what the FROM must provide */
  const need = new Set();
  for (const e of selectExprs(sel, query)) { columnNamesOf(e, need); for (const sq of subqueriesOf(e)) rxDeepColumnNames(sq.query, need); }
  for (const it of items) if (it.expr.kind === "star") need.add("*");
  /* the join keys a scan must read too: ON conditions and USING columns, at any depth of the FROM */
  const joinNeeds = (rel) => {
    if (!rel || rel.kind !== "join") return;
    if (rel.on) columnNamesOf(rel.on, need);
    if (rel.natural) need.add("*");        /* the names it joins on are known once both sides are */
    for (const u of rel.using || []) need.add(String(typeof u === "string" ? u : u.name || "").toLowerCase());
    joinNeeds(rel.left);
    joinNeeds(rel.right);
  };
  for (const f of sel.from || []) joinNeeds(f);
  /* what the model reads but this engine does not run: named by the construct, never run as something else */
  if (sel.lateralViews && sel.lateralViews.length) throw new SqlRefusal("lateral-view", sel.lateralViews[0].range || sel.range, PLAN_REFUSED["lateral-view"]);
  if (sel.groupByAll) throw new SqlRefusal("group-by-all", sel.range, PLAN_REFUSED["group-by-all"]);
  const fromNodes = [];
  for (const f of sel.from || []) {
    const fn = yield* rxFromNode(f, ctx, outerScope);
    fromNodes.push(fromNodes.length ? fn : yield* rxLateralAlone(fn, ctx, outerScope));
  }
  for (const x of fromNodes) { if (x.kind === "scan") rxScanSchema(x, need); if (x.kind === "join") x.need = need; }
  /* 2. the FROM as one relation: a single source scans with the WHERE fused, several fold into joins */
  const whereConj = rxConjuncts(sel.where);
  const used = new Set();
  let fromRel, fromScope, fusedWhere = false;
  /* a single file's scan waits until the select is read: what is above it decides how much of the file is read and held */
  let pending = null;
  if (!fromNodes.length) {
    fromRel = rxRel([], ctx.dry ? 0 : 1, 1);
    fromScope = newScope(fromRel, profile, { outer: outerScope });
    if (ctx.probeFrom === sel) throw new RxProbe(fromScope);
    ctx.subResults = yield* rxSubqueries(sel, query, fromScope, ctx);
  } else if (fromNodes.length === 1 && fromNodes[0].kind !== "join") {
    const fn = fromNodes[0];
    const schema = rxNodeSchema(fn);
    fromScope = newScope(schema, profile, { outer: outerScope });
    if (ctx.probeFrom === sel) throw new RxProbe(fromScope);
    /* a WHERE with a correlated subquery: the rows its other conditions keep are read first, and the subquery computes
       only the keys those rows ask for, as PostgreSQL does (a key no kept row reads cannot raise an error the statement
       would not raise: an overflow in 1.3 * AVG(x) for a row the WHERE drops anyway) */
    const correlatedWhere = whereConj.some((c) => subqueriesOf(c).some((sq) => rxOuterRefs(sq.query, fromScope, ctx)));
    if (correlatedWhere) {
      const plainConj = whereConj.filter((c) => !subqueriesOf(c).length);
      let filter = null;
      if (plainConj.length && fn.kind === "scan") {
        const benv = { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: new Map() };
        const bound = bindExpr(rxAndAll(plainConj), fromScope, benv);
        filter = { fn: bound.fn, scope: fromScope, whereNode: rxAndAll(plainConj), program: rxPredicate(rxAndAll(plainConj), fromScope, benv) };
        for (const c of plainConj) used.add(c);
      }
      fromRel = yield* rxMaterialise(fn, ctx, filter, outerScope);
      fromScope.rel = fromRel;
      fromScope.made = true;
      ctx.subResults = yield* rxSubqueries(sel, query, fromScope, ctx);
    } else {
    ctx.subResults = yield* rxSubqueries(sel, query, fromScope, ctx);
    let filter = null;
    if (fn.kind === "scan" && sel.where) {
      const benv = { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: ctx.subResults };
      const bound = bindExpr(sel.where, fromScope, benv);
      filter = { fn: bound.fn, scope: fromScope, whereNode: sel.where, program: rxPredicate(sel.where, fromScope, benv) };
      fusedWhere = true;
    }
    if (fn.kind === "scan") { pending = { fn, filter }; fromRel = schema; } else {
    fromRel = yield* rxMaterialise(fn, ctx, filter, outerScope);
    fromScope.rel = fromRel;
    }
    }
  } else {
    /* fold into joins: every comma or JOIN becomes a join node; WHERE conjuncts may become keys of inner joins. Tables
       listed with commas are taken in an order where each one is linked to the ones before it by a WHERE equality,
       so `FROM a, b, c WHERE a.x = c.x AND b.y = c.y` never pairs a with b unkeyed; the columns keep the text's order */
    const order = rxCommaOrder(fromNodes, whereConj, profile);
    let acc = fromNodes[order[0]];
    for (let i = 1; i < order.length; i++) acc = { kind: "join", node: { joinType: "cross", left: null, right: null }, leftNode: acc, rightNode: fromNodes[order[i]], need };
    ctx.subResults = new Map();
    fromRel = yield* rxJoinTree(acc, ctx, whereConj, used, outerScope);
    if (order.some((k, i) => k !== i)) fromRel = rxTextOrder(fromRel, fromNodes, order);
    fromScope = newScope(fromRel, profile, { outer: outerScope });
    fromScope.made = true;
    if (ctx.probeFrom === sel) throw new RxProbe(fromScope);
    ctx.subResults = yield* rxSubqueries(sel, query, fromScope, ctx);
  }
  const env = { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: ctx.subResults, seed: ctx.env.seed, salt: ctx.salt, timeZone: ctx.report.timeZone };
  /* 3. WHERE (what the scan did not take) */
  let cur = fromRel;
  const rest = whereConj.filter((c) => !used.has(c));
  if (!fusedWhere && rest.length && sel.where) {
    const bound = rest.map((c) => bindExpr(c, fromScope, env));
    const fns = bound.map((b) => b.fn);
    if (!ctx.dry) {
      /* each conjunct is read only where the ones before it were true: the program's strict AND reads them so too */
      const program = rxPredicate(rest, fromScope, env, { strict: true });
      let idx;
      if (program) idx = predicateIndex(program, cur.cols, cur.n);
      else {
        idx = [];
        for (let r = 0; r < cur.n; r++) { let ok = true; for (let i = 0; i < fns.length; i++) if (fns[i](r) !== true) { ok = false; break; } if (ok) idx.push(r); }
      }
      cur = rxGather(cur, idx, ctx);
    }
    rxStep(ctx, "filter", cur, t0);
    fromScope.rel = cur;
  }
  let scope = fromScope;
  /* 4. output names and the collect pass: which aggregates and windows this select needs. A bare name in GROUP BY or
     ORDER BY may be an output column's name (an alias, or the name PostgreSQL gives an item: `sum`, `?column?`); in
     GROUP BY an input column of that name comes first, in ORDER BY the output column. HAVING and expressions see
     input columns only. */
  const aliasMap = new Map(), dupAliases = new Set();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.expr.kind === "star") continue;
    const nm = (it.alias || exprName(it.expr)).toLowerCase();
    if (!aliasMap.has(nm)) aliasMap.set(nm, it);
    else dupAliases.add(nm);
  }
  const having = sel.having || null;
  /* ROLLUP, CUBE and GROUPING SETS: the distinct key expressions, and the sets of them each grouping runs over; a number
     inside them is a select-list position, as in a plain GROUP BY */
  const ordinal = (e) => (e && e.kind === "literal" && e.type === "number" && /^\d+$/.test(String(e.value)) && +e.value >= 1 && +e.value <= items.length && items[+e.value - 1].expr.kind !== "star" ? items[+e.value - 1].expr : e);
  const expanded = rxGroupingSets(sel.groupBy || [], ordinal);
  const groupNodes = expanded.exprs.map((g0) => {
    const g = g0;
    /* a grouping the front-end read as a call or could not read is refused, never grouped as something else */
    if (g.kind === "call" && /^(ROLLUP|CUBE|GROUPING\s*SETS)$/i.test(g.name)) throw new SqlRefusal(g.name.toLowerCase().replace(/\s+/g, "-"), g.range, "this form of " + g.name.toUpperCase() + " is not read by the front-end");
    if (g.kind === "unrepresentable") throw new SqlRefusal("grouping-sets", g.range, "the front-end could not read this grouping: " + String(g.text || g.construct || "").slice(0, 80));
    const alt = [nodeSig(g)];
    let node = g, name = null, qualifier = null;
    if (g.kind === "literal" && g.type === "number" && /^\d+$/.test(String(g.value))) {
      const k = Number(g.value);
      if (k < 1 || k > items.length) throw new SqlError("GROUP BY position " + k + " is not in the select list", "group-by", g.range);
      node = items[k - 1].expr; alt.push(nodeSig(node)); if (items[k - 1].alias) { name = items[k - 1].alias; alt.push(nodeSig({ kind: "column", name })); }
    } else if (g.kind === "column" && !g.qualifier && aliasMap.has(g.name.toLowerCase()) && !rxTryBind(g, scope, env)) {
      if (dupAliases.has(g.name.toLowerCase())) throw new SqlError("GROUP BY \"" + g.name + "\" is ambiguous", "ambiguous-column", g.range);
      node = aliasMap.get(g.name.toLowerCase()).expr; name = g.name; alt.push(nodeSig(node));
    }
    if (g !== g0) alt.push(nodeSig(g0));
    if (node.kind === "column") { name = name || node.name; qualifier = node.qualifier ? node.qualifier[node.qualifier.length - 1] : null; }
    if (node.kind === "star") throw new SqlError("* cannot be grouped by", "group-by", g.range);
    return { node, altSigs: alt, sig: nodeSig(node), name, qualifier };
  });
  const collect = { ...env, mode: "collect", aggs: [], windows: [] };
  for (const it of items) if (it.expr.kind !== "star") bindExpr(it.expr, scope, collect);
  if (having) bindExpr(having, scope, collect);
  const orderNodes = orderBy;
  for (const o of orderNodes) if (rxOrderRefersToItem(o, items) === null) bindExpr(o.expr, scope, collect);
  /* DISTINCT ON's expressions are read as ORDER BY's are: an output column's name or position, else an expression */
  const distinctOn = (sel.distinctOn || []).map((e) => ({ expr: e }));
  for (const d of distinctOn) if (rxOrderRefersToItem(d, items) === null) bindExpr(d.expr, scope, collect);
  const aggs = [];
  const aggSlots = new Map();
  for (const a of collect.aggs) if (!aggSlots.has(a.sig)) { aggSlots.set(a.sig, -1); aggs.push(a); }
  /* HAVING alone makes the select grouped, over one group (PostgreSQL) */
  const grouped = groupNodes.length > 0 || aggs.length > 0 || !!expanded.sets || !!having;
  let post = { ...env, mode: "post", aggSlots, windowSlots: new Map(), groupKeys: null, groupingCol: undefined };
  /* the scan that waited. A plain GROUP BY folds the rows as they are read (rxGroup runs the scan). A LIMIT with no
     DISTINCT or window above it needs its rows and no more: with no ORDER BY the read stops at them, and with one the
     rows are computed as they are read and only the best of them kept (step 8). Anything else holds the rows the scan keeps */
  const folds = pending && grouped && !expanded.sets ? pending : null;
  let best = null, bestRows = 0;
  if (pending && !folds) {
    let wanted = null;
    if (!grouped && !collect.windows.length && !sel.projectSet && !sel.distinct && !distinctOn.length && query && query.limit && query.limit.count && !query.limit.withTies) {
      try { wanted = constantInt(query.limit.count, profile, "LIMIT") + (query.limit.offset ? constantInt(query.limit.offset, profile, "OFFSET") : 0); } catch (_e) { wanted = null; }
      if (!(wanted >= 0)) wanted = null;
    }
    if (wanted && orderBy.length) { best = pending; bestRows = wanted; }
    else {
      fromRel = yield* rxScan(pending.fn, pending.filter, ctx, wanted === null || orderBy.length ? null : { stopAt: wanted });
      fromScope.rel = fromRel;
      cur = fromRel;
    }
  }
  /* 5. the group phase */
  if (grouped) {
    if (items.some((it) => it.expr.kind === "star")) {
      /* `SELECT *, ... GROUP BY every column` is allowed when each column is a grouping key */
      const keySigs = new Set(groupNodes.flatMap((k) => k.altSigs));
      const expanded = [];
      for (const it of items) {
        if (it.expr.kind !== "star") { expanded.push(it); continue; }
        for (const e of scope.entries.filter((x) => !x.hidden)) {
          const node = { kind: "column", name: e.name, range: it.expr.range };
          if (!keySigs.has(nodeSig(node)) && !groupNodes.some((k) => k.name && k.name.toLowerCase() === e.name.toLowerCase())) throw new SqlError("column " + e.name + " must appear in the GROUP BY clause or be used in an aggregate function", "group-by", it.expr.range);
          expanded.push({ expr: node, alias: null, range: it.range });
        }
      }
      items.length = 0; for (const it of expanded) items.push(it);
    }
    cur = expanded.sets ? yield* rxGroupSets(cur, scope, groupNodes, expanded.sets, aggs, ctx, env) : yield* rxGroup(cur, scope, groupNodes, aggs, ctx, env, folds);
    scope = newScope(cur, profile, { outer: outerScope });
    const groupKeys = groupNodes.map((k, i) => ({ sig: k.sig, altSigs: k.altSigs, name: k.name, qualifier: k.qualifier, ci: i }));
    for (let i = 0; i < aggs.length; i++) aggSlots.set(aggs[i].sig, groupNodes.length + i);
    post = { ...post, groupKeys, groupingCol: expanded.sets ? groupNodes.length + aggs.length : undefined };
  }
  /* 6. HAVING */
  if (having) {
    const b = bindExpr(having, scope, { ...post, windows: null });
    const test = b.fn;
    if (b.type.t !== "boolean" && b.type.t !== "null") throw new SqlError("argument of HAVING must be type boolean, not type " + typeText(b.type), "having", having.range);
    if (!ctx.dry) { const idx = []; for (let r = 0; r < cur.n; r++) if (test(r) === true) idx.push(r); cur = rxGather(cur, idx, ctx); scope.rel = cur; }
    rxStep(ctx, "having", cur, t0);
  }
  /* 7. windows */
  const wcollect = { ...post, windows: [] };
  for (const it of items) if (it.expr.kind !== "star") bindExpr(it.expr, scope, wcollect);
  for (const o of orderNodes) if (rxOrderRefersToItem(o, items) === null) bindExpr(o.expr, scope, wcollect);
  const windows = [];
  const windowSlots = new Map();
  for (const w of wcollect.windows) if (!windowSlots.has(w.sig)) { windowSlots.set(w.sig, -1); windows.push(w); }
  if (windows.length && best) { fromRel = yield* rxScan(best.fn, best.filter, ctx); fromScope.rel = fromRel; cur = fromRel; best = null; }
  if (windows.length) {
    const base = cur.cols.length;
    cur = yield* rxWindows(cur, scope, windows, ctx);
    scope = newScope(cur, profile, { outer: outerScope });
    for (let i = 0; i < windows.length; i++) windowSlots.set(windows[i].sig, base + i);
    post = { ...post, windowSlots };
  }
  /* 7b. the set-returning functions of the select list, after grouping and windows (rxSetItems) */
  if (sel.projectSet) {
    cur = rxProjectSet(cur, scope, items, sel.projectSet, post, ctx, t0);
    scope = newScope(cur, profile, { outer: outerScope });
    post = { ...post, setCols: Array.from({ length: sel.projectSet }, (_v, i) => cur.cols.length - sel.projectSet + i) };
  }
  /* 8. project: the items, plus hidden order keys; `reads` is the column of the scope an item reads as it is, or -1 */
  const outCols = [], outFns = [], reads = [];
  const visible = scope.entries.filter((e) => !e.hidden);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.expr.kind === "star") {
      const q = it.expr.qualifier ? foldName(namePart(it.expr.qualifier[it.expr.qualifier.length - 1]).name, false, profile) : null;
      const picked = q ? scope.entries.filter((e) => (!e.hidden || e.usingSide) && e.qualifiers.includes(q)) : visible;
      /* `ss.*` of an item before a LATERAL one: that row's columns, constants of this run */
      let row = q && !picked.length ? scope.outer : null;
      while (row && !row.lateral) row = row.outer;
      const rowCols = row ? row.entries.filter((e) => !e.hidden && e.qualifiers.includes(q)) : [];
      if (rowCols.length) {
        for (const e of rowCols) { row.lateral.add(e.ci); const v = row.rel.cols[e.ci].rows[0] ?? null; outCols.push(rxCol(e.name, e.type, { qualifiers: [], anyCase: e.anyCase })); outFns.push(() => v); }
        continue;
      }
      if (q && !picked.length) throw new SqlError("no table named " + namePart(it.expr.qualifier[it.expr.qualifier.length - 1]).name + " in FROM", "unknown-table", it.expr.range);
      /* the scope's relation, not `cur`: over a file read for its best rows (above) it is the row group being read */
      const from = scope;
      for (const e of picked) { outCols.push(rxCol(e.name, e.type, { qualifiers: [], anyCase: e.anyCase })); const ci = e.ci; outFns.push((r) => { const v = from.rel.cols[ci].rows[r]; return v === undefined ? null : v; }); reads.push(ci); }
      continue;
    }
    const b = bindExpr(it.expr, scope, { ...post, projection: true });
    /* a file's own column passed on under its own name stays one (a subquery's or a CTE's `SELECT *` or `SELECT CustomerID`) */
    let anyCase = false;
    if (!it.alias && it.expr.kind === "column") try { anyCase = !!scopeColumn(fromScope, it.expr.name, it.expr.qualifier, it.expr.quoted, null).anyCase; } catch (_e) { anyCase = false; }
    outCols.push(rxCol(it.alias || exprName(it.expr, profile, i + 1), b.type, { qualifiers: [], anyCase }));
    outFns.push(b.fn);
    reads.push(b.ci === undefined ? -1 : b.ci);
  }
  const sortKeys = [];
  for (const o of orderNodes) {
    const ref = rxOrderRefersToItem(o, items, outCols);
    if (ref !== null) { sortKeys.push({ col: ref, desc: o.direction === "desc", nulls: o.nulls, direction: o.direction }); continue; }
    const b = bindExpr(o.expr, scope, post);
    outCols.push(rxCol("__order" + sortKeys.length, b.type, { hidden: true }));
    outFns.push(b.fn);
    reads.push(b.ci === undefined ? -1 : b.ci);
    sortKeys.push({ col: outCols.length - 1, desc: o.direction === "desc", nulls: o.nulls, direction: o.direction });
  }
  const distinctCols = [];
  for (const d of distinctOn) {
    const ref = rxOrderRefersToItem(d, items, outCols);
    if (ref !== null) { distinctCols.push(ref); continue; }
    const b = bindExpr(d.expr, scope, post);
    outCols.push(rxCol("__distinct" + distinctCols.length, b.type, { hidden: true }));
    outFns.push(b.fn);
    reads.push(b.ci === undefined ? -1 : b.ci);
    distinctCols.push(outCols.length - 1);
  }
  if (distinctOn.length && orderNodes.length) rxDistinctOnOrder(distinctOn, orderNodes, items, sel);
  let out = rxRel(outCols, 0, best ? Math.min(cur.est, bestRows) : cur.est);
  if (best) {
    /* ORDER BY with a LIMIT over a file: each row's select list is computed as the row is read, and whenever a few
       times the LIMIT are held only the best of them stay. Ties fall the way one sort of every row would put them
       (rxComparator ends on the order the rows came in, which the kept rows are still in) */
    const keys = sortKeys.map((k) => ({ fn: (r) => outCols[k.col].rows[r], type: outCols[k.col].type, desc: k.desc, nullsFirst: rxNullsFirst(k, profile) }));
    const cmp = rxComparator(keys), room = Math.max(2 * bestRows, 20000);
    let held = 0;
    const trim = () => {
      const idx = rxTopK(held, cmp, bestRows);
      for (const c of outCols) { const src = c.rows, rows = new Array(idx.length); for (let i = 0; i < idx.length; i++) rows[i] = src[idx[i]]; c.rows = rows; }
      held = idx.length;
      rxCharge(rxRel(outCols, held), "ORDER BY", ctx, "k");
    };
    yield* rxScan(best.fn, best.filter, ctx, { scope, folded: "the best " + rxNum(bestRows) + " kept", each: ctx.dry ? () => {} : (r) => {
      for (let k = 0; k < outFns.length; k++) { const v = outFns[k](r); outCols[k].rows.push(v === undefined ? null : v); }
      if (++held >= room) trim();
    } });
    if (!ctx.dry) { if (held > bestRows) trim(); out.n = held; out.est = held; }
  } else if (!ctx.dry) {
    /* an item that reads a column held as the row adapter over batches (a kernel's answer) as it is takes those rows:
       nothing is copied */
    const shared = reads.map((ci) => (ci >= 0 && scope.rel === cur && columnRowsOf(cur.cols[ci].rows) ? cur.cols[ci].rows : null));
    const made = outFns.map((_fn, k) => k).filter((k) => !shared[k]);
    yield* rxTick(ctx);
    if (made.length) for (let r = 0; r < cur.n; r++) {
      for (const k of made) { const v = outFns[k](r); outCols[k].rows.push(v === undefined ? null : v); }
      if ((r & 32767) === 32767) yield* rxTick(ctx, "computing the select: " + rxNum(r) + " of " + rxNum(cur.n) + " rows", r / cur.n);
    }
    shared.forEach((rows, k) => { if (rows) outCols[k].rows = rows; });
    out.n = cur.n; out.est = cur.n;
  }
  rxCharge(out, "the select list", ctx, "stream");
  rxStep(ctx, "project", out, t0);
  /* 9. DISTINCT */
  if (sel.distinct) {
    if (!ctx.dry) {
      const vis = outCols.map((_c, i) => i).filter((i) => !outCols[i].hidden);
      const fns = vis.map((i) => rowsReader(outCols[i].rows)), types = vis.map((i) => keyTypeOf(outCols[i].type, profile));
      const seen = new Set(), idx = [];
      for (let r = 0; r < out.n; r++) { const k = rxRowKey(fns, types, r); if (!seen.has(k)) { seen.add(k); idx.push(r); } }
      out = rxGather(out, idx, ctx);
    }
    rxCharge(out, "DISTINCT", ctx, "groups");
    rxStep(ctx, "distinct", out, t0);
  }
  /* 9b. DISTINCT ON: the rows in ORDER BY's order (the DISTINCT ON keys' own, ascending, without one), and the first of
     each run of equal keys; LIMIT and OFFSET count what is left */
  if (distinctOn.length) {
    out = yield* rxOrderLimit(out, sortKeys.length ? sortKeys : distinctCols.map((col) => ({ col, desc: false })), null, ctx);
    if (!ctx.dry) {
      const keys = distinctCols.map((i) => ({ fn: rowsReader(out.cols[i].rows), type: out.cols[i].type }));
      const idx = [];
      for (let r = 0; r < out.n; r++) if (!idx.length || !rxOrderEqual(keys, idx[idx.length - 1], r)) idx.push(r);
      out = rxGather(out, idx, ctx);
    }
    rxCharge(out, "DISTINCT ON", ctx, "groups");
    rxStep(ctx, "distinct", out, t0);
    out = yield* rxOrderLimit(out, [], query, ctx);
    return rxRel(out.cols.filter((c) => !c.hidden), out.n, out.est);
  }
  /* 10. ORDER BY, LIMIT, OFFSET */
  out = yield* rxOrderLimit(out, sortKeys, query, ctx);
  return rxRel(out.cols.filter((c) => !c.hidden), out.n, out.est);
}

/**
 * PostgreSQL's ProjectSet: the select list's set-returning calls (the `setRef`s rxSetItems made, `count` of them) run
 * for each row of `cur`, side by side: the row is repeated as many times as the call with the most values gives, each
 * call's values in a hidden column after the row's own, NULL past a shorter one's end; a row none gives a value for is
 * dropped. The row's own columns keep their places, so what the select bound over them (keys, aggregates, windows) still
 * reads them.
 */
function rxProjectSet(cur, scope, items, count, post, ctx, t0) {
  const calls = new Array(count);
  for (const it of items) walkExpr(it.expr, (n) => { if (n.kind === "setRef") { calls[n.index] = n.call; return false; } return true; });
  const sets = calls.map((call) => bindExpr(call, scope, { ...post, setReturning: true }));
  const cols = sets.map((b, i) => rxCol("__set" + i, b.type.t === "null" ? T_STRING : b.type, { hidden: true }));
  if (ctx.dry) return rxRel([...cur.cols.map((c) => ({ ...c, rows: [] })), ...cols], 0, cur.est);
  const idx = [], fns = sets.map((b) => b.fn);
  for (let r = 0; r < cur.n; r++) {
    const lists = fns.map((f) => { const v = f(r); return isNull(v) ? [] : v; });
    let most = 0;
    for (const l of lists) if (l.length > most) most = l.length;
    for (let k = 0; k < most; k++) { idx.push(r); for (let i = 0; i < count; i++) cols[i].rows.push(k < lists[i].length ? (lists[i][k] ?? null) : null); }
  }
  const out = rxGather(cur, idx, ctx);
  const rel = rxRel([...out.cols, ...cols], idx.length);
  rxCharge(rel, "the set-returning functions", ctx, "all");
  rxStep(ctx, "project set", rel, t0);
  return rel;
}

/**
 * PostgreSQL's rule for DISTINCT ON with an ORDER BY (42P10): its expressions are the leftmost ORDER BY ones, in any
 * order among themselves. Each side is compared by the expression it stands for (an output name or position read as its
 * select item).
 */
function rxDistinctOnOrder(distinctOn, orderNodes, items, sel) {
  const sigOf = (o) => {
    const e = o.expr;
    if (e.kind === "literal" && e.type === "number" && /^\d+$/.test(String(e.value))) { const it = items[Number(e.value) - 1]; return it && it.expr.kind !== "star" ? nodeSig(it.expr) : "#" + e.value; }
    const ref = rxOrderRefersToItem(o, items);
    return nodeSig(ref !== null && ref >= 0 ? items[ref].expr : e);
  };
  const left = new Set(distinctOn.map(sigOf));
  for (const o of orderNodes) {
    if (!left.size) return;
    const sig = sigOf(o);
    if (!left.has(sig)) break;
    left.delete(sig);
  }
  if (left.size) throw new SqlError("SELECT DISTINCT ON expressions must match initial ORDER BY expressions", "distinct-on", (sel.distinctOn[0] && sel.distinctOn[0].range) || sel.range || null);
}

/** An ORDER BY key that names a select item: its ordinal, or its alias / output name. Returns the item index or null. */
function rxOrderRefersToItem(o, items, outCols) {
  const e = o.expr;
  if (e.kind === "unary" && e.op === "-" && e.operand && e.operand.kind === "literal" && e.operand.type === "number" && /^\d+$/.test(String(e.operand.value))) throw new SqlError("ORDER BY position -" + e.operand.value + " is not in the select list", "order-by", e.range);
  if (e.kind === "literal" && e.type === "number" && /^-\d+$/.test(String(e.value))) throw new SqlError("ORDER BY position " + e.value + " is not in the select list", "order-by", e.range);
  if (e.kind === "literal" && e.type === "number" && /^\d+$/.test(String(e.value))) {
    const k = Number(e.value);
    if (!outCols) return -1;                    /* the collect pass: nothing to bind, the position is read once the select list is expanded */
    const visible = outCols.filter((c) => !c.hidden);
    if (k < 1 || k > visible.length) throw new SqlError("ORDER BY position " + k + " is not in the select list", "order-by", e.range);
    return outCols.indexOf(visible[k - 1]);
  }
  /* a bare name is an output column's (its alias, or the name PostgreSQL gives the item: `count`, `upper`) before an
     input column's; two output columns of that name are ambiguous unless they are the same expression */
  if (e.kind === "column" && !e.qualifier) {
    const name = e.name.toLowerCase();
    const hits = [];
    for (let i = 0; i < items.length; i++) if (items[i].expr.kind !== "star" && String(items[i].alias || exprName(items[i].expr)).toLowerCase() === name) hits.push(i);
    if (hits.length > 1 && hits.some((i) => nodeSig(items[i].expr) !== nodeSig(items[hits[0]].expr))) throw new SqlError("ORDER BY \"" + e.name + "\" is ambiguous", "ambiguous-column", e.range);
    if (hits.length) return hits[0];
  }
  return null;
}

/* rows below which the JS comparator sorts as fast as the order kernels, their instance's opening counted (measured
   in Chromium and WebKit: tests/bench/kernels/results/aggregate-e2e.md) */
const RX_KERNEL_ORDER_MIN = 8192;
/**
 * The first `k` rows of a relation in the order of `sortKeys`, from the order kernels (ports/order-kernel.js): each
 * key a fixed-width integer per row, and every row sorted by those integers. Null where the kernels do not take every
 * key as rxComparator orders it, or the relation is too small to gain: rxComparator, the oracle, sorts it then.
 * @returns {Int32Array | null}
 */
function rxKernelOrder(out, sortKeys, k, ctx) {
  if (out.n < RX_KERNEL_ORDER_MIN) return null;
  if (ctx.order.ranker === undefined) ctx.order.ranker = openOrderRanker(Math.min(1020 * RX_MB, Math.floor(ctx.budget * 0.6)));
  const ranker = ctx.order.ranker;
  if (!ranker) { KERNELS.counts.orderJs++; return null; }
  const keys = sortKeys.map((s) => ({ rows: out.cols[s.col].rows, type: out.cols[s.col].type, desc: s.desc, nullsFirst: rxNullsFirst(s, ctx.profile) }));
  const got = ranker.sort(keys, out.n, null, k);
  if (!got) { KERNELS.counts.orderDecline++; return null; }
  KERNELS.counts.orderKernel++;
  return new Int32Array(got.rows.buffer, got.rows.byteOffset, got.rows.length);
}

function* rxOrderLimit(out, sortKeys, query, ctx) {
  const t0 = performance.now();
  const profile = ctx.profile;
  const limit = query && query.limit ? constantInt(query.limit.count, profile, "LIMIT") : null;
  const offset = query && query.limit && query.limit.offset ? constantInt(query.limit.offset, profile, "OFFSET") : 0;
  /* FETCH FIRST n ROWS WITH TIES: the n rows, and those after them that the ORDER BY puts level with the last */
  const ties = !!(query && query.limit && query.limit.withTies);
  const top = limit !== null && !ties;
  if (sortKeys.length) {
    if (!ctx.dry) {
      /* a top-N of a few rows stays a heap in JS (rxTopK), which compares most rows with the worst kept only and was
         measured as fast as the kernels in both browsers; a sort of most rows goes to the order kernels */
      const k = top ? Math.min(out.n, limit + offset) : out.n;
      let idx = top && k < out.n / 4 ? null : rxKernelOrder(out, sortKeys, k, ctx);
      if (!idx) {
        const keys = sortKeys.map((s) => ({ fn: rowsReader(out.cols[s.col].rows), type: out.cols[s.col].type, desc: s.desc, nullsFirst: rxNullsFirst(s, profile) }));
        const cmp = rxComparator(keys);
        idx = top ? rxTopK(out.n, cmp, limit + offset) : (() => { const a = new Array(out.n); for (let i = 0; i < out.n; i++) a[i] = i; a.sort(cmp); return a; })();
      }
      out = rxGather(out, idx, ctx);
    }
    rxCharge(out, "ORDER BY", ctx, top ? "k" : "all");
    rxStep(ctx, "sort", out, t0, { where: top ? "top " + rxNum(limit + offset) : undefined });
  }
  if (limit !== null || offset) {
    if (!ctx.dry) {
      const idx = [];
      for (let r = offset; r < out.n && (limit === null || idx.length < limit); r++) idx.push(r);
      if (ties && idx.length) {
        const keys = sortKeys.map((k) => ({ fn: rowsReader(out.cols[k.col].rows), type: out.cols[k.col].type }));
        for (let r = idx[idx.length - 1] + 1; r < out.n && rxOrderEqual(keys, idx[idx.length - 1], r); r++) idx.push(r);
      }
      out = rxGather(out, idx, ctx);
    }
    else out = rxSchemaOf(out, limit !== null ? Math.min(out.est, limit) : out.est);
    rxStep(ctx, "limit", out, t0);
  }
  return out;
}

/**
 * Evaluates every subquery of a select once. An uncorrelated one is a relation; a correlated one in the WHERE runs once
 * grouped by its links to the outer row and is looked up per outer row (rxCorrelated); anywhere else it is refused.
 */
function* rxSubqueries(sel, query, fromScope, ctx) {
  const results = new Map();
  const grouped = (sel.groupBy && sel.groupBy.length > 0) || !!sel.having;
  for (const e of selectExprs(sel, query)) {
    for (const sq of subqueriesOf(e)) {
      if (results.has(sq.query)) continue;
      if (grouped && query && (query.orderBy || []).some((o) => o.expr === e)) throw new SqlRefusal("subquery in ORDER BY", (sq.query && sq.query.range) || null, "a subquery in the ORDER BY of a grouped query is not run yet");
      if (rxOuterRefs(sq.query, fromScope, ctx)) {
        if (query && (query.orderBy || []).some((o) => o.expr === e)) throw new SqlRefusal("correlated subquery", (sq.query && sq.query.range) || null, "a correlated subquery in ORDER BY is not run yet");
        /* its lookups read the FROM's rows: the WHERE and a select list that is not grouped see those same rows (the binder
           refuses it anywhere else, by scope) */
        const res = yield* rxCorrelated(sq, fromScope, ctx);
        res.scope = fromScope;
        results.set(sq.query, res);
        continue;
      }
      /* the model keeps a subquery's range on the node that holds it (a scalar one with its parentheses, EXISTS with its
         keyword); an IN has none, only its left side does, so the part is found after that (`after`) in the text */
      const range = (sq.query && sq.query.range) || sq.holder.range || null;
      const made = rxMadeOpen(ctx, "subquery", null, range, { holder: sq.holder });
      if (made && !range && sq.kind === "in" && sq.holder.expr && sq.holder.expr.range) made.after = sq.holder.expr.range[1];
      const rel = yield* rxMaking(ctx, made, rxQuery(sq.query, ctx, fromScope));
      rxCharge(rel, "a subquery", ctx, "retain");
      results.set(sq.query, rel);
    }
  }
  return results;
}

/** Every column name a model subtree mentions, at any depth (a subquery's references to its outer query included). */
function rxDeepColumnNames(node, into) {
  if (!node || typeof node !== "object") return into;
  if (Array.isArray(node)) { for (const x of node) rxDeepColumnNames(x, into); return into; }
  if (node.kind === "column" && typeof node.name === "string") into.add(node.name.toLowerCase());
  for (const k in node) if (k !== "range" && node[k] && typeof node[k] === "object") rxDeepColumnNames(node[k], into);
  return into;
}

/** Thrown by rxSelect when asked (ctx.probeFrom) for the scope of a select's FROM, before anything runs. */
class RxProbe extends Error { constructor(scope) { super("probe"); this.scope = scope; } }

/** The FROM scope of a query's select, from a dry run with no outer scope; null when it cannot be built. */
function rxProbeFrom(q, ctx) {
  if (!q || q.kind !== "query" || !q.body || q.body.kind !== "select") return null;
  const probe = { ...ctx, dry: true, estimated: 0, budget: Infinity, made: [], probeFrom: q.body, report: { ...ctx.report, steps: [], intermediates: [] } };
  try { rxDriveSync(rxQuery(q, probe, null)); } catch (e) { if (e instanceof RxProbe) return e.scope; return null; }
  return null;
}

/** Which scopes the columns of an expression resolve in: { inner, outer } (subqueries not entered). */
function rxRefSide(node, inner, outer) {
  const out = { inner: false, outer: false, outerCols: [], innerCols: [] };
  walkExpr(node, (n) => {
    if (n.kind !== "column") return;
    try { scopeColumn(inner, n.name, n.qualifier, n.quoted, null); out.inner = true; out.innerCols.push(n); return; } catch (x) {
      /* the subquery's own whole row (`u`) is its own; anything else is not the subquery's */
      if (x && x.wholeRow && x.wholeRow.scope === inner) { out.inner = true; out.innerCols.push(...wholeRowOf(x.wholeRow, null).items); return; }
    }
    /* a LATERAL row's column is a constant of the run, not a correlation */
    try { if (!scopeColumn(outer, n.name, n.qualifier, n.quoted, null).lateralOf) { out.outer = true; out.outerCols.push(n); } } catch (x) {
      /* the outer query's whole row (`t`): its columns, each a reference to the outer query; else neither, and the normal
         path reports it */
      if (x && x.wholeRow && x.wholeRow.scope === outer) { out.outer = true; out.outerCols.push(...wholeRowOf(x.wholeRow, null).items); }
    }
  });
  return out;
}

/** True when a subquery's own clauses read a column of the outer scope. */
function rxOuterRefs(q, outerScope, ctx) {
  if (!outerScope || !outerScope.entries.length) return false;
  const inner = rxProbeFrom(q, ctx);
  if (!inner) return false;
  return selectExprs(q.body, q).some((e) => rxRefSide(e, inner, outerScope).outer);
}

const rxAndAll = (list) => list.reduce((acc, c) => (acc ? { kind: "binary", op: "and", left: acc, right: c } : c), null);
const RX_ONE = { kind: "literal", type: "number", value: "1" };

/**
 * A correlated subquery in the WHERE, run once instead of once per outer row: its WHERE's equalities between its own
 * columns and the outer row (`ctr2.store = ctr1.store`) become grouping keys, the subquery runs over every key at
 * once, and each outer row reads the rows of its key. This is the subquery's meaning exactly when every group can be
 * computed on its own: a key's rows are the rows whose inner side equals the outer value (NULL never equals), an
 * aggregate with no GROUP BY over a key with no rows is the aggregate of nothing (COUNT 0, the rest NULL), and
 * DISTINCT and HAVING act per key. Anything that is not per key (LIMIT, windows) is refused by name. Other conditions
 * on the outer row (`cs1.wh <> cs2.wh`) are checked per outer row and key row, inside EXISTS only.
 */
function* rxCorrelated(sq, outerScope, ctx) {
  const profile = ctx.profile, q = sq.query, sel = q && q.body;
  const range = (q && q.range) || sq.holder.range || null;
  const refuse = (why) => { throw new SqlRefusal("correlated subquery", range, why); };
  if (!sel || sel.kind !== "select") refuse("a correlated subquery over a set operation is not run yet");
  if (q.limit) refuse("a correlated subquery with LIMIT or FETCH FIRST is not run yet");
  const inner = rxProbeFrom(q, ctx);
  if (!inner) refuse("the correlated subquery's FROM could not be read");
  const side = (n) => rxRefSide(n, inner, outerScope);
  for (const e of selectExprs(sel, q)) if (e !== sel.where && side(e).outer) refuse("a correlated reference outside the subquery's WHERE is not run yet");
  const plain = [], keys = [], residual = [];
  for (const c of rxConjuncts(sel.where)) {
    const sd = side(c);
    if (!sd.outer) { plain.push(c); continue; }
    if (subqueriesOf(c).length) refuse("a correlated condition that holds a subquery is not run yet");
    if (c.kind === "binary" && c.op === "=") {
      const l = side(c.left), r = side(c.right);
      if (l.outer && !l.inner && r.inner && !r.outer) { keys.push({ inner: c.right, outer: c.left }); continue; }
      if (r.outer && !r.inner && l.inner && !l.outer) { keys.push({ inner: c.left, outer: c.right }); continue; }
    }
    residual.push(c);
  }
  if (!keys.length) refuse("a correlated subquery is run when its WHERE equates one of its columns with the outer query's (t.k = o.k); this one has none");
  /* what the select computes per key: aggregates and windows, found the way rxSelect finds them */
  const collect = { mode: "collect", aggs: [], windows: [], now: ctx.now, text: ctx.env.text, subResults: new Map() };
  try { for (const it of sel.items || []) if (it.expr.kind !== "star") bindExpr(it.expr, inner, collect); if (sel.having) bindExpr(sel.having, inner, collect); } catch (_e) { refuse("the correlated subquery's select list could not be read on its own"); }
  if (collect.windows.length) refuse("a correlated subquery with window functions is not run yet");
  const grouped = (sel.groupBy && sel.groupBy.length > 0) || collect.aggs.length > 0;
  const exists = sq.kind === "exists";
  /* a condition other than an equality is checked per outer row against its key's rows: in EXISTS, and in IN or a scalar
     subquery that does not aggregate (an aggregate would have to run per outer row) */
  if (residual.length && (grouped || sel.distinct || sq.kind === "quantified")) refuse("a correlated condition other than an equality, with an aggregate or DISTINCT, is not run yet");
  /* an aggregate with no GROUP BY gives one row for every outer row, rows or not (the "count bug": EXISTS (SELECT COUNT(*)
     ...) is always true, and c IN (SELECT COUNT(*) + 1 ...) compares with 1 where no row matches) */
  const oneRow = grouped && !(sel.groupBy && sel.groupBy.length);
  let items = sel.items || [];
  if (exists && !grouped) items = [{ expr: RX_ONE, alias: "__corr_one" }];
  else if (items.some((it) => it.expr.kind === "star")) refuse("SELECT * in a correlated " + sq.kind + " subquery is not run yet");
  /* the residual's own columns ride along as hidden items, its outer columns are read from the outer row */
  const resInner = [], resOuter = [];
  for (const c of residual) {
    const sd = side(c);
    for (const n of sd.innerCols) resInner.push({ node: n, entry: scopeColumn(inner, n.name, n.qualifier, n.quoted, null) });
    for (const n of sd.outerCols) resOuter.push({ node: n, entry: scopeColumn(outerScope, n.name, n.qualifier, n.quoted, null) });
  }
  const nOut = items.length, K = keys.length;
  const env = { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: new Map() };
  const outerB = keys.map((k) => bindExpr(k.outer, outerScope, env));
  const keyTypes = keys.map((k, i) => comparator(outerB[i].type, bindExpr(k.inner, inner, env).type || T_NULL, profile, k.inner.range || range).type);
  const readOut = outerB.map((b, i) => rxKeyReader(b.type, keyTypes[i], profile, range));
  const outerFns = outerB.map((b) => b.fn);
  const outerKey = (r) => {
    let key = "";
    for (let i = 0; i < K; i++) { const v = outerFns[i](r); if (isNull(v)) return null; key += valueKey(readOut[i](v), keyTypes[i]) + "\u0001"; }
    return key;
  };
  /* when the outer rows are already made (a join's result), only the keys they ask for are computed: a key no outer row
     reads is never evaluated, so it cannot raise an error the statement would not raise (an overflow in 1.3 * AVG(x)) */
  const plainWhere = [...plain];
  /* rows that are made and number none ask for no key at all */
  if (!ctx.dry && outerScope.rel && (outerScope.rel.n > 0 || outerScope.made)) {
    const wanted = new Set();
    for (let r = 0; r < outerScope.rel.n; r++) { const k = outerKey(r); if (k !== null) wanted.add(k); }
    plainWhere.push({ kind: "hostTest", args: keys.map((k) => k.inner), test: (types) => {
      const readIn = types.map((t, i) => rxKeyReader(t, keyTypes[i], profile, range));
      return (vals) => { let key = ""; for (let i = 0; i < K; i++) { if (isNull(vals[i])) return false; key += valueKey(readIn[i](vals[i]), keyTypes[i]) + "\u0001"; } return wanted.has(key); };
    } });
  }
  /* its HAVING becomes a column, so a key whose group HAVING drops (no row) differs from a key with no rows at all (the
     aggregate of nothing, which HAVING may keep) */
  const hItem = oneRow && sel.having ? [{ expr: { kind: "case", operand: null, whens: [{ when: sel.having, result: RX_ONE }], else: { kind: "literal", type: "number", value: "0" } }, alias: "__corr_h" }] : [];
  const body = {
    ...sel,
    items: [...items, ...keys.map((k, i) => ({ expr: k.inner, alias: "__corr_k" + i })), ...resInner.map((x, j) => ({ expr: x.node, alias: "__corr_r" + j })), ...hItem],
    where: rxAndAll(plainWhere),
    groupBy: grouped ? [...(sel.groupBy || []), ...keys.map((k) => k.inner)] : sel.groupBy,
    having: hItem.length ? null : sel.having,
  };
  const hIdx = hItem.length ? nOut + K + resInner.length : -1;
  const made = rxMadeOpen(ctx, "subquery", null, range, { holder: sq.holder });
  if (made) made.correlated = keys.map((k) => exprName(k.inner, profile, 0)).join(", ");
  const rel = yield* rxMaking(ctx, made, rxQuery({ ...q, body, orderBy: [], limit: null }, ctx, null));
  rxCharge(rel, "a correlated subquery", ctx, "retain");
  if (ctx.dry) return { correlated: true, dry: true, kind: sq.kind, cols: rel.cols.slice(0, nOut), refs: new Set() };
  /* an aggregate with no GROUP BY over a key with no rows: the same select over no rows at all (HAVING included), over an
     empty relation with the FROM's columns so nothing is read; its row (if HAVING keeps it) sits after the others */
  let emptyAt = -1;
  let cols = rel.cols.slice(0, nOut);
  if (oneRow) {
    const none = rxRel(inner.rel.cols.map((c) => ({ ...c, rows: [] })), 0, 0);
    const empty = yield* rxQuery({ ...q, ctes: [], body: { ...sel, from: [{ kind: "hostRel", rel: none }], where: null }, orderBy: [], limit: null }, ctx, null);
    if (empty.n) { emptyAt = rel.n; cols = cols.map((c, i) => ({ ...c, rows: Array.from(c.rows).concat([empty.cols[i].rows[0] ?? null]) })); }
  }
  const EMPTY_ROW = emptyAt >= 0 ? [emptyAt] : [];
  const keyCols = rel.cols.slice(nOut, nOut + K);
  const readIn = keyCols.map((c, i) => rxKeyReader(c.type || T_NULL, keyTypes[i], profile, range));
  const buckets = new Map();
  for (let r = 0; r < rel.n; r++) {
    let key = "", nul = false;
    for (let i = 0; i < K; i++) { const v = keyCols[i].rows[r]; if (isNull(v)) { nul = true; break; } key += valueKey(readIn[i](v), keyTypes[i]) + "\u0001"; }
    if (nul) continue;
    const b = buckets.get(key) || [];
    if (!buckets.has(key)) buckets.set(key, b);
    if (hIdx < 0 || rel.cols[hIdx].rows[r] === 1) b.push(r);
  }
  const NONE = [];
  /* a key no row has (or a NULL one, which equals nothing): no rows, or the aggregate of nothing when there is no GROUP BY */
  const keyed = (r) => { const key = outerKey(r); const b = key === null ? undefined : buckets.get(key); return b || (oneRow ? EMPTY_ROW : NONE); };
  let check = null, filter = null;
  if (residual.length) {
    const scratchOuter = rxRel(resOuter.map((x) => ({ name: x.entry.name, type: x.entry.type, rows: [null], nullable: true, qualifiers: x.entry.qualifiers, hidden: false })), 1);
    const scratchInner = rxRel(resInner.map((x) => ({ name: x.entry.name, type: x.entry.type, rows: [null], nullable: true, qualifiers: x.entry.qualifiers, hidden: false })), 1);
    const outerCopy = newScope(scratchOuter, profile);
    const scope = newScope(scratchInner, profile, { outer: outerCopy });
    scope.correlate = true;
    const fns = residual.map((c) => bindExpr(c, scope, env).fn);
    const readOuterCols = resOuter.map((x) => bindExpr(x.node, outerScope, env).fn);
    const base = nOut + K;
    let work = 0;
    /* the key's rows that pass the other conditions for outer row r (all of them, or only whether one does) */
    const pass = (r, list, firstOnly) => {
      for (let m = 0; m < readOuterCols.length; m++) scratchOuter.cols[m].rows[0] = readOuterCols[m](r);
      const out = [];
      for (const b of list) {
        if (++work > 5e8) throw new SqlRefusal("correlated subquery", range, "the correlated condition was checked more than 500,000,000 times; the subquery is too broad for its outer rows");
        for (let j = 0; j < resInner.length; j++) scratchInner.cols[j].rows[0] = rel.cols[base + j].rows[b];
        let ok = true;
        for (let i = 0; i < fns.length; i++) if (fns[i](0) !== true) { ok = false; break; }
        if (ok) { out.push(b); if (firstOnly) break; }
      }
      return out;
    };
    check = (r, list) => pass(r, list, true).length > 0;
    filter = (r, list) => pass(r, list, false);
  }
  /* with other conditions, a key's rows are narrowed per outer row (EXISTS only asks whether one passes) */
  const bucket = filter && sq.kind !== "exists" ? (r) => filter(r, keyed(r)) : keyed;
  const refs = new Set();
  for (const b of outerB) for (const x of b.refs) refs.add(x);
  for (const x of resOuter) refs.add(x.entry.ci);
  return { correlated: true, kind: sq.kind, cols, refs, bucket, check: sq.kind === "exists" ? check : null, empty: null };
}

/** The columns a from-node gives, before it runs (scans have their schema by now); null when not known yet. */
function rxNodeColumns(fn) {
  if (fn.kind === "scan") return fn.schema ? fn.schema.cols : null;
  if (fn.kind === "rel") return fn.rel.cols;
  return null;
}

/**
 * The order to join comma-listed from-nodes in: the first one, then repeatedly the first (in text order) that a WHERE
 * equality links to the ones taken, else the next in text order. Inner joins give the same rows in any order; only
 * the pairing without a key changes, which is what this avoids. Text order when a node's columns are not known.
 */
function rxCommaOrder(fromNodes, whereConj, profile) {
  const text = fromNodes.map((_f, i) => i);
  const colsOf = fromNodes.map(rxNodeColumns);
  if (colsOf.some((c) => !c)) return text;
  const scopes = colsOf.map((cols) => newScope(rxRel(cols, 0), profile));
  const owner = (node) => {
    if (!node || node.kind !== "column") return -1;
    let hit = -1;
    for (let i = 0; i < scopes.length; i++) {
      try { scopeColumn(scopes[i], node.name, node.qualifier, node.quoted, null); if (hit >= 0) return -1; hit = i; } catch (_e) { /* not this one */ }
    }
    return hit;
  };
  const links = [];
  for (const c of whereConj) {
    if (c.kind !== "binary" || c.op !== "=") continue;
    const a = owner(c.left), b = owner(c.right);
    if (a >= 0 && b >= 0 && a !== b) links.push([a, b]);
  }
  if (!links.length) return text;
  const taken = [0], inSet = new Set([0]);
  while (taken.length < fromNodes.length) {
    let next = -1;
    for (let i = 0; i < fromNodes.length && next < 0; i++) if (!inSet.has(i) && links.some(([a, b]) => (a === i && inSet.has(b)) || (b === i && inSet.has(a)))) next = i;
    if (next < 0) for (let i = 0; i < fromNodes.length && next < 0; i++) if (!inSet.has(i)) next = i;
    taken.push(next); inSet.add(next);
  }
  return taken;
}

/** A joined relation's columns put back in the from-nodes' text order (each node's columns are contiguous). */
function rxTextOrder(rel, fromNodes, order) {
  const width = fromNodes.map((f) => (rxNodeColumns(f) || []).length);
  const start = new Map();
  let at = 0;
  for (const k of order) { start.set(k, at); at += width[k]; }
  if (at !== rel.cols.length) return rel;
  const cols = [];
  for (let k = 0; k < fromNodes.length; k++) for (let j = 0; j < width[k]; j++) cols.push(rel.cols[start.get(k) + j]);
  return rxRel(cols, rel.n, rel.est);
}

/** Runs a folded join tree ({ kind: "join", node, leftNode?, rightNode? }). */
function* rxJoinTree(fn, ctx, whereConj, used, outerScope) {
  if (fn.kind !== "join") return yield* rxMaterialise(fn, ctx, null, outerScope);
  if (fn.leftNode) {
    const left = yield* rxJoinTree(fn.leftNode, ctx, whereConj, used, outerScope);
    const rightNode = fn.rightNode.kind === "join" ? { kind: "rel", rel: yield* rxJoinTree(fn.rightNode, ctx, whereConj, used, outerScope), alias: null } : fn.rightNode;
    if (rightNode.kind === "lateral") return yield* rxLateralJoin("cross", left, rightNode, null, null, whereConj, used, ctx, outerScope);
    if (rightNode.kind === "scan") rxScanSchema(rightNode, fn.need || new Set(["*"]));
    return yield* rxJoin("cross", { kind: "rel", rel: left, alias: null }, rightNode, null, null, whereConj, used, ctx, outerScope);
  }
  return yield* rxMaterialise(fn, ctx, null, outerScope, whereConj, used);
}

function* rxBody(body, ctx, outerScope, query) {
  if (!body) throw new SqlRefusal("statement", null, "an empty statement");
  if (body.kind === "select") return yield* rxSelect(body, query, ctx, outerScope);
  if (body.kind === "setop") return yield* rxSetop(body, ctx, outerScope);
  if (body.kind === "values") return rxValues(body.rows, body.range, ctx);
  if (body.kind === "unrepresentable") throw new SqlRefusal(body.construct || "statement", body.range, "the front-end could not model this: " + (body.construct || body.text || ""));
  throw new SqlRefusal(body.kind || "statement", body.range, "a " + body.kind + " is not run");
}

function* rxSetop(node, ctx, outerScope) {
  const t0 = performance.now();
  const profile = ctx.profile;
  const left = yield* rxBody(node.left, ctx, outerScope, null);
  const right = yield* rxBody(node.right, ctx, outerScope, null);
  if (left.cols.length !== right.cols.length) throw new SqlError(node.op.toUpperCase() + " needs the same number of columns on both sides: " + left.cols.length + " and " + right.cols.length, "setop", node.range);
  const types = left.cols.map((c, i) => {
    const t = commonType(c.rawType || c.type, right.cols[i].rawType || right.cols[i].type, profile);
    if (!t) throw new SqlError(node.op.toUpperCase() + " types " + typeText(c.type) + " and " + typeText(right.cols[i].type) + " cannot be matched", "setop", node.range);
    return t.unknown ? T_STRING : t;
  });
  const cols = left.cols.map((c, i) => rxCol(c.name, types[i], { qualifiers: [], anyCase: !!c.anyCase }));
  const est = node.op === "union" ? left.est + right.est : node.op === "intersect" ? Math.min(left.est, right.est) : left.est;
  const out = rxRel(cols, 0, est);
  const cls = node.op === "union" && node.all ? "stream" : "groups";
  if (ctx.dry) { rxCharge(out, node.op.toUpperCase(), ctx, cls); rxStep(ctx, node.op + (node.all ? "-all" : ""), out, t0); return out; }
  const reader = (rel) => rel.cols.map((c, i) => { const from = c.rawType || c.type, cast = rxSameType(from, types[i]) ? (v) => v : castFn(from, types[i], profile, node.range); const read = rowsReader(c.rows); return (r) => { const v = read(r); return isNull(v) ? null : cast(v); }; });
  const rl = reader(left), rr = reader(right);
  const push = (fns, r) => { for (let i = 0; i < cols.length; i++) cols[i].rows.push(fns[i](r)); out.n++; };
  const keyTypes = types.map((t) => keyTypeOf(t, profile));
  const keyOf = (fns, r) => { let k = ""; for (let i = 0; i < fns.length; i++) k += valueKey(fns[i](r), keyTypes[i]) + "\u0001"; return k; };
  if (node.op === "union") {
    if (node.all) { for (let r = 0; r < left.n; r++) push(rl, r); for (let r = 0; r < right.n; r++) push(rr, r); }
    else { const seen = new Set(); for (let r = 0; r < left.n; r++) { const k = keyOf(rl, r); if (!seen.has(k)) { seen.add(k); push(rl, r); } } for (let r = 0; r < right.n; r++) { const k = keyOf(rr, r); if (!seen.has(k)) { seen.add(k); push(rr, r); } } }
  } else {
    const counts = new Map();
    for (let r = 0; r < right.n; r++) { const k = keyOf(rr, r); counts.set(k, (counts.get(k) || 0) + 1); }
    if (node.op === "intersect") {
      const emitted = new Map();
      for (let r = 0; r < left.n; r++) { const k = keyOf(rl, r); const c = counts.get(k) || 0; if (!c) continue; const e = emitted.get(k) || 0; if (node.all ? e < c : e < 1) { emitted.set(k, e + 1); push(rl, r); } }
    } else {
      const seen = new Map();
      for (let r = 0; r < left.n; r++) { const k = keyOf(rl, r); const c = counts.get(k) || 0; const s = seen.get(k) || 0; seen.set(k, s + 1); if (node.all ? s >= c : (c === 0 && s === 0)) push(rl, r); }
    }
  }
  out.est = out.n;
  rxCharge(out, node.op.toUpperCase(), ctx, cls);
  rxStep(ctx, node.op + (node.all ? "-all" : ""), out, t0);
  return out;
}

function* rxQuery(query, ctx, outerScope) {
  if (!query || query.kind !== "query") throw new SqlRefusal("statement", query && query.range, "not a query");
  const inner = query.ctes && query.ctes.length ? { ...ctx, catalog: rxCatalogWith(ctx.catalog, query.ctes, ctx, query.range, !!query.recursive) } : ctx;
  /* text the front-end left unread is never guessed at: `FROM (select) AS x(a, b)` is modelled, anything else is refused by name */
  if (query.tail) throw new SqlRefusal("unread input", query.tail.range, "the statement has text the front-end could not read: " + String(query.tail.text || "").slice(0, 80));
  rxUnrun(query);
  rxLocking(query);
  return yield* rxQueryBody(query, inner, outerScope);
}
function* rxQueryBody(query, ctx, outerScope) {
  const body = query.body;
  if (body && body.kind === "select") return yield* rxSelect(body, query, ctx, outerScope);
  const rel = yield* rxBody(body, ctx, outerScope, null);
  /* ORDER BY / LIMIT over a set operation: keys are ordinals or output names */
  const orderBy = query.orderBy || [];
  const sortKeys = [];
  const scope = newScope(rel, ctx.profile);
  const cols = rel.cols.slice();
  const extraFns = [];
  for (const o of orderBy) {
    const e = o.expr;
    if (e.kind === "literal" && e.type === "number") { const k = Number(e.value); if (k < 1 || k > cols.length) throw new SqlError("ORDER BY position " + k + " is not in the result", "order-by", e.range); sortKeys.push({ col: k - 1, desc: o.direction === "desc", nulls: o.nulls, direction: o.direction }); continue; }
    const b = bindExpr(e, scope, { mode: "scalar", now: ctx.now, text: ctx.env.text, subResults: new Map() });
    if (b.ci !== undefined) { sortKeys.push({ col: b.ci, desc: o.direction === "desc", nulls: o.nulls, direction: o.direction }); continue; }
    const c = rxCol("__order" + extraFns.length, b.type, { hidden: true });
    if (!ctx.dry) for (let r = 0; r < rel.n; r++) c.rows.push(b.fn(r));
    cols.push(c); extraFns.push(b.fn);
    sortKeys.push({ col: cols.length - 1, desc: o.direction === "desc", nulls: o.nulls, direction: o.direction });
  }
  const out = yield* rxOrderLimit(rxRel(cols, rel.n, rel.est), sortKeys, query, ctx);
  return rxRel(out.cols.filter((c) => !c.hidden), out.n, out.est);
}

/**
 * Parts of a query the front-end reads (MODEL_VERSION 0.5.0) and this engine does not run, refused by name before
 * anything runs: a query run without one of them would answer something else (P5, decision 8).
 */
function rxUnrun(query) {
  const at = (n) => (n && n.range) || query.range || null;
  /* PostgreSQL 42601: ties are those of the ORDER BY */
  if (query.limit && query.limit.withTies && !(query.orderBy && query.orderBy.length)) throw new SqlError("WITH TIES cannot be specified without ORDER BY clause", "syntax", at(query.limit.count));
  const body = query.body;
  if (body && body.kind === "select") {
    const rel = (r) => {
      if (!r) return;
      if (r.kind === "table" && r.sample) throw new SqlRefusal("tablesample", at(r), PLAN_REFUSED.tablesample);
      if (r.kind === "join") { rel(r.left); rel(r.right); }
    };
    for (const f of body.from || []) rel(f);
  }
}

/**
 * FOR UPDATE / NO KEY UPDATE / SHARE / KEY SHARE. The page's tables are files and session tables, with nothing to
 * lock, so a locking clause changes no answer; PostgreSQL still refuses one on a query it could not lock rows of
 * (CheckSelectLocking, 0A000), on a relation OF names that FROM does not have (42P01), and on VALUES, a function or a
 * WITH query. The
 * clause reaches into the subqueries in FROM (all of them, or those OF names), which are checked the same way.
 */
function rxLocking(query) {
  const locks = query.locking || [];
  if (!locks.length) return;
  const at = query.range || null;
  const fold = (p) => { const n = namePart(p); return foldName(n.name, n.quoted); };
  /* the name OF finds a relation by: its alias, else a table's own name or a function's */
  const refName = (r) => (r.alias ? fold(r.alias) : r.kind === "table" ? fold(r.name[r.name.length - 1]) : r.kind === "tableFunction" ? fold(String(r.call.name)) : null);
  const check = (q, strength, of) => {
    const body = q.body;
    const name = lockingName(strength);
    if (body.kind === "values") throw new SqlError(name + " cannot be applied to VALUES", "locking", at);
    const sel = body.kind === "select" ? body : null;
    let aggregates = false, windows = false;
    if (sel) for (const e of selectExprs(sel, q)) walkExpr(e, (n) => { if (n.kind === "call") { if (n.over) windows = true; else if (EX_AGGS[String(n.name).toUpperCase()]) aggregates = true; } });
    const why = lockingConflict(strength, { setop: body.kind === "setop", distinct: !!(sel && (sel.distinct || (sel.distinctOn && sel.distinctOn.length))),
      groupBy: !!(sel && sel.groupBy && sel.groupBy.length), having: !!(sel && sel.having), aggregates, windows });
    if (why) throw new SqlError(why, "locking", at);
    if (!sel) return;
    const rels = [];
    const flat = (r) => { if (r && r.kind === "join") { flat(r.left); flat(r.right); } else if (r) rels.push(r); };
    for (const f of sel.from || []) flat(f);
    if (of && of.some((n) => n.length > 1)) throw new SqlError(name + " must specify unqualified relation names", "locking", at);
    const wanted = of ? of.map((n) => fold(n[0])) : null;
    const ctes = new Set((q.ctes || []).map((c) => foldName(c.name, c.quoted)));
    for (const w of wanted || []) {
      const r = rels.find((x) => refName(x) === w);
      if (!r) throw new SqlError('relation "' + w + '" in ' + name + " clause not found in FROM clause", "locking", at);
      if (r.kind === "tableFunction") throw new SqlError(name + " cannot be applied to a function", "locking", at);
      if (r.kind === "table" && r.name.length === 1 && ctes.has(fold(r.name[0]))) throw new SqlError(name + " cannot be applied to a WITH query", "locking", at);
    }
    for (const r of rels) if (r.kind === "subquery" && (!wanted || wanted.includes(refName(r)))) check(r.query, strength, null);
  };
  for (const l of locks) check(query, l.strength, l.of && l.of.length ? l.of : null);
}

/** Binds and types a query without reading data (application/engine/executor/plan.js `bindStatement`). */
export function dryRunQuery(query, catalog, profile, env) {
  const ctx = rxContext(catalog, profile, env, true);
  const relation = rxGuard(() => rxDriveSync(rxQuery(query, ctx, null)));
  return { plan: { op: "query", steps: ctx.report.steps }, relation, estimatedBytes: ctx.estimated, report: ctx.report };
}
/** A refusal or a SQL error passes through; anything else is an engine fault and says so. */
function rxWrap(e) {
  if (e instanceof SqlRefusal || e instanceof SqlError || e instanceof RxCaptured) return e;
  if (e && e.name === "AbortError") return new SqlError("cancelled", "cancelled");
  const out = new SqlError("the engine failed: " + (e && e.message ? e.message : String(e)), "internal");
  out.cause = e;
  return out;
}
function rxGuard(fn) { try { return fn(); } catch (e) { throw rxWrap(e); } }
async function rxGuardAsync(fn) { try { return await fn(); } catch (e) { throw rxWrap(e); } }

/** Runs a nested Query model (a CTAS or a view's body) to a relation. */
export async function evalQuery(queryModel, catalog, profile, env) {
  const ctx = rxContext(catalog, profile, env, false);
  const rel = await rxGuardAsync(() => rxDrive(rxQuery(queryModel, ctx, null)));
  return rxRel(rel.cols, rel.n, rel.est);
}

/**
 * Runs one statement model: a dry run first (refusals come out before a row is read, as
 * `SqlRefusal`), then the real thing. Returns { result, report }.
 */
export async function runStatement(model, catalog, profile, env) {
  if (!model || model.kind !== "query") {
    const kind = model ? model.kind : "statement";
    throw new SqlRefusal(kind, (model && model.range) || null, kind === "insert" || kind === "update" || kind === "delete" ? "a write statement runs through the script layer, not the query executor" : "not a query");
  }
  const dry = dryRunQuery(model, catalog, profile, env);
  const ctx = rxContext(catalog, profile, env, false);
  const t0 = performance.now();
  let rel;
  try { rel = await rxGuardAsync(() => rxDrive(rxQuery(model, ctx, null))); }
  catch (e) {
    const captured = e instanceof RxCaptured ? e : e && e.cause instanceof RxCaptured ? e.cause : null;
    /* a statement that failed partway keeps what it made before the failure, and which part failed */
    if (!captured) { if (e && typeof e === "object") e.report = ctx.report; throw e; }
    rel = captured.rel;                    /* the part that was asked for, the rest of the statement not run */
    ctx.report.captured = env.capture;
  }
  ctx.report.estimatedBytes = dry.estimatedBytes;
  ctx.report.ms = Math.round(performance.now() - t0);
  ctx.report.outputs = rel.cols.map((c) => ({ name: c.name, type: c.type }));
  return { result: rxRel(rel.cols, rel.n, rel.n), report: ctx.report };
}
