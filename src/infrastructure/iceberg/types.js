// Iceberg's types and schemas (table specification, "Schemas and Data Types"), from their JSON form. Every field
// carries an id, and the id is what a column is: a rename keeps it, a drop retires it, an add takes a new one. So a
// schema is indexed by id, and a data file's columns are found by the ids its parquet schema carries, never by name.
//
// Types the page cannot read yet (variant, geometry, geography, and any name it does not know) still parse, so a table
// that has one opens as long as nothing reads that column; reading it is refused with the type's name.
import { IcebergError } from "./json.js";

/**
 * @typedef {{ kind: "primitive", name: string, precision?: number, scale?: number, length?: number, readable: boolean }} IcePrimitive
 * @typedef {{ kind: "struct", fields: IceField[] }} IceStruct
 * @typedef {{ kind: "list", elementId: number, elementRequired: boolean, element: IceType }} IceList
 * @typedef {{ kind: "map", keyId: number, key: IceType, valueId: number, valueRequired: boolean, value: IceType }} IceMap
 * @typedef {IcePrimitive | IceStruct | IceList | IceMap} IceType
 * @typedef {{
 *   id: number,
 *   name: string,
 *   required: boolean,
 *   type: IceType,
 *   doc: string | null,
 *   initialDefault: unknown,
 *   writeDefault: unknown,
 * }} IceField
 * @typedef {{ field: IceField, path: string[], parent: number | null, inRepeated: boolean }} IceFieldEntry
 * @typedef {{
 *   schemaId: number,
 *   struct: IceStruct,
 *   identifierFieldIds: number[],
 *   byId: Map<number, IceFieldEntry>,
 * }} IceSchema
 */

/** Primitive names this page reads. */
const ICE_READABLE = new Set([
  "boolean", "int", "long", "float", "double", "decimal", "date", "time", "timestamp", "timestamptz", "timestamp_ns",
  "timestamptz_ns", "string", "uuid", "fixed", "binary", "unknown",
]);

/**
 * A type from its JSON form.
 *
 * @param {unknown} json
 * @returns {IceType}
 */
export function iceParseType(json) {
  if (typeof json === "string") {
    const s = json.trim();
    let m = /^decimal\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(s);
    if (m) return { kind: "primitive", name: "decimal", precision: Number(m[1]), scale: Number(m[2]), readable: true };
    m = /^fixed\[\s*(\d+)\s*\]$/.exec(s);
    if (m) return { kind: "primitive", name: "fixed", length: Number(m[1]), readable: true };
    /* geometry(crs) and geography(crs, algorithm) keep their parameters out of the name */
    const name = s.replace(/\(.*\)$/, "");
    return { kind: "primitive", name, readable: ICE_READABLE.has(name) };
  }
  if (!json || typeof json !== "object") throw new IcebergError("schema: a type is neither a name nor an object");
  const t = /** @type {Record<string, any>} */ (json);
  if (t.type === "struct") {
    if (!Array.isArray(t.fields)) throw new IcebergError("schema: a struct has no fields");
    return { kind: "struct", fields: t.fields.map(iceParseField) };
  }
  if (t.type === "list") {
    return { kind: "list", elementId: iceInt(t["element-id"], "element-id"), elementRequired: !!t["element-required"], element: iceParseType(t.element) };
  }
  if (t.type === "map") {
    return {
      kind: "map", keyId: iceInt(t["key-id"], "key-id"), key: iceParseType(t.key),
      valueId: iceInt(t["value-id"], "value-id"), valueRequired: !!t["value-required"], value: iceParseType(t.value),
    };
  }
  throw new IcebergError(`schema: unknown nested type ${JSON.stringify(t.type)}`);
}

/**
 * @param {unknown} v
 * @param {string} what
 * @returns {number}
 */
export function iceInt(v, what) {
  const n = typeof v === "bigint" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n)) throw new IcebergError(`metadata: ${what} is not an integer`);
  return n;
}

