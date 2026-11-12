// The writes a shared table takes (P10, decision 7; P11, decision 2), as the engine calls them: CREATE TABLE … AS, INSERT
// INTO … (an append, or with `overwrite` a replacement of every row), DELETE FROM … WHERE and UPDATE … SET. Each is
// one commit of the table store.
//
// What each needs from outside is handed in: the catalog (a TableStore, which holds each table's pointer and inline
// part), file access per table (`storage`, broker-signed in the page, the disk in tests), and the page's parquet reader
// and writer. Rows come in the engine's relation form, one relation or a sequence of them.
//
// Where a write goes (P11): with `inline`, a write whose change fits that limit is one transaction of the store
// that adds inline rows, inline deletes or both, and writes no file. A bigger one is written to files (write-files.js)
// and committed by a pointer swap that, in the same transaction, removes what it takes out of the inline part.
//
// A DELETE or UPDATE decides which rows go file by file, the inline rows read as one more file (inline-scan.js):
// either with a plain-data filter (expression.js's form), evaluated exactly here, or with `match`, a function the
// engine gives that answers which positions of one data file its WHERE selects.
//
// Tables are written in format version 2 or 3 (`formatVersion` when one is made; 2 by default). Rows deleted from
// files go to position-delete files on version 2, and on version 3 to deletion vectors: one per data file, its
// earlier deletes folded in, all of one commit's in one Puffin file. Row ids (v3 row lineage) are the commit's
// (commit.js); a row a compaction or an UPDATE writes again keeps its own (lineage.js). An UPDATE that goes inline
// keeps it too: the inline row carries it, and the flush writes it into the row's new file.
import { LakeCatalogError, traceFor } from "../../application/ports/index.js";
import { inlineDeletesByFile } from "../../domain/lake/index.js";
import { iceCommit, iceNewSnapshotId, iceStoreCommit, iceWriteSnapshot } from "./commit.js";
import { iceApplyDeletes } from "./deletes.js";
import { iceDecodeInlineRows, iceEncodeInlineRows } from "./inline-rows.js";
import { iceWithInlinePart } from "./inline-scan.js";
import { IcebergError, iceParseJson, iceStringifyJson } from "./json.js";
import { ICE_LAST_UPDATED_SEQUENCE_NUMBER, ICE_ROW_ID, iceRowLineage, iceSchemaWithLineage } from "./lineage.js";
import { iceReadManifest, iceReadManifestList } from "./manifest.js";
import { iceWriteManifest } from "./manifest-write.js";
import { iceParseMetadata } from "./metadata.js";
import { iceLeavesById, iceNameMapping, iceReadColumnsById } from "./parquet-columns.js";
import { planIcebergScan } from "./planner.js";
import { iceWriteDeletionVectors } from "./puffin.js";
import { iceBindRowFilter, iceEvalRowFilter, iceRowFilterIds } from "./row-filter.js";
import { iceApplyTransform, iceParseTransform } from "./transforms.js";
import { iceDecodeValue, iceValueFromJson } from "./values.js";
import { iceDataFileWriter, iceRowsFromRelation, iceTypeFromEngine, iceValuesFromPhysical, iceWritePositionDeletes } from "./write-files.js";

/**
 * @typedef {import("../../application/ports/lake-catalog.js").LakeCatalog} LakeCatalog
 * @typedef {import("./write-files.js").IceWriteIO} IceWriteIO
 * @typedef {import("./write-files.js").IceEngineRelation} IceEngineRelation
 * @typedef {import("./write-files.js").IceParquetWriter} IceParquetWriter
 * @typedef {import("./parquet-columns.js").IceParquet} IceParquet
 * @typedef {import("./commit.js").IceChange} IceChange
 * @typedef {import("./commit.js").IceLoadedTable} IceLoadedTable
 * @typedef {import("./manifest-write.js").IceDataFileRecord} IceDataFileRecord
 * @typedef {import("../../application/ports/table-store.js").TableStore} TableStore
 * @typedef {import("../../domain/lake/inline-part.js").InlinePart} InlinePart
 * @typedef {{ n: number, values: Map<number, unknown[]> }} IceRows
 * @typedef {{ rows: number, bytes: number }} LakeInlineLimit
 * @typedef {IceEngineRelation | Iterable<IceEngineRelation> | AsyncIterable<IceEngineRelation>} IceSource
 * @typedef {{
 *   catalog: TableStore,
 *   namespace: string,
 *   table: string,
 *   storage: (namespace: string, table: string) => IceWriteIO,
 *   parquet: IceParquet & IceParquetWriter,
 *   codecs?: Record<string, any>,
 *   now?: () => number,
 *   retries?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   targetFileBytes?: number,
 *   bufferBytes?: number,
 *   onRetry?: (info: { attempt: number }) => void,
 *   snapshotProperties?: Record<string, string>,
 *   inline?: LakeInlineLimit | null,
 *   commitId?: string,
 *   metadataFiles?: ReturnType<typeof lakeMetadataFiles>,
 * }} LakeWriteOptions `snapshotProperties` are written into the commit's snapshot summary; with `inline`, a write whose
 *   change fits that limit goes to the table's inline part instead of files (P11, decision 2), and once the table's
 *   inline part passes it, it is flushed; `commitId` names the statement's commit in the table's log; `metadataFiles`
 *   keeps the metadata files the session has read, so a table's is read once
 * @typedef {{
 *   rows: number,
 *   committed: boolean,
 *   snapshotId: string | null,
 *   metadataLocation: string | null,
 *   attempts: number,
 *   dataFiles: number,
 *   deleteFiles: number,
 *   removedFiles: number,
 *   baseSnapshotId?: string | null,
 *   parentSnapshotId?: string | null,
 *   sequenceNumber?: string | null,
 *   settled?: number,
 *   inline?: boolean,
 *   inlineRows?: number,
 *   inlineDeletes?: number,
 *   version?: number | null,
 *   baseVersion?: number,
 *   flushed?: any,
 * }} LakeWriteResult `baseSnapshotId` is the snapshot the statement read (what an overwrite replaced, what a
 *   delete's filter saw), `parentSnapshotId` the one its snapshot was committed on top of; `settled` counts swaps whose answer was lost
 *   with the catalog's connection and found out afterwards
 */

/*
 * The trace: a table made (its version 0), a flush, and a retry after a lost race, one line each. The commits
 * themselves are said by commit.js's iceStoreCommit, which every commit goes through.
 */
const lakeTrace = traceFor("lake");

/**
 * The source's relations one at a time, without ever holding more than the one being written.
 * @param {IceSource} source
 * @returns {AsyncGenerator<IceEngineRelation>}
 */
async function* lakeChunks(source) {
  if (source && typeof source === "object" && "cols" in source && Array.isArray(/** @type {any} */ (source).cols)) {
    yield /** @type {IceEngineRelation} */ (source);
    return;
  }
  for await (const r of /** @type {AsyncIterable<IceEngineRelation>} */ (source)) yield r;
}

/** @param {LakeWriteOptions} o */
const lakeIO = (o) => o.storage(o.namespace, o.table);

/**
 * The source's relations as rows of the table's current schema, one chunk at a time.
 *
 * @param {IceLoadedTable} t
 * @param {IceSource} source
 * @param {string[] | null} columns
 * @returns {AsyncGenerator<IceRows>}
 */
async function* lakeRowsOf(t, source, columns) {
  const schema = /** @type {any} */ (t.meta.schemas.get(t.meta.currentSchemaId));
  for await (const rel of lakeChunks(source)) yield iceRowsFromRelation(rel, schema, columns);
}

