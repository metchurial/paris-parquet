// Committing a change to an Iceberg table (P10, decisions 2 and 3): a new snapshot, its manifest list, a new metadata file,
// then one compare-and-swap of the catalog's pointer. Nothing is visible before the swap; a swap that loses leaves
// files nobody points to (orphans, which maintenance removes), never a half-made table.
//
// A lost swap is retried a bounded number of times, after a jittered pause. Before each retry the change is checked
// against every snapshot committed since the writer started (P10, decision 3):
// - an append conflicts with nothing: it is rebased onto the new current snapshot;
// - an overwrite or delete conflicts with a snapshot that removed one of the data files it touches, or added deletes
//   that may apply to one;
// - a schema change conflicts with any snapshot at all, since every one was written under the old schema.
// A conflict is reported with the snapshot that won.
//
// What is written once and what again: data files, delete files and the manifests that add them do not depend on the
// parent (ADDED entries inherit their sequence numbers), so they are reused by every attempt. The manifest list, the
// manifests rewritten to drop files, and the metadata file depend on the parent and are written per attempt.
//
// What a snapshot carries from its parent: every manifest that still lists a live file. A manifest whose files are all
// gone is left out (the snapshot that removed them recorded that in its own list, which is where a writer validating
// against it looks), and a position-delete file that applies only to a data file this change removes goes with it,
// so neither manifests nor deletes pile up behind overwrites and compactions.
//
// Manifests are merged as Java's MergingSnapshotProducer merges them: once a snapshot would carry more than
// `commit.manifest.min-count-to-merge` (100) manifests of one kind and spec, the carried ones are packed into manifests
// of up to `commit.manifest.target-size-bytes` (8 MB), their files EXISTING with the sequence numbers they had. So a
// table appended to a thousand times is read through a handful of manifests, not a thousand. A merged manifest is
// added by the merging snapshot but holds none of its own files, which is how the conflict check (which looks only
// at what a snapshot itself added or removed) tells it from a change.
//
// The swap is the table store's commit (P11): it moves the pointer only while it still says what the change was
// made against, and in the same transaction removes what the change takes out of the table's inline part (the inline
// rows an overwrite or a delete removes, the inline deletes of a file the change drops). The store refuses a change
// that would leave an inline delete pointing at a file the new snapshot no longer has.
//
// On a format version 3 table two things more. A change that deletes rows of a data file writes that file's
// whole deletion vector anew, its earlier deletes included (`vectored`), and the delete files that applied to that
// file alone leave the snapshot in the same commit, so a data file has at most one deletion vector. And the manifest
// list gives row ids (row lineage): each data manifest without a first_row_id takes the next range from the table's
// next-row-id, which the snapshot records as its first-row-id and advances by what it gave (added-rows).
//
// A commit whose answer is lost (the catalog's connection broke while the swap was in flight) may or may not have
// happened. It is settled, not assumed: the same compare-and-swap is sent again on a new connection, which moves the
// pointer only if the lost one did not, and the table then says whether this snapshot is in it.
import { LakeCatalogError, traceFor } from "../../application/ports/index.js";
import { ICE_FILE_PATH_ID } from "./deletes.js";
import { IcebergError, iceParseJson, iceStringifyJson } from "./json.js";
import { iceReadManifest } from "./manifest.js";
import { iceAssignRowIds, iceManifestListEntry, iceReadManifestListRecords, iceWriteManifest, iceWriteManifestList } from "./manifest-write.js";
import { iceParseMetadata } from "./metadata.js";
import { iceCompare } from "./values.js";

/**
 * @typedef {import("./metadata.js").IceTableMetadata} IceTableMetadata
 * @typedef {import("./metadata.js").IceSnapshot} IceSnapshot
 * @typedef {import("./manifest.js").IceDataFile} IceDataFile
 * @typedef {import("./manifest-write.js").IceDataFileRecord} IceDataFileRecord
 * @typedef {import("./write-files.js").IceWriteIO} IceWriteIO
 * @typedef {import("../../application/ports/lake-catalog.js").LakeCatalog} LakeCatalog
 * @typedef {import("../../application/ports/table-store.js").TableStore} TableStore
 * @typedef {import("../../domain/lake/inline-part.js").InlineDelete} InlineDelete
 * @typedef {{ raw: any, meta: IceTableMetadata, metadataLocation: string | null }} IceLoadedTable
 * @typedef {{ path: string, length: number, summary: Awaited<ReturnType<typeof iceWriteManifest>>["summary"] }} IceWrittenManifest
 * @typedef {{
 *   kind: "append" | "overwrite" | "delete" | "replace" | "schema",
 *   snapshotId: bigint,
 *   operationId: string,
 *   manifests: IceWrittenManifest[],
 *   removed: Set<string>,
 *   touched: Set<string>,
 *   schemaId: number,
 *   added: { dataFiles: number, records: number, bytes: number, deleteFiles: number, positionDeletes: number, vectors?: number },
 *   properties?: Record<string, string>,
 *   inline?: { removeRows?: string[], removeDeletes?: InlineDelete[] },
 *   vectored?: Set<string>,
 * }} IceChange `properties` go into the snapshot's summary beside the standard ones (which they never replace), as
 *   Java's SnapshotUpdate.set does: who wrote it, or which statement; `inline` is what the commit takes out of the
 *   table's inline part in the same transaction; `vectored` names the data files whose deletion vectors (v3) this
 *   change writes anew, so the delete files that applied to them alone go
 * @typedef {{
 *   snapshotId: string,
 *   operation: string,
 *   timestampMs: number,
 *   summary: Record<string, string>,
 *   metadataLocation: string | null,
 * }} IceWinner
 */

