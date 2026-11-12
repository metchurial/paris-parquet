// Opening an Iceberg table as a source: read its metadata, plan a scan of one snapshot, open the planned files.
// The snapshot is pinned here, once: every later read of the dataset (key-first's passes included) reads the files
// this plan named, so a commit that lands meanwhile changes nothing a query sees (P10, decision 3: isolated). With the
// table's inline part, read in the same transaction as the pointer (P11, decision 3), the plan also leaves out the rows
// deleted inline and reads the inline rows as one more file (inline-scan.js).
import { traceFor } from "../../application/ports/index.js";
import { openBlobSource } from "../sources/index.js";
import { iceOpenDataset } from "./dataset.js";
import { iceLocationKeys, iceSignedFileIO } from "./file-io.js";
import { iceWithInlinePart } from "./inline-scan.js";
import { iceParseMetadata } from "./metadata.js";
import { planIcebergScan } from "./planner.js";

/**
 * @typedef {import("./deletes.js").IceFileIO} IceFileIO
 * @typedef {import("./parquet-columns.js").IceParquet} IceParquet
 */

/**
 * Opens a table and builds the dataset the engine reads.
 *
 * Either `io` and `metadataLocation` (any file access, e.g. a local folder in tests), or `signer` and
 * `metadataKey` (the page: the metadata file's key in the store the broker signs for, the rest found from it).
 *
 * @param {{
 *   io?: IceFileIO,
 *   metadataLocation?: string,
 *   signer?: import("../../application/ports/blob-store.js").BlobSigner,
 *   metadataKey?: string,
 *   http?: any,
 *   parquet: IceParquet,
 *   codecs?: Record<string, any>,
 *   snapshotId?: bigint | number | string | null,
 *   ref?: string | null,
 *   asOfMs?: number | null,
 *   filter?: any,
 *   inline?: import("../../domain/lake/inline-part.js").InlinePart | null,
 *   onProgress?: (done: number, total: number, path: string) => void | Promise<void>,
 *   name?: string,
 *   version?: number,
 * }} options `inline` is the table's inline part, for the current snapshot only (`parquet` must then also write);
 *   `name` and `version` (the table store's, read with the pointer) are for the trace's scan line
 */
export async function openIcebergTable(options) {
  const began = performance.now();
  let io = options.io, bytes;
  if (io) {
    bytes = await io.readAll(/** @type {string} */ (options.metadataLocation));
  } else {
    if (!options.signer || !options.metadataKey) throw new Error("openIcebergTable needs io and metadataLocation, or signer and metadataKey");
    const src = await openBlobSource(options.signer, options.metadataKey, { http: options.http });
    bytes = await src.read(0, src.size);
  }
  const metadata = iceParseMetadata(bytes);
  if (!io) {
    io = iceSignedFileIO({ signer: /** @type {any} */ (options.signer), keyOf: iceLocationKeys(metadata.location, /** @type {string} */ (options.metadataKey)), http: options.http });
  }
  const table = { metadata, io, codecs: options.codecs, parquet: options.parquet };
  let plan = await planIcebergScan(table, { snapshotId: options.snapshotId, ref: options.ref, asOfMs: options.asOfMs, filter: options.filter });
  if (options.inline) {
    if (options.snapshotId != null || options.ref != null || options.asOfMs != null) throw new Error("the inline part belongs to the current snapshot; an older one is read without it");
    ({ plan, io } = await iceWithInlinePart(plan, options.inline, { io, parquet: /** @type {any} */ (options.parquet) }));
  }
  const dataset = await iceOpenDataset(plan, { io, parquet: options.parquet, onProgress: options.onProgress });
  iceTableTrace.on && iceTableTrace.info(iceScanText(options.name || metadata.location, plan, options.inline ?? null, options.version, Math.round(performance.now() - began)));
  return { metadata, plan, dataset, io };
}

/** The trace: one line per table scan, from the plan's counts; never a file's rows. */
const iceTableTrace = traceFor("lake");

/**
 * The scan line: the snapshot, what was read and pruned at each level, the deletes applied, and the inline part.
 * @param {string} name
 * @param {any} plan
 * @param {import("../../domain/lake/inline-part.js").InlinePart | null} inline
 * @param {number | undefined} version
 * @param {number} ms
 */
function iceScanText(name, plan, inline, version, ms) {
  const s = plan.stats;
  if (!plan.snapshot) return "scan " + name + ": no snapshot yet" + (inline ? ", " + inline.rows.length + " inline rows" : "") + ", " + ms + " ms";
  const pruned = s.filesSkippedByPartition + s.filesSkippedByMetrics;
  return "scan " + name + " at snapshot " + String(plan.snapshot.snapshotId) + (version !== undefined ? ", version " + version : "") + ": " +
    (s.manifests - s.manifestsSkipped) + " of " + s.manifests + " manifests read, " +
    s.filesPlanned + " data files planned, " + pruned + " of " + s.dataFiles + " pruned (" + s.filesSkippedByPartition + " by partition, " + s.filesSkippedByMetrics + " by column bounds), " +
    s.deleteFilesRead + " of " + s.deleteFiles + " delete files read, " + s.vectorsApplied + " deletion vectors, " + s.rowsDeleted.toLocaleString("en-US") + " rows deleted, " +
    s.rowsPlanned.toLocaleString("en-US") + " rows planned from files" + (inline ? ", inline part " + inline.rows.length.toLocaleString("en-US") + " rows and " + inline.deletes.length + " deletes" : "") + ", " + ms + " ms";
}
