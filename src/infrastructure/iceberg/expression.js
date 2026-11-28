// Filters, and whether a file, a manifest or a partition can hold a row that passes one. The answer is two-valued:
// false is "cannot match" (skip it, nothing is lost), true is "might match" (read it). Anything the evaluator cannot
// interpret is "might match", so a filter it misunderstands costs reading, never rows.
//
// A filter is plain data, so it can cross from Node into a page:
//   { op: "and" | "or", args: [...] }, { op: "not", arg }, { op: "true" }, { op: "false" },
//   { op: "=" | "!=" | "<" | "<=" | ">" | ">=", ref: "column", value },
//   { op: "in" | "not in", ref, values: [...] }, { op: "is null" | "is not null", ref }.
// Columns are named as in the schema the scan reads (nested fields dotted); the names bind to field ids once, and
// from then on only ids are compared, which is what makes a rename harmless.
//
// NOT is pushed down to the leaves first (NOT (x < 5) is x >= 5: under SQL's three-valued logic both select the same
// rows, nulls in neither), so every node left is monotonic and replacing a leaf it cannot read by TRUE is always safe.
// Comparisons follow PostgreSQL, where NaN equals itself and sorts above every number: a float column with NaN in it
// can always match > and >=, whatever its bounds say, since Iceberg's bounds leave NaN out.
import { IcebergError } from "./json.js";
import { iceApplyTransform, iceTransformIsMonotonic, iceTransformResultType } from "./transforms.js";
import { iceFieldByName } from "./types.js";
import { iceCompare, iceLiteral } from "./values.js";

/**
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {import("./types.js").IceSchema} IceSchema
 * @typedef {import("./transforms.js").IceTransform} IceTransform
 * @typedef {{ floor: unknown, ceil: unknown }} IceLit
 * @typedef {{ op: "true" } | { op: "false" } | { op: "and" | "or", args: IceBound[] }
 *   | { op: "eq" | "notEq" | "lt" | "lte" | "gt" | "gte", id: number, type: IceType, lit: IceLit }
 *   | { op: "in" | "notIn", id: number, type: IceType, lits: IceLit[] }
 *   | { op: "isNull" | "notNull", id: number, type: IceType }} IceBound
 * @typedef {{ lower?: unknown, upper?: unknown, noNulls: boolean, allNull: boolean, noNaN: boolean }} IceStat
 * @typedef {{ fieldId: number, sourceId: number, name: string, transform: IceTransform }} IcePartitionField
 */

const ICE_OPS = {
  "=": "eq", "==": "eq", eq: "eq", "!=": "notEq", "<>": "notEq", notEq: "notEq", "<": "lt", lt: "lt", "<=": "lte", lte: "lte",
  ">": "gt", gt: "gt", ">=": "gte", gte: "gte", in: "in", "not in": "notIn", notIn: "notIn", "is null": "isNull", isNull: "isNull",
  "is not null": "notNull", notNull: "notNull", and: "and", or: "or", not: "not", true: "true", false: "false",
};
const ICE_NEGATE = { eq: "notEq", notEq: "eq", lt: "gte", gte: "lt", lte: "gt", gt: "lte", in: "notIn", notIn: "in", isNull: "notNull", notNull: "isNull" };
/** IN lists longer than this are not checked value by value; the file is read. */
const ICE_IN_LIMIT = 200;

/**
 * Binds a filter to a schema: names become field ids, values become the field's values, NOT disappears.
 *
 * @param {any} expr the filter, or null/undefined for none
 * @param {IceSchema} schema
 * @returns {IceBound}
 */
export function iceBindFilter(expr, schema) {
  if (expr === null || expr === undefined) return { op: "true" };
  return iceBindNode(expr, schema, false);
}

/**
 * @param {any} e
 * @param {IceSchema} schema
 * @param {boolean} negate
 * @returns {IceBound}
 */