const iceText = new TextDecoder();

/*
 * The trace: the lake's producer. Every commit of a shared table goes through iceStoreCommit, inline or a
 * pointer swap, on every store, so its line is written there, once per commit: the id, the table's version before and
 * after, what it changed and its bytes. A retry after a lost race is a warn naming what won.
 */
const iceTrace = traceFor("lake");

/** The first part of a commit id, enough to follow one commit through the trace. @param {string} id */
const iceShortId = (id) => String(id).slice(0, 8);

/**
 * The commit line: what the change did to the table, as the store answered it.
 * @param {{ namespace: string, table: string }} o
 * @param {import("../../domain/lake/inline-part.js").TableChange & { commitId: string }} change
 * @param {import("../../application/ports/table-store.js").TableCommit} out
 * @param {{ lost: boolean, ms: number, bytes?: number, kind?: string, snapshotId?: bigint | null }} how
 */
function iceSayCommit(o, change, out, how) {
  const where = "commit " + iceShortId(change.commitId) + " " + o.namespace + "." + o.table;
  if (!out.committed) {
    iceTrace.info(where + ": refused (" + out.reason + "), the table changed under it, " + how.ms + " ms");
    return;
  }
  /* a catalog of files only keeps no log, and so no versions */
  const version = out.version ? "version " + (out.version - 1) + " → " + out.version : "no version (a catalog without a commit log)";
  if (out.again) {
    iceTrace.info(where + ": found in the commit log at version " + out.version + ", not applied again" + (how.lost ? " (its first answer was lost with the connection)" : ""));
    return;
  }
  const rows = change.addRows ? change.addRows.length : 0, gone = change.removeRows ? change.removeRows.length : 0;
  const deletes = change.addDeletes ? change.addDeletes.length : 0, undeleted = change.removeDeletes ? change.removeDeletes.length : 0;
  let bytes = how.bytes;
  if (bytes === undefined) bytes = (change.addRows ?? []).reduce((n, r) => n + r.record.length, 0);
  const what = change.next !== undefined
    ? "files" + (how.kind ? " (" + how.kind + (how.snapshotId != null ? " of snapshot " + how.snapshotId : "") + ")" : "") + ", pointer swapped" + (gone || undeleted ? ", " + gone + " inline rows and " + undeleted + " inline deletes taken out" : "")
    : "inline, +" + rows + " rows, -" + gone + " rows, +" + deletes + " deletes";
  iceTrace.info(where + ": " + version + ", " + what + ", " + bytes.toLocaleString("en-US") + " bytes written, " + how.ms + " ms" + (how.lost ? ", sent again after its answer was lost" : ""));
}

/**
 * Whether a delete file applies to removed data files only, so it goes with them: a position-delete file that names
 * its data file (referenced_data_file, or a file_path bound that is one path) when that file is removed.
 *
 * @param {IceDataFile} d
 * @param {Set<string>} removed
 */
function iceDeleteGoesWith(d, removed) {
  if (d.content !== 1 || !removed.size) return false;
  if (d.referencedDataFile) return removed.has(d.referencedDataFile);
  const lo = d.lowerBounds.get(ICE_FILE_PATH_ID), hi = d.upperBounds.get(ICE_FILE_PATH_ID);
  if (!lo || !hi) return false;
  const a = iceText.decode(lo);
  return a === iceText.decode(hi) && removed.has(a);
}

/**
 * A manifest list record as the manifest reader takes it.
 *
 * @param {any} rec
 * @returns {import("./manifest.js").IceManifestFile}
 */
function iceManifestOf(rec) {
  return {
    path: rec.manifest_path, length: Number(rec.manifest_length), specId: rec.partition_spec_id, content: rec.content === 1 ? 1 : 0,
    sequenceNumber: BigInt(rec.sequence_number), minSequenceNumber: BigInt(rec.min_sequence_number), addedSnapshotId: BigInt(rec.added_snapshot_id),
    addedFiles: null, existingFiles: null, deletedFiles: null, addedRows: null, existingRows: null, partitions: null,
    firstRowId: rec.first_row_id == null ? null : BigInt(rec.first_row_id),
  };
}

