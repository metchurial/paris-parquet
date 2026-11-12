// Writing an Iceberg table's data files and position-delete files (format version 2; version 3's deletes are deletion
// vectors, puffin.js) with the page's parquet writer.
//
// Rows arrive in the engine's form (a relation: `{ n, cols: [{ name, type, rows }] }`, dates and timestamps as
// milliseconds, decimals as text) and are turned into Iceberg's values once, by field: those values decide the
// partition a row goes to, the file's column bounds and counts, and what the parquet writer is handed. Every leaf of a
// data file carries its field id, which is how any reader (ours, PyIceberg, Spark) finds a column after a rename.
//
// Rows are buffered per partition and written out file by file: a partition whose rows reach the target size is
// written and let go, and when everything buffered passes the buffer limit the largest partition goes first. So a
// write holds at most about the buffer limit plus one file's bytes, however big the result is. Every file is put
// create-only under the table's location, so a write that fails or loses its commit leaves only orphans.
import { ICE_FILE_PATH_ID, ICE_POS_ID } from "./deletes.js";
import { IcebergError } from "./json.js";
import { iceApplyTransform, iceCivilFromDays } from "./transforms.js";
import { iceTypeName } from "./types.js";
import { iceBigEndianInt, iceCompare, iceEncodeValue } from "./values.js";

/**
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {import("./types.js").IceSchema} IceSchema
 * @typedef {import("./types.js").IceField} IceField
 * @typedef {import("./metadata.js").IceTableMetadata} IceTableMetadata
 * @typedef {import("./manifest-write.js").IceDataFileRecord} IceDataFileRecord
 * @typedef {{ name: string, type: any, rows: ArrayLike<unknown> }} IceEngineColumn
 * @typedef {{ n: number, cols: IceEngineColumn[] }} IceEngineRelation
 * @typedef {{
 *   readAll: (location: string) => Promise<Uint8Array>,
 *   open: (location: string, size?: number) => Promise<any>,
 *   put: (location: string, bytes: Uint8Array) => Promise<void>,
 * }} IceWriteIO file access that can also create files (never replace one)
 * @typedef {{
 *   write: (relation: any, options: any, sink: { write(bytes: Uint8Array): void, close?(): void }) => Promise<any>,
 * }} IceParquetWriter the page's parquet writer (src/page/infrastructure/parquet/write.js's pwWrite), handed in
 */

const ICE_MS_PER_DAY = 86400000;
/** How many code points of a string bound are kept, as Java's default metrics mode `truncate(16)` keeps. */
const ICE_BOUND_CHARS = 16;

/**
 * The Iceberg type a column of an engine type is stored as. What has no faithful Iceberg form (intervals, arrays,
 * a column of nothing but NULL, whose type nobody said) is refused by name.
 *
 * @param {any} t the engine's type ({ t, p?, s?, utc? })
 * @param {string} column for the message
 * @returns {IceType}
 */
export function iceTypeFromEngine(t, column) {
  const prim = (/** @type {string} */ name, extra = {}) => /** @type {IceType} */ ({ kind: "primitive", name, readable: true, ...extra });
  switch (t && t.t) {
    case "boolean": return prim("boolean");
    case "smallint": case "int": return prim("int");
    case "bigint": return prim("long");
    case "float": return prim("float");
    case "double": return prim("double");
    case "decimal":
      if (!(t.p >= 1 && t.p <= 38)) throw new IcebergError(`column ${column} is DECIMAL(${t.p},${t.s}); Iceberg holds a precision of 1 to 38`, "unsupported");
      return prim("decimal", { precision: t.p, scale: t.s });
    case "string": return prim("string");
    case "date": return prim("date");
    case "time": return prim("time");
    case "timestamp": return prim(t.utc ? "timestamptz" : "timestamp");
    case "binary": return prim("binary");
    case "null":
      throw new IcebergError(`column ${column} holds only NULL and has no type; CAST it to the type it should have`, "unsupported");
    default:
      throw new IcebergError(`column ${column} is ${t && t.t ? String(t.t).toUpperCase() : "of no known type"}, which an Iceberg table cannot hold; CAST it first`, "unsupported");
  }
}

/** @param {unknown} v */
const iceIsNullish = (v) => v === null || v === undefined;

