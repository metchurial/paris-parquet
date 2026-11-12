// Reading Avro data written with one schema as values of another (specification 1.12, "Schema Resolution"). A writer
// and reader pair compiles once into a tree of closures, so a file's records decode without consulting either schema
// again; reading with the writer's own schema is the pair (writer, writer).
//
// Values: null, boolean, int as number, long as bigint (always, so a field has one JavaScript type whatever its
// size; Iceberg's snapshot ids pass 2^53), float and double as number, bytes and fixed as Uint8Array, string and enum
// as string, array as Array, map as Map (keys are data, so a key such as "__proto__" stays a key), record as a plain
// object in the reader's field order, a union as its branch's value. Decimals become their unscaled bigint and a
// fixed uuid its text, unless `logicalTypes` is false.
//
// Matching a reader field to a writer field: by Iceberg's field-id when both records carry ids, else by name, then by
// the reader field's aliases. Named types match by name or alias where the specification needs a choice, inside a
// union; elsewhere a record, enum or fixed of the other's kind matches whatever its name, as Java's resolving decoder
// does, because Iceberg names its records by field id (r2, r102) and writers disagree on them.
import { AvroError, avroLatin1Bytes } from "./binary.js";
import { avroDecimalFromBytes, avroUuidFromBytes } from "./logical.js";
import { avroDescribe } from "./schema.js";

/** Items of a zero-size type (null, an empty record) are free to encode, so their count alone is bounded. */
const AVRO_MAX_EMPTY_ITEMS = 1 << 24;

/**
 * @typedef {import("./schema.js").AvroType} AvroType
 * @typedef {import("./schema.js").AvroField} AvroField
 * @typedef {import("./binary.js").AvroCursor} AvroCursor
 * @typedef {(c: AvroCursor) => any} AvroDecodeFn
 * @typedef {(c: AvroCursor) => void} AvroSkipFn
 * @typedef {{ logicalTypes?: boolean }} AvroDecodeOptions
 */

class AvroDecoderCompiler {
  /** @param {AvroDecodeOptions} options */
  constructor(options) {
    this.logical = options.logicalTypes !== false;
    /** @type {Map<AvroType, Map<AvroType, AvroDecodeFn>>} */
    this.decoders = new Map();
    /** @type {Map<AvroType, AvroSkipFn>} */
    this.skippers = new Map();
    /** @type {Map<AvroType, number>} */
    this.minimums = new Map();
  }

  /**
   * @param {AvroType} w
   * @param {AvroType} r
   * @returns {AvroDecodeFn}
   */
  decoder(w, r) {
    let byReader = this.decoders.get(w);
    if (!byReader) {
      byReader = new Map();
      this.decoders.set(w, byReader);
    }
    const known = byReader.get(r);
    if (known) return known;
    /** @type {AvroDecodeFn | null} */
    let impl = null;
    // A recursive record reaches itself before its decoder exists; the stub forwards to it once built.
    byReader.set(r, (c) => /** @type {AvroDecodeFn} */ (impl)(c));
    try {
      impl = this.build(w, r);
    } catch (e) {
      byReader.delete(r);
      throw e;
    }
    byReader.set(r, impl);
    return impl;
  }

