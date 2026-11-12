/**
 * PostgreSQL's types as the engine's (P8, decision 5): a column's reader spec from its type, and the one adapter from the
 * protocol client's columnar batches (src/page/infrastructure/postgres/batch.js) to the engine's values. The engine holds
 * integers as numbers (BigInt past 2^53), decimals as their exact text, dates and times as milliseconds, intervals as
 * { months, days, ms }; this is the only place a batch becomes those.
 */

import { PG_OID } from "../postgres/index.js";

/** PostgreSQL's infinite date and timestamp sentinels, which the client keeps unshifted. */
const PGS_DATE_INF = 0x7fffffff;
const PGS_TS_INF = 9223372036854775807n;
const PGS_DAY_MS = 86400000;
const pgsDecoder = new TextDecoder("utf-8", { fatal: false });

/**
 * A numeric typmod as its precision and scale, or null for a numeric without them (or with a negative scale, which the
 * engine has no type for, so its values are taken as they come).
 * @param {number} typmod
 * @returns {{ precision: number, scale: number } | null}
 */
export function pgsNumericModifier(typmod) {
  if (typmod < 4) return null;
  const v = typmod - 4;
  const precision = (v >> 16) & 0xffff;
  /* PostgreSQL 15 and later keep an 11-bit signed scale */
  const scale = ((v & 0x7ff) ^ 1024) - 1024;
  return scale < 0 ? null : { precision, scale };
}

/**
 * The engine's reader spec for a column of a PostgreSQL type: what specToType (src/page/application/engine/expressions/core.js) turns into the
 * engine's SQL type, what the budget prices, and what Save writes. A domain is described by its base type; any type
 * the client reads as text (arrays, ranges, network types, enums, ...) is a string of PostgreSQL's text form.
 *
 * @param {number} oid the type (a domain's base type)
 * @param {number} typmod
 * @param {string} [typeName] format_type's text, which labels a type read as text
 * @returns {{ kind: string, label: string, physical: string, convert: (v: unknown) => unknown, sub?: string, utc?: boolean, decimal?: boolean, free?: boolean, precision?: number, scale?: number, interval?: boolean }}
 */
export function pgSourceSpec(oid, typmod, typeName) {
  const id = (v) => v;
  switch (oid) {
    case PG_OID.bool: return { kind: "bool", label: "boolean", physical: "BOOLEAN", convert: id };
    case PG_OID.int2: return { kind: "number", label: "int16", physical: "INT32", convert: id };
    case PG_OID.int4: return { kind: "number", label: "int32", physical: "INT32", convert: id };
    case PG_OID.int8: return { kind: "number", label: "int64", physical: "INT64", convert: id };
    case PG_OID.oid: return { kind: "number", label: "int64", physical: "INT64", convert: id };
    case PG_OID.float4: return { kind: "number", label: "float", physical: "FLOAT", convert: id };
    case PG_OID.float8: return { kind: "number", label: "double", physical: "DOUBLE", convert: id };
    case PG_OID.numeric: {
      const m = pgsNumericModifier(typmod);
      if (!m) return { kind: "number", label: "numeric", physical: "FIXED_LEN_BYTE_ARRAY", decimal: true, free: true, convert: id };
      return { kind: "number", label: "decimal(" + m.precision + "," + m.scale + ")", physical: m.precision <= 9 ? "INT32" : m.precision <= 18 ? "INT64" : "FIXED_LEN_BYTE_ARRAY",
        decimal: true, precision: m.precision, scale: m.scale, convert: id };
    }
    case PG_OID.date: return { kind: "temporal", sub: "date", label: "date", physical: "INT32", convert: id };
    case PG_OID.time: return { kind: "temporal", sub: "time", label: "time[us]", physical: "INT64", convert: id };
    case PG_OID.timestamp: return { kind: "temporal", sub: "timestamp", utc: false, label: "timestamp[us]", physical: "INT64", convert: id };
    case PG_OID.timestamptz: return { kind: "temporal", sub: "timestamp", utc: true, label: "timestamp[us, UTC]", physical: "INT64", convert: id };
    case PG_OID.interval: return { kind: "string", label: "interval", physical: "BYTE_ARRAY", interval: true, convert: id };
    case PG_OID.bytea: return { kind: "binary", label: "binary", physical: "BYTE_ARRAY", convert: id };
    case PG_OID.json: case PG_OID.jsonb: return { kind: "string", label: "json", physical: "BYTE_ARRAY", convert: id };
    case PG_OID.uuid: return { kind: "string", label: "uuid", physical: "BYTE_ARRAY", convert: id };
    case PG_OID.text: case PG_OID.varchar: case PG_OID.bpchar: case PG_OID.name: case PG_OID.char:
      return { kind: "string", label: "string", physical: "BYTE_ARRAY", convert: id };
    default: return { kind: "string", label: typeName || "text", physical: "BYTE_ARRAY", convert: id };
  }
}