/**
 * An exact decimal as its unscaled integer at `scale`, rounded half away from zero as PostgreSQL's numeric(p, s)
 * assignment rounds.
 *
 * @param {unknown} v text, number or bigint
 * @param {number} scale
 * @returns {bigint}
 */
export function iceUnscaled(v, scale) {
  if (typeof v === "bigint") return v * 10n ** BigInt(scale);
  let s = typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toPrecision(17)) : String(v).trim();
  const exp = /^([+-]?[\d.]+)[eE]([+-]?\d+)$/.exec(s);
  let shift = 0;
  if (exp) {
    s = exp[1];
    shift = Number(exp[2]);
  }
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && !m[3])) throw new IcebergError(`${String(v)} is not a decimal`, "invalid");
  const neg = m[1] === "-";
  let digits = (m[2] || "") + (m[3] || "");
  let frac = (m[3] || "").length - shift;
  /* bring the value to scale + 1 fraction digits, then round the last one away */
  const want = scale + 1;
  if (frac < want) digits += "0".repeat(want - frac);
  else digits = digits.slice(0, digits.length - (frac - want));
  frac = want;
  let n = BigInt(digits || "0");
  const last = n % 10n;
  n = n / 10n + (last >= 5n ? 1n : 0n);
  return neg ? -n : n;
}

/**
 * The decimal text of an unscaled integer, which is what the parquet writer takes for a decimal.
 *
 * @param {bigint} unscaled
 * @param {number} scale
 */
export function iceDecimalText(unscaled, scale) {
  const neg = unscaled < 0n;
  let digits = (neg ? -unscaled : unscaled).toString();
  if (!scale) return (neg ? "-" : "") + digits;
  digits = digits.padStart(scale + 1, "0");
  return (neg ? "-" : "") + digits.slice(0, -scale) + "." + digits.slice(-scale);
}

/**
 * A converter from engine values of `from` to Iceberg values of `to`, or a refusal when the engine type does not
 * fit the column (a wider integer, a float for a double, a date for a timestamp all do; text for a number does not).
 *
 * @param {IceType} to
 * @param {any} from the engine's type
 * @param {string} column
 * @returns {(v: unknown) => unknown}
 */
export function iceFromEngine(to, from, column) {
  const t = to.kind === "primitive" ? to.name : to.kind;
  const f = from && from.t;
  const refuse = () => {
    throw new IcebergError(`column ${column} is ${iceTypeName(to)} and cannot take a ${f ? String(f).toUpperCase() : "value of no type"}; CAST it first`, "invalid");
  };
  const integer = f === "smallint" || f === "int" || f === "bigint";
  const num = (/** @type {unknown} */ v) => {
    const n = typeof v === "bigint" ? Number(v) : Number(v);
    if (Number.isNaN(n) && typeof v !== "number") throw new IcebergError(`column ${column}: ${String(v)} is not a number`, "invalid");
    return n;
  };
  if (f === "null") return () => null;
  switch (t) {
    case "boolean":
      if (f !== "boolean") refuse();
      return (v) => (iceIsNullish(v) ? null : v === true || v === 1);
    case "int":
      if (f !== "smallint" && f !== "int") refuse();
      return (v) => (iceIsNullish(v) ? null : num(v));
    case "long":
      if (!integer) refuse();
      return (v) => (iceIsNullish(v) ? null : typeof v === "bigint" ? v : BigInt(/** @type {number} */ (v)));
    case "float":
      if (!integer && f !== "float") refuse();
      return (v) => (iceIsNullish(v) ? null : Math.fround(num(v)));
    case "double":
      if (!integer && f !== "float" && f !== "double" && f !== "decimal") refuse();
      return (v) => (iceIsNullish(v) ? null : num(v));
    case "decimal": {
      if (!integer && f !== "decimal") refuse();
      const p = /** @type {number} */ (to.kind === "primitive" ? to.precision : 0), s = /** @type {number} */ (to.kind === "primitive" ? to.scale : 0);
      const limit = 10n ** BigInt(p);
      return (v) => {
        if (iceIsNullish(v)) return null;
        const u = iceUnscaled(v, s);
        if (u >= limit || u <= -limit) throw new IcebergError(`column ${column}: ${String(v)} does not fit DECIMAL(${p},${s})`, "invalid");
        return u;
      };
    }
    case "string":
      if (f !== "string") refuse();
      return (v) => (iceIsNullish(v) ? null : String(v));
    case "date":
      if (f !== "date") refuse();
      return (v) => (iceIsNullish(v) ? null : Math.floor(num(v) / ICE_MS_PER_DAY));
    case "time":
      if (f !== "time") refuse();
      return (v) => (iceIsNullish(v) ? null : BigInt(Math.round(num(v) * 1000)));
    case "timestamp":
    case "timestamptz":
      if (f !== "date" && f !== "timestamp") refuse();
      if (f === "timestamp" && !!from.utc !== (t === "timestamptz")) refuse();
      return (v) => (iceIsNullish(v) ? null : BigInt(Math.round(num(v) * 1000)));
    case "binary":
    case "fixed":
    case "uuid":
      if (f !== "binary") refuse();
      return (v) => (iceIsNullish(v) ? null : v);
    default:
      throw new IcebergError(`column ${column} is ${iceTypeName(to)}, which this page does not write`, "unsupported");
  }
}