  /**
   * @param {AvroType} w
   * @param {AvroType} r
   * @returns {AvroDecodeFn}
   */
  build(w, r) {
    if (w.type === "union") {
      const branches = /** @type {AvroType[]} */ (w.branches);
      let readable = 0;
      // A writer branch the reader cannot take is an error only for the records that use it.
      const fns = branches.map((b) => {
        try {
          const fn = this.decoder(b, r);
          readable++;
          return fn;
        } catch (e) {
          const message = /** @type {Error} */ (e).message;
          return () => {
            throw new AvroError(message);
          };
        }
      });
      if (!readable) throw new AvroError(`avro: no branch of writer ${avroDescribe(w)} can be read as ${avroDescribe(r)}`);
      return (c) => {
        const i = c.size();
        const fn = fns[i];
        if (fn === undefined) throw new AvroError(`avro: union index ${i} out of range at offset ${c.pos}`);
        return fn(c);
      };
    }
    if (r.type === "union") {
      const pick = avroPickBranch(w, /** @type {AvroType[]} */ (r.branches));
      if (!pick) throw new AvroError(`avro: writer ${avroDescribe(w)} matches no branch of reader ${avroDescribe(r)}`);
      return this.decoder(w, pick);
    }
    if (w.type !== r.type) return this.promotion(w, r);
    switch (w.type) {
      case "null":
        return () => null;
      case "boolean":
        return (c) => c.boolean();
      case "int":
        return (c) => c.int();
      case "long":
        return (c) => c.long();
      case "float":
        return (c) => c.float();
      case "double":
        return (c) => c.double();
      case "string":
        return (c) => c.string();
      case "bytes":
        if (this.logical && r.logicalType === "decimal") return (c) => avroDecimalFromBytes(c.bytesValue());
        return (c) => c.bytesValue();
      case "fixed": {
        const size = /** @type {number} */ (w.size);
        if (size !== r.size) throw new AvroError(`avro: writer ${avroDescribe(w)} has size ${size}, reader ${avroDescribe(r)} has ${r.size}`);
        if (this.logical && r.logicalType === "decimal") return (c) => avroDecimalFromBytes(c.fixed(size));
        if (this.logical && r.logicalType === "uuid") return (c) => avroUuidFromBytes(c.fixed(size));
        return (c) => c.fixed(size);
      }
      case "enum":
        return this.enumDecoder(w, r);
      case "array": {
        const items = this.decoder(/** @type {AvroType} */ (w.items), /** @type {AvroType} */ (r.items));
        const min = this.minSize(/** @type {AvroType} */ (w.items));
        return (c) => {
          const out = [];
          for (;;) {
            let n = c.size();
            if (n === 0) return out;
            if (n < 0) {
              n = -n;
              c.size();
            }
            avroCheckBlock(c, n, min, out.length);
            for (let i = 0; i < n; i++) out.push(items(c));
          }
        };
      }
      case "map": {
        const values = this.decoder(/** @type {AvroType} */ (w.values), /** @type {AvroType} */ (r.values));
        const min = 1 + this.minSize(/** @type {AvroType} */ (w.values));
        return (c) => {
          const out = new Map();
          let total = 0;
          for (;;) {
            let n = c.size();
            if (n === 0) return out;
            if (n < 0) {
              n = -n;
              c.size();
            }
            avroCheckBlock(c, n, min, total);
            total += n;
            for (let i = 0; i < n; i++) {
              const key = c.string();
              out.set(key, values(c));
            }
          }
        };
      }
      case "record":
        return this.recordDecoder(w, r);
    }
    throw new AvroError(`avro: cannot read ${avroDescribe(w)}`);
  }

  /**
   * @param {AvroType} w
   * @param {AvroType} r
   * @returns {AvroDecodeFn}
   */
  promotion(w, r) {
    const pair = `${w.type}>${r.type}`;
    switch (pair) {
      case "int>long":
        return (c) => BigInt(c.int());
      case "int>float":
        return (c) => Math.fround(c.int());
      case "int>double":
        return (c) => c.int();
      case "long>float":
        return (c) => Math.fround(Number(c.long()));
      case "long>double":
        return (c) => Number(c.long());
      case "float>double":
        return (c) => c.float();
      case "string>bytes":
        return (c) => c.bytesValue();
      case "bytes>string":
        return (c) => c.string();
    }
    throw new AvroError(`avro: writer ${avroDescribe(w)} cannot be read as ${avroDescribe(r)}`);
  }

  /**
   * @param {AvroType} w
   * @param {AvroType} r
   * @returns {AvroDecodeFn}
   */
  enumDecoder(w, r) {
    const readerSymbols = /** @type {string[]} */ (r.symbols);
    const map = /** @type {string[]} */ (w.symbols).map((s) => (readerSymbols.includes(s) ? s : r.default));
    return (c) => {
      const i = c.size();
      if (i < 0 || i >= map.length) throw new AvroError(`avro: enum index ${i} out of range at offset ${c.pos}`);
      const s = map[i];
      if (s === undefined) throw new AvroError(`avro: symbol "${/** @type {string[]} */ (w.symbols)[i]}" is not in reader ${avroDescribe(r)}, which has no default`);
      return s;
    };
  }

