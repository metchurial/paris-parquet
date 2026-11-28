// Manifest lists and manifests (specification, "Manifests" and "Manifest Lists"), read with our Avro code.
//
// What a reader must fill in itself, because writers leave it out on purpose:
// - a manifest entry's snapshot id, when null, is the manifest's `added_snapshot_id`;
// - its data and file sequence numbers, when null, are the manifest's sequence number, and only an ADDED entry may
//   leave them null (an EXISTING one carries what it was first given);
// - in format version 1 nothing has a sequence number, and every one of them is 0.
// Iceberg writes its int-keyed maps (bounds, counts) as arrays of key/value records; they come out here as Maps.
// Values are read with Avro's logical types off, so a decimal partition value arrives as its bytes and is decoded
// the way bounds are.
import { readAvroContainer } from "../avro/index.js";
import { IcebergError } from "./json.js";
import { iceTransformResultType } from "./transforms.js";
import { iceBigEndianInt } from "./values.js";

/**
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {import("./metadata.js").IceTableMetadata} IceTableMetadata
 * @typedef {{ containsNull: boolean, containsNan: boolean | null, lower: Uint8Array | null, upper: Uint8Array | null }} IceFieldSummary
 * @typedef {{
 *   path: string,
 *   length: number,
 *   specId: number,
 *   content: 0 | 1,
 *   sequenceNumber: bigint,
 *   minSequenceNumber: bigint,
 *   addedSnapshotId: bigint | null,
 *   addedFiles: number | null,
 *   existingFiles: number | null,
 *   deletedFiles: number | null,
 *   addedRows: number | null,
 *   existingRows: number | null,
 *   partitions: IceFieldSummary[] | null,
 *   firstRowId: bigint | null,
 * }} IceManifestFile
 * @typedef {{
 *   status: 0 | 1 | 2,
 *   snapshotId: bigint | null,
 *   dataSequenceNumber: bigint,
 *   fileSequenceNumber: bigint,
 *   content: 0 | 1 | 2,
 *   path: string,
 *   format: string,
 *   specId: number,
 *   partition: Map<number, unknown>,
 *   recordCount: number,
 *   fileSize: number,
 *   columnSizes: Map<number, number>,
 *   valueCounts: Map<number, number>,
 *   nullCounts: Map<number, number>,
 *   nanCounts: Map<number, number>,
 *   lowerBounds: Map<number, Uint8Array>,
 *   upperBounds: Map<number, Uint8Array>,
 *   splitOffsets: number[] | null,
 *   equalityIds: number[] | null,
 *   sortOrderId: number | null,
 *   referencedDataFile: string | null,
 *   contentOffset: number | null,
 *   contentSize: number | null,
 *   firstRowId: bigint | null,
 * }} IceDataFile
 * @typedef {{ codecs?: Record<string, any> }} IceAvroOptions
 */

/** @param {unknown} v */
const iceNum = (v) => (v === null || v === undefined ? null : Number(v));
/** @param {unknown} v */
const iceBigOrNull = (v) => (v === null || v === undefined ? null : BigInt(/** @type {any} */ (v)));

/**
 * Reads a manifest list.
 *
 * @param {Uint8Array} bytes
 * @param {IceAvroOptions} [options]
 * @returns {Promise<IceManifestFile[]>}
 */
