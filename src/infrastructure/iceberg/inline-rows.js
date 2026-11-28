// Inline rows as Avro records (P11, decision 2): a row written to a shared table since the last flush is kept in the table
// store as one Avro record of the table's schema, encoded with our own Avro code. Avro keeps every Iceberg type's exact
// value (a long past 2^53, a decimal's unscaled integer, a timestamp's microseconds), and the record's fields carry
// their Iceberg field ids, as Iceberg's own Avro files do.
//
// Rows go in and come out in the form the data file writer takes (write-files.js): a column of values per field id.
// A record is read with the schema it was written with and its values are matched to the reading schema by field id,
// so a column added later reads as its initial default (or null), a dropped one is not read, and an int widened to a
// long reads as a long.
import { decodeAvroDatum, encodeAvroDatum, parseAvroSchema } from "../avro/index.js";
import { IcebergError } from "./json.js";
import { iceAvroName, iceAvroType } from "./manifest-write.js";
import { iceTypeName } from "./types.js";
import { iceValueFromJson } from "./values.js";

/**
 * @typedef {import("./types.js").IceSchema} IceSchema
 * @typedef {import("./types.js").IceField} IceField
 * @typedef {import("../../domain/lake/inline-part.js").InlineRow} InlineRow
 * @typedef {{ n: number, values: Map<number, unknown[]> }} IceRows
 */

/**
 * The Avro record a row of this schema is written as: one field per column, named as Iceberg names Avro fields and
 * carrying its field id, optional ones a union with null. A uuid is its sixteen bytes, as the data file writer takes it.
 *
 * @param {IceSchema} schema
 * @returns {{ avro: any, fields: { id: number, name: string, field: IceField }[] }}
 */
function iceInlineRecord(schema) {
  const fields = schema.struct.fields.map((field) => {
    if (field.type.kind !== "primitive") throw new IcebergError(`column ${field.name} is ${iceTypeName(field.type)}; inline rows hold flat tables only, as the data file writer does`, "unsupported");
    return { id: field.id, name: iceAvroName(field.name), field };
  });
  const avro = {
    type: "record",
    name: "inline_row_" + schema.schemaId,
    fields: fields.map(({ id, name, field }) => {
      const type = iceAvroType(field.type, name);
      if (typeof type === "object" && type.logicalType === "uuid") delete type.logicalType;
      return field.required ? { name, type, "field-id": id } : { name, type: ["null", type], default: null, "field-id": id };
    }),
  };
  return { avro: parseAvroSchema(avro), fields };
}

/**
 * Rows as inline records of the schema they were made for (iceRowsFromRelation's form).
 *
 * @param {IceSchema} schema
 * @param {IceRows} rows
 * @returns {{ schemaId: number, record: Uint8Array }[]}
 */
export function iceEncodeInlineRows(schema, rows) {
  const { avro, fields } = iceInlineRecord(schema);
  const out = new Array(rows.n);
  for (let r = 0; r < rows.n; r++) {
    /** @type {Record<string, unknown>} */
    const record = {};
    for (const { id, name } of fields) {
      const column = rows.values.get(id);
      record[name] = column ? (column[r] ?? null) : null;
    }
    out[r] = { schemaId: schema.schemaId, record: encodeAvroDatum(avro, record) };
  }
  return out;
}

/**
 * Inline rows as columns of the reading schema, in the order given. Each record is read with the schema it was
 * written with (`schemas`, the table's schemas by id) and matched to `schema` by field id.
 *
 * @param {Map<number, IceSchema>} schemas
 * @param {IceSchema} schema the reading schema
 * @param {InlineRow[]} rows
 * @returns {IceRows}
 */
export function iceDecodeInlineRows(schemas, schema, rows) {
  const n = rows.length;
  /** @type {Map<number, unknown[]>} */
  const values = new Map(schema.struct.fields.map((f) => [f.id, new Array(n).fill(null)]));
  /** @type {Map<number, ReturnType<typeof iceInlineRecord>>} */
  const written = new Map();
  for (let r = 0; r < n; r++) {
    const row = rows[r];
    let w = written.get(row.schemaId);
    if (!w) {
      const s = schemas.get(row.schemaId);
      if (!s) throw new IcebergError(`an inline row was written with schema ${row.schemaId}, which the table does not have`);
      w = iceInlineRecord(s);
      written.set(row.schemaId, w);
    }
    const record = /** @type {Record<string, unknown>} */ (decodeAvroDatum(w.avro, row.record));
    for (const { id, name, field } of w.fields) {
      const column = values.get(id);
      if (column) column[r] = iceWiden(schema.byId.get(id)?.field.type, field.type, record[name]);
    }
  }
  /* a column added after a row was written reads as its initial default */
  for (const f of schema.struct.fields) {
    if (f.initialDefault == null) continue;
    const column = /** @type {unknown[]} */ (values.get(f.id));
    const fill = iceValueFromJson(f.type, f.initialDefault);
    for (let r = 0; r < n; r++) {
      const s = schemas.get(rows[r].schemaId);
      if (s && !s.byId.has(f.id)) column[r] = fill;
    }
  }
  return { n, values };
}

/**
 * A value written as one type, read as the type the column has now: Iceberg widens int to long and float to double.
 *
 * @param {any} now
 * @param {any} was
 * @param {unknown} v
 */
function iceWiden(now, was, v) {
  if (v === null || v === undefined) return null;
  if (now && now.name === "long" && was.name === "int") return BigInt(/** @type {number} */ (v));
  return v;
}