function iceBindNode(e, schema, negate) {
  if (!e || typeof e !== "object") throw new IcebergError("filter: a node is not an object", "invalid");
  const op = /** @type {string | undefined} */ (ICE_OPS[/** @type {keyof typeof ICE_OPS} */ (String(e.op))]);
  if (!op) throw new IcebergError(`filter: unknown operator ${JSON.stringify(e.op)}`, "invalid");
  if (op === "true" || op === "false") return { op: (op === "true") !== negate ? "true" : "false" };
  if (op === "not") return iceBindNode(e.arg ?? (Array.isArray(e.args) ? e.args[0] : null), schema, !negate);
  if (op === "and" || op === "or") {
    if (!Array.isArray(e.args) || !e.args.length) throw new IcebergError(`filter: ${op} needs arguments`, "invalid");
    const args = e.args.map((/** @type {any} */ a) => iceBindNode(a, schema, negate));
    return { op: (op === "and") !== negate ? "and" : "or", args };
  }
  const name = typeof e.ref === "string" ? e.ref : e.ref && typeof e.ref.name === "string" ? e.ref.name : null;
  if (!name) throw new IcebergError(`filter: ${e.op} names no column`, "invalid");
  const entry = iceFieldByName(schema, name);
  if (!entry) throw new IcebergError(`filter: no column ${JSON.stringify(name)} in schema ${schema.schemaId}`, "invalid");
  const type = entry.field.type;
  const id = entry.field.id;
  const leaf = negate ? /** @type {string} */ (ICE_NEGATE[/** @type {keyof typeof ICE_NEGATE} */ (op)]) : op;
  if (leaf === "isNull" || leaf === "notNull") return { op: leaf, id, type };
  /* a comparison on a struct, list or map, or with a value of the wrong shape, cannot be judged: read the file */
  if (type.kind !== "primitive") return { op: "true" };
  if (leaf === "in" || leaf === "notIn") {
    if (!Array.isArray(e.values)) throw new IcebergError(`filter: ${e.op} needs values`, "invalid");
    const lits = [];
    for (const v of e.values) {
      if (v === null) continue;
      const lit = iceLiteral(type, v);
      if (!lit) return { op: "true" };
      lits.push(lit);
    }
    if (leaf === "in" && !lits.length) return { op: "false" };
    return { op: /** @type {"in" | "notIn"} */ (leaf), id, type, lits };
  }
  if (e.value === null || e.value === undefined) {
    /* x = NULL is never true, and neither is its negation */
    return { op: "false" };
  }
  const lit = iceLiteral(type, e.value);
  if (!lit) return { op: "true" };
  /* writers order string bounds by code point (UTF-8 bytes), the engine compares JavaScript strings by UTF-16 unit;
     the two disagree only where a string holds a unit at or above U+D800, so a range against such a literal is not
     judged (against any other literal both orders give every row the same answer) */
  if (type.kind === "primitive" && type.name === "string" && /[\uD800-\uFFFF]/.test(String(lit.floor)) && (leaf === "lt" || leaf === "lte" || leaf === "gt" || leaf === "gte")) {
    return { op: "true" };
  }
  return { op: /** @type {any} */ (leaf), id, type, lit };
}

/** @param {IceLit} lit */
const iceExact = (lit) => iceCompare(lit.floor, lit.ceil) === 0;
/** @param {IceType} t */
const iceIsFloat = (t) => t.kind === "primitive" && (t.name === "float" || t.name === "double");

/**
 * Whether rows with these statistics might pass the filter.
 *
 * @param {IceBound} b
 * @param {(id: number) => IceStat | null} statOf null when nothing is known about a field
 * @returns {boolean}
 */
export function iceMightMatch(b, statOf) {
  switch (b.op) {
    case "true":
      return true;
    case "false":
      return false;
    case "and":
      return b.args.every((a) => iceMightMatch(a, statOf));
    case "or":
      return b.args.some((a) => iceMightMatch(a, statOf));
    default:
      break;
  }
  const s = statOf(b.id);
  if (!s) return true;
  if (b.op === "isNull") return !s.noNulls;
  if (b.op === "notNull") return !s.allNull;
  if (s.allNull) return false;
  const nanFree = !iceIsFloat(b.type) || s.noNaN;
  const lo = s.lower, hi = s.upper;
  const has = (/** @type {unknown} */ v) => v !== undefined && v !== null && !(typeof v === "number" && Number.isNaN(v));
  switch (b.op) {
    case "lt":
      if (!has(lo)) return true;
      return iceExact(b.lit) ? iceCompare(lo, b.lit.floor) < 0 : iceCompare(lo, b.lit.floor) <= 0;
    case "lte":
      return !has(lo) || iceCompare(lo, b.lit.floor) <= 0;
    case "gt":
      if (!nanFree || !has(hi)) return true;
      return iceExact(b.lit) ? iceCompare(hi, b.lit.ceil) > 0 : iceCompare(hi, b.lit.ceil) >= 0;
    case "gte":
      if (!nanFree || !has(hi)) return true;
      return iceCompare(hi, b.lit.ceil) >= 0;
    case "eq":
      if (!iceExact(b.lit)) return true;
      if (has(lo) && iceCompare(b.lit.floor, lo) < 0) return false;
      if (has(hi) && iceCompare(b.lit.floor, hi) > 0) return false;
      return true;
    case "in": {
      if (b.lits.length > ICE_IN_LIMIT || b.lits.some((l) => !iceExact(l))) return true;
      return b.lits.some((l) => (!has(lo) || iceCompare(l.floor, lo) >= 0) && (!has(hi) || iceCompare(l.floor, hi) <= 0));
    }
    case "notEq":
      if (!nanFree || !has(lo) || !has(hi) || !iceExact(b.lit)) return true;
      return !(iceCompare(lo, hi) === 0 && iceCompare(lo, b.lit.floor) === 0);
    case "notIn":
      if (!nanFree || !has(lo) || !has(hi) || iceCompare(lo, hi) !== 0) return true;
      return !b.lits.some((l) => iceExact(l) && iceCompare(l.floor, lo) === 0);
    default:
      return true;
  }
}

