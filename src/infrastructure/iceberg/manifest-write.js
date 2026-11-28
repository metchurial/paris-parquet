// Writing manifests and manifest lists, format versions 2 and 3 (specification, "Manifests" and "Manifest Lists"),
// with our own Avro writer. The Avro schemas are Iceberg's own, field ids and record names included (V2Metadata
// and V3Metadata in the Java implementation): readers resolve a manifest's schema against theirs by field id, and
// PyIceberg reads an int-keyed map only from an array of key/value records marked `"logicalType": "map"`. Version 3
// adds a data file's `first_row_id` (row lineage) and where a deletion vector is in its Puffin file
// (`content_offset`, `content_size_in_bytes`), and a manifest's `first_row_id` in the list.
//
// What a writer leaves for readers to fill in (inheritance): an ADDED entry carries its snapshot id but no sequence
// numbers, so a manifest written once stays right whatever sequence number the commit that lists it ends up with; a
// commit that has to retry rewrites only its manifest list and metadata file. EXISTING and DELETED entries carry
// every number explicitly. Row ids work the same way (v3): an ADDED data file has no first_row_id and inherits it
// from the manifest's, which the manifest list assigns once the commit knows the table's next row id; an EXISTING or
// DELETED one carries the one it had.
import { readAvroContainer, writeAvroContainer } from "../avro/index.js";
import { iceStringifyJson } from "./json.js";
import { iceTransformResultType } from "./transforms.js";
import { iceCompare, iceEncodeValue } from "./values.js";

/**
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {import("./metadata.js").IceTableMetadata} IceTableMetadata
 * @typedef {import("./metadata.js").IcePartitionSpec} IcePartitionSpec
 * @typedef {{
 *   content: 0 | 1 | 2,
 *   file_path: string,
 *   file_format: string,
 *   partition: Map<number, unknown>,
 *   record_count: number | bigint,
 *   file_size_in_bytes: number | bigint,
 *   column_sizes?: { key: number, value: number | bigint }[] | null,
 *   value_counts?: { key: number, value: number | bigint }[] | null,
 *   null_value_counts?: { key: number, value: number | bigint }[] | null,
 *   nan_value_counts?: { key: number, value: number | bigint }[] | null,
 *   lower_bounds?: { key: number, value: Uint8Array }[] | null,
 *   upper_bounds?: { key: number, value: Uint8Array }[] | null,
 *   key_metadata?: Uint8Array | null,
 *   split_offsets?: (number | bigint)[] | null,
 *   equality_ids?: number[] | null,
 *   sort_order_id?: number | null,
 *   referenced_data_file?: string | null,
 *   first_row_id?: bigint | null,
 *   content_offset?: number | null,
 *   content_size_in_bytes?: number | null,
 * }} IceDataFileRecord a data or delete file as a manifest holds it, its partition by partition field id
 * @typedef {{
 *   status: 0 | 1 | 2,
 *   snapshotId: bigint | null,
 *   sequenceNumber: bigint | null,
 *   fileSequenceNumber: bigint | null,
 *   file: IceDataFileRecord,
 * }} IceManifestEntryRecord
 * @typedef {Record<string, any>} IceManifestFileRecord a manifest list's entry, as the Avro record (snake_case)
 */

/** Avro names are [A-Za-z_][A-Za-z0-9_]*; Iceberg makes any other name fit the way Java's AvroSchemaUtil does. */
export function iceAvroName(name) {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  let out = "";
  for (const ch of name) {
    const ok = /[A-Za-z_]/.test(ch) || (out !== "" && /[0-9]/.test(ch));
    if (ok) out += ch;
    else if (out === "" && /[0-9]/.test(ch)) out += "_" + ch;
    else out += "_x" + /** @type {number} */ (ch.codePointAt(0)).toString(16).toUpperCase();
  }
  return out || "_";
}

/** The bytes a decimal of this precision takes as a fixed, the fewest that hold it (specification, appendix A). */
export function iceDecimalBytes(precision) {
  let bytes = 1;
  while (2n ** BigInt(bytes * 8 - 1) <= 10n ** BigInt(precision)) bytes++;
  return bytes;
}

/**
 * The Avro type a value of an Iceberg type is written as (specification, appendix A). `name` names a fixed, which
 * Avro wants unique in a schema.
 *
 * @param {IceType} type
 * @param {string} name
 * @returns {any}
 */
