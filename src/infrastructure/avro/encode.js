// Writing values as Avro binary under a schema, compiled once per schema like the decoders. It accepts what the
// decoders give back (so reading and writing a file round-trips) and a little more: a long or a decimal as a number
// or a bigint, a map as a Map or a plain object, a fixed uuid as text or sixteen bytes, and an absent record field as
// its default, or as null when the field may be null.
//
// A union value carries no branch tag, so the first branch the value fits is written: null and undefined fit null; a
// boolean fits boolean; an integer number fits int (in range), then long, float, double; a bigint fits long and
// decimal; a string fits string, a uuid, or an enum that has the symbol; a Uint8Array fits bytes, or fixed of its
// length; an Array fits array; a Map fits map; another object fits a record whose required fields it has, then map.
import { AvroError } from "./binary.js";
import { avroDefaultValue } from "./decode.js";
import { avroDecimalToBytes, avroIsUuidText, avroUuidToBytes } from "./logical.js";
import { avroDescribe } from "./schema.js";

/**
 * @typedef {import("./schema.js").AvroType} AvroType
 * @typedef {import("./schema.js").AvroField} AvroField
 * @typedef {import("./binary.js").AvroSink} AvroSink
 * @typedef {(out: AvroSink, value: any) => void} AvroEncodeFn
 */

class AvroEncoderCompiler {
  constructor() {
    /** @type {Map<AvroType, AvroEncodeFn>} */
    this.encoders = new Map();
  }

  /**
   * @param {AvroType} t
   * @returns {AvroEncodeFn}
   */
  encoder(t) {
    const known = this.encoders.get(t);
    if (known) return known;
    /** @type {AvroEncodeFn | null} */
    let impl = null;
    this.encoders.set(t, (out, v) => /** @type {AvroEncodeFn} */ (impl)(out, v));
    impl = this.build(t);
    this.encoders.set(t, impl);
    return impl;
  }

  /**
   * @param {AvroType} t
   * @returns {AvroEncodeFn}
   */
  build(t) {
    const mismatch = (/** @type {unknown} */ v) => new AvroError(`avro: ${avroShow(v)} is not a value of ${avroDescribe(t)}`);
    switch (t.type) {
      case "null":
        return (_out, v) => {
          if (v !== null && v !== undefined) throw mismatch(v);
        };
      case "boolean":
        return (out, v) => {
          if (typeof v !== "boolean") throw mismatch(v);
          out.boolean(v);
        };
      case "int":
        return (out, v) => out.int(typeof v === "bigint" ? avroBigIntToNumber(v, t) : v);
      case "long":
        return (out, v) => out.long(v);
      case "float":
        return (out, v) => {
          if (typeof v !== "number") throw mismatch(v);
          out.float(v);
        };
      case "double":
        return (out, v) => {
          if (typeof v !== "number") throw mismatch(v);
          out.double(v);
        };
      case "string":
        return (out, v) => {
          if (typeof v !== "string") throw mismatch(v);
          out.string(v);
        };
      case "bytes":
        if (t.logicalType === "decimal") {
          return (out, v) => out.bytesValue(v instanceof Uint8Array ? v : avroDecimalToBytes(v));
        }
        return (out, v) => {
          if (!(v instanceof Uint8Array)) throw mismatch(v);
          out.bytesValue(v);
        };
      case "fixed": {
        const size = /** @type {number} */ (t.size);
        return (out, v) => {
          let bytes = v;
          if (!(v instanceof Uint8Array)) {
            if (t.logicalType === "decimal") bytes = avroDecimalToBytes(v, size);
            else if (t.logicalType === "uuid" && typeof v === "string") bytes = avroUuidToBytes(v);
            else throw mismatch(v);
          }
          if (bytes.length !== size) throw new AvroError(`avro: ${bytes.length} byte(s) given for ${avroDescribe(t)} of size ${size}`);
          out.raw(bytes);
        };
      }
      case "enum": {
        const index = new Map(/** @type {string[]} */ (t.symbols).map((s, i) => [s, i]));
        return (out, v) => {
          const i = index.get(v);
          if (i === undefined) throw mismatch(v);
          out.size(i);
        };
      }
      case "array": {
        const item = this.encoder(/** @type {AvroType} */ (t.items));
        return (out, v) => {
          if (!Array.isArray(v)) throw mismatch(v);
          if (v.length) {
            out.size(v.length);
            for (const x of v) item(out, x);
          }
          out.size(0);
        };
      }
      case "map": {
        const value = this.encoder(/** @type {AvroType} */ (t.values));
        return (out, v) => {
          const entries = v instanceof Map ? [...v.entries()] : avroIsPlainObject(v) ? Object.entries(v) : null;
          if (!entries) throw mismatch(v);
          if (entries.length) {
            out.size(entries.length);
            for (const [k, x] of entries) {
              if (typeof k !== "string") throw new AvroError(`avro: map key ${avroShow(k)} is not a string`);
              out.string(k);
              value(out, x);
            }
          }
          out.size(0);
        };
      }
      case "record": {
        const fields = /** @type {AvroField[]} */ (t.fields).map((f) => ({
          name: f.name,
          encode: this.encoder(f.type),
          fallback: avroFieldFallback(f),
        }));
        return (out, v) => {
          if (!avroIsPlainObject(v)) throw mismatch(v);
          for (const f of fields) {
            let x = Object.hasOwn(v, f.name) ? v[f.name] : undefined;
            if (x === undefined) {
              if (!f.fallback) throw new AvroError(`avro: field "${f.name}" of ${avroDescribe(t)} has no value and no default`);
              x = f.fallback();
            }
            try {
              f.encode(out, x);
            } catch (e) {
              if (e instanceof AvroError && !e.message.includes(" (field ")) e.message += ` (field "${f.name}")`;
              throw e;
            }
          }
        };
      }
      case "union": {
        const branches = /** @type {AvroType[]} */ (t.branches).map((b) => ({ type: b, encode: this.encoder(b) }));
        return (out, v) => {
          for (let i = 0; i < branches.length; i++) {
            if (avroFits(branches[i].type, v)) {
              out.size(i);
              branches[i].encode(out, v);
              return;
            }
          }
          throw mismatch(v);
        };
      }
    }
    throw new AvroError(`avro: cannot write ${avroDescribe(t)}`);
  }
}

