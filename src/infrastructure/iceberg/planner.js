// Scan planning: from a table's metadata and one snapshot to the data files a query reads, each with the byte ranges
// its row groups take, the deletes that apply to it as a survivor bitmap, and the counts of what was skipped and why.
//
// Pruning runs at three levels, cheapest first, each with the same evaluator (expression.js):
// 1. a manifest, by its partition summaries in the manifest list, before it is fetched;
// 2. a data file, by its partition tuple, the filter carried over through the spec's transforms;
// 3. a data file, by its column bounds and null and NaN counts.
// Delete manifests are pruned at level 1 only by sequence number (one older than every data file cannot apply);
// delete files are kept whole otherwise, since a delete that applies to a kept file must be read whatever the filter.
// This is what phase K of the key-first memo starts from: whole files are skipped before any footer is read.

import { iceApplyDeletes, iceDeleteIndex, iceDeletesFor } from "./deletes.js";
import { iceBindFilter, iceExactStat, iceMightMatch, iceProjectFilter } from "./expression.js";
import { IcebergError } from "./json.js";
import { icePartitionTypes, iceReadManifest, iceReadManifestList } from "./manifest.js";
import { iceSelectSnapshot } from "./metadata.js";
import { iceNameMapping } from "./parquet-columns.js";
import { iceDecodeValue } from "./values.js";

/**
 * @typedef {import("./metadata.js").IceTableMetadata} IceTableMetadata
 * @typedef {import("./metadata.js").IceSnapshot} IceSnapshot
 * @typedef {import("./types.js").IceSchema} IceSchema
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {import("./manifest.js").IceDataFile} IceDataFile
 * @typedef {import("./manifest.js").IceManifestFile} IceManifestFile
 * @typedef {import("./expression.js").IceBound} IceBound
 * @typedef {import("./expression.js").IceStat} IceStat
 * @typedef {import("./deletes.js").IceFileIO} IceFileIO
 * @typedef {import("./deletes.js").IceFileDeletes} IceFileDeletes
 * @typedef {import("./parquet-columns.js").IceParquet} IceParquet
 * @typedef {{
 *   file: IceDataFile,
 *   deletes: IceFileDeletes,
 *   ranges: Array<[number, number]>,
 *   survivors: Uint8Array | null,
 *   liveRows: number,
 * }} IceScanFile
 * @typedef {{
 *   manifests: number,
 *   manifestsSkipped: number,
 *   deleteManifests: number,
 *   deleteManifestsSkipped: number,
 *   dataFiles: number,
 *   filesSkippedByPartition: number,
 *   filesSkippedByMetrics: number,
 *   filesPlanned: number,
 *   deleteFiles: number,
 *   deleteFilesRead: number,
 *   positionDeletesApplied: number,
 *   equalityDeletesApplied: number,
 *   vectorsApplied: number,
 *   rowsPlanned: number,
 *   rowsDeleted: number,
 *   bytesPlanned: number,
 * }} IceScanStats
 * @typedef {{
 *   metadata: IceTableMetadata,
 *   snapshot: IceSnapshot | null,
 *   schema: IceSchema,
 *   filter: IceBound,
 *   files: IceScanFile[],
 *   stats: IceScanStats,
 * }} IceScanPlan
 * @typedef {{ metadata: IceTableMetadata, io: IceFileIO, codecs?: Record<string, any>, parquet?: IceParquet }} IceTable
 */

/**
 * The type a field id has in the scan's schema or, for a column since dropped, in the newest schema that had it.
 *
 * @param {IceTableMetadata} meta
 * @param {IceSchema} schema
 * @returns {(id: number) => IceType | null}
 */
export function iceTypeLookup(meta, schema) {
  const older = [...meta.schemas.values()].sort((a, b) => b.schemaId - a.schemaId);
  return (id) => {
    const own = schema.byId.get(id);
    if (own) return own.field.type;
    for (const s of older) {
      const e = s.byId.get(id);
      if (e) return e.field.type;
    }
    return null;
  };
}

/**
 * The byte ranges a data file's row groups take, from its split offsets: [offset_i, offset_i+1), the last one up to
 * where the footer starts (which the offsets do not give, so up to the file's end). A file without them is one range.
 *
 * @param {IceDataFile} f
 * @returns {Array<[number, number]>}
 */
export function iceFileRanges(f) {
  const offs = (f.splitOffsets || []).filter((o) => o >= 0 && o < f.fileSize).sort((a, b) => a - b);
  if (!offs.length) return [[0, f.fileSize]];
  return offs.map((o, i) => /** @type {[number, number]} */ ([o, i + 1 < offs.length ? offs[i + 1] : f.fileSize]));
}