/** A random snapshot id, positive and non-zero, as Java makes them (63 random bits). */
export function iceNewSnapshotId() {
  for (;;) {
    const id = crypto.getRandomValues(new BigUint64Array(1))[0] & ((1n << 63n) - 1n);
    if (id) return id;
  }
}

/**
 * Reads a table's current metadata through the catalog.
 *
 * @param {LakeCatalog} catalog
 * @param {string} namespace
 * @param {string} table
 * @param {{ readAll: (location: string) => Promise<Uint8Array> }} io
 * @returns {Promise<IceLoadedTable & { metadataLocation: string }>}
 */
export async function iceLoadTable(catalog, namespace, table, io) {
  const ref = await catalog.loadTable(namespace, table);
  if (!ref) throw new LakeCatalogError("missing", `no table ${namespace}.${table} in catalog ${catalog.name}`);
  const text = iceText.decode(await io.readAll(ref.metadataLocation));
  const raw = iceParseJson(text);
  return { raw, meta: iceParseMetadata(raw), metadataLocation: ref.metadataLocation };
}

/** The version a metadata file's name carries (00012-….metadata.json is 12), or -1. */
function iceMetadataVersion(location) {
  const m = location ? /\/(\d+)-[^/]*\.metadata\.json$/.exec(location) : null;
  return m ? Number(m[1]) : -1;
}

/**
 * Where the metadata file that follows `current` goes: the next version number, and a name of its own, so two
 * writers racing for the same version never write the same file.
 *
 * @param {IceLoadedTable} current
 */
export function iceNextMetadataLocation(current) {
  const version = current.metadataLocation ? Math.max(iceMetadataVersion(current.metadataLocation), 0) + 1 : 0;
  return `${current.meta.location}/metadata/${String(version).padStart(5, "0")}-${crypto.randomUUID()}.metadata.json`;
}

/**
 * Adds the metadata file being replaced to a new metadata's log, keeping as many as the table asks
 * (`write.metadata.previous-versions-max`, 100 by default).
 *
 * @param {any} raw the new metadata, changed in place
 * @param {IceLoadedTable} current
 */
export function iceLogPreviousMetadata(raw, current) {
  if (!current.metadataLocation) return;
  const keep = Number(current.meta.properties["write.metadata.previous-versions-max"] ?? 100);
  const log = [...(Array.isArray(raw["metadata-log"]) ? raw["metadata-log"] : []), { "timestamp-ms": current.meta.lastUpdatedMs, "metadata-file": current.metadataLocation }];
  raw["metadata-log"] = log.slice(Math.max(0, log.length - keep));
}

/**
 * A data file as read from a manifest, back in the form a manifest is written from.
 *
 * @param {IceDataFile} f
 * @returns {IceDataFileRecord}
 */
function iceRecordOf(f) {
  const pairs = (/** @type {Map<number, any>} */ m) => [...m].map(([key, value]) => ({ key, value }));
  return {
    content: f.content, file_path: f.path, file_format: f.format, partition: f.partition, record_count: f.recordCount, file_size_in_bytes: f.fileSize,
    column_sizes: pairs(f.columnSizes), value_counts: pairs(f.valueCounts), null_value_counts: pairs(f.nullCounts), nan_value_counts: pairs(f.nanCounts),
    lower_bounds: pairs(f.lowerBounds), upper_bounds: pairs(f.upperBounds), split_offsets: f.splitOffsets, equality_ids: f.equalityIds,
    sort_order_id: f.sortOrderId, referenced_data_file: f.referencedDataFile,
    first_row_id: f.firstRowId, content_offset: f.contentOffset, content_size_in_bytes: f.contentSize,
  };
}

/** @param {Record<string, string>} s @param {string} k */
const iceSummaryNumber = (s, k) => (s && s[k] != null && /^-?\d+$/.test(s[k]) ? BigInt(s[k]) : null);

/**
 * Builds the snapshot's manifest list and metadata file on top of `current`, and writes both.
 *
 * @param {{
 *   io: IceWriteIO,
 *   current: IceLoadedTable,
 *   change: IceChange,
 *   attempt: number,
 *   now: () => number,
 *   codecs?: Record<string, any>,
 * }} o
 * @returns {Promise<{ metadataLocation: string, raw: any, sequenceNumber: bigint }>}
 */