export function iceAvroType(type, name) {
  if (type.kind !== "primitive") throw new Error(`a partition value of type ${type.kind} cannot be written`);
  switch (type.name) {
    case "boolean": case "int": case "long": case "float": case "double": case "string":
      return type.name;
    case "binary":
      return "bytes";
    case "date":
      return { type: "int", logicalType: "date" };
    case "time":
      return { type: "long", logicalType: "time-micros" };
    case "timestamp": case "timestamptz":
      return { type: "long", logicalType: "timestamp-micros", "adjust-to-utc": type.name === "timestamptz" };
    case "timestamp_ns": case "timestamptz_ns":
      return { type: "long", logicalType: "timestamp-nanos", "adjust-to-utc": type.name === "timestamptz_ns" };
    case "uuid":
      return { type: "fixed", name: name + "_uuid", size: 16, logicalType: "uuid" };
    case "fixed":
      return { type: "fixed", name: name + "_fixed", size: type.length };
    case "decimal":
      return { type: "fixed", name: name + "_decimal", size: iceDecimalBytes(/** @type {number} */ (type.precision)), logicalType: "decimal", precision: type.precision, scale: type.scale };
    default:
      throw new Error(`a partition value of type ${type.name} cannot be written`);
  }
}

/**
 * Each partition field of a spec with its Avro name and its value's type.
 *
 * @param {IceTableMetadata} meta
 * @param {number} specId
 * @returns {{ fieldId: number, name: string, avroName: string, type: IceType }[]}
 */
export function icePartitionFields(meta, specId) {
  const spec = meta.specs.get(specId);
  if (!spec) throw new Error(`no partition spec ${specId} in this table`);
  return spec.fields.map((pf) => {
    let type = null;
    for (const s of [meta.schemas.get(meta.currentSchemaId), ...meta.schemas.values()]) {
      const e = s && s.byId.get(pf.sourceId);
      if (e) {
        type = iceTransformResultType(pf.transform, e.field.type);
        break;
      }
    }
    if (!type) throw new Error(`partition field ${pf.name} reads column ${pf.sourceId}, which no schema has`);
    return { fieldId: pf.fieldId, name: pf.name, avroName: iceAvroName(pf.name), type };
  });
}

/** @param {number} keyId @param {number} valueId @param {any} valueType @param {number} fieldId @param {string} name */
const iceAvroMap = (keyId, valueId, valueType, fieldId, name) => ({
  name,
  type: ["null", { type: "array", items: { type: "record", name: `k${keyId}_v${valueId}`, fields: [{ name: "key", type: "int", "field-id": keyId }, { name: "value", type: valueType, "field-id": valueId }] }, logicalType: "map" }],
  default: null,
  "field-id": fieldId,
});
/** @param {string} name @param {any} type @param {number} fieldId */
const iceAvroOptional = (name, type, fieldId) => ({ name, type: ["null", type], default: null, "field-id": fieldId });

/**
 * The manifest entry schema of format version 2 or 3, with the partition record of one spec.
 *
 * @param {{ fieldId: number, avroName: string, type: IceType }[]} partition
 * @param {number} [formatVersion]
 */
export function iceManifestEntrySchema(partition, formatVersion = 2) {
  const dataFile = {
    type: "record",
    name: "r2",
    fields: [
      { name: "content", type: "int", "field-id": 134 },
      { name: "file_path", type: "string", "field-id": 100 },
      { name: "file_format", type: "string", "field-id": 101 },
      {
        name: "partition",
        type: { type: "record", name: "r102", fields: partition.map((p) => iceAvroOptional(p.avroName, iceAvroType(p.type, "p" + p.fieldId), p.fieldId)) },
        "field-id": 102,
      },
      { name: "record_count", type: "long", "field-id": 103 },
      { name: "file_size_in_bytes", type: "long", "field-id": 104 },
      iceAvroMap(117, 118, "long", 108, "column_sizes"),
      iceAvroMap(119, 120, "long", 109, "value_counts"),
      iceAvroMap(121, 122, "long", 110, "null_value_counts"),
      iceAvroMap(138, 139, "long", 137, "nan_value_counts"),
      iceAvroMap(126, 127, "bytes", 125, "lower_bounds"),
      iceAvroMap(129, 130, "bytes", 128, "upper_bounds"),
      iceAvroOptional("key_metadata", "bytes", 131),
      iceAvroOptional("split_offsets", { type: "array", items: "long", "element-id": 133 }, 132),
      iceAvroOptional("equality_ids", { type: "array", items: "int", "element-id": 136 }, 135),
      iceAvroOptional("sort_order_id", "int", 140),
      ...(formatVersion >= 3 ? [iceAvroOptional("first_row_id", "long", 142)] : []),
      iceAvroOptional("referenced_data_file", "string", 143),
      ...(formatVersion >= 3 ? [iceAvroOptional("content_offset", "long", 144), iceAvroOptional("content_size_in_bytes", "long", 145)] : []),
    ],
  };
  return {
    type: "record",
    name: "manifest_entry",
    fields: [
      { name: "status", type: "int", "field-id": 0 },
      iceAvroOptional("snapshot_id", "long", 1),
      iceAvroOptional("sequence_number", "long", 3),
      iceAvroOptional("file_sequence_number", "long", 4),
      { name: "data_file", type: dataFile, "field-id": 2 },
    ],
  };
}

