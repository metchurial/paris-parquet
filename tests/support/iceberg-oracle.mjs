// Comparing what our Iceberg reader gives with what tests/support/iceberg-interop.py saved: the engine's values put in
// the canonical form the Python side uses (dates as days, timestamps as microseconds, decimals as text, bytes as hex),
// and rows compared as multisets.

/** @param {Uint8Array} b */
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/**
 * One engine value in the oracle's canonical form, for a column of Iceberg type `type`.
 *
 * @param {any} type
 * @param {unknown} v
 * @returns {unknown}
 */
export function canonicalValue(type, v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map((x) => canonicalValue(type, x));
  const name = type && type.kind === "primitive" ? type.name : null;
  switch (name) {
    case "date":
      return Math.round(Number(v) / 86400000);
    case "timestamp":
    case "timestamptz":
      return Math.round(Number(v) * 1000);
    case "binary":
    case "fixed":
      return v instanceof Uint8Array ? hex(v) : hex(new TextEncoder().encode(String(v)));
    case "decimal":
      return String(v);
    case "long":
    case "int":
      return typeof v === "bigint" ? Number(v) : v;
    case "float":
    case "double":
      return Number.isNaN(v) ? "NaN" : v;
    default:
      return v;
  }
}

/**
 * A dataset's rows in canonical form, with its column names.
 *
 * @param {any} dataset
 * @param {any} schema the scan's Iceberg schema
 * @param {{ names: string[], rows: unknown[][] }} read what readAllRows gave
 */
export function canonicalRows(dataset, schema, read) {
  const types = dataset.columns.map((c) => schema.byId.get(c.fieldId)?.field.type ?? null);
  return read.rows.map((r) => r.map((v, i) => canonicalValue(types[i], v)));
}

/**
 * The difference between two multisets of rows, as a short description, or null when they are equal.
 *
 * @param {unknown[][]} ours
 * @param {unknown[][]} theirs
 */
export function rowsDiffer(ours, theirs) {
  const key = (r) => JSON.stringify(r);
  const count = new Map();
  for (const r of theirs) count.set(key(r), (count.get(key(r)) || 0) + 1);
  const extra = [];
  for (const r of ours) {
    const k = key(r);
    const n = count.get(k) || 0;
    if (n) count.set(k, n - 1);
    else extra.push(k);
  }
  const missing = [];
  for (const [k, n] of count) for (let i = 0; i < n; i++) missing.push(k);
  if (!extra.length && !missing.length) return null;
  return `${ours.length} rows against ${theirs.length}; ours only: ${extra.slice(0, 3).join(" ")}; theirs only: ${missing.slice(0, 3).join(" ")}`;
}

/**
 * Whether every row of `part` is in `whole` (as a multiset).
 *
 * @param {unknown[][]} part
 * @param {unknown[][]} whole
 */
export function rowsMissing(part, whole) {
  const count = new Map();
  for (const r of whole) count.set(JSON.stringify(r), (count.get(JSON.stringify(r)) || 0) + 1);
  const missing = [];
  for (const r of part) {
    const k = JSON.stringify(r);
    const n = count.get(k) || 0;
    if (n) count.set(k, n - 1);
    else missing.push(k);
  }
  return missing;
}