/**
 * Writes rows into new data files of the table and the manifest that adds them.
 *
 * @param {LakeWriteOptions} o
 * @param {IceLoadedTable} t
 * @param {Iterable<IceRows> | AsyncIterable<IceRows>} source
 * @param {IceWriteIO} io
 * @param {bigint} snapshotId
 * @param {string} operationId
 * @param {boolean} [lineage] whether the rows carry their row lineage (an UPDATE's, on v3), written as two more columns
 */
async function lakeWriteData(o, t, source, io, snapshotId, operationId, lineage = false) {
  const schema = /** @type {any} */ (t.meta.schemas.get(t.meta.currentSchemaId));
  const writer = iceDataFileWriter({
    meta: t.meta, schema: lineage ? iceSchemaWithLineage(schema) : schema, specId: t.meta.defaultSpecId, io, parquet: o.parquet, operationId,
    targetFileBytes: o.targetFileBytes, bufferBytes: o.bufferBytes,
  });
  let rows = 0;
  for await (const iceRows of source) {
    rows += iceRows.n;
    await writer.add(iceRows);
  }
  const files = await writer.finish();
  /** @type {import("./commit.js").IceWrittenManifest[]} */
  const manifests = [];
  if (files.length) {
    const written = await iceWriteManifest({
      meta: t.meta, raw: t.raw, specId: t.meta.defaultSpecId, content: 0, codecs: o.codecs,
      entries: files.map((file) => ({ status: 1, snapshotId, sequenceNumber: null, fileSequenceNumber: null, file })),
    });
    const path = `${t.meta.location}/metadata/${operationId}-m0.avro`;
    await io.put(path, written.bytes);
    manifests.push({ path, length: written.bytes.length, summary: written.summary });
  }
  return { rows, files, manifests };
}

/** @param {IceDataFileRecord[]} files */
const lakeBytes = (files) => files.reduce((s, f) => s + Number(f.file_size_in_bytes), 0);

/**
 * A partition spec as the engine names it: `[{ column, transform }]`, transform `identity`, `year`, `month`, `day`,
 * `hour`, `bucket[N]` or `truncate[N]` (Spark's `days(ts)`, `bucket(16, id)` are read the same way).
 *
 * @param {{ column: string, transform?: string, name?: string }[]} spec
 * @param {{ id: number, name: string, type: any }[]} fields
 */
function lakeSpecFields(spec, fields) {
  let next = 1000;
  return spec.map((p) => {
    const f = fields.find((x) => x.name === p.column) || fields.find((x) => x.name.toLowerCase() === String(p.column).toLowerCase());
    if (!f) throw new IcebergError(`PARTITIONED BY names ${p.column}, which the table does not have`, "invalid");
    const text = lakeTransformText(p.transform ?? "identity");
    const transform = iceParseTransform(text);
    if (!transform.known || transform.name === "void") throw new IcebergError(`partition transform ${p.transform} is not one this page writes`, "unsupported");
    /* a transform the column's type does not take is refused now, not halfway through the write */
    const sample = { boolean: true, int: 1, long: 1n, float: 1, double: 1, decimal: 1n, string: "a", date: 1, time: 1n, timestamp: 1n, timestamptz: 1n, binary: new Uint8Array(1) }[f.type.name];
    try {
      iceApplyTransform(transform, f.type, sample);
    } catch (e) {
      throw new IcebergError(`PARTITIONED BY ${p.transform}(${p.column}): ${/** @type {Error} */ (e).message}`, "invalid");
    }
    if (transform.name === "bucket" && (f.type.name === "float" || f.type.name === "double" || f.type.name === "boolean")) {
      throw new IcebergError(`PARTITIONED BY bucket(${p.column}): a ${f.type.name} cannot be bucketed`, "invalid");
    }
    const suffix = transform.name === "identity" ? "" : "_" + (transform.name === "truncate" ? "trunc" : transform.name);
    return { name: p.name || f.name + suffix, transform: transform.text, "source-id": f.id, "field-id": next++ };
  });
}

/** `days` is `day`, `bucket(16)` is `bucket[16]`. */
function lakeTransformText(t) {
  const s = String(t).trim().toLowerCase();
  const m = /^(bucket|truncate)\s*[[(]\s*(\d+)\s*[\])]$/.exec(s);
  if (m) return `${m[1]}[${m[2]}]`;
  return { years: "year", months: "month", days: "day", hours: "hour", date: "day" }[s] ?? s;
}

/**
 * Where a new table goes: its namespace's `location` property and the table's name, else the catalog's warehouse,
 * the namespace and the name (JdbcCatalog's defaultWarehouseLocation).
 *
 * @param {Record<string, string>} props
 * @param {string | undefined} warehouse
 * @param {string} namespace
 * @param {string} table
 */
function lakeTableLocation(props, warehouse, namespace, table) {
  if (props.location) return props.location.replace(/\/+$/, "") + "/" + table;
  if (!warehouse) throw new IcebergError(`namespace ${namespace} has no location property and the catalog no warehouse: where would ${table} go?`, "invalid");
  return warehouse.replace(/\/+$/, "") + "/" + namespace + "/" + table;
}

/**
 * CREATE TABLE ns.t AS <source>: a new table of format version 2, or 3 with `formatVersion: 3`, its columns those of
 * the source, optionally partitioned, with one snapshot holding the rows (none for an empty source). The commit is the catalog row's insert:
 * a table of that name made meanwhile is a conflict, and this one's files stay orphans.
 *
 * @param {LakeWriteOptions & {
 *   source: IceSource,
 *   columnNames?: string[] | null,
 *   spec?: { column: string, transform?: string, name?: string }[] | null,
 *   warehouse?: string,
 *   location?: string,
 *   properties?: Record<string, string>,
 *   ifNotExists?: boolean,
 *   formatVersion?: 2 | 3,
 * }} o
 * @returns {Promise<LakeWriteResult & { location: string | null }>}
 */