/** The manifest list (manifest_file) schema of format version 2; version 3 adds `first_row_id` (iceManifestListSchema). */
export const ICE_MANIFEST_LIST_SCHEMA = Object.freeze({
  type: "record",
  name: "manifest_file",
  fields: [
    { name: "manifest_path", type: "string", "field-id": 500 },
    { name: "manifest_length", type: "long", "field-id": 501 },
    { name: "partition_spec_id", type: "int", "field-id": 502 },
    { name: "content", type: "int", "field-id": 517 },
    { name: "sequence_number", type: "long", "field-id": 515 },
    { name: "min_sequence_number", type: "long", "field-id": 516 },
    { name: "added_snapshot_id", type: "long", "field-id": 503 },
    { name: "added_files_count", type: "int", "field-id": 504 },
    { name: "existing_files_count", type: "int", "field-id": 505 },
    { name: "deleted_files_count", type: "int", "field-id": 506 },
    { name: "added_rows_count", type: "long", "field-id": 512 },
    { name: "existing_rows_count", type: "long", "field-id": 513 },
    { name: "deleted_rows_count", type: "long", "field-id": 514 },
    iceAvroOptional("partitions", {
      type: "array",
      items: {
        type: "record",
        name: "r508",
        fields: [
          { name: "contains_null", type: "boolean", "field-id": 509 },
          iceAvroOptional("contains_nan", "boolean", 518),
          iceAvroOptional("lower_bound", "bytes", 510),
          iceAvroOptional("upper_bound", "bytes", 511),
        ],
      },
      "element-id": 508,
    }, 507),
    iceAvroOptional("key_metadata", "bytes", 519),
  ],
});

/** @param {number} formatVersion */
const iceManifestListSchema = (formatVersion) =>
  formatVersion >= 3 ? { ...ICE_MANIFEST_LIST_SCHEMA, fields: [...ICE_MANIFEST_LIST_SCHEMA.fields, iceAvroOptional("first_row_id", "long", 520)] } : ICE_MANIFEST_LIST_SCHEMA;

/**
 * Writes one manifest of one spec: data files (content 0) or delete files (content 1). Returns its bytes and the
 * manifest list entry that names it, except for the path, the sequence numbers and the snapshot id, which the commit
 * fills in (`iceManifestListEntry`).
 *
 * @param {{
 *   meta: IceTableMetadata,
 *   raw: any,
 *   specId: number,
 *   content: 0 | 1,
 *   entries: IceManifestEntryRecord[],
 *   codecs?: Record<string, any>,
 *   codec?: string,
 * }} options `raw` is the table metadata as parsed JSON, whose schema and spec are copied into the file's metadata
 * @returns {Promise<{ bytes: Uint8Array, summary: { specId: number, content: 0 | 1, added: number[], existing: number[], deleted: number[], minSequence: bigint | null, partitions: any[], unassignedRows: number } }>}
 *   `unassignedRows` counts the rows of the live data files without a first_row_id: the row ids the manifest needs
 */
