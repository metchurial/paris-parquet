// An Iceberg scan as the engine's dataset: the same shape a folder of parquet files gets from src/page/infrastructure/sources/dataset.js
// (`parts`, each a file with its footer, `columns`, `numRows`), so every operator reads a table the way it reads a
// folder. What differs is how a column is found in a file and which rows count:
// - **Columns are field ids.** A column's key is its field id, and each file's footer is re-keyed so the chunk that
//   carries that id answers to it, whatever name the file wrote it under: a rename reads old files, an added column
//   reads as null (or the partition value or default the specification says) where a file predates it, a dropped one
//   is never asked for. Types come from the table's schema, so a column widened from int to long is a bigint
//   everywhere; files whose physical storage disagrees in a way one decoder cannot read are refused by name.
// - **Rows are survivors.** A file with deletes carries its survivor bitmap, and `survivors(rowGroup)` gives the live
//   rows of one row group as ranges, which the reader narrows every read to (src/page/infrastructure/sources/columns.js).

import { iceSurvivorRanges } from "./deletes.js";
import { IcebergError } from "./json.js";
import { iceLeavesById, iceNameMapping } from "./parquet-columns.js";
import { iceTypeName } from "./types.js";
import { iceBigEndianBytes, iceValueFromJson } from "./values.js";

/**
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {import("./types.js").IceSchema} IceSchema
 * @typedef {import("./planner.js").IceScanPlan} IceScanPlan
 * @typedef {import("./deletes.js").IceFileIO} IceFileIO
 * @typedef {{ id: number, key: string, name: string, path: string[], type: IceType, required: boolean, repeated: boolean, initialDefault: unknown }} IceColumn
 */

const ICE_KEY = "\u0000ice\u0000";
const ICE_FOOTERS_AT_ONCE = 8;
const iceConstantEncoder = new TextEncoder();

/**
 * The column a field id is, as the engine keys it.
 *
 * @param {number} id
 */
export const iceColumnKey = (id) => ICE_KEY + id;

/**
 * The scan schema's readable columns: every primitive field, nested ones named by their path with list wrappers
 * left out (as the parquet reader labels them), in schema order.
 *
 * @param {IceSchema} schema
 * @returns {IceColumn[]}
 */
export function iceColumns(schema) {
  const out = [];
  /** @param {IceType} type @param {string[]} names @param {boolean} repeated */
  const walk = (type, names, repeated) => {
    if (type.kind === "struct") for (const f of type.fields) visit(f.id, f.name, f.type, f.required, names, repeated, f.initialDefault);
    else if (type.kind === "list") visit(type.elementId, null, type.element, type.elementRequired, names, true, null);
    else if (type.kind === "map") {
      visit(type.keyId, "key", type.key, true, names, true, null);
      visit(type.valueId, "value", type.value, type.valueRequired, names, true, null);
    }
  };
  /**
   * @param {number} id @param {string | null} name @param {IceType} type @param {boolean} required
   * @param {string[]} names @param {boolean} repeated @param {unknown} initialDefault
   */
  const visit = (id, name, type, required, names, repeated, initialDefault) => {
    const path = name === null ? names : names.concat(name);
    if (type.kind !== "primitive") return walk(type, path, repeated);
    out.push({ id, key: iceColumnKey(id), name: path.join("."), path, type, required, repeated, initialDefault });
  };
  walk(schema.struct, [], false);
  return out;
}

/**
 * The parquet leaf a column of this Iceberg type reads as, the way the engine's typeSpec reads leaves; `like` (a
 * file's own leaf) fixes a decimal's storage, which writers choose.
 *
 * @param {IceColumn} col
 * @param {any} [like]
 * @returns {any}
 */