export async function iceWriteSnapshot(o) {
  const { io, current, change } = o;
  const meta = current.meta;
  const loc = meta.location;
  const parent = meta.currentSnapshotId === null ? null : /** @type {IceSnapshot} */ (meta.snapshots.get(meta.currentSnapshotId));
  const sequenceNumber = meta.lastSequenceNumber + 1n;
  const now = o.now();

  /* the parent's manifests that still list a live file, with those holding a removed file (or a delete of one)
     rewritten */
  /** @type {any[]} */
  let carried = [];
  /** @type {any[]} */
  const rewritten = [];
  let removedRecords = 0, removedBytes = 0, removedFiles = 0, removedDeleteFiles = 0, removedVectors = 0, removedPositionDeletes = 0, removedDeleteBytes = 0;
  if (parent) {
    if (!parent.manifestList) throw new IcebergError(`snapshot ${parent.snapshotId} lists its manifests inline (format version 1); this page writes version 2 and 3 tables only`, "unsupported");
    carried = (await iceReadManifestListRecords(await io.readAll(parent.manifestList), { codecs: o.codecs }))
      .filter((rec) => !(rec.counts_known && Number(rec.added_files_count) + Number(rec.existing_files_count) === 0));
  }
  const vectored = change.vectored ?? new Set();
  if (change.removed.size || vectored.size) {
    const found = new Set();
    const keep = [];
    let k = 0;
    for (const rec of carried) {
      const content = /** @type {0 | 1} */ (rec.content === 1 ? 1 : 0);
      const manifest = iceManifestOf(rec);
      const entries = await iceReadManifest(await io.readAll(rec.manifest_path), manifest, meta, { codecs: o.codecs });
      const goes = (/** @type {IceDataFile} */ e) => (content === 0 ? change.removed.has(e.path) : iceDeleteGoesWith(e, change.removed) || iceDeleteGoesWith(e, vectored));
      if (!entries.some(goes)) {
        keep.push(rec);
        continue;
      }
      const out = entries.map((e) => {
        const gone = goes(e);
        if (gone && content === 0) {
          found.add(e.path);
          removedFiles++;
          removedRecords += e.recordCount;
          removedBytes += e.fileSize;
        } else if (gone) {
          removedDeleteFiles++;
          if (e.format === "PUFFIN") removedVectors++;
          removedPositionDeletes += e.recordCount;
          /* a Puffin file holds several vectors: what one takes is its blob */
          removedDeleteBytes += e.format === "PUFFIN" && e.contentSize != null ? e.contentSize : e.fileSize;
        }
        return {
          status: /** @type {0 | 2} */ (gone ? 2 : 0), snapshotId: gone ? change.snapshotId : e.snapshotId,
          sequenceNumber: e.dataSequenceNumber, fileSequenceNumber: e.fileSequenceNumber, file: iceRecordOf(e),
        };
      });
      const written = await iceWriteManifest({ meta, raw: current.raw, specId: manifest.specId, content, entries: out, codecs: o.codecs });
      const path = `${loc}/metadata/${change.operationId}-r${o.attempt}-m${k++}.avro`;
      await io.put(path, written.bytes);
      rewritten.push(iceManifestListEntry({ path, length: written.bytes.length, summary: written.summary }, sequenceNumber, change.snapshotId));
    }
    for (const p of change.removed) {
      if (!found.has(p)) throw new LakeCatalogError("conflict", `the data file ${p} is no longer in the table`);
    }
    carried = keep;
  }
  carried = await iceMergeManifests(o, carried, rewritten.length + change.manifests.length, sequenceNumber);
  const records = [...change.manifests.map((m) => iceManifestListEntry(m, sequenceNumber, change.snapshotId)), ...rewritten, ...carried];
  const lineage = meta.formatVersion >= 3;
  const firstRowId = meta.nextRowId ?? 0n;
  const addedRows = lineage ? iceAssignRowIds(records, firstRowId) : 0n;
  const listBytes = await iceWriteManifestList(records, {
    snapshotId: change.snapshotId, parentSnapshotId: parent ? parent.snapshotId : null, sequenceNumber, formatVersion: meta.formatVersion, firstRowId, codecs: o.codecs,
  });
  const listPath = `${loc}/metadata/snap-${change.snapshotId}-${o.attempt}-${change.operationId}.avro`;
  await io.put(listPath, listBytes);

  /* the summary: what this snapshot did, and the totals when the parent kept them */
  const a = change.added;
  const operation = change.kind === "schema" ? "replace" : change.kind;
  /** @type {Record<string, string>} */
  const summary = { operation };
  const put = (/** @type {string} */ k, /** @type {number} */ v) => {
    if (v) summary[k] = String(v);
  };
  put("added-data-files", a.dataFiles);
  put("added-records", a.records);
  put("added-files-size", a.bytes);
  /* as Java counts them: a deletion vector is a delete file and holds position deletes, but is no position-delete file */
  put("added-delete-files", a.deleteFiles);
  put("added-position-delete-files", a.deleteFiles - (a.vectors ?? 0));
  put("added-dvs", a.vectors ?? 0);
  put("added-position-deletes", a.positionDeletes);
  put("deleted-data-files", removedFiles);
  put("deleted-records", removedRecords);
  put("removed-delete-files", removedDeleteFiles);
  put("removed-position-delete-files", removedDeleteFiles - removedVectors);
  put("removed-dvs", removedVectors);
  put("removed-position-deletes", removedPositionDeletes);
  put("removed-files-size", removedBytes + removedDeleteBytes);
  const prev = parent ? parent.summary : null;
  const total = (/** @type {string} */ k, /** @type {number} */ delta) => {
    const was = prev ? iceSummaryNumber(prev, k) : 0n;
    if (was !== null) summary[k] = String(was + BigInt(delta));
  };
  total("total-records", a.records - removedRecords);
  total("total-files-size", a.bytes - removedBytes - removedDeleteBytes);
  total("total-data-files", a.dataFiles - removedFiles);
  total("total-delete-files", a.deleteFiles - removedDeleteFiles);
  total("total-position-deletes", a.positionDeletes - removedPositionDeletes);
  total("total-equality-deletes", 0);
  for (const [k, v] of Object.entries(change.properties || {})) if (!Object.hasOwn(summary, k)) summary[k] = String(v);

  const raw = structuredClone(current.raw);
  raw["last-sequence-number"] = sequenceNumber;
  if (lineage) raw["next-row-id"] = firstRowId + addedRows;
  raw["last-updated-ms"] = now;
  const snapshot = {
    "snapshot-id": change.snapshotId,
    ...(parent ? { "parent-snapshot-id": parent.snapshotId } : {}),
    "sequence-number": sequenceNumber,
    "timestamp-ms": now,
    "manifest-list": listPath,
    summary,
    "schema-id": change.schemaId,
    ...(lineage ? { "first-row-id": firstRowId, "added-rows": addedRows } : {}),
  };
  raw.snapshots = [...(Array.isArray(raw.snapshots) ? raw.snapshots : []), snapshot];
  raw["current-snapshot-id"] = change.snapshotId;
  raw.refs = { ...(raw.refs && typeof raw.refs === "object" ? raw.refs : {}), main: { "snapshot-id": change.snapshotId, type: "branch" } };
  raw["snapshot-log"] = [...(Array.isArray(raw["snapshot-log"]) ? raw["snapshot-log"] : []), { "timestamp-ms": now, "snapshot-id": change.snapshotId }];
  iceLogPreviousMetadata(raw, current);
  const metadataLocation = iceNextMetadataLocation(current);
  await io.put(metadataLocation, new TextEncoder().encode(iceStringifyJson(raw, 2)));
  return { metadataLocation, raw, sequenceNumber };
}