/**
 * @param {any} f
 * @returns {IceField}
 */
function iceParseField(f) {
  if (!f || typeof f !== "object" || typeof f.name !== "string") throw new IcebergError("schema: a field has no name");
  return {
    id: iceInt(f.id, `the id of field "${f.name}"`),
    name: f.name,
    required: !!f.required,
    type: iceParseType(f.type),
    doc: typeof f.doc === "string" ? f.doc : null,
    initialDefault: f["initial-default"] === undefined ? null : f["initial-default"],
    writeDefault: f["write-default"] === undefined ? null : f["write-default"],
  };
}

/**
 * A schema from its JSON form (a struct with `schema-id` and `identifier-field-ids`), indexed by field id.
 *
 * @param {any} json
 * @returns {IceSchema}
 */
export function iceParseSchema(json) {
  if (!json || json.type !== "struct") throw new IcebergError("schema: not a struct");
  const struct = /** @type {IceStruct} */ (iceParseType({ type: "struct", fields: json.fields }));
  /** @type {Map<number, IceFieldEntry>} */
  const byId = new Map();
  const visit = (/** @type {IceType} */ type, /** @type {string[]} */ path, /** @type {number | null} */ parent, /** @type {boolean} */ inRepeated) => {
    const add = (/** @type {IceField} */ field, /** @type {string[]} */ at, /** @type {boolean} */ repeated) => {
      if (byId.has(field.id)) throw new IcebergError(`schema: field id ${field.id} is used twice`);
      byId.set(field.id, { field, path: at, parent, inRepeated: repeated });
      visit(field.type, at, field.id, repeated);
    };
    if (type.kind === "struct") for (const f of type.fields) add(f, path.concat(f.name), inRepeated);
    if (type.kind === "list") {
      add({ id: type.elementId, name: "element", required: type.elementRequired, type: type.element, doc: null, initialDefault: null, writeDefault: null }, path.concat("element"), true);
    }
    if (type.kind === "map") {
      add({ id: type.keyId, name: "key", required: true, type: type.key, doc: null, initialDefault: null, writeDefault: null }, path.concat("key"), true);
      add({ id: type.valueId, name: "value", required: type.valueRequired, type: type.value, doc: null, initialDefault: null, writeDefault: null }, path.concat("value"), true);
    }
  };
  visit(struct, [], null, false);
  const ids = Array.isArray(json["identifier-field-ids"]) ? json["identifier-field-ids"].map((v) => iceInt(v, "identifier-field-ids")) : [];
  return { schemaId: json["schema-id"] == null ? 0 : iceInt(json["schema-id"], "schema-id"), struct, identifierFieldIds: ids, byId };
}

/**
 * The type's name as the specification writes it, for messages.
 *
 * @param {IceType} t
 * @returns {string}
 */
export function iceTypeName(t) {
  if (t.kind === "primitive") {
    if (t.name === "decimal") return `decimal(${t.precision}, ${t.scale})`;
    if (t.name === "fixed") return `fixed[${t.length}]`;
    return t.name;
  }
  if (t.kind === "list") return `list<${iceTypeName(t.element)}>`;
  if (t.kind === "map") return `map<${iceTypeName(t.key)}, ${iceTypeName(t.value)}>`;
  return `struct<${t.fields.map((f) => f.name + ": " + iceTypeName(f.type)).join(", ")}>`;
}

/**
 * Finds a field by its dotted name, ignoring case where the name is unambiguous (SQL folds unquoted names).
 *
 * @param {IceSchema} schema
 * @param {string} name
 * @returns {IceFieldEntry | null}
 */
export function iceFieldByName(schema, name) {
  let exact = null;
  const folded = [];
  for (const entry of schema.byId.values()) {
    if (entry.inRepeated) continue;
    const full = entry.path.join(".");
    if (full === name) exact = entry;
    else if (full.toLowerCase() === name.toLowerCase()) folded.push(entry);
  }
  if (exact) return exact;
  return folded.length === 1 ? folded[0] : null;
}
