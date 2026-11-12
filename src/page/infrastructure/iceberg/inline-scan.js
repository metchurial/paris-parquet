// Reading a table with its inline part (P11, decision 3): the read rule of domain/lake, done the way the scan already reads
// files. An inline delete clears its row in the file's survivor bitmap, as a position delete does, and the inline rows
// become one more data file, written to memory with the table's own data file writer. Everything after the plan (the
// dataset, pruning by footer statistics, key-first's passes, a DELETE's match per file) then reads the inline rows as
// it reads any file, and needs to know nothing of them.
//
// The inline file's rows are in the order the store gave them, so its row at position i is inline row i; a DELETE or
// UPDATE maps the positions it matches back to inline row ids that way (`inlineIds`).
//
// The inline file is made once per inline part. A store gives back the same inline part while the table's
// pointer and version are the same (lake-catalog/last-reads.js), so a table scanned again and again decodes its
// inline rows and writes their file once, and every later scan reads that file as it reads the others.
import { inlineDeletesByFile } from "../../domain/lake/index.js";
import { iceAllSurvive, iceClearRows, iceCountSurvivors } from "./deletes.js";
import { iceDecodeInlineRows } from "./inline-rows.js";
import { iceFileRanges } from "./planner.js";
import { iceWriteDataFile } from "./write-files.js";

/**
 * @typedef {import("./planner.js").IceScanPlan} IceScanPlan
 * @typedef {import("./planner.js").IceScanFile} IceScanFile
 * @typedef {import("./manifest.js").IceDataFile} IceDataFile
 * @typedef {import("./write-files.js").IceParquetWriter} IceParquetWriter
 * @typedef {import("../../domain/lake/inline-part.js").InlinePart} InlinePart
 * @typedef {IceScanFile & { inlineIds?: string[] }} IceInlineScanFile
 * @typedef {{ fileRows: number, inlineRows: number, inlineDeletes: number }} IceInlineStats
 */

/** Where the inline file is said to be: a location no store has, so nothing else can be at it. */
const ICE_INLINE_PREFIX = "inline:";

/** A manifest record's key-value list as the map a planned file carries. @param {{ key: number, value: any }[]} pairs */
const icePairs = (pairs) => new Map(pairs.map((p) => [p.key, p.value]));

/**
 * A plan with the table's inline part in it, and file access that also serves the inline file.
 *
 * @param {IceScanPlan} plan the current snapshot's plan
 * @param {InlinePart} inline
 * @param {{ io: any, parquet: IceParquetWriter }} options
 * @returns {Promise<{ plan: IceScanPlan & { files: IceInlineScanFile[], inline: IceInlineStats }, io: any }>}
 */
export async function iceWithInlinePart(plan, inline, options) {
  const byFile = inlineDeletesByFile(inline.deletes);
  let inlineDeletes = 0;
  /** @type {IceInlineScanFile[]} */
  const files = plan.files.map((planned) => {
    const positions = byFile.get(planned.file.path);
    if (!positions) return planned;
    const n = planned.file.recordCount;
    const bits = planned.survivors ? planned.survivors.slice() : iceAllSurvive(n);
    for (const p of positions) iceClearRows(bits, p, p + 1, n);
    const liveRows = iceCountSurvivors(bits);
    inlineDeletes += planned.liveRows - liveRows;
    return { ...planned, survivors: bits, liveRows };
  });
  const fileRows = files.reduce((n, f) => n + f.liveRows, 0);
  /** @type {Map<string, Uint8Array>} */
  const memory = new Map();
  if (inline.rows.length) {
    const made = await iceInlineFile(plan, inline, options.parquet);
    memory.set(made.file.path, made.bytes);
    const file = { ...made.file };
    files.push({ file, deletes: { vector: null, positions: [], equalities: [] }, ranges: iceFileRanges(file), survivors: null, liveRows: file.recordCount, inlineIds: made.ids });
  }
  const io = memory.size ? iceInlineIO(options.io, memory) : options.io;
  return { plan: { ...plan, files, inline: { fileRows, inlineRows: inline.rows.length, inlineDeletes } }, io };
}

/**
 * The inline rows' data file, made once for each inline part and each table metadata it is read with.
 *
 * @type {WeakMap<InlinePart, { of: string, made: Promise<{ file: IceDataFile, bytes: Uint8Array, ids: string[] }> }>}
 */
const iceInlineFiles = new WeakMap();

/**
 * The inline rows as one data file, in memory: decoded from their records into the reading schema's columns and
 * written with the table's data file writer.
 *
 * @param {IceScanPlan} plan
 * @param {InlinePart} inline
 * @param {IceParquetWriter} parquet
 */
function iceInlineFile(plan, inline, parquet) {
  const meta = plan.metadata;
  /* the file depends on the table's metadata too; a store gives one inline part for one pointer, so this always holds */
  const of = `${meta.location}\u0000${meta.lastSequenceNumber}\u0000${plan.schema.schemaId}`;
  const known = iceInlineFiles.get(inline);
  if (known && known.of === of) return known.made;
  const made = (async () => {
    const rows = iceDecodeInlineRows(meta.schemas, plan.schema, inline.rows);
    const path = `${ICE_INLINE_PREFIX}${meta.location}/${crypto.randomUUID()}.parquet`;
    /** @type {Uint8Array | null} */
    let bytes = null;
    const io = { put: async (/** @type {string} */ _at, /** @type {Uint8Array} */ b) => { bytes = b; } };
    const record = await iceWriteDataFile({ schema: plan.schema, rows, partition: new Map(), path, io, parquet });
    const sequence = meta.lastSequenceNumber + 1n;
    /** @type {IceDataFile} */
    const file = {
      status: 1, snapshotId: null, dataSequenceNumber: sequence, fileSequenceNumber: sequence, content: 0, path, format: "PARQUET",
      specId: meta.defaultSpecId, partition: record.partition, recordCount: rows.n, fileSize: record.file_size_in_bytes,
      columnSizes: icePairs(/** @type {any} */ (record.column_sizes)), valueCounts: icePairs(/** @type {any} */ (record.value_counts)),
      nullCounts: icePairs(/** @type {any} */ (record.null_value_counts)), nanCounts: icePairs(/** @type {any} */ (record.nan_value_counts)),
      lowerBounds: icePairs(/** @type {any} */ (record.lower_bounds)), upperBounds: icePairs(/** @type {any} */ (record.upper_bounds)),
      splitOffsets: record.split_offsets ?? null, equalityIds: null, sortOrderId: null, referencedDataFile: null,
      contentOffset: null, contentSize: null, firstRowId: null,
    };
    return { file, bytes: /** @type {Uint8Array} */ (/** @type {unknown} */ (bytes)), ids: Object.freeze(inline.rows.map((r) => r.id)) };
  })();
  iceInlineFiles.set(inline, { of, made });
  /* a failed write is not kept: the next scan tries again */
  made.catch(() => iceInlineFiles.delete(inline));
  return made;
}

/**
 * File access that serves the inline file from memory and every other location from `io`.
 *
 * @param {any} io
 * @param {Map<string, Uint8Array>} memory
 */
function iceInlineIO(io, memory) {
  return {
    ...io,
    async open(/** @type {string} */ location, /** @type {number | undefined} */ size) {
      const bytes = memory.get(location);
      if (!bytes) return io.open(location, size);
      return { name: location.split("/").pop(), size: bytes.length, read: async (/** @type {number} */ a, /** @type {number} */ b) => bytes.slice(a, b) };
    },
    async readAll(/** @type {string} */ location) {
      return memory.get(location) ?? io.readAll(location);
    },
  };
}
