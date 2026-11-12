// A filter evaluated exactly, row by row, for DELETE: a row is deleted only where the filter is TRUE under SQL's
// three-valued logic (NULL is not TRUE), with PostgreSQL's NaN (equal to itself, above every number).
//
// The pruning binder (expression.js) may turn what it cannot judge into TRUE, because reading a file too many costs
// nothing there; here that would delete rows. So this binder refuses instead: a literal that does not convert to the
// column's type exactly, or a column that is not a primitive, is an error, never a guess.
import { IcebergError } from "./json.js";
import { iceFieldByName } from "./types.js";
import { iceCompare, iceLiteral } from "./values.js";

/**
 * @typedef {import("./types.js").IceSchema} IceSchema
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {{ floor: unknown, ceil: unknown }} IceLit
 * @typedef {{ op: "true" | "false" } | { op: "and" | "or", args: IceRowFilter[] }
 *   | { op: "eq" | "notEq" | "lt" | "lte" | "gt" | "gte", id: number, lit: IceLit }
 *   | { op: "in" | "notIn", id: number, lits: IceLit[], hasNull: boolean }
 *   | { op: "isNull" | "notNull", id: number }} IceRowFilter
 */

const ICE_ROW_OPS = {
  "=": "eq", "==": "eq", eq: "eq", "!=": "notEq", "<>": "notEq", notEq: "notEq", "<": "lt", lt: "lt", "<=": "lte", lte: "lte",
  ">": "gt", gt: "gt", ">=": "gte", gte: "gte", in: "in", "not in": "notIn", notIn: "notIn", "is null": "isNull", isNull: "isNull",
  "is not null": "notNull", notNull: "notNull", and: "and", or: "or", not: "not", true: "true", false: "false",
};
const ICE_ROW_NEGATE = { eq: "notEq", notEq: "eq", lt: "gte", gte: "lt", lte: "gt", gt: "lte", in: "notIn", notIn: "in", isNull: "notNull", notNull: "isNull" };

/**
 * Binds a filter (the plain-data form expression.js describes) to a schema for exact evaluation. NOT is pushed to the
 * leaves (NOT (x < 5) is x >= 5, NOT (x IN …) is x NOT IN …), which keeps three-valued logic: both sides are NULL for
 * the same rows.
 *
 * @param {any} expr
 * @param {IceSchema} schema
 * @returns {IceRowFilter}
 */
export function iceBindRowFilter(expr, schema) {
  return iceBindRow(expr, schema, false);
}

/**
 * @param {any} e
 * @param {IceSchema} schema
 * @param {boolean} negate
 * @returns {IceRowFilter}
 */
function iceBindRow(e, schema, negate) {
  if (!e || typeof e !== "object") throw new IcebergError("filter: a node is not an object", "invalid");
  const op = /** @type {string | undefined} */ (ICE_ROW_OPS[/** @type {keyof typeof ICE_ROW_OPS} */ (String(e.op))]);
  if (!op) throw new IcebergError(`filter: unknown operator ${JSON.stringify(e.op)}`, "invalid");
  if (op === "true" || op === "false") return { op: (op === "true") !== negate ? "true" : "false" };
  if (op === "not") return iceBindRow(e.arg ?? (Array.isArray(e.args) ? e.args[0] : null), schema, !negate);
  if (op === "and" || op === "or") {
    if (!Array.isArray(e.args) || !e.args.length) throw new IcebergError(`filter: ${op} needs arguments`, "invalid");
    return { op: (op === "and") !== negate ? "and" : "or", args: e.args.map((/** @type {any} */ a) => iceBindRow(a, schema, negate)) };
  }
  const name = typeof e.ref === "string" ? e.ref : e.ref && typeof e.ref.name === "string" ? e.ref.name : null;
  if (!name) throw new IcebergError(`filter: ${e.op} names no column`, "invalid");
  const entry = iceFieldByName(schema, name);
  if (!entry) throw new IcebergError(`filter: no column ${JSON.stringify(name)}`, "invalid");
  const type = entry.field.type, id = entry.field.id;
  if (type.kind !== "primitive") throw new IcebergError(`filter: column ${name} is not a single value, and a delete cannot compare it`, "unsupported");
  const leaf = negate ? /** @type {string} */ (ICE_ROW_NEGATE[/** @type {keyof typeof ICE_ROW_NEGATE} */ (op)]) : op;
  if (leaf === "isNull" || leaf === "notNull") return { op: leaf, id };
  const lit = (/** @type {unknown} */ v) => {
    const l = iceLiteral(type, v);
    if (!l) throw new IcebergError(`filter: ${JSON.stringify(typeof v === "bigint" ? String(v) : v)} is not a value of column ${name} (${type.name}); a delete compares exactly`, "invalid");
    return l;
  };
  if (leaf === "in" || leaf === "notIn") {
    if (!Array.isArray(e.values)) throw new IcebergError(`filter: ${e.op} needs values`, "invalid");
    const hasNull = e.values.some((/** @type {unknown} */ v) => v === null || v === undefined);
    return { op: /** @type {"in" | "notIn"} */ (leaf), id, lits: e.values.filter((/** @type {unknown} */ v) => v !== null && v !== undefined).map(lit), hasNull };
  }
  /* x = NULL is never TRUE, and neither is its negation */
  if (e.value === null || e.value === undefined) return { op: "false" };
  return { op: /** @type {any} */ (leaf), id, lit: lit(e.value) };
}