export async function iceReadManifestList(bytes, options = {}) {
  const file = await readAvroContainer(bytes, { codecs: options.codecs, logicalTypes: false });
  return file.records.map((raw) => {
    const r = /** @type {any} */ (raw);
    if (typeof r.manifest_path !== "string") throw new IcebergError("manifest list: an entry has no manifest_path");
    return {
      path: r.manifest_path,
      length: Number(r.manifest_length ?? 0),
      specId: r.partition_spec_id == null ? 0 : Number(r.partition_spec_id),
      content: r.content === 1 ? 1 : 0,
      sequenceNumber: r.sequence_number == null ? 0n : BigInt(r.sequence_number),
      minSequenceNumber: r.min_sequence_number == null ? 0n : BigInt(r.min_sequence_number),
      addedSnapshotId: iceBigOrNull(r.added_snapshot_id),
      addedFiles: iceNum(r.added_files_count ?? r.added_data_files_count),
      existingFiles: iceNum(r.existing_files_count ?? r.existing_data_files_count),
      deletedFiles: iceNum(r.deleted_files_count ?? r.deleted_data_files_count),
      addedRows: iceNum(r.added_rows_count),
      existingRows: iceNum(r.existing_rows_count),
      partitions: Array.isArray(r.partitions)
        ? r.partitions.map((/** @type {any} */ p) => ({
            containsNull: !!p.contains_null,
            containsNan: p.contains_nan == null ? null : !!p.contains_nan,
            lower: p.lower_bound instanceof Uint8Array ? p.lower_bound : null,
            upper: p.upper_bound instanceof Uint8Array ? p.upper_bound : null,
          }))
        : null,
      firstRowId: iceBigOrNull(r.first_row_id),
    };
  });
}

/**
 * An int-keyed map as Iceberg writes it (an array of key/value records), or an Avro map, as a Map.
 *
 * @template T
 * @param {unknown} v
 * @param {(x: any) => T} conv
 * @returns {Map<number, T>}
 */
function iceIntMap(v, conv) {
  /** @type {Map<number, T>} */
  const out = new Map();
  if (Array.isArray(v)) for (const kv of v) out.set(Number(kv.key), conv(kv.value));
  else if (v instanceof Map) for (const [k, x] of v) out.set(Number(k), conv(x));
  return out;
}

/**
 * The partition fields' ids, by their Avro names, from the manifest's own schema: the names are whatever the writer
 * sanitized them to, the ids are what the spec says.
 *
 * @param {any} schema
 * @returns {Map<string, number>}
 */
function icePartitionIds(schema) {
  const out = new Map();
  const dataFile = schema.fields?.find((/** @type {any} */ f) => f.name === "data_file");
  const partition = dataFile?.type?.fields?.find((/** @type {any} */ f) => f.name === "partition");
  const record = partition?.type;
  for (const f of record?.fields || []) if (f.fieldId != null) out.set(f.name, f.fieldId);
  return out;
}

/**
 * A partition value as the planner holds values (see values.js), from what Avro gave.
 *
 * @param {IceType | null} type
 * @param {unknown} v
 * @returns {unknown}
 */