export async function lakeCreateTableAs(o) {
  const began = performance.now();
  const props = await o.catalog.namespaceProperties(o.namespace);
  if (props === null) throw new LakeCatalogError("missing", `namespace ${o.namespace} does not exist in catalog ${o.catalog.name}; an administrator creates it`);
  if (await o.catalog.loadTable(o.namespace, o.table)) {
    if (o.ifNotExists) return { rows: 0, committed: false, snapshotId: null, metadataLocation: null, attempts: 0, dataFiles: 0, deleteFiles: 0, removedFiles: 0, location: null };
    throw new LakeCatalogError("exists", `table ${o.namespace}.${o.table} already exists in catalog ${o.catalog.name}`);
  }
  const chunks = lakeChunks(o.source);
  const first = await chunks.next();
  if (first.done) throw new IcebergError("CREATE TABLE AS needs a source with columns", "invalid");
  const head = first.value;
  const names = o.columnNames && o.columnNames.length ? o.columnNames : head.cols.map((c) => c.name);
  if (names.length !== head.cols.length) throw new IcebergError(`${names.length} column name(s) for ${head.cols.length} column(s)`, "invalid");
  const seen = new Set();
  const fields = head.cols.map((c, i) => {
    const name = names[i];
    if (seen.has(name.toLowerCase())) throw new IcebergError(`two columns are named ${name}; name them apart`, "invalid");
    seen.add(name.toLowerCase());
    return { id: i + 1, name, required: false, type: iceTypeFromEngine(c.type, name) };
  });
  const jsonType = (/** @type {any} */ t) => (t.name === "decimal" ? `decimal(${t.precision}, ${t.scale})` : t.name);
  const specFields = lakeSpecFields(o.spec || [], fields);
  const location = (o.location ?? lakeTableLocation(props, o.warehouse, o.namespace, o.table)).replace(/\/+$/, "");
  const now = (o.now ?? (() => Date.now()))();
  const formatVersion = o.formatVersion ?? 2;
  if (formatVersion !== 2 && formatVersion !== 3) throw new IcebergError(`this page writes Iceberg format versions 2 and 3, not ${formatVersion}`, "unsupported");
  const raw = iceParseJson(JSON.stringify({
    "format-version": formatVersion,
    ...(formatVersion === 3 ? { "next-row-id": 0 } : {}),
    "table-uuid": crypto.randomUUID(),
    location,
    "last-sequence-number": 0,
    "last-updated-ms": now,
    "last-column-id": fields.length,
    "current-schema-id": 0,
    schemas: [{ type: "struct", "schema-id": 0, fields: fields.map((f) => ({ id: f.id, name: f.name, required: false, type: jsonType(f.type) })) }],
    "default-spec-id": 0,
    "partition-specs": [{ "spec-id": 0, fields: specFields }],
    "last-partition-id": specFields.length ? specFields[specFields.length - 1]["field-id"] : 999,
    "default-sort-order-id": 0,
    "sort-orders": [{ "order-id": 0, fields: [] }],
    properties: { "created-by": "paris-parquet", ...(o.properties || {}) },
    "current-snapshot-id": -1,
    refs: {},
    snapshots: [],
    "snapshot-log": [],
    "metadata-log": [],
  }));
  const t = { raw, meta: iceParseMetadata(raw), metadataLocation: null };
  const io = lakeIO(o);
  const snapshotId = iceNewSnapshotId();
  const operationId = crypto.randomUUID();
  const replay = (async function* () {
    yield head;
    for (let r = await chunks.next(); !r.done; r = await chunks.next()) yield r.value;
  })();
  const data = await lakeWriteData(o, t, lakeRowsOf(t, replay, names), io, snapshotId, operationId);
  let metadataLocation;
  if (data.files.length) {
    /** @type {IceChange} */
    const change = {
      kind: "append", snapshotId, operationId, manifests: data.manifests, removed: new Set(), touched: new Set(), schemaId: 0, properties: o.snapshotProperties,
      added: { dataFiles: data.files.length, records: data.rows, bytes: lakeBytes(data.files), deleteFiles: 0, positionDeletes: 0 },
    };
    metadataLocation = (await iceWriteSnapshot({ io, current: t, change, attempt: 0, now: () => now, codecs: o.codecs })).metadataLocation;
  } else {
    metadataLocation = `${location}/metadata/00000-${crypto.randomUUID()}.metadata.json`;
    await io.put(metadataLocation, new TextEncoder().encode(iceStringifyJson(raw, 2)));
  }
  try {
    await o.catalog.createTable(o.namespace, o.table, metadataLocation);
  } catch (e) {
    if (e instanceof LakeCatalogError && e.code === "exists") {
      const other = await o.catalog.loadTable(o.namespace, o.table).catch(() => null);
      throw new LakeCatalogError("conflict", `table ${o.namespace}.${o.table} was created by another writer meanwhile (${other ? other.metadataLocation : "?"}); this one's files are orphans`, {
        winner: { snapshotId: "none", operation: "create", timestampMs: Date.now(), summary: {}, metadataLocation: other ? other.metadataLocation : null },
      });
    }
    throw e;
  }
  /* a table is made at version 0 of its log: every commit after it takes the next */
  lakeTrace.on && lakeTrace.info("create " + o.namespace + "." + o.table + " in catalog " + o.catalog.name + ": version 0, " + data.rows.toLocaleString("en-US") + " rows in " +
    data.files.length + " files, " + lakeBytes(data.files).toLocaleString("en-US") + " bytes written, format version " + formatVersion + ", " + Math.round(performance.now() - began) + " ms");
  return {
    rows: data.rows, committed: true, snapshotId: data.files.length ? String(snapshotId) : null, metadataLocation, attempts: 1,
    dataFiles: data.files.length, deleteFiles: 0, removedFiles: 0, location,
  };
}

/** Every live data file of a table's current snapshot. */
async function lakeLiveFiles(o, t, io) {
  const plan = await planIcebergScan({ metadata: t.meta, io, codecs: o.codecs, parquet: o.parquet }, { deletes: false });
  return plan.files.map((f) => f.file.path);
}

/**
 * The format version a table must have for this page to write it.
 * @param {IceLoadedTable} t @param {string} name
 */
function lakeWritable(t, name) {
  if (t.meta.formatVersion !== 2 && t.meta.formatVersion !== 3) {
    throw new IcebergError(`${name} is an Iceberg format version ${t.meta.formatVersion} table; this page writes version 2 and 3 tables only`, "unsupported");
  }
}

/**
 * The table as one read of the table store sees it: its current metadata, and its inline part from the same
 * transaction (P11, decision 3).
 *
 * @param {LakeWriteOptions} o
 * @param {IceWriteIO} io
 * @returns {Promise<{ t: IceLoadedTable & { metadataLocation: string }, inline: InlinePart, version: number }>}
 */
async function lakeRead(o, io) {
  const read = await o.catalog.read(o.namespace, o.table);
  if (!read) throw new LakeCatalogError("missing", `no table ${o.namespace}.${o.table} in catalog ${o.catalog.name}`);
  return { t: await lakeMetadataOf(o, read.pointer.metadataLocation, io), inline: read.inline, version: read.version };
}

/**
 * The metadata files a session has read, parsed, kept by table and location. A metadata file is written once under a
 * name of its own and never changed (Iceberg's rule, and iceWriteSnapshot's), so what was read at a location once
 * holds for good: a table's writes read its current metadata file once, not at every statement. The `keep`
 * most recently used are kept. What is kept is shared, so nothing may change it: a commit makes new metadata from a
 * copy (commit.js), as it always has.
 *
 * @param {number} [keep]
 */
export function lakeMetadataFiles(keep = 16) {
  /** @type {Map<string, Promise<IceLoadedTable & { metadataLocation: string }>>} */
  const parsed = new Map();
  return {
    /**
     * @param {string} table the catalog, namespace and table the file is of: two tables may have files at the same
     *   location (an imported table keeps the location it was written with)
     * @param {string} location
     * @param {{ readAll: (location: string) => Promise<Uint8Array> }} io
     */
    read(table, location, io) {
      const key = table + "\0" + location;
      let p = parsed.get(key);
      if (p) parsed.delete(key);
      else {
        p = io.readAll(location).then((bytes) => {
          const raw = iceParseJson(new TextDecoder().decode(bytes));
          return { raw, meta: iceParseMetadata(raw), metadataLocation: location };
        });
        p.catch(() => parsed.delete(key));
      }
      parsed.set(key, p);
      if (parsed.size > keep) parsed.delete(/** @type {string} */ (parsed.keys().next().value));
      return p;
    },
  };
}

/**
 * A table's metadata file at `location`, read and parsed, or found among those the session has read
 * (`o.metadataFiles`).
 *
 * @param {{ catalog: { name: string }, namespace: string, table: string, metadataFiles?: ReturnType<typeof lakeMetadataFiles> }} o
 * @param {string} location
 * @param {{ readAll: (location: string) => Promise<Uint8Array> }} io
 * @returns {Promise<IceLoadedTable & { metadataLocation: string }>}
 */
async function lakeMetadataOf(o, location, io) {
  if (o.metadataFiles) return o.metadataFiles.read([o.catalog.name, o.namespace, o.table].join("\0"), location, io);
  const raw = iceParseJson(new TextDecoder().decode(await io.readAll(location)));
  return { raw, meta: iceParseMetadata(raw), metadataLocation: location };
}

/** How much of a table's current snapshot a description reads: its manifest list, and at most these manifests and entries. */
export const LAKE_DESCRIBE_LIMIT = Object.freeze({ manifests: 16, entries: 20000 });

