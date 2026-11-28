// Avro schemas from their JSON form into a graph of nodes (specification 1.12, "Schema Declaration", "Names",
// "Logical Types"). A named type is one node however often it is referenced, so a recursive record is a cycle.
// Attributes the specification does not define (Iceberg's field-id, element-id, adjust-to-utc, ...) stay on the node
// in `props`, and the JSON text a file was written with is kept on the root, so writing it back changes nothing.
import { AvroError } from "./binary.js";

const AVRO_PRIMITIVE_TYPES = new Set(["null", "boolean", "int", "long", "float", "double", "bytes", "string"]);
const AVRO_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AVRO_FIELD_KEYS = new Set(["name", "type", "default", "doc", "aliases", "order"]);
const AVRO_TYPE_KEYS = new Set(["type", "name", "namespace", "aliases", "doc", "fields", "symbols", "default", "items", "values", "size", "logicalType", "precision", "scale"]);
const avroParsedRoots = new WeakSet();

/**
 * @typedef {object} AvroField
 * @property {string} name
 * @property {AvroType} type
 * @property {string[]} aliases
 * @property {boolean} hasDefault
 * @property {unknown} default the JSON default, as written in the schema
 * @property {number | undefined} fieldId Iceberg's `field-id`, when the field carries one
 * @property {Record<string, unknown>} props every other attribute of the field
 */

/**
 * @typedef {object} AvroType
 * @property {string} type a primitive name, or record, enum, array, map, fixed, union
 * @property {string} [name] a named type's simple name
 * @property {string} [namespace]
 * @property {string} [fullName]
 * @property {string[]} [aliases] full names
 * @property {AvroField[]} [fields]
 * @property {string[]} [symbols]
 * @property {string} [default] an enum's default symbol
 * @property {AvroType} [items]
 * @property {AvroType} [values]
 * @property {AvroType[]} [branches] a union's branches
 * @property {number} [size]
 * @property {string} [logicalType] set only when the annotation is known and valid for its type
 * @property {number} [precision]
 * @property {number} [scale]
 * @property {Record<string, unknown>} props every other attribute, the invalid or unknown logicalType included
 * @property {string} [json] on a root: the schema's JSON text, written unchanged into files
 */

/**
 * A schema from its JSON text or value. A parsed schema passes through unchanged.
 * @param {string | object | AvroType} input
 * @returns {AvroType}
 */
export function parseAvroSchema(input) {
  if (typeof input === "object" && input !== null && avroParsedRoots.has(/** @type {AvroType} */ (input))) return /** @type {AvroType} */ (input);
  let json = input;
  let text;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
      try {
        json = JSON.parse(trimmed);
      } catch (e) {
        throw new AvroError(`avro: schema is not JSON: ${/** @type {Error} */ (e).message}`);
      }
      text = input;
    } else {
      text = JSON.stringify(input);
    }
  } else {
    text = JSON.stringify(input);
  }
  // Every parse builds fresh nodes, so the root can carry its text without touching another schema.
  const root = avroParseNode(json, "", new Map());
  root.json = text;
  avroParsedRoots.add(root);
  return root;
}

/**
 * A full name from a name and the enclosing namespace: a dotted name is already full.
 * @param {string} name
 * @param {string} namespace
 */
function avroFullName(name, namespace) {
  if (name.includes(".")) return name;
  return namespace ? `${namespace}.${name}` : name;
}

/** @param {string} fullName */
function avroCheckFullName(fullName) {
  for (const part of fullName.split(".")) {
    if (!AVRO_NAME_RE.test(part)) throw new AvroError(`avro: invalid name "${fullName}"`);
  }
  if (AVRO_PRIMITIVE_TYPES.has(fullName)) throw new AvroError(`avro: "${fullName}" is a primitive type and cannot be redefined`);
}

/**
 * @param {Record<string, unknown>} json
 * @param {Set<string>} known
 */
function avroProps(json, known) {
  /** @type {Record<string, unknown>} */
  const props = {};
  for (const [k, v] of Object.entries(json)) if (!known.has(k)) props[k] = v;
  return props;
}

/**
 * @param {unknown} json
 * @param {string} namespace the enclosing namespace
 * @param {Map<string, AvroType>} names the named types defined so far
 * @returns {AvroType}
 */