/**
 * Packs the carried manifests of each kind and spec into fewer, once there are more than the table's
 * `commit.manifest.min-count-to-merge` of them (100 by default; `commit.manifest-merge.enabled` false turns it off):
 * live entries only (what an older snapshot removed it recorded in its own list), each EXISTING with its own snapshot
 * id and sequence numbers, in manifests of up to `commit.manifest.target-size-bytes` (8 MB) of the manifests they
 * replace.
 *
 * @param {{ io: IceWriteIO, current: IceLoadedTable, change: IceChange, attempt: number, codecs?: Record<string, any> }} o
 * @param {any[]} carried manifest list records
 * @param {number} fresh how many manifests this snapshot adds or rewrites itself
 * @param {bigint} sequenceNumber
 * @returns {Promise<any[]>}
 */
async function iceMergeManifests(o, carried, fresh, sequenceNumber) {
  const props = o.current.meta.properties;
  if (String(props["commit.manifest-merge.enabled"] ?? "true").toLowerCase() === "false") return carried;
  const minCount = Math.max(2, Number(props["commit.manifest.min-count-to-merge"] ?? 100));
  const target = Number(props["commit.manifest.target-size-bytes"] ?? 8 * 1024 * 1024);
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const rec of carried) {
    const k = `${rec.content}|${rec.partition_spec_id}`;
    const g = groups.get(k) || [];
    g.push(rec);
    groups.set(k, g);
  }
  const out = [];
  let n = 0;
  for (const g of groups.values()) {
    if (g.length + fresh <= minCount) {
      out.push(...g);
      continue;
    }
    /* the smallest first, packed up to the target; a manifest at the target already stays as it is */
    const small = g.filter((r) => Number(r.manifest_length) < target).sort((a, b) => Number(a.manifest_length) - Number(b.manifest_length));
    out.push(...g.filter((r) => Number(r.manifest_length) >= target));
    /** @type {any[][]} */
    const bins = [];
    let bin = [], size = 0;
    for (const r of small) {
      if (bin.length && size + Number(r.manifest_length) > target) {
        bins.push(bin);
        bin = [];
        size = 0;
      }
      bin.push(r);
      size += Number(r.manifest_length);
    }
    if (bin.length) bins.push(bin);
    for (const b of bins) {
      if (b.length === 1) {
        out.push(b[0]);
        continue;
      }
      const content = /** @type {0 | 1} */ (b[0].content === 1 ? 1 : 0);
      const entries = [];
      for (const rec of b) {
        for (const e of await iceReadManifest(await o.io.readAll(rec.manifest_path), iceManifestOf(rec), o.current.meta, { codecs: o.codecs })) {
          entries.push({ status: /** @type {0} */ (0), snapshotId: e.snapshotId, sequenceNumber: e.dataSequenceNumber, fileSequenceNumber: e.fileSequenceNumber, file: iceRecordOf(e) });
        }
      }
      const written = await iceWriteManifest({ meta: o.current.meta, raw: o.current.raw, specId: b[0].partition_spec_id, content, entries, codecs: o.codecs });
      const path = `${o.current.meta.location}/metadata/${o.change.operationId}-r${o.attempt}-merged${n++}.avro`;
      await o.io.put(path, written.bytes);
      out.push(iceManifestListEntry({ path, length: written.bytes.length, summary: written.summary }, sequenceNumber, o.change.snapshotId));
    }
  }
  return out;
}