/**
 * What a repository page shows of a table: its metadata as written (schema, partition specs, sort orders,
 * snapshots, properties, identifier fields), its inline part's rows, and from the current snapshot's manifest list and
 * up to LAKE_DESCRIBE_LIMIT of its manifests the files, rows and bytes, the files' formats, and each column's null and
 * value counts and bounds over the files read. `bounded` says the manifests were more than were read. Null when the
 * catalog has no such table.
 *
 * @param {{ catalog: any, namespace: string, table: string, storage: (namespace: string, table: string) => { readAll: (location: string) => Promise<Uint8Array> },
 *   metadataFiles?: ReturnType<typeof lakeMetadataFiles>, codecs?: any, limit?: { manifests: number, entries: number } }} o
 */
export async function lakeDescribeTable(o) {
  const limit = o.limit ?? LAKE_DESCRIBE_LIMIT;
  const read = typeof o.catalog.read === "function" ? await o.catalog.read(o.namespace, o.table) : null;
  const ref = read ? { metadataLocation: read.pointer.metadataLocation } : await o.catalog.loadTable(o.namespace, o.table);
  if (!ref) return null;
  const io = o.storage(o.namespace, o.table);
  const { meta } = await lakeMetadataOf(o, ref.metadataLocation, io);
  const schema = meta.schemas.get(meta.currentSchemaId);
  const snapshot = meta.currentSnapshotId === null ? null : meta.snapshots.get(meta.currentSnapshotId) ?? null;
  const files = { data: 0, deletes: 0, rows: 0, deletedRows: 0, bytes: 0, formats: /** @type {Set<string>} */ (new Set()), manifests: 0, read: 0 };
  /** @type {Map<number, { nulls: number, values: number, bytes: number, lower: any, upper: any }>} */
  const stats = new Map();
  let bounded = false;
  if (snapshot && snapshot.manifestList) {
    const list = await iceReadManifestList(await io.readAll(snapshot.manifestList), { codecs: o.codecs });
    files.manifests = list.length;
    for (const m of list) {
      if (m.content === 0) {
        files.rows += (m.addedRows ?? 0) + (m.existingRows ?? 0);
        files.data += (m.addedFiles ?? 0) + (m.existingFiles ?? 0);
      } else files.deletes += (m.addedFiles ?? 0) + (m.existingFiles ?? 0);
    }
    let entries = 0;
    for (const m of list) {
      if (files.read >= limit.manifests || entries >= limit.entries) {
        bounded = true;
        break;
      }
      const got = await iceReadManifest(await io.readAll(m.path), m, meta, { codecs: o.codecs });
      files.read++;
      for (const f of got) {
        entries++;
        files.formats.add(f.format);
        if (f.content !== 0) {
          files.deletedRows += f.recordCount;
          continue;
        }
        files.bytes += f.fileSize;
        for (const [id, n] of f.nullCounts || []) lakeStat(stats, id).nulls += n;
        for (const [id, n] of f.valueCounts || []) lakeStat(stats, id).values += n;
        for (const [id, n] of f.columnSizes || []) lakeStat(stats, id).bytes += n;
        for (const [id, b] of f.lowerBounds || []) lakeBound(lakeStat(stats, id), "lower", schema.byId.get(id)?.field, b);
        for (const [id, b] of f.upperBounds || []) lakeBound(lakeStat(stats, id), "upper", schema.byId.get(id)?.field, b);
      }
    }
  }
  const inline = read && read.inline ? { rows: (read.inline.rows || []).length, deletes: (read.inline.deletes || []).length } : null;
  return { metadataLocation: ref.metadataLocation, meta, schema, snapshot, files: { ...files, formats: [...files.formats] }, stats, bounded, inline };
}
/** @param {Map<number, any>} stats @param {number} id */
const lakeStat = (stats, id) => {
  if (!stats.has(id)) stats.set(id, { nulls: 0, values: 0, bytes: 0, lower: null, upper: null });
  return stats.get(id);
};
/** A bound of one file, kept when it widens what is kept: decoded by the column's type. @param {any} s @param {"lower" | "upper"} side @param {any} field @param {any} bytes */
function lakeBound(s, side, field, bytes) {
  if (!field || !(bytes instanceof Uint8Array)) return;
  let v;
  try {
    v = iceDecodeValue(field.type, bytes);
  } catch (_e) {
    return;
  }
  const was = s[side];
  if (was === null || (side === "lower" ? v < was : v > was)) s[side] = v;
}

/** The statement's commit id: the one given, else a new one. @param {LakeWriteOptions} o */
const lakeCommitId = (o) => o.commitId ?? crypto.randomUUID();

/** How big an inline part is: its rows and deletes, and its rows' bytes. @param {InlinePart} inline */
const lakeInlineSize = (inline) => ({ count: inline.rows.length + inline.deletes.length, bytes: inline.rows.reduce((n, r) => n + r.record.length, 0) });

/**
 * Flushes the table when its inline part, as it was read plus what this statement added, has passed the limit. A
 * flush that fails leaves the statement committed (its rows are inline, and safe): the next write, or a flush on
 * demand, tries again.
 *
 * @param {LakeWriteOptions} o
 * @param {InlinePart} before
 * @param {number} count rows and deletes the statement added
 * @param {number} bytes bytes of the rows it added
 */
async function lakeFlushWhenFull(o, before, count, bytes) {
  const size = lakeInlineSize(before);
  if (!o.inline || (size.count + count <= o.inline.rows && size.bytes + bytes <= o.inline.bytes)) return null;
  try {
    return await lakeFlush({ ...o, commitId: undefined });
  } catch (e) {
    return { error: /** @type {Error} */ (e).message };
  }
}

/**
 * The limit of a statement's change to a table's inline part (P11, decision 4): up to it a write goes inline, past it
 * the write goes to files.
 */
export const LAKE_INLINE_LIMIT = Object.freeze({ rows: 10000, bytes: 8 * 1024 * 1024 });

/**
 * Whether a statement's change to the inline part stays within the limit, so it is written inline.
 *
 * @param {LakeInlineLimit | null | undefined} limit
 * @param {number} rows rows and deletes the statement adds
 * @param {number} bytes the bytes of the rows it adds
 */
const lakeFitsInline = (limit, rows, bytes) => !!limit && rows <= limit.rows && bytes <= limit.bytes;

/**
 * INSERT INTO ns.t <source>: an append, or with `overwrite` the replacement of every row the table held when the
 * statement started (its files, and its inline part in the same commit).
 *
 * With `inline`, an append whose rows fit the limit is one transaction of the table store that adds them to the
 * inline part, and writes no file (P11, decision 2). A bigger one is written to data files and committed, as
 * DuckLake writes only small inserts inline: a bulk load is what files are for.
 *
 * @param {LakeWriteOptions & { source: IceSource, columns?: string[] | null, overwrite?: boolean }} o
 * @returns {Promise<LakeWriteResult>}
 */