  /**
   * @param {AvroType} w
   * @param {AvroType} r
   * @returns {AvroDecodeFn}
   */
  recordDecoder(w, r) {
    const wFields = /** @type {AvroField[]} */ (w.fields);
    const rFields = /** @type {AvroField[]} */ (r.fields);
    const byIds = rFields.some((f) => f.fieldId !== undefined) && wFields.some((f) => f.fieldId !== undefined);
    /** @type {Map<number, number>} writer field index to reader field index */
    const matched = new Map();
    for (const [ri, rf] of rFields.entries()) {
      let wi;
      if (byIds && rf.fieldId !== undefined) {
        wi = wFields.findIndex((f) => f.fieldId === rf.fieldId);
      } else {
        wi = wFields.findIndex((f) => f.name === rf.name);
        if (wi < 0) wi = wFields.findIndex((f) => rf.aliases.includes(f.name));
      }
      if (wi >= 0 && !matched.has(wi)) matched.set(wi, ri);
    }
    const steps = wFields.map((wf, wi) => {
      const ri = matched.get(wi);
      if (ri === undefined) return { ri: -1, fn: this.skipper(wf.type) };
      const rf = rFields[ri];
      try {
        return { ri, fn: this.decoder(wf.type, rf.type) };
      } catch (e) {
        throw new AvroError(`${/** @type {Error} */ (e).message} (field "${rf.name}" of ${avroDescribe(r)})`);
      }
    });
    const taken = new Set(matched.values());
    const fills = [];
    for (const [ri, rf] of rFields.entries()) {
      if (taken.has(ri)) continue;
      if (rf.hasDefault) {
        const logical = this.logical;
        avroDefaultValue(rf.type, rf.default, logical, rf.name);
        fills.push({ ri, make: () => avroDefaultValue(rf.type, rf.default, logical, rf.name) });
      } else if (rf.fieldId !== undefined && rf.type.type === "union" && rf.type.branches?.some((b) => b.type === "null")) {
        // Iceberg reads an optional field absent from an older file as null; its schemas carry no default for it.
        fills.push({ ri, make: () => null });
      } else {
        throw new AvroError(`avro: reader field "${rf.name}" of ${avroDescribe(r)} is not in the writer's record and has no default`);
      }
    }
    const names = rFields.map((f) => f.name);
    const n = names.length;
    const build = avroRecordBuilder(names);
    return (c) => {
      const vals = new Array(n);
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (step.ri < 0) step.fn(c);
        else vals[step.ri] = step.fn(c);
      }
      for (let i = 0; i < fills.length; i++) vals[fills[i].ri] = fills[i].make();
      return build(vals);
    };
  }

  /**
   * Passes over a value without building it: a writer-only field costs only the cursor moves, and an array or map
   * block that states its byte size is skipped in one step.
   * @param {AvroType} w
   * @returns {AvroSkipFn}
   */
  skipper(w) {
    const known = this.skippers.get(w);
    if (known) return known;
    /** @type {AvroSkipFn | null} */
    let impl = null;
    this.skippers.set(w, (c) => /** @type {AvroSkipFn} */ (impl)(c));
    impl = this.buildSkipper(w);
    this.skippers.set(w, impl);
    return impl;
  }

  /**
   * @param {AvroType} w
   * @returns {AvroSkipFn}
   */
  buildSkipper(w) {
    switch (w.type) {
      case "null":
        return () => {};
      case "boolean":
        return (c) => c.skip(1);
      case "int":
      case "long":
      case "enum":
        return (c) => c.skipVarint();
      case "float":
        return (c) => c.skip(4);
      case "double":
        return (c) => c.skip(8);
      case "bytes":
      case "string":
        return (c) => {
          c.skip(c.length());
        };
      case "fixed": {
        const size = /** @type {number} */ (w.size);
        return (c) => c.skip(size);
      }
      case "array":
      case "map": {
        const isMap = w.type === "map";
        const item = this.skipper(/** @type {AvroType} */ (isMap ? w.values : w.items));
        const min = (isMap ? 1 : 0) + this.minSize(/** @type {AvroType} */ (isMap ? w.values : w.items));
        return (c) => {
          let total = 0;
          for (;;) {
            const n = c.size();
            if (n === 0) return;
            if (n < 0) {
              const bytes = c.size();
              if (bytes < 0) throw new AvroError(`avro: negative block size at offset ${c.pos}`);
              c.skip(bytes);
              continue;
            }
            avroCheckBlock(c, n, min, total);
            total += n;
            for (let i = 0; i < n; i++) {
              if (isMap) c.skip(c.length());
              item(c);
            }
          }
        };
      }
      case "record": {
        const fields = /** @type {AvroField[]} */ (w.fields).map((f) => this.skipper(f.type));
        return (c) => {
          for (let i = 0; i < fields.length; i++) fields[i](c);
        };
      }
      case "union": {
        const fns = /** @type {AvroType[]} */ (w.branches).map((b) => this.skipper(b));
        return (c) => {
          const i = c.size();
          const fn = fns[i];
          if (fn === undefined) throw new AvroError(`avro: union index ${i} out of range at offset ${c.pos}`);
          fn(c);
        };
      }
    }
    throw new AvroError(`avro: cannot skip ${avroDescribe(w)}`);
  }

  /**
   * The fewest bytes a value of this type takes, so a block count the remaining bytes cannot hold is caught before
   * the loop runs. A recursive type counts as zero where it meets itself, which only weakens the bound.
   * @param {AvroType} w
   * @returns {number}
   */
  minSize(w) {
    const known = this.minimums.get(w);
    if (known !== undefined) return known;
    this.minimums.set(w, 0);
    let n = 0;
    switch (w.type) {
      case "null":
        n = 0;
        break;
      case "float":
        n = 4;
        break;
      case "double":
        n = 8;
        break;
      case "fixed":
        n = /** @type {number} */ (w.size);
        break;
      case "record":
        for (const f of /** @type {AvroField[]} */ (w.fields)) n += this.minSize(f.type);
        break;
      case "union":
        n = w.branches?.length ? 1 + Math.min(...w.branches.map((b) => this.minSize(b))) : 1;
        break;
      default:
        n = 1;
    }
    this.minimums.set(w, n);
    return n;
  }
}