function avroParseNode(json, namespace, names) {
  if (typeof json === "string") {
    if (AVRO_PRIMITIVE_TYPES.has(json)) return { type: json, props: {} };
    const found = names.get(avroFullName(json, namespace)) ?? names.get(json);
    if (!found) throw new AvroError(`avro: unknown type "${json}"`);
    return found;
  }
  if (Array.isArray(json)) {
    const branches = json.map((b) => avroParseNode(b, namespace, names));
    const seen = new Set();
    for (const b of branches) {
      if (b.type === "union") throw new AvroError("avro: a union may not directly contain a union");
      const key = b.fullName ?? b.type;
      if (seen.has(key)) throw new AvroError(`avro: union holds "${key}" twice`);
      seen.add(key);
    }
    return { type: "union", branches, props: {} };
  }
  if (typeof json !== "object" || json === null) throw new AvroError(`avro: not a schema: ${JSON.stringify(json)}`);
  const obj = /** @type {Record<string, any>} */ (json);
  const type = obj.type;
  if (typeof type !== "string") {
    // {"type": {...}} or {"type": [...]} nests a schema; Java and fastavro accept it.
    if (type === undefined) throw new AvroError(`avro: schema has no type: ${JSON.stringify(json)}`);
    return avroParseNode(type, namespace, names);
  }
  if (AVRO_PRIMITIVE_TYPES.has(type)) {
    /** @type {AvroType} */
    const node = { type, props: avroProps(obj, AVRO_TYPE_KEYS) };
    avroLogical(node, obj);
    return node;
  }
  switch (type) {
    case "record":
    case "error": {
      const node = avroNamed(obj, "record", namespace, names);
      if (!Array.isArray(obj.fields)) throw new AvroError(`avro: record "${node.fullName}" has no fields array`);
      /** @type {AvroField[]} */
      const fields = [];
      const fieldNames = new Set();
      for (const f of obj.fields) {
        if (typeof f !== "object" || f === null || typeof f.name !== "string" || !AVRO_NAME_RE.test(f.name)) {
          throw new AvroError(`avro: record "${node.fullName}" has an invalid field ${JSON.stringify(f)}`);
        }
        if (fieldNames.has(f.name)) throw new AvroError(`avro: record "${node.fullName}" has field "${f.name}" twice`);
        fieldNames.add(f.name);
        const id = f["field-id"];
        fields.push({
          name: f.name,
          type: avroParseNode(f.type, /** @type {string} */ (node.namespace), names),
          aliases: Array.isArray(f.aliases) ? f.aliases.map(String) : [],
          hasDefault: Object.hasOwn(f, "default"),
          default: f.default,
          fieldId: Number.isInteger(id) ? id : undefined,
          props: avroProps(f, AVRO_FIELD_KEYS),
        });
      }
      node.fields = fields;
      return node;
    }
    case "enum": {
      const node = avroNamed(obj, "enum", namespace, names);
      if (!Array.isArray(obj.symbols)) throw new AvroError(`avro: enum "${node.fullName}" has no symbols array`);
      const symbols = obj.symbols.map(String);
      if (new Set(symbols).size !== symbols.length) throw new AvroError(`avro: enum "${node.fullName}" repeats a symbol`);
      for (const s of symbols) if (!AVRO_NAME_RE.test(s)) throw new AvroError(`avro: enum "${node.fullName}" has invalid symbol "${s}"`);
      node.symbols = symbols;
      if (obj.default !== undefined) {
        if (!symbols.includes(obj.default)) throw new AvroError(`avro: enum "${node.fullName}" default "${obj.default}" is not a symbol`);
        node.default = obj.default;
      }
      return node;
    }
    case "fixed": {
      const node = avroNamed(obj, "fixed", namespace, names);
      if (!Number.isInteger(obj.size) || obj.size < 0) throw new AvroError(`avro: fixed "${node.fullName}" has invalid size ${obj.size}`);
      node.size = obj.size;
      avroLogical(node, obj);
      return node;
    }
    case "array": {
      if (obj.items === undefined) throw new AvroError("avro: array has no items");
      return { type: "array", items: avroParseNode(obj.items, namespace, names), props: avroProps(obj, AVRO_TYPE_KEYS) };
    }
    case "map": {
      if (obj.values === undefined) throw new AvroError("avro: map has no values");
      return { type: "map", values: avroParseNode(obj.values, namespace, names), props: avroProps(obj, AVRO_TYPE_KEYS) };
    }
    default:
      return avroParseNode(type, namespace, names);
  }
}

/**
 * Registers a named type before its body is parsed, so the body may refer to it.
 * @param {Record<string, any>} obj
 * @param {string} type
 * @param {string} namespace
 * @param {Map<string, AvroType>} names
 * @returns {AvroType}
 */
function avroNamed(obj, type, namespace, names) {
  if (typeof obj.name !== "string") throw new AvroError(`avro: ${type} has no name`);
  const ns = obj.name.includes(".") ? "" : typeof obj.namespace === "string" ? obj.namespace : namespace;
  const fullName = avroFullName(obj.name, ns);
  avroCheckFullName(fullName);
  if (names.has(fullName)) throw new AvroError(`avro: type "${fullName}" is defined twice`);
  const dot = fullName.lastIndexOf(".");
  /** @type {AvroType} */
  const node = {
    type,
    name: dot < 0 ? fullName : fullName.slice(dot + 1),
    namespace: dot < 0 ? "" : fullName.slice(0, dot),
    fullName,
    aliases: Array.isArray(obj.aliases) ? obj.aliases.map((a) => avroFullName(String(a), dot < 0 ? "" : fullName.slice(0, dot))) : [],
    props: avroProps(obj, AVRO_TYPE_KEYS),
  };
  names.set(fullName, node);
  return node;
}