export async function lakeInsert(o) {
  const io = lakeIO(o);
  const { t, inline, version: baseVersion } = await lakeRead(o, io);
  lakeWritable(t, `${o.namespace}.${o.table}`);
  const commitId = lakeCommitId(o);
  const schema = /** @type {any} */ (t.meta.schemas.get(t.meta.currentSchemaId));
  const rows = lakeRowsOf(t, o.source, o.columns ?? null);
  /** @type {IceRows[]} rows read before the statement turned out too big to go inline */
  const held = [];
  if (o.inline && !o.overwrite) {
    /** @type {{ schemaId: number, record: Uint8Array }[]} */
    const records = [];
    let bytes = 0, fits = true;
    for (let r = await rows.next(); !r.done; r = await rows.next()) {
      held.push(r.value);
      for (const rec of iceEncodeInlineRows(schema, r.value)) {
        records.push(rec);
        bytes += rec.record.length;
      }
      if (!lakeFitsInline(o.inline, records.length, bytes)) {
        fits = false;
        break;
      }
    }
    if (fits) {
      const base = { metadataLocation: t.metadataLocation, baseSnapshotId: lakeSnapshotText(t), dataFiles: 0, deleteFiles: 0, removedFiles: 0, attempts: 0, baseVersion };
      if (!records.length) return { ...base, rows: 0, committed: false, snapshotId: null };
      const out = await lakeCommitInline(o, { commitId, addRows: records });
      return {
        ...base, rows: records.length, committed: true, inline: true, snapshotId: lakeSnapshotText(t), attempts: 1, inlineRows: records.length, version: out.version,
        flushed: await lakeFlushWhenFull(o, inline, records.length, bytes),
      };
    }
  }
  const snapshotId = iceNewSnapshotId();
  const operationId = crypto.randomUUID();
  const removed = o.overwrite ? new Set(await lakeLiveFiles(o, t, io)) : new Set();
  const all = (async function* () {
    yield* held;
    for (let r = await rows.next(); !r.done; r = await rows.next()) yield r.value;
  })();
  const data = await lakeWriteData(o, t, all, io, snapshotId, operationId);
  const clears = o.overwrite && (inline.rows.length || inline.deletes.length);
  if (!data.files.length && !removed.size && !clears) {
    return { rows: 0, committed: false, snapshotId: null, metadataLocation: t.metadataLocation, attempts: 0, dataFiles: 0, deleteFiles: 0, removedFiles: 0, baseSnapshotId: lakeSnapshotText(t), baseVersion };
  }
  /** @type {IceChange} */
  const change = {
    kind: o.overwrite ? "overwrite" : "append", snapshotId, operationId, manifests: data.manifests, removed, touched: removed, schemaId: t.meta.currentSchemaId, properties: o.snapshotProperties,
    added: { dataFiles: data.files.length, records: data.rows, bytes: lakeBytes(data.files), deleteFiles: 0, positionDeletes: 0 },
    /* an overwrite replaces the inline part too: its rows go, and its deletes go with the files they were on */
    inline: o.overwrite ? { removeRows: inline.rows.map((r) => r.id), removeDeletes: inline.deletes } : undefined,
  };
  const done = await iceCommit({ catalog: o.catalog, namespace: o.namespace, table: o.table, io, base: t, change, codecs: o.codecs, now: o.now, retries: o.retries, sleep: o.sleep, onRetry: o.onRetry, commitId });
  return {
    rows: data.rows, committed: true, snapshotId: done.snapshotId, metadataLocation: done.metadataLocation, attempts: done.attempts, dataFiles: data.files.length, deleteFiles: 0,
    removedFiles: removed.size, baseSnapshotId: done.baseSnapshotId, parentSnapshotId: done.parentSnapshotId, sequenceNumber: done.sequenceNumber, settled: done.settled,
    version: done.version, baseVersion,
  };
}

/**
 * One commit of the table store that changes only the inline part, for a change that cannot lose (an append): the
 * store refuses it only when the role may not write the namespace, or the table is gone, and says which. An answer
 * lost with the connection is found out by sending it again (iceStoreCommit).
 *
 * @param {LakeWriteOptions} o
 * @param {import("../../domain/lake/inline-part.js").TableChange & { commitId: string }} change
 */
async function lakeCommitInline(o, change) {
  const { out } = await iceStoreCommit(o, change, { sleep: o.sleep });
  if (!out.committed) throw new LakeCatalogError("conflict", `${o.namespace}.${o.table}: ${out.detail}; nothing was committed`);
  return out;
}

/** The current snapshot's id as text, or null for a table nothing was written to. @param {IceLoadedTable} t */
const lakeSnapshotText = (t) => (t.meta.currentSnapshotId === null ? null : String(t.meta.currentSnapshotId));

/**
 * Some columns of one planned data file, by field id, as Iceberg values (values.js's form, which is also what the
 * data file writer takes): an array per column, or `{ constant }` for a column the file predates (an identity
 * partition's value, else its initial default, else null). Every row of the file, deleted ones included.
 *
 * @param {any} planned a planned scan file
 * @param {number[]} ids
 * @param {any} plan
 * @param {{ open: (location: string, size?: number) => Promise<any> }} io
 * @param {IceParquet} parquet
 * @returns {Promise<{ rows: number, values: Map<number, unknown[] | { constant: unknown }> }>}
 */
export async function lakeFileValues(planned, ids, plan, io, parquet) {
  const f = planned.file;
  const src = await io.open(f.path, f.fileSize);
  const meta = await parquet.readFooter(src);
  const nameMapping = iceNameMapping(plan.metadata.properties["schema.name-mapping.default"]);
  const leaves = iceLeavesById(meta, nameMapping);
  const { rows, columns } = await iceReadColumnsById(src, ids, parquet, { meta, nameMapping });
  const spec = plan.metadata.specs.get(f.specId);
  /** @type {Map<number, unknown[] | { constant: unknown }>} */
  const values = new Map();
  for (const id of ids) {
    const entry = plan.schema.byId.get(id);
    const type = entry.field.type;
    const physical = columns.get(id);
    if (physical) {
      values.set(id, iceValuesFromPhysical(type, leaves.get(id), physical));
      continue;
    }
    const identity = spec?.fields.find((/** @type {any} */ pf) => pf.sourceId === id && pf.transform.name === "identity" && f.partition.has(pf.fieldId));
    const constant = identity ? f.partition.get(identity.fieldId) : entry.field.initialDefault != null ? iceValueFromJson(type, entry.field.initialDefault) : null;
    values.set(id, { constant: constant ?? null });
  }
  return { rows, values };
}

/**
 * The positions of one data file's rows a plain-data filter is TRUE for.
 *
 * @param {any} planned a planned scan file
 * @param {import("./row-filter.js").IceRowFilter} filter
 * @param {any} plan
 * @param {IceWriteIO} io
 * @param {IceParquet} parquet
 */
async function lakeFilterPositions(planned, filter, plan, io, parquet) {
  const { rows, values } = await lakeFileValues(planned, [...iceRowFilterIds(filter)], plan, io, parquet);
  const out = [];
  let r = 0;
  const rowValue = (/** @type {number} */ id) => {
    const v = /** @type {any} */ (values.get(id));
    return Array.isArray(v) ? (v[r] ?? null) : v.constant;
  };
  for (r = 0; r < rows; r++) if (iceEvalRowFilter(filter, rowValue) === true) out.push(r);
  return out;
}

/**
 * DELETE FROM ns.t WHERE …: the rows the filter (or `match`) selects, among the live rows of the table (its current
 * snapshot's files, minus the rows deleted inline, plus its inline rows), are deleted. Nothing matched, nothing is
 * committed.
 *
 * With `inline`, a delete that fits the limit is one transaction of the table store: a row of a file becomes an
 * inline delete, and an inline row is removed (P11, decision 2). A bigger one writes files: a file whose every live row
 * goes is dropped (its inline deletes with it), the others get their deletes (lakeWriteDeletes), and the inline rows it
 * matched are removed in the same commit.
 *
 * @param {LakeWriteOptions & {
 *   filter?: any,
 *   match?: (file: { path: string, planned: any, plan: any, io: IceWriteIO }) => Promise<Iterable<number>>,
 *   prune?: any,
 * }} o `filter` is the plain-data form, evaluated exactly; `match` answers a data file's positions (of all its rows,
 *   deleted ones included: they are left out here); `prune` is a filter in the same form that may only skip files
 *   (expression.js), for `match`
 * @returns {Promise<LakeWriteResult>}
 */