/**
 * Iceberg values of one type as the parquet writer's column: the engine type that makes it write exactly the
 * physical and logical type Iceberg's parquet mapping names (specification, appendix A), and the values in the form
 * the writer takes.
 *
 * @param {string} name
 * @param {IceType} type
 * @param {unknown[]} values
 * @returns {{ name: string, type: any, rows: unknown[] }}
 */
function iceWriterColumn(name, type, values) {
  if (type.kind !== "primitive") throw new IcebergError(`column ${name} is ${iceTypeName(type)}, which this page does not write`, "unsupported");
  const map = (/** @type {(v: any) => unknown} */ fn) => values.map((v) => (v === null || v === undefined ? null : fn(v)));
  switch (type.name) {
    case "boolean": return { name, type: { t: "boolean" }, rows: values };
    case "int": return { name, type: { t: "int" }, rows: values };
    case "long": return { name, type: { t: "bigint" }, rows: values };
    case "float": return { name, type: { t: "float" }, rows: values };
    case "double": return { name, type: { t: "double" }, rows: values };
    case "decimal": return { name, type: { t: "decimal", p: type.precision, s: type.scale }, rows: map((v) => iceDecimalText(v, /** @type {number} */ (type.scale))) };
    case "string": return { name, type: { t: "string" }, rows: values };
    case "binary": return { name, type: { t: "binary" }, rows: values };
    case "date": return { name, type: { t: "date" }, rows: map((v) => v * ICE_MS_PER_DAY) };
    case "time": return { name, type: { t: "time" }, rows: map((v) => Number(v) / 1000) };
    case "timestamp": return { name, type: { t: "timestamp", utc: false }, rows: map((v) => Number(v) / 1000) };
    case "timestamptz": return { name, type: { t: "timestamp", utc: true }, rows: map((v) => Number(v) / 1000) };
    default: throw new IcebergError(`column ${name} is ${iceTypeName(type)}, which this page does not write`, "unsupported");
  }
}

/**
 * The next string after every string that starts with `s`, by code point; null when there is none.
 * @param {string} s
 */
function iceStringAfter(s) {
  const cps = [...s].map((c) => /** @type {number} */ (c.codePointAt(0)));
  for (let i = cps.length - 1; i >= 0; i--) {
    let next = cps[i] + 1;
    if (next >= 0xd800 && next <= 0xdfff) next = 0xe000;
    if (next <= 0x10ffff) return String.fromCodePoint(...cps.slice(0, i), next);
  }
  return null;
}

/**
 * A column's metrics as a manifest holds them: values, nulls, NaNs, and bounds (strings and binary cut to 16, the
 * upper bound then raised so it still bounds).
 *
 * @param {IceType} type
 * @param {unknown[]} values
 * @param {{ full?: boolean }} [options] `full` keeps whole bounds (a position delete's file_path must be exact)
 */