/**
 * Keeps a logical type only where the specification allows it; anything else reads as its underlying type, which is
 * what the specification asks of an unknown or invalid annotation.
 * @param {AvroType} node
 * @param {Record<string, any>} obj
 */
function avroLogical(node, obj) {
  const lt = obj.logicalType;
  if (typeof lt !== "string") return;
  const t = node.type;
  let ok = false;
  switch (lt) {
    case "decimal": {
      const precision = obj.precision;
      const scale = obj.scale === undefined ? 0 : obj.scale;
      ok = (t === "bytes" || t === "fixed") && Number.isInteger(precision) && precision > 0 && Number.isInteger(scale) && scale >= 0 && scale <= precision;
      if (ok && t === "fixed") ok = precision <= Math.floor(Math.log10(2) * (8 * /** @type {number} */ (node.size) - 1));
      if (ok) {
        node.precision = precision;
        node.scale = scale;
      }
      break;
    }
    case "uuid":
      ok = t === "string" || (t === "fixed" && node.size === 16);
      break;
    case "date":
    case "time-millis":
      ok = t === "int";
      break;
    case "time-micros":
    case "timestamp-millis":
    case "timestamp-micros":
    case "timestamp-nanos":
    case "local-timestamp-millis":
    case "local-timestamp-micros":
    case "local-timestamp-nanos":
      ok = t === "long";
      break;
    case "duration":
      ok = t === "fixed" && node.size === 12;
      break;
  }
  if (ok) node.logicalType = lt;
  else node.props.logicalType = lt;
}

/**
 * The schema's JSON value from its nodes: each named type in full where it first appears, by full name after. Used
 * for a schema built in code; a parsed schema writes the text it came from.
 * @param {AvroType} root
 * @returns {unknown}
 */
export function avroSchemaToJson(root) {
  const written = new Set();
  /** @param {AvroType} node @param {string} namespace */
  const walk = (node, namespace) => {
    if (node.fullName) {
      if (written.has(node.fullName)) return node.namespace === namespace ? node.name : node.fullName;
      written.add(node.fullName);
    }
    /** @type {Record<string, unknown>} */
    let out;
    switch (node.type) {
      case "union":
        return /** @type {AvroType[]} */ (node.branches).map((b) => walk(b, namespace));
      case "record":
        out = { type: "record", name: node.name };
        if (node.namespace !== namespace) out.namespace = node.namespace;
        out.fields = /** @type {AvroField[]} */ (node.fields).map((f) => {
          /** @type {Record<string, unknown>} */
          const field = { name: f.name, type: walk(f.type, /** @type {string} */ (node.namespace)) };
          if (f.hasDefault) field.default = f.default;
          if (f.aliases.length) field.aliases = f.aliases;
          return Object.assign(field, f.props);
        });
        break;
      case "enum":
        out = { type: "enum", name: node.name };
        if (node.namespace !== namespace) out.namespace = node.namespace;
        out.symbols = node.symbols;
        if (node.default !== undefined) out.default = node.default;
        break;
      case "fixed":
        out = { type: "fixed", name: node.name };
        if (node.namespace !== namespace) out.namespace = node.namespace;
        out.size = node.size;
        break;
      case "array":
        out = { type: "array", items: walk(/** @type {AvroType} */ (node.items), namespace) };
        break;
      case "map":
        out = { type: "map", values: walk(/** @type {AvroType} */ (node.values), namespace) };
        break;
      default:
        out = { type: node.type };
    }
    if (node.aliases?.length) out.aliases = node.aliases;
    if (node.logicalType) out.logicalType = node.logicalType;
    if (node.precision !== undefined) out.precision = node.precision;
    if (node.scale !== undefined) out.scale = node.scale;
    Object.assign(out, node.props);
    if (Object.keys(out).length === 1 && AVRO_PRIMITIVE_TYPES.has(node.type)) return node.type;
    return out;
  };
  return walk(root, "");
}

/** @param {AvroType} node */
export function avroDescribe(node) {
  if (node.type === "union") return `union [${/** @type {AvroType[]} */ (node.branches).map(avroDescribe).join(", ")}]`;
  if (node.fullName) return `${node.type} "${node.fullName}"`;
  if (node.type === "array") return `array of ${avroDescribe(/** @type {AvroType} */ (node.items))}`;
  if (node.type === "map") return `map of ${avroDescribe(/** @type {AvroType} */ (node.values))}`;
  return node.type;
}