/**
 * The text of value i of a text-like batch column. Short ASCII values, most of them, are built from their bytes, which
 * is several times quicker than a decoder call and makes a string of its own: a slice of one big decoded string would
 * keep the whole batch alive for as long as any one value of it is held.
 */
function pgsTextAt(bytes, from, to) {
  const len = to - from;
  if (len === 0) return "";
  if (len <= 64) {
    let ascii = true;
    for (let i = from; i < to; i++) if (bytes[i] > 127) { ascii = false; break; }
    if (ascii) return String.fromCharCode.apply(null, bytes.subarray(from, to));
  }
  return pgsDecoder.decode(bytes.subarray(from, to));
}

/** A decimal's text, refused when it is one of numeric's non-numbers, which no engine decimal can hold. */
function pgsDecimalAt(bytes, from, to, name) {
  const s = pgsTextAt(bytes, from, to);
  if (s === "NaN" || s === "Infinity" || s === "-Infinity") {
    throw new Error("column " + name + " holds numeric " + s + ", which the engine's decimals cannot hold; cast it to double precision in the query");
  }
  return s;
}

/**
 * One batch column as the engine's values, NULLs as null: the one place a protocol batch becomes rows.
 *
 * @param {import("../postgres/batch.js").PgColumn} col
 * @returns {unknown[]}
 */
export function pgsColumnValues(col) {
  const n = col.length, out = new Array(n), valid = col.validity;
  const has = (i) => (valid[i >> 3] & (1 << (i & 7))) !== 0;
  const v = col.values;
  switch (col.kind) {
    case "int32":
    case "float64":
      for (let i = 0; i < n; i++) out[i] = has(i) ? v[i] : null;
      return out;
    case "bool":
      for (let i = 0; i < n; i++) out[i] = has(i) ? v[i] === 1 : null;
      return out;
    case "int64":
      for (let i = 0; i < n; i++) {
        if (!has(i)) { out[i] = null; continue; }
        const b = v[i];
        out[i] = b >= -9007199254740991n && b <= 9007199254740991n ? Number(b) : b;
      }
      return out;
    case "date":
      for (let i = 0; i < n; i++) {
        if (!has(i)) { out[i] = null; continue; }
        const d = v[i];
        out[i] = d === PGS_DATE_INF ? Infinity : d === -PGS_DATE_INF - 1 ? -Infinity : d * PGS_DAY_MS;
      }
      return out;
    case "time":
    case "timestamp":
    case "timestamptz":
      for (let i = 0; i < n; i++) {
        if (!has(i)) { out[i] = null; continue; }
        const t = v[i];
        out[i] = t === PGS_TS_INF ? Infinity : t === -PGS_TS_INF - 1n ? -Infinity : Number(t) / 1000;
      }
      return out;
    case "interval":
      for (let i = 0; i < n; i++) out[i] = has(i) ? { months: col.months[i], days: col.days[i], ms: Number(v[i]) / 1000 } : null;
      return out;
    case "bytes":
      for (let i = 0; i < n; i++) out[i] = has(i) ? col.bytes.slice(col.offsets[i], col.offsets[i + 1]) : null;
      return out;
    case "numeric":
      for (let i = 0; i < n; i++) out[i] = has(i) ? pgsDecimalAt(col.bytes, col.offsets[i], col.offsets[i + 1], col.name) : null;
      return out;
    default:
      for (let i = 0; i < n; i++) out[i] = has(i) ? pgsTextAt(col.bytes, col.offsets[i], col.offsets[i + 1]) : null;
      return out;
  }
}

/**
 * Bytes one value of a column of this spec takes in a batch on the wire, roughly: what a page's size is planned from
 * when pg_stats has no average width for it (pg_stats is sampled; it plans, and never prunes).
 * @param {{ kind: string, decimal?: boolean }} spec
 * @returns {number}
 */
export function pgsWireWidth(spec) {
  if (spec.kind === "bool") return 1;
  if (spec.kind === "number") return spec.decimal ? 12 : 8;
  if (spec.kind === "temporal") return 8;
  return 24;
}