export async function iceWriteManifest(options) {
  const { meta, raw, specId, content, entries } = options;
  const fields = icePartitionFields(meta, specId);
  const schema = iceManifestEntrySchema(fields, meta.formatVersion);
  const tableSchema = (raw.schemas || []).find((/** @type {any} */ s) => Number(s["schema-id"]) === meta.currentSchemaId) ?? raw.schema;
  const spec = (raw["partition-specs"] || []).find((/** @type {any} */ s) => Number(s["spec-id"]) === specId);
  /* counts as the manifest list wants them: [files, rows] per status */
  const added = [0, 0], existing = [0, 0], deleted = [0, 0];
  let minSequence = /** @type {bigint | null} */ (null);
  let unassignedRows = 0;
  /** @type {{ containsNull: boolean, containsNan: boolean, lower: unknown, upper: unknown }[]} */
  const sums = fields.map(() => ({ containsNull: false, containsNan: false, lower: undefined, upper: undefined }));
  const records = entries.map((e) => {
    const f = e.file;
    const rows = Number(f.record_count);
    const bucket = e.status === 1 ? added : e.status === 0 ? existing : deleted;
    bucket[0]++;
    bucket[1] += rows;
    if (f.content === 0 && e.status !== 2 && f.first_row_id == null) unassignedRows += rows;
    if (e.status !== 2 && e.sequenceNumber != null && (minSequence === null || e.sequenceNumber < minSequence)) minSequence = e.sequenceNumber;
    /** @type {Record<string, unknown>} */
    const partition = {};
    fields.forEach((p, i) => {
      const v = f.partition.has(p.fieldId) ? f.partition.get(p.fieldId) : null;
      partition[p.avroName] = v === undefined ? null : v;
      if (e.status === 2) return;
      const s = sums[i];
      if (v === null || v === undefined) s.containsNull = true;
      else if (typeof v === "number" && Number.isNaN(v)) s.containsNan = true;
      else {
        if (s.lower === undefined || iceCompare(v, s.lower) < 0) s.lower = v;
        if (s.upper === undefined || iceCompare(v, s.upper) > 0) s.upper = v;
      }
    });
    return {
      status: e.status,
      snapshot_id: e.snapshotId,
      sequence_number: e.sequenceNumber,
      file_sequence_number: e.fileSequenceNumber,
      data_file: {
        content: f.content,
        file_path: f.file_path,
        file_format: f.file_format,
        partition,
        record_count: f.record_count,
        file_size_in_bytes: f.file_size_in_bytes,
        column_sizes: f.column_sizes ?? null,
        value_counts: f.value_counts ?? null,
        null_value_counts: f.null_value_counts ?? null,
        nan_value_counts: f.nan_value_counts ?? null,
        lower_bounds: f.lower_bounds ?? null,
        upper_bounds: f.upper_bounds ?? null,
        key_metadata: f.key_metadata ?? null,
        split_offsets: f.split_offsets ?? null,
        equality_ids: f.equality_ids ?? null,
        sort_order_id: f.sort_order_id ?? null,
        referenced_data_file: f.referenced_data_file ?? null,
        ...(meta.formatVersion >= 3
          ? { first_row_id: f.content === 0 ? (f.first_row_id ?? null) : null, content_offset: f.content_offset ?? null, content_size_in_bytes: f.content_size_in_bytes ?? null }
          : {}),
      },
    };
  });
  const bytes = await writeAvroContainer(JSON.stringify(schema), records, {
    codec: options.codec ?? "deflate",
    codecs: options.codecs,
    metadata: {
      schema: iceStringifyJson(tableSchema),
      "schema-id": String(meta.currentSchemaId),
      "partition-spec": iceStringifyJson(spec ? spec.fields : []),
      "partition-spec-id": String(specId),
      "format-version": String(meta.formatVersion),
      content: content === 1 ? "deletes" : "data",
    },
  });
  const partitions = fields.map((p, i) => {
    const s = sums[i];
    const float = p.type.kind === "primitive" && (p.type.name === "float" || p.type.name === "double");
    return {
      contains_null: s.containsNull,
      contains_nan: float ? s.containsNan : null,
      lower_bound: s.lower === undefined ? null : iceEncodeValue(p.type, s.lower),
      upper_bound: s.upper === undefined ? null : iceEncodeValue(p.type, s.upper),
    };
  });
  return { bytes, summary: { specId, content, added, existing, deleted, minSequence, partitions, unassignedRows } };
}

/**
 * The manifest list entry of a manifest this commit wrote.
 *
 * @param {{ path: string, length: number, summary: Awaited<ReturnType<typeof iceWriteManifest>>["summary"] }} m
 * @param {bigint} sequenceNumber the commit's
 * @param {bigint} snapshotId the commit's
 * @returns {IceManifestFileRecord}
 */
export function iceManifestListEntry(m, sequenceNumber, snapshotId) {
  const s = m.summary;
  /* ADDED entries inherit the commit's sequence number; a manifest with no live entry at all takes it too */
  let min = s.added[0] > 0 || s.minSequence === null ? sequenceNumber : s.minSequence;
  if (s.minSequence !== null && s.minSequence < min) min = s.minSequence;
  return {
    manifest_path: m.path,
    manifest_length: m.length,
    partition_spec_id: s.specId,
    content: s.content,
    sequence_number: sequenceNumber,
    min_sequence_number: min,
    added_snapshot_id: snapshotId,
    added_files_count: s.added[0],
    existing_files_count: s.existing[0],
    deleted_files_count: s.deleted[0],
    added_rows_count: s.added[1],
    existing_rows_count: s.existing[1],
    deleted_rows_count: s.deleted[1],
    partitions: s.partitions,
    key_metadata: null,
    first_row_id: null,
    /* not a field of the schema: the row ids the manifest needs (iceAssignRowIds) */
    unassigned_rows: s.unassignedRows,
  };
}