/**
 * Whether a delete file added by another snapshot may apply to one of `touched`.
 *
 * @param {IceDataFile} d
 * @param {Set<string>} touched
 */
function iceDeleteMayTouch(d, touched) {
  if (d.content === 2) return touched.size > 0;
  if (d.referencedDataFile) return touched.has(d.referencedDataFile);
  const lo = d.lowerBounds.get(ICE_FILE_PATH_ID), hi = d.upperBounds.get(ICE_FILE_PATH_ID);
  if (!lo || !hi) return touched.size > 0;
  const a = iceText.decode(lo), b = iceText.decode(hi);
  for (const p of touched) if (iceCompare(p, a) >= 0 && iceCompare(p, b) <= 0) return true;
  return false;
}

/**
 * Checks a change against the snapshots committed since `baseSnapshotId`, and names the first one it conflicts with.
 *
 * @param {IceChange} change
 * @param {bigint | null} baseSnapshotId the snapshot the change was made against
 * @param {number} baseSchemaId
 * @param {IceLoadedTable} current
 * @param {{ readAll: (location: string) => Promise<Uint8Array> }} io
 * @param {Record<string, any>} [codecs]
 * @returns {Promise<IceWinner | null>}
 */
export async function iceFindConflict(change, baseSnapshotId, baseSchemaId, current, io, codecs) {
  const meta = current.meta;
  /** @param {IceSnapshot} s */
  const winner = (s) => ({
    snapshotId: String(s.snapshotId), operation: s.summary.operation || "unknown", timestampMs: s.timestampMs, summary: s.summary, metadataLocation: current.metadataLocation,
  });
  /* the snapshots since the base, newest first; the base must still be an ancestor of the current one */
  /** @type {IceSnapshot[]} */
  const since = [];
  let id = meta.currentSnapshotId;
  while (id !== null && id !== baseSnapshotId) {
    const s = meta.snapshots.get(id);
    if (!s) break;
    since.push(s);
    id = s.parentSnapshotId;
  }
  if (id !== baseSnapshotId) {
    const s = meta.currentSnapshotId === null ? null : meta.snapshots.get(meta.currentSnapshotId);
    return s ? winner(s) : { snapshotId: "none", operation: "the table's history was rewritten", timestampMs: meta.lastUpdatedMs, summary: {}, metadataLocation: current.metadataLocation };
  }
  since.reverse();
  if (change.kind === "schema") {
    if (since.length) return winner(since[0]);
    if (meta.currentSchemaId !== baseSchemaId) {
      return { snapshotId: "none", operation: "schema change", timestampMs: meta.lastUpdatedMs, summary: {}, metadataLocation: current.metadataLocation };
    }
    return null;
  }
  if (change.kind === "append") return null;
  for (const s of since) {
    /* an append only adds data files: it removes nothing and deletes no row */
    if (s.summary.operation === "append" || !s.manifestList) continue;
    const list = await iceReadManifestListRecords(await io.readAll(s.manifestList), { codecs });
    for (const rec of list) {
      if (BigInt(rec.added_snapshot_id) !== s.snapshotId) continue;
      for (const e of await iceReadManifest(await io.readAll(rec.manifest_path), iceManifestOf(rec), meta, { codecs, all: true })) {
        if (e.snapshotId !== s.snapshotId) continue;
        if (e.content === 0 && e.status === 2 && change.touched.has(e.path)) return winner(s);
        if (e.content !== 0 && e.status === 1 && iceDeleteMayTouch(e, change.touched)) return winner(s);
      }
    }
  }
  return null;
}

/**
 * Commits a change: writes the snapshot on top of the current metadata, swaps the catalog's pointer, and on a lost
 * swap reloads, validates and tries again (at most `retries` more times, after a jittered pause).
 *
 * @param {{
 *   catalog: TableStore,
 *   namespace: string,
 *   table: string,
 *   io: IceWriteIO,
 *   base: IceLoadedTable & { metadataLocation: string },
 *   change: IceChange,
 *   codecs?: Record<string, any>,
 *   now?: () => number,
 *   retries?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   random?: () => number,
 *   onRetry?: (info: { attempt: number, winner: IceWinner | null }) => void,
 *   commitId?: string,
 * }} o `commitId` names the commit in the table's log (one is made when not given)
 * @returns {Promise<{
 *   metadataLocation: string,
 *   snapshotId: string,
 *   sequenceNumber: string,
 *   attempts: number,
 *   baseSnapshotId: string | null,
 *   parentSnapshotId: string | null,
 *   settled: number,
 *   version: number | null,
 * }>} `version` is the table's version the commit took (null for a catalog of files only); `baseSnapshotId` is the snapshot the change was made against, `parentSnapshotId` the one it was committed on
 *   (they differ after a retry); `settled` counts swaps whose answer was lost and had to be found out
 */