/**
 * @param {AvroCursor} c
 * @param {number} n the block's item count
 * @param {number} min the fewest bytes one item takes
 * @param {number} before the items already read from earlier blocks
 */
function avroCheckBlock(c, n, min, before) {
  if (min > 0 ? n * min > c.remaining() : before + n > AVRO_MAX_EMPTY_ITEMS) {
    throw new AvroError(`avro: block of ${n} item(s) cannot fit in the ${c.remaining()} byte(s) left at offset ${c.pos}`);
  }
}

/**
 * Plain objects in field order; a field named __proto__ is defined rather than assigned so it stays a field.
 * @param {string[]} names
 * @returns {(vals: unknown[]) => Record<string, unknown>}
 */
function avroRecordBuilder(names) {
  const n = names.length;
  if (names.includes("__proto__")) {
    return (vals) => {
      const o = {};
      for (let i = 0; i < n; i++) Object.defineProperty(o, names[i], { value: vals[i], enumerable: true, writable: true, configurable: true });
      return o;
    };
  }
  return (vals) => {
    /** @type {Record<string, unknown>} */
    const o = {};
    for (let i = 0; i < n; i++) o[names[i]] = vals[i];
    return o;
  };
}

/**
 * Prefer the branch of the same type and name, then of the same type, then one the writer's type promotes to.
 * @param {AvroType} w
 * @param {AvroType[]} branches
 * @returns {AvroType | undefined}
 */
function avroPickBranch(w, branches) {
  const sameType = branches.filter((b) => b.type === w.type);
  if (w.fullName) {
    const named = sameType.find((b) => b.fullName === w.fullName || b.name === w.name || b.aliases?.some((a) => a === w.fullName || a.endsWith(`.${w.name}`) || a === w.name));
    if (named) return named;
  }
  if (sameType.length) return sameType[0];
  const order = AVRO_PROMOTIONS[w.type] ?? [];
  for (const t of order) {
    const b = branches.find((x) => x.type === t);
    if (b) return b;
  }
  return undefined;
}