export function iceColumnMetrics(type, values, options = {}) {
  let nulls = 0, nans = 0, lower = /** @type {unknown} */ (undefined), upper = /** @type {unknown} */ (undefined);
  for (const v of values) {
    if (v === null || v === undefined) {
      nulls++;
      continue;
    }
    if (typeof v === "number" && Number.isNaN(v)) {
      nans++;
      continue;
    }
    if (lower === undefined || iceCompare(v, lower) < 0) lower = v;
    if (upper === undefined || iceCompare(v, upper) > 0) upper = v;
  }
  const name = type.kind === "primitive" ? type.name : "";
  const float = name === "float" || name === "double";
  /** @type {{ values: number, nulls: number, nans: number | null, lower: Uint8Array | null, upper: Uint8Array | null }} */
  const out = { values: values.length, nulls, nans: float ? nans : null, lower: null, upper: null };
  if (lower === undefined || type.kind !== "primitive" || !type.readable) return out;
  if (!options.full && name === "string") {
    const lo = /** @type {string} */ (lower), hi = /** @type {string} */ (upper);
    const loCut = [...lo].slice(0, ICE_BOUND_CHARS).join("");
    const hiChars = [...hi];
    out.lower = iceEncodeValue(type, loCut);
    const hiCut = hiChars.length > ICE_BOUND_CHARS ? iceStringAfter(hiChars.slice(0, ICE_BOUND_CHARS).join("")) : hi;
    out.upper = hiCut === null ? null : iceEncodeValue(type, hiCut);
    return out;
  }
  if (!options.full && name === "binary") {
    const lo = /** @type {Uint8Array} */ (lower), hi = /** @type {Uint8Array} */ (upper);
    out.lower = lo.slice(0, ICE_BOUND_CHARS);
    if (hi.length <= ICE_BOUND_CHARS) out.upper = hi.slice();
    else {
      const cut = hi.slice(0, ICE_BOUND_CHARS);
      let i = cut.length - 1;
      while (i >= 0 && cut[i] === 0xff) i--;
      if (i >= 0) {
        cut[i]++;
        out.upper = cut.slice(0, i + 1);
      }
    }
    return out;
  }
  out.lower = iceEncodeValue(type, lower);
  out.upper = iceEncodeValue(type, upper);
  return out;
}

/**
 * A partition value as a path segment's text, the way Java's PartitionSpec.partitionToPath prints it (dates and
 * hours as text, the rest as they are).
 *
 * @param {string} transform
 * @param {IceType} type the partition value's type
 * @param {unknown} v
 */
function icePartitionText(transform, type, v) {
  if (v === null || v === undefined) return "null";
  const pad = (/** @type {number} */ n, /** @type {number} */ w) => String(n).padStart(w, "0");
  const date = (/** @type {number} */ days) => {
    const [y, m, d] = iceCivilFromDays(days);
    return pad(y, 4) + "-" + pad(m, 2) + "-" + pad(d, 2);
  };
  if (transform === "year") return pad(1970 + Number(v), 4);
  if (transform === "month") return pad(1970 + Math.floor(Number(v) / 12), 4) + "-" + pad(((Number(v) % 12) + 12) % 12 + 1, 2);
  if (transform === "day") return date(Number(v));
  if (transform === "hour") return date(Math.floor(Number(v) / 24)) + "-" + pad(((Number(v) % 24) + 24) % 24, 2);
  if (type.kind === "primitive" && type.name === "date") return date(Number(v));
  if (type.kind === "primitive" && type.name === "decimal") return iceDecimalText(/** @type {bigint} */ (v), /** @type {number} */ (type.scale));
  if (v instanceof Uint8Array) return Array.from(v, (b) => b.toString(16).padStart(2, "0")).join("");
  return String(v);
}

/** A key that is equal for equal partition tuples. */
function icePartitionKey(/** @type {unknown[]} */ values) {
  return values.map((v) => (v === null || v === undefined ? "\u0000" : v instanceof Uint8Array ? "b" + Array.from(v).join(",") : typeof v + ":" + String(v))).join("\u0001");
}

/**
 * Rows of the engine's relation as Iceberg columns of a table's schema: `columns` names, for each source column in
 * order, the table field it goes to (by default the table's fields in order). A field no source column goes to is
 * null; a required one is refused.
 *
 * @param {IceEngineRelation} relation
 * @param {IceSchema} schema
 * @param {string[] | null} [columns]
 * @returns {{ n: number, values: Map<number, unknown[]> }}
 */