/**
 * What an absent field is written as: its default, else null when it may be null, else nothing (an error).
 * @param {AvroField} f
 * @returns {(() => unknown) | null}
 */
function avroFieldFallback(f) {
  if (f.hasDefault) {
    avroDefaultValue(f.type, f.default, true, f.name);
    return () => avroDefaultValue(f.type, f.default, true, f.name);
  }
  if (f.type.type === "null" || (f.type.type === "union" && f.type.branches?.some((b) => b.type === "null"))) return () => null;
  return null;
}

/** @param {unknown} v */
function avroIsPlainObject(v) {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {bigint} v
 * @param {AvroType} t
 */
function avroBigIntToNumber(v, t) {
  if (v < -0x80000000n || v > 0x7fffffffn) throw new AvroError(`avro: ${v} is not a value of ${avroDescribe(t)}`);
  return Number(v);
}

/** @param {unknown} v */
function avroShow(v) {
  if (typeof v === "bigint") return `${v}n`;
  if (v instanceof Uint8Array) return `Uint8Array(${v.length})`;
  if (v instanceof Map) return `Map(${v.size})`;
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s.length > 60 ? `${s.slice(0, 57)}...` : s;
  } catch {
    return String(v);
  }
}

/**
 * Whether a value would be written as this union branch; see the module comment for the order.
 * @param {AvroType} t
 * @param {unknown} v
 * @returns {boolean}
 */
function avroFits(t, v) {
  switch (t.type) {
    case "null":
      return v === null || v === undefined;
    case "boolean":
      return typeof v === "boolean";
    case "int":
      return Number.isInteger(v) && /** @type {number} */ (v) >= -0x80000000 && /** @type {number} */ (v) <= 0x7fffffff;
    case "long":
      return typeof v === "bigint" || Number.isInteger(v);
    case "float":
    case "double":
      return typeof v === "number";
    case "string":
      return typeof v === "string";
    case "bytes":
      return v instanceof Uint8Array || (t.logicalType === "decimal" && typeof v === "bigint");
    case "fixed":
      if (v instanceof Uint8Array) return v.length === t.size;
      if (t.logicalType === "uuid") return avroIsUuidText(v);
      return t.logicalType === "decimal" && typeof v === "bigint";
    case "enum":
      return typeof v === "string" && /** @type {string[]} */ (t.symbols).includes(v);
    case "array":
      return Array.isArray(v);
    case "map":
      return v instanceof Map || avroIsPlainObject(v);
    case "record":
      return avroIsPlainObject(v) && /** @type {AvroField[]} */ (t.fields).every((f) => Object.hasOwn(/** @type {object} */ (v), f.name) || avroFieldFallback(f) !== null);
  }
  return false;
}

/**
 * An encoder for values of a schema.
 * @param {AvroType} schema
 * @returns {AvroEncodeFn}
 */
export function avroCompileEncoder(schema) {
  return new AvroEncoderCompiler().encoder(schema);
}