export async function lakeDelete(o) {
  if (!o.filter && !o.match) throw new IcebergError("a delete needs a filter or a match function", "invalid");
  return lakeChangeRows(o, "delete", async (file, bound) => ({
    positions: bound ? await lakeFilterPositions(file.planned, bound, file.plan, file.io, o.parquet) : [...(await /** @type {any} */ (o.match)(file))],
    rows: null,
  }));
}

/**
 * UPDATE ns.t SET … WHERE …: the rows `match` selects are deleted and their new values added, in one commit (P11
 * §2: a delete plus an insert). `match` answers, for one data file, the positions it updates and, row for row, the
 * new rows in the table's columns.
 *
 * @param {LakeWriteOptions & {
 *   match: (file: { path: string, planned: any, plan: any, io: IceWriteIO }) => Promise<{ positions: number[], rows: IceEngineRelation }>,
 * }} o
 * @returns {Promise<LakeWriteResult>}
 */
export async function lakeUpdate(o) {
  return lakeChangeRows(o, "update", async (file) => {
    const out = await o.match(file);
    return { positions: out.positions, rows: out.rows };
  });
}

/**
 * A DELETE or an UPDATE: which rows of each file (and of the inline part) go, and for an UPDATE what comes instead,
 * then one commit, inline when it fits the limit, else of files. An inline commit the store refuses (another
 * transaction moved the pointer, or took a row this one takes) is made anew from a fresh read, a bounded number of
 * times.
 *
 * @param {LakeWriteOptions & { filter?: any, prune?: any }} o
 * @param {"delete" | "update"} kind
 * @param {(file: { path: string, planned: any, plan: any, io: IceWriteIO }, bound: any) => Promise<{ positions: number[], rows: IceEngineRelation | null }>} matchFile
 * @returns {Promise<LakeWriteResult>}
 */
async function lakeChangeRows(o, kind, matchFile) {
  const retries = o.retries ?? 4;
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const commitId = lakeCommitId(o);
  for (let attempt = 0; ; attempt++) {
    const storage = lakeIO(o);
    const { t, inline, version: baseVersion } = await lakeRead(o, storage);
    lakeWritable(t, `${o.namespace}.${o.table}`);
    const schema = /** @type {any} */ (t.meta.schemas.get(t.meta.currentSchemaId));
    const scanned = await planIcebergScan({ metadata: t.meta, io: storage, codecs: o.codecs, parquet: o.parquet }, { filter: o.filter ?? o.prune ?? null });
    const { plan, io } = await iceWithInlinePart(scanned, inline, { io: storage, parquet: o.parquet });
    const bound = o.filter ? iceBindRowFilter(o.filter, plan.schema) : null;
    /* an UPDATE of a v3 table writes each changed row with its row id (lineage.js): a file row's from its file, an
       inline row's from the inline part, where it has one */
    const lineage = kind === "update" && t.meta.formatVersion >= 3;
    const inlineLineage = new Map(inline.rows.map((r) => [r.id, r.lineageId === undefined ? null : BigInt(r.lineageId)]));

    /** @type {{ planned: any, hits: number[] }[]} */
    const fileHits = [];
    /** @type {string[]} */
    const removeRows = [];
    /** @type {IceRows[]} */
    const added = [];
    let rows = 0;
    for (const planned of plan.files) {
      const f = planned.file;
      if (!planned.liveRows) continue;
      const got = await matchFile({ path: f.path, planned, plan, io }, bound);
      const live = planned.survivors;
      const isLive = (/** @type {number} */ p) => p >= 0 && p < f.recordCount && (!live || live[p >>> 3] & (1 << (p & 7)));
      const seen = new Set();
      /** @type {number[]} */
      const keep = [];
      got.positions.forEach((p, k) => {
        if (isLive(p) && !seen.has(p)) {
          seen.add(p);
          keep.push(k);
        }
      });
      if (!keep.length) continue;
      const hits = keep.map((k) => got.positions[k]);
      rows += hits.length;
      if (planned.inlineIds) for (const p of hits) removeRows.push(planned.inlineIds[p]);
      else fileHits.push({ planned, hits: [...hits].sort((a, b) => a - b) });
      if (got.rows) {
        const rel = got.rows;
        const rows = iceRowsFromRelation({ n: keep.length, cols: rel.cols.map((c) => ({ ...c, rows: keep.map((k) => c.rows[k]) })) }, schema, null);
        if (lineage) {
          rows.values.set(ICE_ROW_ID, planned.inlineIds ? hits.map((p) => inlineLineage.get(planned.inlineIds[p]) ?? null) : (await iceRowLineage(f, hits, io, o.parquet)).rowIds);
          rows.values.set(ICE_LAST_UPDATED_SEQUENCE_NUMBER, hits.map(() => null));
        }
        added.push(rows);
      }
    }
    const base = { metadataLocation: t.metadataLocation, baseSnapshotId: lakeSnapshotText(t), baseVersion };
    if (!rows) return { ...base, rows: 0, committed: false, snapshotId: null, attempts: 0, dataFiles: 0, deleteFiles: 0, removedFiles: 0 };

    const addDeletes = fileHits.flatMap(({ planned, hits }) => hits.map((position) => ({ file: planned.file.path, position })));
    /* an inline row keeps the row id it was written with, which the flush writes into its file */
    const addRows = added.flatMap((r) => {
      const ids = r.values.get(ICE_ROW_ID);
      return iceEncodeInlineRows(schema, r).map((row, k) => (ids && ids[k] != null ? { ...row, lineageId: String(ids[k]) } : row));
    });
    const bytes = addRows.reduce((n, r) => n + r.record.length, 0);
    if (!lakeFitsInline(o.inline, addDeletes.length + addRows.length, bytes)) {
      return { ...(await lakeChangeFiles({ ...o, commitId }, kind, { t, inline, storage, plan, fileHits, removeRows, added, rows })), baseVersion };
    }
    const { out } = await iceStoreCommit(o, { commitId, expected: t.metadataLocation, addDeletes, removeRows, addRows }, { sleep });
    if (out.committed) {
      return {
        ...base, rows, committed: true, inline: true, snapshotId: lakeSnapshotText(t), attempts: attempt + 1, dataFiles: 0, deleteFiles: 0, removedFiles: 0,
        inlineRows: addRows.length, inlineDeletes: addDeletes.length, version: out.version,
        flushed: await lakeFlushWhenFull(o, inline, addDeletes.length + addRows.length, bytes),
      };
    }
    if (attempt >= retries) {
      throw new LakeCatalogError("conflict", `${o.namespace}.${o.table}: ${attempt + 1} attempts each lost to another commit (last: ${out.detail}); nothing was committed`, {
        winner: { snapshotId: "none", operation: `the table changed (${out.reason})`, timestampMs: Date.now(), summary: {}, metadataLocation: null },
      });
    }
    if (o.onRetry) o.onRetry({ attempt: attempt + 1 });
    lakeTrace.warn("the " + kind + " of " + o.namespace + "." + o.table + " lost to another commit (" + out.reason + ": the table changed under it); retry " + (attempt + 1) + " of " + retries + " from a fresh read");
    await sleep(Math.round((25 << Math.min(attempt, 6)) * (0.5 + Math.random())));
  }
}

/**
 * A DELETE or UPDATE too big to go inline, as files: a file whose every live row goes is dropped, the others get one
 * position-delete file each (a deletion vector on v3), an UPDATE's new rows go to new data files, and in the same
 * commit the inline rows it matched are removed, as are the inline deletes of the files it drops.
 *
 * @param {LakeWriteOptions} o
 * @param {"delete" | "update"} kind
 * @param {{
 *   t: IceLoadedTable & { metadataLocation: string },
 *   inline: InlinePart,
 *   storage: IceWriteIO,
 *   plan: any,
 *   fileHits: { planned: any, hits: number[] }[],
 *   removeRows: string[],
 *   added: IceRows[],
 *   rows: number,
 * }} w
 * @returns {Promise<LakeWriteResult>}
 */