/**
 * Carries a bound filter over to a partition spec: each leaf on a source column becomes, for every partition field
 * of that column, a leaf on the partition value (ANDed: a file must pass all of them); a leaf no field carries
 * becomes TRUE.
 *
 * @param {IceBound} b
 * @param {IcePartitionField[]} fields
 * @param {IceSchema} schema the schema the spec's source ids are read in
 * @returns {IceBound}
 */
export function iceProjectFilter(b, fields, schema) {
  if (b.op === "true" || b.op === "false") return b;
  if (b.op === "and" || b.op === "or") return { op: b.op, args: b.args.map((a) => iceProjectFilter(a, fields, schema)) };
  const out = [];
  for (const pf of fields) {
    if (pf.sourceId !== b.id) continue;
    const source = schema.byId.get(pf.sourceId);
    if (!source || !pf.transform.known) continue;
    const projected = iceProjectLeaf(b, pf, source.field.type);
    if (projected) out.push(projected);
  }
  if (!out.length) return { op: "true" };
  return out.length === 1 ? out[0] : { op: "and", args: out };
}

/**
 * @param {Exclude<IceBound, { op: "true" | "false" | "and" | "or" }>} b
 * @param {IcePartitionField} pf
 * @param {IceType} sourceType
 * @returns {IceBound | null}
 */
function iceProjectLeaf(b, pf, sourceType) {
  const t = pf.transform;
  if (t.name === "void") return null;
  const type = iceTransformResultType(t, sourceType);
  const id = pf.fieldId;
  if (b.op === "isNull" || b.op === "notNull") return { op: b.op, id, type };
  /** @param {unknown} v */
  const apply = (v) => {
    try {
      return { ok: true, v: iceApplyTransform(t, sourceType, v) };
    } catch {
      return { ok: false, v: null };
    }
  };
  /** @param {IceLit} l */
  const exactly = (l) => {
    if (!iceExact(l)) return null;
    const r = apply(l.floor);
    return r.ok ? { floor: r.v, ceil: r.v } : null;
  };
  if (t.name === "identity") return { ...b, id, type };
  if (b.op === "eq") {
    const lit = exactly(b.lit);
    return lit ? { op: "eq", id, type, lit } : null;
  }
  if (b.op === "in") {
    const lits = [];
    for (const l of b.lits) {
      const lit = exactly(l);
      if (!lit) return null;
      lits.push(lit);
    }
    return { op: "in", id, type, lits };
  }
  if (!iceTransformIsMonotonic(t)) return null;
  if (b.op === "lt" || b.op === "lte") {
    const r = apply(b.lit.floor);
    return r.ok ? { op: "lte", id, type, lit: { floor: r.v, ceil: r.v } } : null;
  }
  if (b.op === "gt" || b.op === "gte") {
    const r = apply(b.lit.ceil);
    return r.ok ? { op: "gte", id, type, lit: { floor: r.v, ceil: r.v } } : null;
  }
  return null;
}

/**
 * The statistics of one exact value (a partition value): its own lower and upper bound.
 *
 * @param {unknown} v
 * @returns {IceStat}
 */
export function iceExactStat(v) {
  if (v === null || v === undefined) return { noNulls: false, allNull: true, noNaN: true };
  const nan = typeof v === "number" && Number.isNaN(v);
  return { lower: nan ? undefined : v, upper: nan ? undefined : v, noNulls: true, allNull: false, noNaN: !nan };
}

/**
 * Collects the field ids a bound filter reads.
 *
 * @param {IceBound} b
 * @param {Set<number>} [into]
 * @returns {Set<number>}
 */
export function iceFilterIds(b, into = new Set()) {
  if (b.op === "and" || b.op === "or") for (const a of b.args) iceFilterIds(a, into);
  else if ("id" in b) into.add(b.id);
  return into;
}