export function iceFromAvro(type, v) {
  if (v === null || v === undefined) return null;
  if (!type || type.kind !== "primitive") return v;
  switch (type.name) {
    case "long":
    case "time":
    case "timestamp":
    case "timestamptz":
    case "timestamp_ns":
    case "timestamptz_ns":
      return BigInt(/** @type {any} */ (v));
    case "int":
    case "date":
      return Number(v);
    case "decimal":
      return v instanceof Uint8Array ? iceBigEndianInt(v) : BigInt(/** @type {any} */ (v));
    case "uuid":
      if (typeof v === "string") {
        const hex = v.replace(/-/g, "");
        return Uint8Array.from({ length: 16 }, (_x, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
      }
      return v;
    default:
      return v;
  }
}

/**
 * The type of each partition field of a spec, from the newest schema that still has its source column.
 *
 * @param {IceTableMetadata} meta
 * @param {number} specId
 * @returns {Map<number, IceType | null>}
 */
export function icePartitionTypes(meta, specId) {
  const spec = meta.specs.get(specId);
  /** @type {Map<number, IceType | null>} */
  const out = new Map();
  if (!spec) return out;
  const schemas = [...meta.schemas.values()].sort((a, b) => (a.schemaId === meta.currentSchemaId ? -1 : b.schemaId === meta.currentSchemaId ? 1 : b.schemaId - a.schemaId));
  for (const pf of spec.fields) {
    let type = null;
    for (const s of schemas) {
      const e = s.byId.get(pf.sourceId);
      if (e) {
        type = iceTransformResultType(pf.transform, e.field.type);
        break;
      }
    }
    out.set(pf.fieldId, type);
  }
  return out;
}

/**
 * Reads a manifest's live entries (ADDED and EXISTING; DELETED ones are history), with ids and sequence numbers
 * inherited from the manifest list entry. A data file without a first_row_id (v3 row lineage) inherits the manifest's
 * plus the rows of the data files before it in the manifest that had none either; a manifest without one leaves
 * them null.
 *
 * @param {Uint8Array} bytes
 * @param {IceManifestFile} manifest
 * @param {IceTableMetadata} meta
 * @param {IceAvroOptions & { all?: boolean }} [options] `all` keeps DELETED entries too
 * @returns {Promise<IceDataFile[]>}
 */
export async function iceReadManifest(bytes, manifest, meta, options = {}) {
  const file = await readAvroContainer(bytes, { codecs: options.codecs, logicalTypes: false });
  const ids = icePartitionIds(file.schema);
  const specId = manifest.specId ?? Number(file.metadata["partition-spec-id"] ?? 0);
  const types = icePartitionTypes(meta, specId);
  /* a version 1 manifest has no sequence numbers at all, also when a table upgraded to version 2 still lists it */
  const hasSequence = (file.schema.fields || []).some((/** @type {any} */ f) => f.name === "sequence_number");
  const v1 = meta.formatVersion === 1 || file.metadata["format-version"] === "1" || !hasSequence;
  const out = [];
  let nextRowId = manifest.firstRowId;
  for (const raw of file.records) {
    const e = /** @type {any} */ (raw);
    const status = /** @type {0 | 1 | 2} */ (Number(e.status));
    const d = e.data_file;
    if (!d || typeof d.file_path !== "string") throw new IcebergError(`manifest ${manifest.path}: an entry has no data file`);
    let firstRowId = d.first_row_id == null ? null : BigInt(d.first_row_id);
    if (firstRowId === null && nextRowId !== null && (d.content == null || Number(d.content) === 0)) {
      firstRowId = nextRowId;
      nextRowId += BigInt(d.record_count);
    }
    if (status === 2 && !options.all) continue;
    /** @param {unknown} own */
    const sequence = (own) => {
      if (v1) return 0n;
      if (own != null) return BigInt(/** @type {any} */ (own));
      if (status !== 1) throw new IcebergError(`manifest ${manifest.path}: an existing entry for ${d.file_path} has no sequence number`);
      return manifest.sequenceNumber;
    };
    /** @type {Map<number, unknown>} */
    const partition = new Map();
    for (const [name, value] of Object.entries(d.partition || {})) {
      const id = ids.get(name);
      if (id === undefined) continue;
      partition.set(id, iceFromAvro(types.get(id) ?? null, value));
    }
    out.push({
      status,
      snapshotId: e.snapshot_id == null ? manifest.addedSnapshotId : BigInt(e.snapshot_id),
      dataSequenceNumber: sequence(e.sequence_number),
      fileSequenceNumber: sequence(e.file_sequence_number),
      content: /** @type {0 | 1 | 2} */ (d.content == null ? 0 : Number(d.content)),
      path: d.file_path,
      format: String(d.file_format || "PARQUET").toUpperCase(),
      specId,
      partition,
      recordCount: Number(d.record_count),
      fileSize: Number(d.file_size_in_bytes),
      columnSizes: iceIntMap(d.column_sizes, Number),
      valueCounts: iceIntMap(d.value_counts, Number),
      nullCounts: iceIntMap(d.null_value_counts, Number),
      nanCounts: iceIntMap(d.nan_value_counts, Number),
      lowerBounds: iceIntMap(d.lower_bounds, (x) => x),
      upperBounds: iceIntMap(d.upper_bounds, (x) => x),
      splitOffsets: Array.isArray(d.split_offsets) ? d.split_offsets.map(Number) : null,
      equalityIds: Array.isArray(d.equality_ids) ? d.equality_ids.map(Number) : null,
      sortOrderId: d.sort_order_id == null ? null : Number(d.sort_order_id),
      referencedDataFile: typeof d.referenced_data_file === "string" ? d.referenced_data_file : null,
      contentOffset: d.content_offset == null ? null : Number(d.content_offset),
      contentSize: d.content_size_in_bytes == null ? null : Number(d.content_size_in_bytes),
      firstRowId,
    });
  }
  return out;
}