/**
 * Orders a value against a literal bound, NaN above every number and equal to itself.
 * @param {unknown} v @param {unknown} b
 */
function iceRowCompare(v, b) {
  const vn = typeof v === "number" && Number.isNaN(v), bn = typeof b === "number" && Number.isNaN(b);
  if (vn || bn) return vn && bn ? 0 : vn ? 1 : -1;
  return iceCompare(v, b);
}

/**
 * The filter's value for one row: true, false, or null (unknown).
 *
 * @param {IceRowFilter} f
 * @param {(id: number) => unknown} rowValue the row's value of a field, in Iceberg's form (values.js)
 * @returns {boolean | null}
 */
export function iceEvalRowFilter(f, rowValue) {
  switch (f.op) {
    case "true": return true;
    case "false": return false;
    case "and": {
      let out = /** @type {boolean | null} */ (true);
      for (const a of f.args) {
        const r = iceEvalRowFilter(a, rowValue);
        if (r === false) return false;
        if (r === null) out = null;
      }
      return out;
    }
    case "or": {
      let out = /** @type {boolean | null} */ (false);
      for (const a of f.args) {
        const r = iceEvalRowFilter(a, rowValue);
        if (r === true) return true;
        if (r === null) out = null;
      }
      return out;
    }
    case "isNull": return rowValue(f.id) === null;
    case "notNull": return rowValue(f.id) !== null;
    default: break;
  }
  const v = rowValue(/** @type {any} */ (f).id);
  if (v === null || v === undefined) return null;
  /* a literal between two values of the type (2.5 for an int) has floor < ceil: nothing equals it, and the order
     against it is the order against ceil from below and floor from above */
  const eq = (/** @type {IceLit} */ l) => iceRowCompare(l.floor, l.ceil) === 0 && iceRowCompare(v, l.floor) === 0;
  switch (f.op) {
    case "eq": return eq(f.lit);
    case "notEq": return !eq(f.lit);
    case "lt": return iceRowCompare(v, f.lit.ceil) < 0;
    case "lte": return iceRowCompare(v, f.lit.floor) <= 0;
    case "gt": return iceRowCompare(v, f.lit.floor) > 0;
    case "gte": return iceRowCompare(v, f.lit.ceil) >= 0;
    case "in": {
      if (f.lits.some(eq)) return true;
      return f.hasNull ? null : false;
    }
    case "notIn": {
      if (f.lits.some(eq)) return false;
      return f.hasNull ? null : true;
    }
    default:
      throw new IcebergError(`filter: cannot evaluate ${/** @type {any} */ (f).op}`, "invalid");
  }
}

/**
 * The field ids a bound row filter reads.
 * @param {IceRowFilter} f
 * @param {Set<number>} [into]
 */
export function iceRowFilterIds(f, into = new Set()) {
  if (f.op === "and" || f.op === "or") for (const a of f.args) iceRowFilterIds(a, into);
  else if ("id" in f) into.add(f.id);
  return into;
}