/**
 * Plans a scan of one snapshot.
 *
 * @param {IceTable} table
 * @param {{
 *   snapshotId?: bigint | number | string | null,
 *   ref?: string | null,
 *   asOfMs?: number | null,
 *   filter?: any,
 *   deletes?: boolean,
 * }} [options] `filter` is a filter as expression.js describes; `deletes: false` plans without reading delete files
 *   (survivors stay null, the delete files are still listed per data file)
 * @returns {Promise<IceScanPlan>}
 */
export async function planIcebergScan(table, options = {}) {
  const meta = table.metadata;
  const { snapshot, schema } = iceSelectSnapshot(meta, options);
  const filter = iceBindFilter(options.filter, schema);
  /** @type {IceScanStats} */
  const stats = {
    manifests: 0, manifestsSkipped: 0, deleteManifests: 0, deleteManifestsSkipped: 0, dataFiles: 0, filesSkippedByPartition: 0,
    filesSkippedByMetrics: 0, filesPlanned: 0, deleteFiles: 0, deleteFilesRead: 0, positionDeletesApplied: 0, equalityDeletesApplied: 0,
    vectorsApplied: 0, rowsPlanned: 0, rowsDeleted: 0, bytesPlanned: 0,
  };
  if (!snapshot) return { metadata: meta, snapshot, schema, filter, files: [], stats };

  /** @type {IceManifestFile[]} */
  let manifests;
  if (snapshot.manifestList) {
    manifests = await iceReadManifestList(await table.io.readAll(snapshot.manifestList), { codecs: table.codecs });
  } else if (snapshot.manifests) {
    /* a version 1 snapshot may list its manifests inline: they are data manifests of the default spec */
    manifests = snapshot.manifests.map((path) => ({
      path, length: 0, specId: meta.defaultSpecId, content: 0, sequenceNumber: 0n, minSequenceNumber: 0n, addedSnapshotId: snapshot.snapshotId,
      addedFiles: null, existingFiles: null, deletedFiles: null, addedRows: null, existingRows: null, partitions: null, firstRowId: null,
    }));
  } else {
    throw new IcebergError(`snapshot ${snapshot.snapshotId} has neither a manifest list nor manifests`);
  }

  /** @type {Map<number, IceBound>} */
  const projected = new Map();
  /** @param {number} specId */
  const projectionFor = (specId) => {
    let p = projected.get(specId);
    if (!p) {
      const spec = meta.specs.get(specId);
      if (!spec) throw new IcebergError(`no partition spec ${specId} in this table`);
      p = iceProjectFilter(filter, spec.fields, iceSchemaWithSources(meta, schema));
      projected.set(specId, p);
    }
    return p;
  };
  const typeOf = iceTypeLookup(meta, schema);

  const dataManifests = manifests.filter((m) => m.content === 0);
  const deleteManifests = manifests.filter((m) => m.content === 1);
  stats.manifests = dataManifests.length;
  stats.deleteManifests = deleteManifests.length;

  /** @type {IceDataFile[]} */
  const dataFiles = [];
  for (const m of dataManifests) {
    const p = projectionFor(m.specId);
    if (m.partitions && !iceMightMatch(p, iceSummaryStats(meta, m))) {
      stats.manifestsSkipped++;
      continue;
    }
    for (const f of await iceReadManifest(await table.io.readAll(m.path), m, meta, { codecs: table.codecs })) {
      if (f.content !== 0) continue;
      stats.dataFiles++;
      const pp = projectionFor(f.specId);
      if (!iceMightMatch(pp, (id) => (f.partition.has(id) ? iceExactStat(f.partition.get(id)) : null))) {
        stats.filesSkippedByPartition++;
        continue;
      }
      if (f.recordCount === 0 || !iceMightMatch(filter, iceFileStats(f, typeOf))) {
        stats.filesSkippedByMetrics++;
        continue;
      }
      dataFiles.push(f);
    }
  }

  /** @type {IceDataFile[]} */
  const deleteFiles = [];
  if (dataFiles.length) {
    let oldest = dataFiles[0].dataSequenceNumber;
    for (const f of dataFiles) if (f.dataSequenceNumber < oldest) oldest = f.dataSequenceNumber;
    for (const m of deleteManifests) {
      /* every delete in this manifest is at or below its sequence number; an equality delete needs one strictly
         above a data file's, a position delete one at or above, so a manifest older than every kept file is moot */
      if (m.sequenceNumber < oldest) {
        stats.deleteManifestsSkipped++;
        continue;
      }
      for (const d of await iceReadManifest(await table.io.readAll(m.path), m, meta, { codecs: table.codecs })) {
        if (d.content === 0) continue;
        deleteFiles.push(d);
      }
    }
  } else {
    stats.deleteManifestsSkipped = deleteManifests.length;
  }
  stats.deleteFiles = deleteFiles.length;

  const index = iceDeleteIndex(deleteFiles);
  const unpartitioned = (/** @type {number} */ specId) => {
    const spec = meta.specs.get(specId);
    return !spec || spec.fields.every((f) => f.transform.name === "void");
  };
  const nameMapping = iceNameMapping(meta.properties["schema.name-mapping.default"]);
  const cache = new Map();
  /** @type {IceScanFile[]} */
  const files = [];
  for (const f of dataFiles) {
    const deletes = iceDeletesFor(f, index, unpartitioned);
    /** @type {IceScanFile} */
    const planned = { file: f, deletes, ranges: iceFileRanges(f), survivors: null, liveRows: f.recordCount };
    if (options.deletes !== false && (deletes.vector || deletes.positions.length || deletes.equalities.length)) {
      if (!table.parquet && (deletes.positions.length || deletes.equalities.length)) throw new IcebergError("deletes need a parquet reader (table.parquet)");
      const applied = await iceApplyDeletes(f, deletes, { io: table.io, parquet: /** @type {IceParquet} */ (table.parquet), typeOf, cache, nameMapping });
      planned.survivors = applied.survivors;
      planned.liveRows = f.recordCount - applied.deleted;
      stats.rowsDeleted += applied.deleted;
      stats.deleteFilesRead += applied.read.length;
      if (deletes.vector) stats.vectorsApplied++;
      stats.positionDeletesApplied += deletes.positions.length;
      stats.equalityDeletesApplied += deletes.equalities.length;
    }
    files.push(planned);
    stats.filesPlanned++;
    stats.rowsPlanned += planned.liveRows;
    stats.bytesPlanned += f.fileSize;
  }
  return { metadata: meta, snapshot, schema, filter, files, stats };
}