export function iceRowsFromRelation(relation, schema, columns) {
  const fields = schema.struct.fields;
  const targets = columns && columns.length
    ? columns.map((name) => {
        const f = fields.find((x) => x.name === name) || fields.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
        if (!f) throw new IcebergError(`the table has no column ${name}`, "invalid");
        return f;
      })
    : fields.slice(0, relation.cols.length);
  if (relation.cols.length !== targets.length) {
    throw new IcebergError(`${relation.cols.length} column(s) given for ${targets.length} column(s) of the table (${targets.map((f) => f.name).join(", ")})`, "invalid");
  }
  const n = relation.n;
  /** @type {Map<number, unknown[]>} */
  const values = new Map();
  targets.forEach((f, i) => {
    const col = relation.cols[i];
    const conv = iceFromEngine(f.type, col.type, f.name);
    const out = new Array(n);
    for (let r = 0; r < n; r++) out[r] = conv(col.rows[r]);
    if (f.required && out.some((v) => v === null)) throw new IcebergError(`column ${f.name} is required and a row has no value for it`, "invalid");
    values.set(f.id, out);
  });
  for (const f of fields) {
    if (values.has(f.id)) continue;
    if (f.required) throw new IcebergError(`column ${f.name} is required and nothing gives it a value`, "invalid");
    values.set(f.id, new Array(n).fill(null));
  }
  return { n, values };
}

/**
 * Collects the parquet writer's output in memory.
 *
 * @param {IceParquetWriter} parquet
 * @param {{ cols: any[], n: number }} relation
 * @param {object} options
 */
async function iceParquetBytes(parquet, relation, options) {
  const chunks = [];
  let total = 0;
  const report = await parquet.write(relation, options, { write(b) { chunks.push(b); total += b.length; } });
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { bytes, report };
}

/** @param {unknown} v */
function iceValueBytes(v) {
  if (v === null || v === undefined) return 1;
  if (typeof v === "string") return 16 + 2 * v.length;
  if (v instanceof Uint8Array) return 16 + v.length;
  if (typeof v === "bigint") return 16;
  return 8;
}

/**
 * Writes rows as data files of one table, partitioned by one spec, file by file.
 *
 * @param {{
 *   meta: IceTableMetadata,
 *   schema: IceSchema,
 *   specId: number,
 *   io: IceWriteIO,
 *   parquet: IceParquetWriter,
 *   operationId: string,
 *   targetFileBytes?: number,
 *   bufferBytes?: number,
 *   codec?: string,
 *   onFile?: (record: IceDataFileRecord) => void | Promise<void>,
 * }} options
 */
export function iceDataFileWriter(options) {
  const { meta, schema, specId, io, parquet } = options;
  const target = options.targetFileBytes ?? 64 * 1024 * 1024;
  const limit = Math.max(target, options.bufferBytes ?? 256 * 1024 * 1024);
  const spec = meta.specs.get(specId);
  if (!spec) throw new IcebergError(`no partition spec ${specId} in this table`);
  const fields = schema.struct.fields.filter((f) => f.type.kind === "primitive");
  if (fields.length !== schema.struct.fields.length) throw new IcebergError("the table has nested columns, which this page does not write yet", "unsupported");
  const parts = spec.fields.map((pf) => {
    const src = schema.byId.get(pf.sourceId);
    if (!src) throw new IcebergError(`partition field ${pf.name} reads column ${pf.sourceId}, which the schema does not have`);
    return { pf, source: src.field, resultType: /** @type {IceType} */ (pf.transform.name === "identity" || pf.transform.name === "truncate" || pf.transform.name === "void" ? src.field.type : { kind: "primitive", name: "int", readable: true }) };
  });
  /** @type {Map<string, { partition: unknown[], columns: Map<number, unknown[]>, n: number, bytes: number }>} */
  const buffers = new Map();
  let buffered = 0, files = 0;
  /** @type {IceDataFileRecord[]} */
  const written = [];

  const flush = async (/** @type {string} */ key) => {
    const b = buffers.get(key);
    if (!b) return;
    buffers.delete(key);
    buffered -= b.bytes;
    if (!b.n) return;
    const dir = parts.length
      ? parts.map((p, i) => encodeURIComponent(p.pf.name) + "=" + encodeURIComponent(icePartitionText(p.pf.transform.name, p.resultType, b.partition[i]))).join("/") + "/"
      : "";
    const path = `${meta.location}/data/${dir}${String(files++).padStart(5, "0")}-0-${options.operationId}.parquet`;
    const partition = new Map(parts.map((p, i) => [p.pf.fieldId, b.partition[i]]));
    const record = await iceWriteDataFile({ schema, rows: { n: b.n, values: b.columns }, partition, path, io, parquet, codec: options.codec });
    written.push(record);
    if (options.onFile) await options.onFile(record);
  };

  return {
    written,
    /**
     * Takes rows (Iceberg values by field id) and writes whatever reaches the target size.
     * @param {{ n: number, values: Map<number, unknown[]> }} rows
     */
    async add(rows) {
      for (let r = 0; r < rows.n; r++) {
        const partition = parts.map((p) => iceApplyTransform(p.pf.transform, p.source.type, /** @type {unknown[]} */ (rows.values.get(p.source.id))[r]));
        const key = icePartitionKey(partition);
        let b = buffers.get(key);
        if (!b) {
          b = { partition, columns: new Map(fields.map((f) => [f.id, []])), n: 0, bytes: 0 };
          buffers.set(key, b);
        }
        let size = 0;
        for (const f of fields) {
          const v = /** @type {unknown[]} */ (rows.values.get(f.id))[r];
          /** @type {unknown[]} */ (b.columns.get(f.id)).push(v);
          size += iceValueBytes(v);
        }
        b.n++;
        b.bytes += size;
        buffered += size;
        if (b.bytes >= target) await flush(key);
        else if (buffered > limit) {
          let biggest = key;
          for (const [k, x] of buffers) if (x.bytes > /** @type {any} */ (buffers.get(biggest)).bytes) biggest = k;
          await flush(biggest);
        }
      }
    },
    /** Writes what is still buffered. */
    async finish() {
      for (const key of [...buffers.keys()]) await flush(key);
      return written;
    },
  };
}