export async function iceCommit(o) {
  const now = o.now ?? (() => Date.now());
  const retries = o.retries ?? 4;
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const random = o.random ?? Math.random;
  const baseSnapshotId = o.base.meta.currentSnapshotId;
  const baseSchemaId = o.base.meta.currentSchemaId;
  let current = o.base;
  let settled = 0;
  /* one id for the commit whatever the attempts: the log then holds it once, under the version it took */
  const commitId = o.commitId ?? crypto.randomUUID();
  const idText = (/** @type {bigint | null} */ id) => (id === null ? null : String(id));
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      const found = await iceFindConflict(o.change, baseSnapshotId, baseSchemaId, current, o.io, o.codecs);
      if (found) {
        throw new LakeCatalogError("conflict",
          `${o.namespace}.${o.table}: snapshot ${found.snapshotId} (${found.operation}, committed ${new Date(found.timestampMs).toISOString()}) changed what this ${o.change.kind} ${o.change.kind === "schema" ? "was written against" : "touches"}; nothing was committed`,
          { winner: found });
      }
    }
    const written = await iceWriteSnapshot({ io: o.io, current, change: o.change, attempt, now, codecs: o.codecs });
    const expected = /** @type {string} */ (current.metadataLocation);
    let version = null;
    const swapped = await iceSwap(o, expected, written.metadataLocation, {
      snapshotId: o.change.snapshotId, sleep, onLost: () => settled++, commitId, onCommitted: (v) => { version = v; },
      change: { removedFiles: [...o.change.removed], ...(o.change.inline ?? {}) },
      bytes: o.change.added ? o.change.added.bytes : 0, kind: o.change.kind,
    });
    if (swapped) {
      return {
        metadataLocation: written.metadataLocation, snapshotId: String(o.change.snapshotId), sequenceNumber: String(written.sequenceNumber), attempts: attempt + 1,
        baseSnapshotId: idText(baseSnapshotId), parentSnapshotId: idText(current.meta.currentSnapshotId), settled, version,
      };
    }
    const reloaded = await iceLoadTable(o.catalog, o.namespace, o.table, o.io);
    if (reloaded.metadataLocation === expected) {
      /* the pointer did not move, so nobody won: the update matched no row this role may change */
      const role = typeof (/** @type {any} */ (o.catalog).role) === "function" ? await /** @type {any} */ (o.catalog).role().catch(() => null) : null;
      throw new LakeCatalogError("refused", `${role ? "the role " + role : "this session"} may not commit to ${o.namespace}.${o.table} in catalog ${o.catalog.name} (no write grant on namespace ${o.namespace})`);
    }
    if (attempt >= retries) {
      throw new LakeCatalogError("conflict", `${o.namespace}.${o.table}: ${attempt + 1} attempts each lost to another commit; nothing was committed`, {
        winner: { snapshotId: String(reloaded.meta.currentSnapshotId), operation: "", timestampMs: reloaded.meta.lastUpdatedMs, summary: {}, metadataLocation: reloaded.metadataLocation },
      });
    }
    if (o.onRetry) o.onRetry({ attempt: attempt + 1, winner: null });
    /* what won: the snapshot now current, and the version its metadata file carries */
    const won = reloaded.meta.currentSnapshotId === null ? null : reloaded.meta.snapshots.get(reloaded.meta.currentSnapshotId);
    iceTrace.warn("commit " + iceShortId(commitId) + " " + o.namespace + "." + o.table + ": lost the swap to snapshot " + String(reloaded.meta.currentSnapshotId) +
      (won && won.summary && won.summary.operation ? " (" + won.summary.operation + ")" : "") + ", metadata " + iceMetadataVersion(/** @type {string} */ (reloaded.metadataLocation)) +
      "; retry " + (attempt + 1) + " of " + retries + " on top of it");
    await sleep(Math.round((25 << Math.min(attempt, 6)) * (0.5 + random())));
    current = reloaded;
  }
}

/**
 * Sends one change to the table store. When its answer is lost with the connection, the same change, under the same
 * commit id, is sent again on a fresh connection, a few times: the store's commit log answers whether it was applied
 * (and with which version), so it is never applied twice. `lost` says the first answer was lost; when the catalog
 * stays out of reach the answer is `unknown`.
 *
 * @param {{ catalog: TableStore, namespace: string, table: string }} o
 * @param {import("../../domain/lake/inline-part.js").TableChange & { commitId: string }} change
 * @param {{ sleep?: (ms: number) => Promise<void>, onLost?: () => void, what?: string, bytes?: number, kind?: string, snapshotId?: bigint | null }} [options]
 *   `bytes`, `kind` and `snapshotId` are for the trace's commit line: the files' bytes the change wrote, its Iceberg
 *   operation and the snapshot it makes
 * @returns {Promise<{ out: import("../../application/ports/table-store.js").TableCommit, lost: boolean }>}
 */