function iceLeafFor(col, like) {
  const t = /** @type {import("./types.js").IcePrimitive} */ (col.type);
  /** @type {Record<string, any>} */
  const leaf = { name: col.path[col.path.length - 1] ?? col.name, type: null, typeLength: null, converted: null, logical: null, scale: null, precision: null, fieldId: col.id };
  const ts = (unit, utc) => ({ type: "INT64", logical: { name: "TIMESTAMP", unit, utc } });
  const shapes = {
    boolean: { type: "BOOLEAN" }, int: { type: "INT32" }, long: { type: "INT64" }, float: { type: "FLOAT" }, double: { type: "DOUBLE" },
    date: { type: "INT32", logical: { name: "DATE" } }, time: { type: "INT64", logical: { name: "TIME", unit: "MICROS", utc: false } },
    timestamp: ts("MICROS", false), timestamptz: ts("MICROS", true), timestamp_ns: ts("NANOS", false), timestamptz_ns: ts("NANOS", true),
    string: { type: "BYTE_ARRAY", logical: { name: "STRING" } }, unknown: { type: "BYTE_ARRAY", logical: { name: "STRING" } },
    uuid: { type: "FIXED_LEN_BYTE_ARRAY", typeLength: 16, logical: { name: "UUID" } }, binary: { type: "BYTE_ARRAY" },
    fixed: { type: "FIXED_LEN_BYTE_ARRAY", typeLength: t.length },
  };
  if (t.name === "decimal") {
    const p = /** @type {number} */ (t.precision);
    let bytes = 1;
    while (2n ** BigInt(bytes * 8 - 1) <= 10n ** BigInt(p)) bytes++;
    const type = like && ["INT32", "INT64", "FIXED_LEN_BYTE_ARRAY", "BYTE_ARRAY"].includes(like.type) ? like.type : "FIXED_LEN_BYTE_ARRAY";
    Object.assign(leaf, { type, typeLength: type === "FIXED_LEN_BYTE_ARRAY" ? (like?.typeLength ?? bytes) : null, logical: { name: "DECIMAL", scale: t.scale, precision: p }, scale: t.scale, precision: p });
  } else {
    Object.assign(leaf, /** @type {any} */ (shapes)[t.name] ?? {});
  }
  if (!leaf.type) throw new IcebergError(`column ${col.name} has type ${iceTypeName(col.type)}, which this page cannot read yet`, "unsupported");
  leaf.rep = col.required ? "REQUIRED" : "OPTIONAL";
  leaf.path = col.path.length ? col.path : [col.name];
  leaf.label = col.name;
  if (like && like.maxRep > 0) {
    leaf.maxRep = like.maxRep;
    leaf.maxDef = like.maxDef;
    leaf.chain = like.chain;
  } else if (col.repeated) {
    /* no file has this nested column: its rows are all null, and the chain only labels it as a list */
    leaf.maxRep = 1;
    leaf.maxDef = 2;
    leaf.chain = [{ rep: "OPTIONAL" }, { rep: "REPEATED" }, leaf];
  } else {
    leaf.maxRep = 0;
    leaf.maxDef = col.required ? 0 : 1;
    leaf.chain = [leaf];
  }
  leaf.children = [];
  return leaf;
}

/**
 * Whether a file's leaf can be decoded as the column's leaf: the same decoder, or one the engine's value conversion
 * reads alike (an int stored where the column is now a long, a float where it is a double).
 *
 * @param {IceColumn} col
 * @param {any} want
 * @param {any} got
 * @returns {boolean}
 */
function iceSameStorage(col, want, got) {
  if (col.repeated) return true;
  const name = /** @type {import("./types.js").IcePrimitive} */ (col.type).name;
  if (name === "long" && (got.type === "INT32" || got.type === "INT64") && !(got.logical && got.logical.name !== "INTEGER")) return true;
  if (name === "double" && (got.type === "FLOAT" || got.type === "DOUBLE")) return true;
  if (got.type !== want.type) return false;
  const a = want.logical, b = got.logical;
  if (name === "string" || name === "binary" || name === "int" || name === "boolean") return true;
  if (name === "decimal") return want.typeLength === got.typeLength || want.type !== "FIXED_LEN_BYTE_ARRAY";
  if (a && (a.name === "TIMESTAMP" || a.name === "TIME")) {
    const unit = b ? b.unit : got.converted === "TIMESTAMP_MICROS" || got.converted === "TIME_MICROS" ? "MICROS" : got.converted ? "MILLIS" : null;
    return unit === a.unit;
  }
  if (a && a.name === "DATE") return (b && b.name === "DATE") || got.converted === "DATE";
  return true;
}