/**
 * Writes one data file of a table's flat schema, holding `rows` in the order given, and answers its manifest record
 * (metrics included). The data file writer writes each of its files with it; the inline part is read as one more file
 * written with it, kept in memory.
 *
 * @param {{
 *   schema: IceSchema,
 *   rows: { n: number, values: Map<number, unknown[]> },
 *   partition: Map<number, unknown>,
 *   path: string,
 *   io: { put: (location: string, bytes: Uint8Array) => Promise<unknown> },
 *   parquet: IceParquetWriter,
 *   codec?: string,
 * }} options
 * @returns {Promise<IceDataFileRecord>}
 */
export async function iceWriteDataFile(options) {
  const { schema, rows, path } = options;
  const fields = schema.struct.fields;
  const column = (/** @type {number} */ id) => /** @type {unknown[]} */ (rows.values.get(id));
  const relation = { n: rows.n, cols: fields.map((f) => iceWriterColumn(f.name, f.type, column(f.id))) };
  const required = Object.fromEntries(fields.filter((f) => f.required).map((f) => [f.name, true]));
  const { bytes, report } = await iceParquetBytes(options.parquet, relation, {
    codec: options.codec ?? "SNAPPY", fieldIds: Object.fromEntries(fields.map((f) => [f.name, f.id])), required, createdBy: "paris-parquet (Iceberg)",
  });
  await options.io.put(path, bytes);
  const sizes = new Map((report.columnBytes || []).map((/** @type {any} */ c) => [c.name, c.bytes]));
  /** @type {IceDataFileRecord} */
  const record = {
    content: 0, file_path: path, file_format: "PARQUET", partition: options.partition,
    record_count: rows.n, file_size_in_bytes: bytes.length,
    column_sizes: [], value_counts: [], null_value_counts: [], nan_value_counts: [], lower_bounds: [], upper_bounds: [],
    split_offsets: report.rowGroupOffsets || null, sort_order_id: null,
  };
  for (const f of fields) {
    const m = iceColumnMetrics(f.type, column(f.id));
    if (sizes.has(f.name)) /** @type {any[]} */ (record.column_sizes).push({ key: f.id, value: sizes.get(f.name) });
    /** @type {any[]} */ (record.value_counts).push({ key: f.id, value: m.values });
    /** @type {any[]} */ (record.null_value_counts).push({ key: f.id, value: m.nulls });
    if (m.nans !== null) /** @type {any[]} */ (record.nan_value_counts).push({ key: f.id, value: m.nans });
    if (m.lower) /** @type {any[]} */ (record.lower_bounds).push({ key: f.id, value: m.lower });
    if (m.upper) /** @type {any[]} */ (record.upper_bounds).push({ key: f.id, value: m.upper });
  }
  return record;
}