async function lakeChangeFiles(o, kind, w) {
  const { t, storage: io } = w;
  const snapshotId = iceNewSnapshotId();
  const operationId = crypto.randomUUID();
  const removed = new Set(), touched = new Set();
  /** @type {{ planned: any, hits: number[] }[]} */
  const partial = [];
  for (const { planned, hits } of w.fileHits) {
    touched.add(planned.file.path);
    if (hits.length === planned.liveRows) removed.add(planned.file.path);
    else partial.push({ planned, hits });
  }
  const dels = await lakeWriteDeletes(o, t, io, snapshotId, operationId, partial);
  const { deleteFiles, positionDeletes, bytes: deleteBytes } = dels;
  const manifests = dels.manifests;
  const lineage = kind === "update" && t.meta.formatVersion >= 3;
  const data = w.added.length ? await lakeWriteData(o, t, w.added, io, snapshotId, operationId, lineage) : { rows: 0, files: [], manifests: [] };
  manifests.push(...data.manifests);
  /** @type {IceChange} */
  const change = {
    kind: kind === "update" ? "overwrite" : "delete", snapshotId, operationId, manifests, removed, touched, schemaId: t.meta.currentSchemaId, properties: o.snapshotProperties,
    added: { dataFiles: data.files.length, records: data.rows, bytes: deleteBytes + lakeBytes(data.files), deleteFiles, positionDeletes, vectors: dels.vectors },
    vectored: dels.vectored,
    inline: { removeRows: w.removeRows, removeDeletes: w.inline.deletes.filter((d) => removed.has(d.file)) },
  };
  const done = await iceCommit({ catalog: o.catalog, namespace: o.namespace, table: o.table, io, base: t, change, codecs: o.codecs, now: o.now, retries: o.retries, sleep: o.sleep, onRetry: o.onRetry, commitId: o.commitId });
  return {
    rows: w.rows, committed: true, snapshotId: done.snapshotId, metadataLocation: done.metadataLocation, attempts: done.attempts, dataFiles: data.files.length, deleteFiles, removedFiles: removed.size,
    baseSnapshotId: done.baseSnapshotId, parentSnapshotId: done.parentSnapshotId, sequenceNumber: done.sequenceNumber, settled: done.settled, version: done.version,
  };
}

/**
 * The deletes of some rows of some data files, and the manifests that add them. On a format version 2 table, one
 * position-delete file per data file. On version 3, one deletion vector per data file, holding the rows deleted before
 * (by its deletion vector, or position-delete files) as well as these, all in one Puffin file; the commit takes the
 * delete files they replace out of the snapshot (`vectored`).
 *
 * @param {LakeWriteOptions} o
 * @param {IceLoadedTable} t
 * @param {IceWriteIO} io
 * @param {bigint} snapshotId
 * @param {string} operationId
 * @param {{ planned: any, hits: number[] }[]} hits the rows of each data file, as sorted positions
 */
async function lakeWriteDeletes(o, t, io, snapshotId, operationId, hits) {
  /** @type {Map<number, IceDataFileRecord[]>} */
  const bySpec = new Map();
  const add = (/** @type {number} */ specId, /** @type {IceDataFileRecord} */ record) => bySpec.set(specId, [...(bySpec.get(specId) || []), record]);
  let positionDeletes = 0, bytes = 0, deleteFiles = 0, vectors = 0;
  const vectored = new Set();
  if (t.meta.formatVersion >= 3 && hits.length) {
    const all = [];
    for (const { planned, hits: positions } of hits) all.push({ dataFile: planned.file.path, positions: await lakeVectorPositions(o, planned, positions, io) });
    const puffin = iceWriteDeletionVectors(all);
    const path = `${t.meta.location}/data/${operationId}-deletes.puffin`;
    await io.put(path, puffin.bytes);
    puffin.blobs.forEach((b, i) => {
      const f = hits[i].planned.file;
      add(f.specId, {
        content: 1, file_path: path, file_format: "PUFFIN", partition: f.partition, record_count: b.cardinality, file_size_in_bytes: puffin.bytes.length,
        referenced_data_file: f.path, content_offset: b.offset, content_size_in_bytes: b.length,
      });
      vectored.add(f.path);
      positionDeletes += b.cardinality;
      bytes += b.length;
    });
    deleteFiles = vectors = puffin.blobs.length;
  }
  for (const { planned, hits: positions } of t.meta.formatVersion >= 3 ? [] : hits) {
    const f = planned.file;
    const record = await iceWritePositionDeletes({ io, parquet: o.parquet, location: t.meta.location, operationId, index: deleteFiles++, dataFile: f, positions });
    positionDeletes += positions.length;
    bytes += Number(record.file_size_in_bytes);
    add(f.specId, record);
  }
  /** @type {import("./commit.js").IceWrittenManifest[]} */
  const manifests = [];
  let k = 0;
  for (const [specId, records] of bySpec) {
    const written = await iceWriteManifest({
      meta: t.meta, raw: t.raw, specId, content: 1, codecs: o.codecs,
      entries: records.map((file) => ({ status: 1, snapshotId, sequenceNumber: null, fileSequenceNumber: null, file })),
    });
    const path = `${t.meta.location}/metadata/${operationId}-deletes-m${k++}.avro`;
    await io.put(path, written.bytes);
    manifests.push({ path, length: written.bytes.length, summary: written.summary });
  }
  return { manifests, deleteFiles, positionDeletes, bytes, vectors, vectored };
}

/**
 * The positions a data file's new deletion vector holds: those its deletion vector or position-delete files already
 * delete, and `positions`, sorted. (Equality deletes are not positions, and stay as they are.)
 *
 * @param {LakeWriteOptions} o
 * @param {any} planned a planned scan file, with the deletes that apply to it
 * @param {number[]} positions
 * @param {IceWriteIO} io
 */
async function lakeVectorPositions(o, planned, positions, io) {
  const f = planned.file;
  const deletes = planned.deletes ?? { vector: null, positions: [], equalities: [] };
  const all = new Set(positions);
  if (deletes.vector || deletes.positions.length) {
    const { survivors } = await iceApplyDeletes(f, { vector: deletes.vector, positions: deletes.positions, equalities: [] }, { io, parquet: o.parquet, typeOf: () => null, cache: new Map() });
    if (survivors) for (let p = 0; p < f.recordCount; p++) if (!(survivors[p >>> 3] & (1 << (p & 7)))) all.add(p);
  }
  return [...all].sort((a, b) => a - b);
}

/**
 * Flushes a table's inline part into files (P11, decision 4): its rows become data files and its deletes position-delete
 * files on a version 2 table, one deletion vector per data file on version 3, all new and uniquely named, written
 * create-only. Then one commit of the store swaps the pointer and removes from the inline part exactly what was
 * written, so each row moves once. A commit that loses because the inline part changed (another flush, or a delete of a
 * row being flushed) leaves only orphans, and the flush is made again from a fresh read, a bounded number of times.
 * Nothing inline, nothing is committed.
 *
 * @param {LakeWriteOptions} o
 * @returns {Promise<LakeWriteResult & { deletes: number }>}
 */
export async function lakeFlush(o) {
  const began = performance.now();
  const r = await lakeExclusive(o, () => lakeFlushNow(o));
  if (lakeTrace.on) {
    const where = "flush " + o.namespace + "." + o.table + ": ";
    lakeTrace.info(where + (!r.committed ? "nothing inline" : r.rows.toLocaleString("en-US") + " inline rows into " + r.dataFiles + " data files, " + r.deletes + " inline deletes into " + r.deleteFiles +
      " delete files, snapshot " + r.snapshotId + ", version " + r.version) + ", " + Math.round(performance.now() - began) + " ms (the lock's wait included)");
  }
  return r;
}