/**
 * A manifest list's entries as Avro records of the version 2 schema, whatever version and field names they were
 * written with, so they can be listed again unchanged.
 *
 * @param {Uint8Array} bytes
 * @param {{ codecs?: Record<string, any> }} [options]
 * @returns {Promise<IceManifestFileRecord[]>}
 */
export async function iceReadManifestListRecords(bytes, options = {}) {
  const file = await readAvroContainer(bytes, { codecs: options.codecs, logicalTypes: false });
  return file.records.map((raw) => {
    const r = /** @type {any} */ (raw);
    const n = (/** @type {unknown} */ v) => (v === null || v === undefined ? 0 : v);
    return {
      manifest_path: r.manifest_path,
      manifest_length: r.manifest_length,
      partition_spec_id: r.partition_spec_id ?? 0,
      content: r.content ?? 0,
      sequence_number: r.sequence_number ?? 0n,
      min_sequence_number: r.min_sequence_number ?? 0n,
      added_snapshot_id: r.added_snapshot_id ?? 0n,
      added_files_count: n(r.added_files_count ?? r.added_data_files_count),
      existing_files_count: n(r.existing_files_count ?? r.existing_data_files_count),
      deleted_files_count: n(r.deleted_files_count ?? r.deleted_data_files_count),
      added_rows_count: n(r.added_rows_count),
      existing_rows_count: n(r.existing_rows_count),
      deleted_rows_count: n(r.deleted_rows_count),
      partitions: Array.isArray(r.partitions) ? r.partitions.map((/** @type {any} */ p) => ({
        contains_null: !!p.contains_null, contains_nan: p.contains_nan ?? null, lower_bound: p.lower_bound ?? null, upper_bound: p.upper_bound ?? null,
      })) : null,
      key_metadata: r.key_metadata ?? null,
      first_row_id: r.first_row_id ?? null,
      /* not a field of the schema (the writer leaves it out): whether the file counts above were written or are the
         zeros a version 1 list's missing counts became, so a manifest is never judged empty on a count nobody wrote */
      counts_known: (r.added_files_count ?? r.added_data_files_count) != null && (r.existing_files_count ?? r.existing_data_files_count) != null,
    };
  });
}

/**
 * Gives row ids to a v3 snapshot's data manifests (specification, "Row Lineage"): each data manifest without a
 * first_row_id takes the next range, from the table's next row id on, as wide as the rows of its data files that have
 * none (all the rows of a manifest this commit wrote; added and existing rows for a manifest listed before the table
 * was version 3). A manifest that has one keeps it, and a delete manifest has none. Answers how many ids it gave.
 *
 * @param {IceManifestFileRecord[]} records changed in place
 * @param {bigint} firstRowId the table's next row id, which is the snapshot's first-row-id
 * @returns {bigint}
 */
export function iceAssignRowIds(records, firstRowId) {
  let next = firstRowId;
  for (const r of records) {
    if (r.content !== 0 || r.first_row_id != null) continue;
    r.first_row_id = next;
    next += BigInt(r.unassigned_rows ?? Number(r.added_rows_count) + Number(r.existing_rows_count));
  }
  return next - firstRowId;
}

/**
 * Writes a manifest list of format version 2 or 3 (with each data manifest's first_row_id: iceAssignRowIds).
 *
 * @param {IceManifestFileRecord[]} records
 * @param {{ snapshotId: bigint, parentSnapshotId: bigint | null, sequenceNumber: bigint, formatVersion?: number, firstRowId?: bigint, codecs?: Record<string, any>, codec?: string }} options
 * @returns {Promise<Uint8Array>}
 */
export function iceWriteManifestList(records, options) {
  const version = options.formatVersion ?? 2;
  return writeAvroContainer(JSON.stringify(iceManifestListSchema(version)), records, {
    codec: options.codec ?? "deflate",
    codecs: options.codecs,
    metadata: {
      "snapshot-id": String(options.snapshotId),
      "parent-snapshot-id": options.parentSnapshotId === null ? "null" : String(options.parentSnapshotId),
      "sequence-number": String(options.sequenceNumber),
      "format-version": String(version),
      ...(version >= 3 ? { "first-row-id": String(options.firstRowId ?? 0n) } : {}),
    },
  });
}