export async function iceStoreCommit(o, change, options = {}) {
  const began = performance.now();
  const said = (/** @type {{ out: import("../../application/ports/table-store.js").TableCommit, lost: boolean }} */ r) => {
    iceTrace.on && iceSayCommit(o, change, r.out, { lost: r.lost, ms: Math.round(performance.now() - began), bytes: options.bytes, kind: options.kind, snapshotId: options.snapshotId });
    return r;
  };
  try {
    return said({ out: await o.catalog.commit(o.namespace, o.table, change), lost: false });
  } catch (e) {
    if (!(e instanceof LakeCatalogError && e.lost)) throw e;
    if (options.onLost) options.onLost();
    iceTrace.warn("commit " + iceShortId(change.commitId) + " " + o.namespace + "." + o.table + ": its answer was lost with the catalog's connection; sending it again under the same id");
    const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let last = /** @type {unknown} */ (e);
    for (let i = 0; i < 6; i++) {
      await sleep(50 << i);
      try {
        return said({ out: await o.catalog.commit(o.namespace, o.table, change), lost: true });
      } catch (again) {
        if (again instanceof LakeCatalogError && (again.code === "refused" || again.code === "missing")) throw again;
        last = again;
      }
    }
    throw new LakeCatalogError("unknown",
      `${o.namespace}.${o.table}: the connection to the catalog broke while ${options.what ?? "a commit"} was being committed, and it could not be found out whether it was; reload the table to see (${/** @type {any} */ (last) && /** @type {any} */ (last).message ? /** @type {any} */ (last).message : String(last)})`,
      { cause: last });
  }
}

/**
 * One compare-and-swap of the table's pointer through the table store's commit (with whatever else the change takes out
 * of the inline part), sent again when its answer is lost (iceStoreCommit). A store that keeps a commit log answers
 * the second sending itself. A catalog of files only cannot, so when the pointer has moved by then, the table says
 * whether `next` made it: the pointer, its metadata log, or, once others committed on top, `snapshotId` in its
 * history. Because metadata locations are never reused, a pointer that has moved away from `expected` can never come
 * back to it, so a lost swap still on its way cannot land after this has answered no.
 *
 * A commit the store refuses for its inline part (a row it removes is gone, a file it drops still has inline deletes) is a
 * conflict: another transaction changed what this one was made against. One refused because the pointer moved answers
 * false, as a lost swap always has.
 *
 * @param {{ catalog: TableStore, namespace: string, table: string, io: { readAll: (location: string) => Promise<Uint8Array> } }} o
 * @param {string} expected
 * @param {string} next
 * @param {{
 *   snapshotId?: bigint | null,
 *   sleep?: (ms: number) => Promise<void>,
 *   onLost?: () => void,
 *   onCommitted?: (version: number) => void,
 *   commitId?: string,
 *   change?: { removedFiles?: string[], removeRows?: string[], removeDeletes?: InlineDelete[] },
 *   bytes?: number,
 *   kind?: string,
 * }} [options] `bytes` and `kind` (the files written, the Iceberg operation) go to the trace's commit line
 * @returns {Promise<boolean>}
 */
export async function iceSwap(o, expected, next, options = {}) {
  const change = { ...(options.change ?? {}), commitId: options.commitId ?? crypto.randomUUID(), expected, next };
  const what = options.snapshotId != null ? "snapshot " + options.snapshotId : "a commit";
  const { out, lost } = await iceStoreCommit(o, change, { sleep: options.sleep, onLost: options.onLost, what, bytes: options.bytes ?? 0, kind: options.kind, snapshotId: options.snapshotId });
  if (out.committed) {
    if (options.onCommitted) options.onCommitted(out.version);
    return true;
  }
  if (out.reason !== "moved") {
    throw new LakeCatalogError("conflict", `${o.namespace}.${o.table}: ${out.detail}; nothing was committed`, {
      winner: { snapshotId: "none", operation: `the table's inline part changed (${out.reason})`, timestampMs: Date.now(), summary: {}, metadataLocation: null },
    });
  }
  if (!lost) return false;
  const ref = await o.catalog.loadTable(o.namespace, o.table);
  if (!ref || ref.metadataLocation === expected) return false;
  if (ref.metadataLocation === next) return true;
  const now = await iceLoadTable(o.catalog, o.namespace, o.table, o.io);
  if (options.snapshotId != null && now.meta.snapshots.has(options.snapshotId)) return true;
  const log = Array.isArray(now.raw["metadata-log"]) ? now.raw["metadata-log"] : [];
  return log.some((/** @type {any} */ x) => x && x["metadata-file"] === next);
}
