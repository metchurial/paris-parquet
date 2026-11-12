// What a column is for, and so where it is wanted (corpus-intelligence §6.7's table): an identifier (unique,
// or named like a key), a category (few distinct values), a measure (a number with a range), a time, or free text.
// From what is already known of the column (its type, its distinct count, whether it is unique, its name) and
// nothing read for the purpose; each slot then orders the columns by role.

const RO_KEY_NAME = /^(id|.+_id|.+id|.+_key|.+_code|.+_no|uuid|guid)$/i;
const RO_KEYISH = /(^|_)(id|key|uuid|guid)$/i;

/**
 * A column's role. `type` is the assistant's type name (string, integer, bigint, double, real, decimal(p,s), date,
 * timestamp, time, boolean); `distinct` and `rows` are what is known (estimates welcome, null when not); `unique`
 * true for a key the source declares or the data shows.
 * @param {{ name: string, type?: string | null, distinct?: number | null, rows?: number | null, unique?: boolean }} c
 * @returns {"identifier" | "category" | "measure" | "time" | "text" | "flag" | "other"}
 */
export function columnRole(c) {
  const t = String(c.type || "").toLowerCase();
  const rows = c.rows && c.rows > 0 ? c.rows : null, d = c.distinct ?? null;
  if (t === "boolean") return "flag";
  if (t === "date" || t.startsWith("timestamp") || t === "time") return "time";
  const numeric = /^(integer|bigint|smallint|int|double|real|float|numeric|decimal)/.test(t);
  if (c.unique || (RO_KEYISH.test(c.name) && (numeric || t === "string" || !t))) return "identifier";
  if (rows && d !== null && d >= 0.95 * rows && rows > 20) return numeric && !RO_KEY_NAME.test(c.name) ? "measure" : t === "string" ? "text" : "identifier";
  if (t === "string" || !t) {
    if (d !== null && rows) return d <= Math.max(50, Math.sqrt(rows)) ? "category" : "text";
    return "category";
  }
  if (numeric) return d !== null && d <= 12 && rows && rows > 100 ? "category" : "measure";
  return "other";
}

/** Each role's place in each slot, lower first (corpus-intelligence §6.7); roles not listed go after those listed. */
const RO_ORDER = {
  select: ["category", "time", "measure", "text", "flag", "other", "identifier"],
  where: ["category", "time", "flag", "measure", "text", "other", "identifier"],
  "group-by": ["category", "time", "flag", "text", "other", "measure", "identifier"],
  "order-by": ["time", "measure", "category", "text", "other", "flag", "identifier"],
  sum: ["measure", "other", "category", "time", "identifier"],
  count: ["identifier", "category", "text", "other", "measure", "time"],
};

/**
 * Columns ordered for a slot, stable within a role (the schema's order), each with its role: `select`, `where`,
 * `group-by`, `order-by`, or an aggregate's argument (`sum` for SUM and AVG, `count` for COUNT). `nullShare`, where
 * known, puts a mostly-null column after the others of its role in SELECT.
 * @template {{ name: string, role: string, nullShare?: number }} C
 * @param {C[]} cols
 * @param {string} slot
 * @returns {C[]}
 */
export function rankByRole(cols, slot) {
  const order = RO_ORDER[slot];
  if (!order) return cols.slice();
  const place = (c) => { const i = order.indexOf(c.role); return i < 0 ? order.length : i; };
  return cols.map((c, i) => ({ c, i })).sort((a, b) => place(a.c) - place(b.c) || ((slot === "select" ? (a.c.nullShare || 0) > 0.5 : false) - (slot === "select" ? (b.c.nullShare || 0) > 0.5 : false)) || a.i - b.i).map((x) => x.c);
}

/** Comparison operators best first for a column's role: equality for categories, ranges for numbers and times. */
export function operatorOrder(role) {
  if (role === "category" || role === "flag" || role === "text") return ["=", "IN", "<>", "ILIKE", "LIKE", "IS NULL", "IS NOT NULL"];
  if (role === "measure" || role === "time") return [">=", ">", "<", "<=", "BETWEEN", "=", "<>", "IS NULL", "IS NOT NULL"];
  if (role === "identifier") return ["=", "IN", "IS NULL", "IS NOT NULL", "<>"];
  return [];
}

/** The slot a role ranking serves for an aggregate function's argument, by the function. */
export function aggregateSlot(fn) {
  const f = String(fn || "").toLowerCase();
  if (f === "sum" || f === "avg" || f === "stddev" || f === "variance") return "sum";
  if (f === "count") return "count";
  return null;
}