/**
 * A value as the parquet decoder would have given it for this leaf, so the column's own conversion turns it into
 * what the engine shows (a partition value or a default standing in for a column the file does not have).
 *
 * @param {any} leaf
 * @param {unknown} v the planner's form (values.js)
 * @returns {unknown}
 */
function icePhysical(leaf, v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") {
    if (leaf.type === "FIXED_LEN_BYTE_ARRAY" || leaf.type === "BYTE_ARRAY") return iceBigEndianBytes(v, leaf.typeLength ?? undefined);
    return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v;
  }
  if (typeof v === "string") return iceConstantEncoder.encode(v);
  return v;
}

/**
 * Opens a planned scan's data files and builds the dataset the engine reads.
 *
 * @param {IceScanPlan} plan
 * @param {{
 *   io: IceFileIO,
 *   parquet: { readFooter: (src: any) => Promise<any> },
 *   onProgress?: (done: number, total: number, path: string) => void | Promise<void>,
 * }} options
 * @returns {Promise<any>} the dataset (src/page/infrastructure/sources/dataset.js's shape) with an `iceberg` description of what it read
 */
export async function iceOpenDataset(plan, options) {
  const columns = iceColumns(plan.schema);
  for (const c of columns) {
    if (c.type.kind === "primitive" && !c.type.readable) {
      throw new IcebergError(`column ${c.name} has type ${iceTypeName(c.type)}, which this page cannot read yet`, "unsupported");
    }
  }
  const nameMapping = iceNameMapping(plan.metadata.properties["schema.name-mapping.default"]);
  for (const { file: f } of plan.files) {
    if (f.format !== "PARQUET") throw new IcebergError(`${f.path} is ${f.format}; this page reads parquet data files only`, "unsupported");
  }
  /* footers are small and each costs a round trip to the store: a few are in flight at once, kept in plan order */
  const parts = new Array(plan.files.length);
  let next = 0, done = 0;
  const openOne = async () => {
    while (next < plan.files.length) {
      const i = next++;
      const planned = plan.files[i];
      const f = planned.file;
      const src = await options.io.open(f.path, f.fileSize);
      const meta = await options.parquet.readFooter(src);
      if (Number(meta.numRows) !== f.recordCount) throw new IcebergError(`${f.path} has ${meta.numRows} rows where its manifest says ${f.recordCount}`);
      const byId = iceLeavesById(meta, nameMapping);
      if (!byId.size && meta.schema.leaves.length) {
        throw new IcebergError(`${f.path} carries no field ids and the table has no schema.name-mapping.default to give it some`, "unsupported");
      }
      parts[i] = { planned, src, meta, byId };
      if (options.onProgress) await options.onProgress(++done, plan.files.length, f.path);
    }
  };
  await Promise.all(Array.from({ length: Math.min(ICE_FOOTERS_AT_ONCE, plan.files.length) }, openOne));
  /** @type {Map<string, any>} the newest file's own leaf of each column */
  const likes = new Map();
  for (const { planned, byId } of parts) {
    const f = planned.file;
    for (const c of columns) {
      const leaf = byId.get(c.id);
      if (leaf && (!likes.has(c.key) || f.dataSequenceNumber >= likes.get(c.key).seq)) likes.set(c.key, { leaf, seq: f.dataSequenceNumber });
    }
  }
  const leaves = new Map(columns.map((c) => [c.key, iceLeafFor(c, likes.get(c.key)?.leaf)]));

  const out = [];
  for (const { planned, src, meta, byId } of parts) {
    const f = planned.file;
    const spec = plan.metadata.specs.get(f.specId);
    /** @type {Map<string, string>} */
    const keyOfPath = new Map();
    const leafByPath = new Map();
    /** @type {Map<string, unknown>} */
    const constants = new Map();
    for (const c of columns) {
      const leaf = byId.get(c.id);
      const want = leaves.get(c.key);
      if (leaf) {
        if (!iceSameStorage(c, want, leaf)) {
          throw new IcebergError(`column ${c.name} is ${iceTypeName(c.type)}, but ${f.path} stores it as ${leaf.type}${leaf.logical ? " " + leaf.logical.name : ""}, which this page does not read alongside ${want.type}`, "unsupported");
        }
        keyOfPath.set(leaf.path.join("\u0001"), c.key);
        leafByPath.set(c.key, leaf);
        continue;
      }
      /* a column the file predates: the partition value of an identity field on it, else the field's initial default */
      const identity = spec?.fields.find((pf) => pf.sourceId === c.id && pf.transform.name === "identity" && f.partition.has(pf.fieldId));
      let value = identity ? f.partition.get(identity.fieldId) : null;
      if (value == null && c.initialDefault != null && !c.repeated) value = iceValueFromJson(c.type, c.initialDefault);
      if (value != null) constants.set(c.key, icePhysical(want, value));
    }
    const remapped = {
      ...meta,
      rowGroups: meta.rowGroups.map((/** @type {any} */ rg) => ({
        ...rg,
        columns: rg.columns.map((/** @type {any} */ ch) => {
          const key = ch.meta ? keyOfPath.get(ch.meta.path.join("\u0001")) : undefined;
          return key ? { ...ch, meta: { ...ch.meta, path: [key] } } : ch;
        }),
      })),
    };
    const starts = [];
    let at = 0;
    for (const rg of meta.rowGroups) {
      starts.push(at);
      at += Number(rg.numRows);
    }
    const bits = planned.survivors;
    /** @type {Map<number, Array<[number, number]> | null>} */
    const memo = new Map();
    out.push({
      src, path: f.path, meta: remapped, partition: [], partValues: {}, leafByPath, byPath: null,
      constants: constants.size ? constants : null,
      survivors: bits
        ? (/** @type {number} */ gi) => {
            if (!memo.has(gi)) memo.set(gi, iceSurvivorRanges(bits, starts[gi], starts[gi] + Number(meta.rowGroups[gi].numRows)));
            return memo.get(gi) ?? null;
          }
        : null,
      rows: planned.liveRows,
      size: src.size,
      iceberg: { file: f, deletes: planned.deletes },
    });
  }

  const datasetColumns = columns.map((c) => ({ key: c.key, leaf: leaves.get(c.key), name: c.name, sig: "", from: out[0] ?? null, fieldId: c.id }));
  return {
    parts: out,
    columns: datasetColumns,
    partitionCols: [],
    skipped: [],
    reference: out.length ? out[0].meta : { schema: { leaves: [] }, rowGroups: [], numRows: 0, keyValue: [], createdBy: null, version: null },
    numRows: out.reduce((n, p) => n + p.rows, 0),
    numGroups: out.reduce((n, p) => n + p.meta.rowGroups.length, 0),
    size: out.reduce((n, p) => n + p.size, 0),
    iceberg: {
      location: plan.metadata.location,
      formatVersion: plan.metadata.formatVersion,
      snapshotId: plan.snapshot ? plan.snapshot.snapshotId : null,
      schemaId: plan.schema.schemaId,
      stats: plan.stats,
      inline: /** @type {any} */ (plan).inline ?? null,
      /* what the suggestions read without a row: the snapshot's distinct counts by column key, and the
         schema's identifier fields (the table's key) */
      ndv: new Map([...((plan.snapshot && plan.metadata.ndv && plan.metadata.ndv.get(String(plan.snapshot.snapshotId))) || new Map())].map(([id, n]) => [iceColumnKey(id), n])),
      identifier: (plan.schema.identifierFieldIds || []).map(iceColumnKey),
    },
  };
}