/**
 * Runs a table's flush or maintenance under the store's `exclusive`, when it has one (a browser's tabs take turns by
 * Web Locks), else as it is.
 *
 * @template T
 * @param {{ catalog: any, namespace: string, table: string }} o
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
export function lakeExclusive(o, work) {
  return typeof o.catalog.exclusive === "function" ? o.catalog.exclusive(o.namespace, o.table, work) : work();
}

/** @param {LakeWriteOptions} o @returns {Promise<LakeWriteResult & { deletes: number }>} */
async function lakeFlushNow(o) {
  const retries = o.retries ?? 4;
  const commitId = lakeCommitId(o);
  for (let attempt = 0; ; attempt++) {
    const io = lakeIO(o);
    const { t, inline, version: baseVersion } = await lakeRead(o, io);
    const base = { metadataLocation: t.metadataLocation, baseSnapshotId: lakeSnapshotText(t), baseVersion, removedFiles: 0 };
    if (!inline.rows.length && !inline.deletes.length) return { ...base, rows: 0, deletes: 0, committed: false, snapshotId: null, attempts: 0, dataFiles: 0, deleteFiles: 0 };
    lakeWritable(t, `${o.namespace}.${o.table}`);
    const snapshotId = iceNewSnapshotId();
    const operationId = crypto.randomUUID();
    const schema = /** @type {any} */ (t.meta.schemas.get(t.meta.currentSchemaId));
    const rows = iceDecodeInlineRows(t.meta.schemas, schema, inline.rows);
    /* rows an UPDATE changed keep their row ids (v3 lineage); the others get theirs from the new file */
    const lineage = inline.rows.some((r) => r.lineageId !== undefined);
    if (lineage) {
      rows.values.set(ICE_ROW_ID, inline.rows.map((r) => (r.lineageId === undefined ? null : BigInt(r.lineageId))));
      rows.values.set(ICE_LAST_UPDATED_SEQUENCE_NUMBER, inline.rows.map(() => null));
    }
    const data = rows.n ? await lakeWriteData(o, t, [rows], io, snapshotId, operationId, lineage) : { rows: 0, files: [], manifests: [] };
    /* every inline delete is of a file the current snapshot has: the store keeps it so */
    const plan = await planIcebergScan({ metadata: t.meta, io, codecs: o.codecs, parquet: o.parquet }, { deletes: false });
    const byPath = new Map(plan.files.map((p) => [p.file.path, p]));
    const hits = [...inlineDeletesByFile(inline.deletes)].map(([path, positions]) => {
      const planned = byPath.get(path);
      if (!planned) throw new IcebergError(`${o.namespace}.${o.table}: an inline delete is of ${path}, which the current snapshot does not have`);
      return { planned, hits: positions };
    });
    const dels = await lakeWriteDeletes(o, t, io, snapshotId, operationId, hits);
    /** @type {IceChange} */
    const change = {
      kind: data.files.length && dels.deleteFiles ? "overwrite" : data.files.length ? "append" : "delete",
      snapshotId, operationId, manifests: [...dels.manifests, ...data.manifests], removed: new Set(), touched: new Set(hits.map((h) => h.planned.file.path)),
      schemaId: t.meta.currentSchemaId, properties: o.snapshotProperties,
      added: { dataFiles: data.files.length, records: data.rows, bytes: lakeBytes(data.files) + dels.bytes, deleteFiles: dels.deleteFiles, positionDeletes: dels.positionDeletes, vectors: dels.vectors },
      vectored: dels.vectored,
      inline: { removeRows: inline.rows.map((r) => r.id), removeDeletes: inline.deletes },
    };
    try {
      const done = await iceCommit({ catalog: o.catalog, namespace: o.namespace, table: o.table, io, base: t, change, codecs: o.codecs, now: o.now, retries: o.retries, sleep: o.sleep, onRetry: o.onRetry, commitId });
      return {
        ...base, rows: rows.n, deletes: inline.deletes.length, committed: true, snapshotId: done.snapshotId, metadataLocation: done.metadataLocation, attempts: attempt + 1,
        dataFiles: data.files.length, deleteFiles: dels.deleteFiles, parentSnapshotId: done.parentSnapshotId, sequenceNumber: done.sequenceNumber, settled: done.settled, version: done.version,
      };
    } catch (e) {
      if (!(e instanceof LakeCatalogError && e.code === "conflict") || attempt >= retries) throw e;
      if (o.onRetry) o.onRetry({ attempt: attempt + 1 });
      lakeTrace.warn("the flush of " + o.namespace + "." + o.table + " lost: " + /** @type {Error} */ (e).message + "; retry " + (attempt + 1) + " of " + retries + " from a fresh read");
    }
  }
}

/**
 * Creates a namespace (an administrator's act: a role without the right is refused by the database).
 *
 * @param {{ catalog: LakeCatalog, namespace: string, properties?: Record<string, string> }} o
 */
export async function lakeCreateNamespace(o) {
  await o.catalog.createNamespace(o.namespace, o.properties || {});
}

/**
 * One table of the Lake section: how many snapshots it has, or why that could not be read.
 *
 * @typedef {{ name: string, snapshots: number | null, metadataLocation: string | null, error: string | null }} LakeListedTable
 */

/**
 * What the Lake section of the left panel lists: every namespace this session may read, its tables, and how many
 * snapshots each has (one metadata file read per table, a few at a time, unless the session has read it already). A
 * table whose metadata cannot be read is listed with the reason instead of a count.
 *
 * @param {{ catalog: LakeCatalog, storage: (namespace: string, table: string) => { readAll: (location: string) => Promise<Uint8Array> }, metadataFiles?: ReturnType<typeof lakeMetadataFiles> }} o
 * @returns {Promise<{ name: string, tables: LakeListedTable[] }[]>}
 */
export async function lakeListTables(o) {
  const out = [];
  for (const ns of await o.catalog.listNamespaces()) {
    const names = await o.catalog.listTables(ns);
    /** @type {LakeListedTable[]} */
    const tables = new Array(names.length);
    let next = 0;
    const one = async () => {
      while (next < names.length) {
        const k = next++;
        tables[k] = (await lakeListTable({ ...o, namespace: ns, table: names[k] })) ?? { name: names[k], snapshots: null, metadataLocation: null, error: `no table ${ns}.${names[k]} in catalog ${o.catalog.name}` };
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, names.length) }, one));
    out.push({ name: ns, tables });
  }
  return out;
}

/**
 * One table as the Lake section lists it (lakeListTables), read again after a commit to it; null when the catalog
 * has no such table.
 *
 * @param {{ catalog: LakeCatalog, namespace: string, table: string, storage: (namespace: string, table: string) => { readAll: (location: string) => Promise<Uint8Array> }, metadataFiles?: ReturnType<typeof lakeMetadataFiles> }} o
 * @returns {Promise<LakeListedTable | null>}
 */
export async function lakeListTable(o) {
  const t = { name: o.table, snapshots: /** @type {number | null} */ (null), metadataLocation: /** @type {string | null} */ (null), error: /** @type {string | null} */ (null) };
  try {
    const ref = await o.catalog.loadTable(o.namespace, o.table);
    if (!ref) return null;
    t.metadataLocation = ref.metadataLocation;
    t.snapshots = (await lakeMetadataOf(o, ref.metadataLocation, o.storage(o.namespace, o.table))).meta.snapshots.size;
  } catch (e) {
    t.error = /** @type {Error} */ (e).message;
  }
  return t;
}