/**
 * The scan's schema, with any field an older partition spec still names (a source column since dropped) added from
 * the newest schema that had it, so a filter projects through every spec the snapshot's files were written with.
 *
 * @param {IceTableMetadata} meta
 * @param {IceSchema} schema
 * @returns {IceSchema}
 */
function iceSchemaWithSources(meta, schema) {
  const byId = new Map(schema.byId);
  for (const s of [...meta.schemas.values()].sort((a, b) => b.schemaId - a.schemaId)) {
    for (const [id, e] of s.byId) if (!byId.has(id)) byId.set(id, e);
  }
  return { ...schema, byId };
}

/**
 * A data file's column statistics as the evaluator reads them.
 *
 * @param {IceDataFile} f
 * @param {(id: number) => IceType | null} typeOf
 * @returns {(id: number) => IceStat | null}
 */
export function iceFileStats(f, typeOf) {
  return (id) => {
    const type = typeOf(id);
    if (!type || type.kind !== "primitive") return null;
    const values = f.valueCounts.get(id), nulls = f.nullCounts.get(id), nans = f.nanCounts.get(id);
    /** @type {IceStat} */
    const s = {
      noNulls: nulls === 0,
      allNull: nulls != null && values != null && nulls === values && values > 0,
      noNaN: nans === 0,
    };
    if (!f.valueCounts.has(id) && !f.lowerBounds.has(id) && !f.upperBounds.has(id) && !f.nullCounts.has(id)) return null;
    try {
      const lo = f.lowerBounds.get(id), hi = f.upperBounds.get(id);
      if (lo) s.lower = iceDecodeValue(type, lo);
      if (hi) s.upper = iceDecodeValue(type, hi);
    } catch {
      s.lower = undefined;
      s.upper = undefined;
    }
    return s;
  };
}

/**
 * A manifest's partition summaries as the evaluator reads them, by partition field id.
 *
 * @param {IceTableMetadata} meta
 * @param {IceManifestFile} m
 * @returns {(id: number) => IceStat | null}
 */
function iceSummaryStats(meta, m) {
  const spec = meta.specs.get(m.specId);
  const types = icePartitionTypes(meta, m.specId);
  /** @type {Map<number, IceStat>} */
  const out = new Map();
  if (spec && m.partitions && m.partitions.length === spec.fields.length) {
    spec.fields.forEach((pf, i) => {
      const sum = /** @type {import("./manifest.js").IceFieldSummary[]} */ (m.partitions)[i];
      const type = types.get(pf.fieldId);
      const float = type && type.kind === "primitive" && (type.name === "float" || type.name === "double");
      /** @type {IceStat} */
      const s = {
        noNulls: !sum.containsNull,
        allNull: sum.containsNull && !sum.lower && !sum.upper && (!float || sum.containsNan === false),
        noNaN: !float || sum.containsNan === false,
      };
      try {
        if (type && sum.lower) s.lower = iceDecodeValue(type, sum.lower);
        if (type && sum.upper) s.upper = iceDecodeValue(type, sum.upper);
      } catch {
        s.lower = undefined;
        s.upper = undefined;
      }
      out.set(pf.fieldId, s);
    });
  }
  return (id) => out.get(id) ?? null;
}