/**
 * Writes one position-delete file for one data file: the rows at `positions` (sorted, distinct) are deleted. It
 * takes the data file's spec and partition, and names the data file (referenced_data_file, and exact file_path
 * bounds), so every reader can tell it applies to that file alone.
 *
 * @param {{
 *   io: IceWriteIO,
 *   parquet: IceParquetWriter,
 *   location: string,
 *   operationId: string,
 *   index: number,
 *   dataFile: { path: string, partition: Map<number, unknown> },
 *   positions: number[],
 *   codec?: string,
 * }} options
 * @returns {Promise<IceDataFileRecord>}
 */
export async function iceWritePositionDeletes(options) {
  const { dataFile, positions } = options;
  const n = positions.length;
  const paths = new Array(n).fill(dataFile.path);
  const pos = positions.map((p) => BigInt(p));
  const relation = { n, cols: [{ name: "file_path", type: { t: "string" }, rows: paths }, { name: "pos", type: { t: "bigint" }, rows: pos }] };
  const { bytes, report } = await iceParquetBytes(options.parquet, relation, {
    codec: options.codec ?? "SNAPPY", fieldIds: { file_path: ICE_FILE_PATH_ID, pos: ICE_POS_ID }, required: { file_path: true, pos: true },
    createdBy: "paris-parquet (Iceberg)", dictionary: { pos: false },
  });
  const path = `${options.location}/data/${String(options.index).padStart(5, "0")}-0-${options.operationId}-deletes.parquet`;
  await options.io.put(path, bytes);
  const string = /** @type {IceType} */ ({ kind: "primitive", name: "string", readable: true });
  const long = /** @type {IceType} */ ({ kind: "primitive", name: "long", readable: true });
  const mp = iceColumnMetrics(string, paths, { full: true }), mq = iceColumnMetrics(long, pos);
  const sizes = new Map((report.columnBytes || []).map((/** @type {any} */ c) => [c.name, c.bytes]));
  return {
    content: 1, file_path: path, file_format: "PARQUET", partition: dataFile.partition, record_count: n, file_size_in_bytes: bytes.length,
    column_sizes: [{ key: ICE_FILE_PATH_ID, value: sizes.get("file_path") ?? 0 }, { key: ICE_POS_ID, value: sizes.get("pos") ?? 0 }],
    value_counts: [{ key: ICE_FILE_PATH_ID, value: n }, { key: ICE_POS_ID, value: n }],
    null_value_counts: [{ key: ICE_FILE_PATH_ID, value: 0 }, { key: ICE_POS_ID, value: 0 }],
    nan_value_counts: [],
    lower_bounds: [{ key: ICE_FILE_PATH_ID, value: /** @type {Uint8Array} */ (mp.lower) }, { key: ICE_POS_ID, value: /** @type {Uint8Array} */ (mq.lower) }],
    upper_bounds: [{ key: ICE_FILE_PATH_ID, value: /** @type {Uint8Array} */ (mp.upper) }, { key: ICE_POS_ID, value: /** @type {Uint8Array} */ (mq.upper) }],
    split_offsets: report.rowGroupOffsets || null,
    sort_order_id: null,
    referenced_data_file: dataFile.path,
  };
}

/**
 * Iceberg values from a data file's physical column (as the parquet reader gives them, by field id), for evaluating a
 * delete's filter: bytes become text, integers bigints where the type is a long, decimals their unscaled integers.
 *
 * @param {IceType} type
 * @param {any} leaf the file's own leaf
 * @param {unknown[]} values
 * @returns {unknown[]}
 */
export function iceValuesFromPhysical(type, leaf, values) {
  const name = type.kind === "primitive" ? type.name : "";
  const utf8 = new TextDecoder();
  const unit = leaf && leaf.logical && leaf.logical.unit ? leaf.logical.unit : leaf && /MILLIS/.test(String(leaf.converted || "")) ? "MILLIS" : "MICROS";
  return values.map((v) => {
    if (v === null || v === undefined) return null;
    switch (name) {
      case "string":
        return v instanceof Uint8Array ? utf8.decode(v) : String(v);
      case "long":
      case "time":
      case "timestamp":
      case "timestamptz":
      case "timestamp_ns":
      case "timestamptz_ns": {
        const b = BigInt(/** @type {any} */ (v));
        return unit === "MILLIS" ? b * 1000n : b;
      }
      case "int":
      case "date":
        return Number(v);
      case "float":
      case "double":
        return Number(v);
      case "decimal":
        return v instanceof Uint8Array ? iceBigEndianInt(v) : BigInt(/** @type {any} */ (v));
      default:
        return v;
    }
  });
}
