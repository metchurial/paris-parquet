/**
 * Which PostgreSQL types the client decodes from their binary form, and what each becomes in a columnar batch.
 * Any other type (arrays, ranges, network types, timetz, money, enums, domains over them, ...) is asked for in text
 * format and arrives as its UTF-8 text, so a new type never breaks a query; it only stays text until it gets a decoder.
 */

/**
 * What a column holds in a batch.
 *
 * - `int32` (int2, int4), `date` (days since 1970-01-01): `Int32Array`
 * - `int64` (int8, oid), `time` (microseconds since midnight), `timestamp` and `timestamptz` (microseconds since
 *   1970-01-01 00:00 UTC; for timestamp, of the wall clock): `BigInt64Array`
 * - `float64` (float4 widened exactly, float8): `Float64Array`
 * - `bool`: `Uint8Array`, 0 or 1
 * - `interval`: microseconds in `values` (`BigInt64Array`), plus `days` and `months` (`Int32Array`)
 * - `text`, `json`, `numeric` (exact decimal text), `uuid` (canonical text), `bytes` (bytea, raw): UTF-8 or raw bytes in
 *   `bytes`, value i at `bytes[offsets[i]..offsets[i+1]]`
 *
 * Infinite dates and timestamps keep the server's sentinels (the largest and smallest int32 or int64) unshifted.
 *
 * @typedef {"int32" | "int64" | "float64" | "bool" | "date" | "time" | "timestamp" | "timestamptz" | "interval" | "text" | "json" | "numeric" | "uuid" | "bytes"} PgKind
 */

/** Type OIDs from the server's catalog (pg_type.dat); they are fixed across versions. */
export const PG_OID = Object.freeze({
  bool: 16, bytea: 17, char: 18, name: 19, int8: 20, int2: 21, int4: 23, text: 25, oid: 26, json: 114, xml: 142,
  float4: 700, float8: 701, unknown: 705, bpchar: 1042, varchar: 1043, date: 1082, time: 1083, timestamp: 1114,
  timestamptz: 1184, interval: 1186, numeric: 1700, uuid: 2950, jsonb: 3802,
});

/**
 * How each binary-decoded type is read: its kind and the decoder's code (the switch in batch.js).
 * @type {Map<number, { kind: PgKind, code: number }>}
 */
export const PG_BINARY_TYPES = new Map([
  [PG_OID.bool, { kind: "bool", code: 1 }],
  [PG_OID.int2, { kind: "int32", code: 2 }],
  [PG_OID.int4, { kind: "int32", code: 3 }],
  [PG_OID.date, { kind: "date", code: 4 }],
  [PG_OID.int8, { kind: "int64", code: 5 }],
  [PG_OID.oid, { kind: "int64", code: 6 }],
  [PG_OID.time, { kind: "time", code: 5 }],
  [PG_OID.timestamp, { kind: "timestamp", code: 7 }],
  [PG_OID.timestamptz, { kind: "timestamptz", code: 7 }],
  [PG_OID.float4, { kind: "float64", code: 8 }],
  [PG_OID.float8, { kind: "float64", code: 9 }],
  [PG_OID.interval, { kind: "interval", code: 10 }],
  [PG_OID.text, { kind: "text", code: 20 }],
  [PG_OID.varchar, { kind: "text", code: 20 }],
  [PG_OID.bpchar, { kind: "text", code: 20 }],
  [PG_OID.name, { kind: "text", code: 20 }],
  [PG_OID.json, { kind: "json", code: 20 }],
  [PG_OID.bytea, { kind: "bytes", code: 20 }],
  [PG_OID.jsonb, { kind: "json", code: 21 }],
  [PG_OID.numeric, { kind: "numeric", code: 22 }],
  [PG_OID.uuid, { kind: "uuid", code: 23 }],
]);

/** The decoder code of a column requested in text format: its bytes as they come. */
export const PG_TEXT_CODE = 20;

/** Whether a type is decoded from binary; every other type is requested as text. */
export function pgIsBinaryType(oid) {
  return PG_BINARY_TYPES.has(oid);
}