/** @type {Record<string, string[]>} */
const AVRO_PROMOTIONS = {
  int: ["long", "float", "double"],
  long: ["float", "double"],
  float: ["double"],
  string: ["bytes"],
  bytes: ["string"],
};

/**
 * A field's default from its JSON form (specification 1.12, "default"): bytes and fixed as one byte per code point,
 * a union's value for the first branch it fits.
 * @param {AvroType} type
 * @param {unknown} json
 * @param {boolean} logical
 * @param {string} where the field, for the error message
 * @returns {unknown}
 */
export function avroDefaultValue(type, json, logical, where) {
  const bad = () => new AvroError(`avro: default ${JSON.stringify(json)} of field "${where}" does not fit ${avroDescribe(type)}`);
  switch (type.type) {
    case "null":
      if (json !== null) throw bad();
      return null;
    case "boolean":
      if (typeof json !== "boolean") throw bad();
      return json;
    case "int":
      if (!Number.isInteger(json) || /** @type {number} */ (json) < -0x80000000 || /** @type {number} */ (json) > 0x7fffffff) throw bad();
      return json;
    case "long":
      if (!Number.isInteger(json)) throw bad();
      return BigInt(/** @type {number} */ (json));
    case "float":
    case "double":
      if (typeof json === "number") return type.type === "float" ? Math.fround(json) : json;
      if (json === "NaN") return Number.NaN;
      if (json === "Infinity") return Number.POSITIVE_INFINITY;
      if (json === "-Infinity") return Number.NEGATIVE_INFINITY;
      throw bad();
    case "string":
      if (typeof json !== "string") throw bad();
      return json;
    case "bytes":
    case "fixed": {
      if (typeof json !== "string") throw bad();
      const bytes = avroLatin1Bytes(json);
      if (type.type === "fixed" && bytes.length !== type.size) throw bad();
      if (logical && type.logicalType === "decimal") return avroDecimalFromBytes(bytes);
      if (logical && type.logicalType === "uuid") return avroUuidFromBytes(bytes);
      return bytes;
    }
    case "enum":
      if (typeof json !== "string" || !type.symbols?.includes(json)) throw bad();
      return json;
    case "array":
      if (!Array.isArray(json)) throw bad();
      return json.map((v) => avroDefaultValue(/** @type {AvroType} */ (type.items), v, logical, where));
    case "map": {
      if (typeof json !== "object" || json === null || Array.isArray(json)) throw bad();
      const out = new Map();
      for (const [k, v] of Object.entries(json)) out.set(k, avroDefaultValue(/** @type {AvroType} */ (type.values), v, logical, where));
      return out;
    }
    case "record": {
      if (typeof json !== "object" || json === null || Array.isArray(json)) throw bad();
      const obj = /** @type {Record<string, unknown>} */ (json);
      const fields = /** @type {AvroField[]} */ (type.fields);
      const vals = fields.map((f) => {
        if (Object.hasOwn(obj, f.name)) return avroDefaultValue(f.type, obj[f.name], logical, `${where}.${f.name}`);
        if (f.hasDefault) return avroDefaultValue(f.type, f.default, logical, `${where}.${f.name}`);
        throw bad();
      });
      return avroRecordBuilder(fields.map((f) => f.name))(vals);
    }
    case "union":
      for (const b of /** @type {AvroType[]} */ (type.branches)) {
        try {
          return avroDefaultValue(b, json, logical, where);
        } catch {}
      }
      throw bad();
  }
  throw bad();
}

/**
 * A decoder for data written with `writer`, giving values shaped by `reader` (the writer's own schema by default).
 * @param {AvroType} writer
 * @param {AvroType} [reader]
 * @param {AvroDecodeOptions} [options]
 * @returns {{ decode: AvroDecodeFn, minSize: number }}
 */
export function avroCompileDecoder(writer, reader = writer, options = {}) {
  const compiler = new AvroDecoderCompiler(options);
  return { decode: compiler.decoder(writer, reader), minSize: compiler.minSize(writer) };
}
