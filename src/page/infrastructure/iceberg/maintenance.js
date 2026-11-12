// Keeping a shared table in shape (P10, decision 3, "durable": a failed commit leaves only orphans, which
// maintenance removes). Three operations, each safe to run while people write:
//
// - **Expire snapshots** older than a cut-off, keeping the newest few of each branch and every snapshot a ref names.
//   The commit is metadata only (the snapshots leave the table's list, the swap is the usual compare-and-swap). Then
//   the files only the expired snapshots reached are deleted. A writer racing it loses its swap, reloads, and builds
//   on the shorter list; it never refers to an expired snapshot's files, because a commit refers only to what its
//   parent reaches and to what it wrote itself. The table store's commit log is pruned with it: the entries older
//   than the retry window go (domain/lake/commit-log.js), since no commit can be sent again that late.
// - **Remove orphan files**: everything under the table's location that no live snapshot, manifest or metadata file
//   reaches, and that is older than a safety window. The window is what keeps a writer's files safe between its upload
//   and its commit (such files are unreachable until the swap): it must be longer than any write takes, three days by
//   default. While deletes go on the pointer is read again (at most every quarter second), and each delete is pinned
//   to the ETag that was checked.
// - **Compact**: the small files (and files with deletes) of each partition rewritten into files of the target size,
//   their deletes applied, as one `replace` commit. It is validated as an overwrite of those files (P10, decision 3): a
//   delete or overwrite that committed meanwhile and touched one of them makes the compaction fail, and one that
//   commits after it fails the same way, so a row deleted concurrently never comes back. On a version 3 table the
//   rows it moves keep their row ids and sequence numbers (lineage.js), and the deletion vectors of the files it
//   rewrites leave with them.
//
// Deletes go through the BlobStore port's deleteIfOrphan, which the broker signs only for a session holding the
// namespace's `maintain` grant (src/server/broker), each pinned to an ETag. Before starting, `lakeMaintain` also asks the
// catalog whether the session's role may maintain the namespace (deploy/catalog/rights.sql), so a person without the
// right is told so before anything is written.
import { LakeCatalogError, traceFor } from "../../application/ports/index.js";
import { COMMIT_LOG_WINDOW_MS } from "../../domain/lake/index.js";
import { iceCommit, iceLoadTable, iceLogPreviousMetadata, iceNewSnapshotId, iceNextMetadataLocation, iceSwap } from "./commit.js";
import { iceWithInlinePart } from "./inline-scan.js";
import { IcebergError, iceParseJson, iceStringifyJson } from "./json.js";
import { lakeExclusive, lakeFileValues } from "./lake.js";
import { ICE_LAST_UPDATED_SEQUENCE_NUMBER, ICE_ROW_ID, iceRowLineage, iceSchemaWithLineage } from "./lineage.js";
import { iceReadManifest, iceReadManifestList } from "./manifest.js";
import { iceWriteManifest } from "./manifest-write.js";
import { iceParseMetadata } from "./metadata.js";
import { planIcebergScan } from "./planner.js";
import { iceDataFileWriter } from "./write-files.js";

/**
 * @typedef {import("../../application/ports/lake-catalog.js").LakeCatalog} LakeCatalog
 * @typedef {import("../../application/ports/blob-store.js").BlobEntry} BlobEntry
 * @typedef {import("../../application/ports/blob-store.js").BlobDeleteOutcome} BlobDeleteOutcome
 * @typedef {import("./commit.js").IceLoadedTable} IceLoadedTable
 * @typedef {import("./commit.js").IceChange} IceChange
 * @typedef {import("./metadata.js").IceSnapshot} IceSnapshot
 * @typedef {import("./metadata.js").IceTableMetadata} IceTableMetadata
 * @typedef {import("./write-files.js").IceWriteIO} IceWriteIO
 * @typedef {{
 *   keyOf: (location: string) => string,
 *   list: (prefix: string) => AsyncIterable<BlobEntry>,
 *   deleteIfOrphan: (key: string, options: { isReferenced: (key: string) => Promise<boolean> | boolean, olderThan?: number }) => Promise<BlobDeleteOutcome>,
 * }} IceMaintainIO what maintenance needs beyond reading and writing: store keys, a listing, and the orphan delete
 * @typedef {{
 *   catalog: LakeCatalog,
 *   namespace: string,
 *   table: string,
 *   storage: (namespace: string, table: string) => IceWriteIO & Partial<IceMaintainIO>,
 *   codecs?: Record<string, any>,
 *   now?: () => number,
 *   retries?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   onRetry?: (info: { attempt: number }) => void,
 * }} LakeMaintainOptions
 * @typedef {{ deleted: number, bytes: number, young: number, referenced: number, changed: number, missing: number, refused: string | null }} LakeDeleteTally
 */

const LAKE_DAY_MS = 86400000;

/** @param {IceLoadedTable} t @param {string} name */
function lakeMaintainable(t, name) {
  if (t.meta.formatVersion !== 2 && t.meta.formatVersion !== 3) {
    throw new IcebergError(`${name} is an Iceberg format version ${t.meta.formatVersion} table; this page maintains version 2 and 3 tables only`, "unsupported");
  }
}

/** @param {Partial<IceMaintainIO>} io @param {string} what @returns {IceMaintainIO} */
function lakeMaintainIO(io, what) {
  if (typeof io.keyOf !== "function" || typeof io.list !== "function" || typeof io.deleteIfOrphan !== "function") {
    throw new IcebergError(`${what} needs file access that can list and delete (a store opened for maintenance)`, "unsupported");
  }
  return /** @type {IceMaintainIO} */ (io);
}

/**
 * What some snapshots reach: their manifest lists, the manifests those list, and the live files (ADDED and EXISTING
 * entries) of those manifests. A file a manifest marks DELETED is reached through the parent snapshot that still has
 * it, if that one is kept. Manifests are read once each, however many snapshots carry them (`seen`).
 *
 * @param {IceTableMetadata} meta
 * @param {Iterable<IceSnapshot>} snapshots
 * @param {{ readAll: (location: string) => Promise<Uint8Array> }} io
 * @param {Record<string, any> | undefined} codecs
 * @param {Map<string, string[]>} [seen] files of each manifest already read, by its path
 * @returns {Promise<{ lists: Set<string>, manifests: Set<string>, files: Set<string> }>}
 */
export async function iceReachable(meta, snapshots, io, codecs, seen = new Map()) {
  const lists = new Set(), manifests = new Set(), files = new Set();
  for (const s of snapshots) {
    /** @type {any[]} */
    let listed;
    if (s.manifestList) {
      lists.add(s.manifestList);
      listed = await iceReadManifestList(await io.readAll(s.manifestList), { codecs });
    } else {
      listed = (s.manifests || []).map((path) => ({
        path, length: 0, specId: meta.defaultSpecId, content: 0, sequenceNumber: 0n, minSequenceNumber: 0n, addedSnapshotId: s.snapshotId,
        addedFiles: null, existingFiles: null, deletedFiles: null, addedRows: null, existingRows: null, partitions: null, firstRowId: null,
      }));
    }
    for (const m of listed) {
      manifests.add(m.path);
      let paths = seen.get(m.path);
      if (!paths) {
        paths = (await iceReadManifest(await io.readAll(m.path), m, meta, { codecs })).map((e) => e.path);
        seen.set(m.path, paths);
      }
      for (const p of paths) files.add(p);
    }
  }
  return { lists, manifests, files };
}

/**
 * The metadata files a table's current metadata reaches: itself, the previous versions its log keeps, and the
 * statistics files it names.
 *
 * @param {IceLoadedTable} t
 * @returns {string[]}
 */
function iceMetadataFiles(t) {
  const out = t.metadataLocation ? [t.metadataLocation] : [];
  for (const e of Array.isArray(t.raw["metadata-log"]) ? t.raw["metadata-log"] : []) if (e && typeof e["metadata-file"] === "string") out.push(e["metadata-file"]);
  for (const k of ["statistics", "partition-statistics"]) {
    for (const e of Array.isArray(t.raw[k]) ? t.raw[k] : []) if (e && typeof e["statistics-path"] === "string") out.push(e["statistics-path"]);
  }
  return out;
}

/**
 * Every store key a table's current metadata reaches (all its snapshots, their manifests and live files, and the
 * metadata files), added to `into`.
 *
 * @param {IceLoadedTable} t
 * @param {IceWriteIO & IceMaintainIO} io
 * @param {Record<string, any> | undefined} codecs
 * @param {Set<string>} into
 * @param {Map<string, string[]>} seen
 */
export async function iceReachableKeys(t, io, codecs, into, seen) {
  const r = await iceReachable(t.meta, t.meta.snapshots.values(), io, codecs, seen);
  for (const set of [r.lists, r.manifests, r.files]) for (const loc of set) into.add(io.keyOf(loc));
  for (const loc of iceMetadataFiles(t)) into.add(io.keyOf(loc));
  return into;
}

/**
 * Deletes files by key, a few at a time, each only if it is still unreferenced (`isReferenced`, asked just before)
 * and older than `olderThan`, pinned to the ETag the check saw. A refusal (no `maintain` grant at the broker) stops
 * the run and is reported, not thrown: what was deleted before it stays deleted, and nothing a snapshot reaches is
 * ever touched.
 *
 * @param {IceMaintainIO} io
 * @param {string[]} keys
 * @param {(key: string) => Promise<boolean> | boolean} isReferenced
 * @param {number} olderThan
 * @param {Map<string, number>} [sizes] bytes by key, for the tally
 * @param {number} [concurrency]
 * @returns {Promise<LakeDeleteTally>}
 */
async function lakeDeleteKeys(io, keys, isReferenced, olderThan, sizes, concurrency = 16) {
  /** @type {LakeDeleteTally} */
  const tally = { deleted: 0, bytes: 0, young: 0, referenced: 0, changed: 0, missing: 0, refused: null };
  let next = 0;
  const one = async () => {
    while (next < keys.length && !tally.refused) {
      const key = keys[next++];
      let outcome;
      try {
        outcome = await io.deleteIfOrphan(key, { isReferenced, olderThan });
      } catch (e) {
        const err = /** @type {any} */ (e);
        if (err && (err.code === "refused" || /maintain|refused|forbidden|403/i.test(String(err.message)))) {
          tally.refused ??= `deleting ${key} was refused (${err.message}); a session needs the namespace's maintain grant at the broker to delete`;
          return;
        }
        throw e;
      }
      if (outcome.deleted) {
        tally.deleted++;
        tally.bytes += sizes?.get(key) ?? 0;
      } else if (outcome.reason) tally[outcome.reason]++;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, keys.length)) }, one));
  return tally;
}

/**
 * Keeps a set of reachable keys current while deletes go on: `fresh()` reads the table's pointer again, at most once
 * per `everyMs` however many deletes ask at once, and adds what a newer commit reaches. Between two reads a commit can
 * only reach files written after the sweep began (or what was already reachable), which the safety window and the
 * expiry's own reasoning cover; the re-read narrows what is left to milliseconds.
 *
 * @param {LakeMaintainOptions} o
 * @param {IceWriteIO & IceMaintainIO} io
 * @param {Set<string>} into
 * @param {Map<string, string[]>} seen
 * @param {string | null} pointer the metadata location `into` was made from (null: not yet)
 * @param {number} [everyMs]
 */
function lakeFreshReachable(o, io, into, seen, pointer, everyMs = 250) {
  let at = 0;
  /** @type {Promise<void> | null} */
  let running = null;
  const read = async () => {
    const ref = await o.catalog.loadTable(o.namespace, o.table);
    if (ref && ref.metadataLocation === pointer) return;
    const latest = await iceLoadTable(o.catalog, o.namespace, o.table, io);
    pointer = latest.metadataLocation;
    await iceReachableKeys(latest, io, o.codecs, into, seen);
  };
  return async () => {
    if (!running && Date.now() - at >= everyMs) {
      running = read().finally(() => {
        at = Date.now();
        running = null;
      });
    }
    if (running) await running;
  };
}

/**
 * Which snapshots an expiry removes: those older than `cutoff`, except the newest `retainLast` of each branch's
 * history (the current one always among them) and every snapshot a ref names.
 *
 * @param {IceTableMetadata} meta
 * @param {number} cutoff epoch ms
 * @param {number} retainLast
 * @returns {{ keep: Set<bigint>, expire: bigint[] }}
 */
export function iceExpiryPlan(meta, cutoff, retainLast) {
  const keep = new Set();
  const heads = [...meta.refs.values()].map((r) => ({ id: r.snapshotId, branch: r.type === "branch" }));
  if (meta.currentSnapshotId !== null) heads.push({ id: meta.currentSnapshotId, branch: true });
  for (const h of heads) {
    keep.add(h.id);
    if (!h.branch) continue;
    let id = /** @type {bigint | null} */ (h.id);
    for (let i = 0; i < retainLast && id !== null; i++) {
      keep.add(id);
      const s = meta.snapshots.get(id);
      id = s ? s.parentSnapshotId : null;
    }
  }
  const expire = [];
  for (const s of meta.snapshots.values()) {
    if (keep.has(s.snapshotId)) continue;
    if (s.timestampMs >= cutoff) keep.add(s.snapshotId);
    else expire.push(s.snapshotId);
  }
  return { keep, expire };
}

/**
 * The table's metadata without the expired snapshots: the snapshot list, the snapshot log (which, being a history,
 * keeps only what follows the last entry that went, as Java's TableMetadata does) and the statistics files of the
 * expired snapshots.
 *
 * @param {IceLoadedTable} t
 * @param {Set<bigint>} gone
 * @param {number} now
 */
function iceWithoutSnapshots(t, gone, now) {
  const raw = structuredClone(t.raw);
  const idOf = (/** @type {any} */ v) => (v == null ? null : BigInt(v));
  raw.snapshots = (Array.isArray(raw.snapshots) ? raw.snapshots : []).filter((/** @type {any} */ s) => !gone.has(/** @type {bigint} */ (idOf(s["snapshot-id"]))));
  /** @type {any[]} */
  let log = [];
  for (const e of Array.isArray(raw["snapshot-log"]) ? raw["snapshot-log"] : []) {
    if (gone.has(/** @type {bigint} */ (idOf(e["snapshot-id"])))) log = [];
    else log.push(e);
  }
  raw["snapshot-log"] = log;
  for (const k of ["statistics", "partition-statistics"]) {
    if (Array.isArray(raw[k])) raw[k] = raw[k].filter((/** @type {any} */ e) => !gone.has(/** @type {bigint} */ (idOf(e["snapshot-id"]))));
  }
  raw["last-updated-ms"] = now;
  iceLogPreviousMetadata(raw, t);
  return raw;
}

/**
 * Expires snapshots: those older than `olderThanMs` (or `olderThanDays`, 5 by default, as Java's) leave the table,
 * except the newest `retainLast` (1 by default) of each branch and every snapshot a ref names. One commit; a lost
 * swap reloads and recomputes. Then, unless `deleteFiles` is false, the manifest lists, manifests and data and delete
 * files that only the expired snapshots reached are deleted (each checked against the table as it is after the
 * commit, newer commits included). Old metadata files are left to orphan removal once they fall out of the log.
 * Last, the table store's commit log drops the entries committed more than `logWindowMs` ago (an hour by default),
 * keeping the newest; `prunedLog` counts them (0 for a catalog without a log).
 *
 * @param {LakeMaintainOptions & { olderThanMs?: number, olderThanDays?: number, retainLast?: number, deleteFiles?: boolean, logWindowMs?: number }} o
 * @returns {Promise<{
 *   committed: boolean,
 *   metadataLocation: string,
 *   expired: string[],
 *   retained: number,
 *   attempts: number,
 *   files: { candidates: number } & LakeDeleteTally,
 *   prunedLog: number,
 * }>}
 */
export async function lakeExpireSnapshots(o) {
  const done = await lakeExpireSnapshotsOnly(o);
  const store = /** @type {Partial<import("../../application/ports/table-store.js").TableStore>} */ (o.catalog);
  const prunedLog = typeof store.pruneLog === "function" ? await store.pruneLog(o.namespace, o.table, o.logWindowMs ?? COMMIT_LOG_WINDOW_MS) : 0;
  return { ...done, prunedLog };
}

/** @param {Parameters<typeof lakeExpireSnapshots>[0]} o */
async function lakeExpireSnapshotsOnly(o) {
  const name = `${o.namespace}.${o.table}`;
  const io = o.storage(o.namespace, o.table);
  const now = (o.now ?? (() => Date.now()))();
  const cutoff = o.olderThanMs ?? now - (o.olderThanDays ?? 5) * LAKE_DAY_MS;
  const retainLast = Math.max(1, Math.floor(o.retainLast ?? 1));
  const retries = o.retries ?? 4;
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let t = await iceLoadTable(o.catalog, o.namespace, o.table, io);
  lakeMaintainable(t, name);
  const none = { candidates: 0, deleted: 0, bytes: 0, young: 0, referenced: 0, changed: 0, missing: 0, refused: null };
  for (let attempt = 0; ; attempt++) {
    const plan = iceExpiryPlan(t.meta, cutoff, retainLast);
    if (!plan.expire.length) {
      return { committed: false, metadataLocation: t.metadataLocation, expired: [], retained: t.meta.snapshots.size, attempts: attempt, files: none };
    }
    const gone = new Set(plan.expire);
    const raw = iceWithoutSnapshots(t, gone, now);
    const metadataLocation = iceNextMetadataLocation(t);
    await io.put(metadataLocation, new TextEncoder().encode(iceStringifyJson(raw, 2)));
    if (await iceSwap({ catalog: o.catalog, namespace: o.namespace, table: o.table, io }, t.metadataLocation, metadataLocation, { sleep })) {
      const expiredSnapshots = plan.expire.map((id) => /** @type {IceSnapshot} */ (t.meta.snapshots.get(id)));
      const files = o.deleteFiles === false ? none : await lakeDeleteExpired(o, t, expiredSnapshots, now);
      return { committed: true, metadataLocation, expired: plan.expire.map(String), retained: t.meta.snapshots.size - gone.size, attempts: attempt + 1, files };
    }
    const reloaded = await iceLoadTable(o.catalog, o.namespace, o.table, io);
    if (reloaded.metadataLocation === t.metadataLocation) {
      throw new LakeCatalogError("refused", `this session may not commit to ${name} in catalog ${o.catalog.name} (no write grant on namespace ${o.namespace})`);
    }
    if (attempt >= retries) throw new LakeCatalogError("conflict", `${name}: ${attempt + 1} expiries each lost to another commit; nothing was expired`);
    if (o.onRetry) o.onRetry({ attempt: attempt + 1 });
    lakeMaintainTrace.warn("the expiry of " + name + " lost the swap to snapshot " + String(reloaded.meta.currentSnapshotId) + "; retry " + (attempt + 1) + " of " + retries + " on top of it");
    await sleep(Math.round((25 << Math.min(attempt, 6)) * (0.5 + Math.random())));
    t = reloaded;
  }
}

/**
 * Deletes what only the expired snapshots reached: data and delete files first, then manifests, then manifest
 * lists, so a run cut short never leaves a file pointing at one already gone.
 *
 * @param {LakeMaintainOptions} o
 * @param {IceLoadedTable} before the table as it was when the expiry was planned
 * @param {IceSnapshot[]} expired
 * @param {number} now
 */
async function lakeDeleteExpired(o, before, expired, now) {
  const io = lakeMaintainIO(o.storage(o.namespace, o.table), "deleting expired files");
  const seen = new Map();
  const dead = await iceReachable(before.meta, expired, io, o.codecs, seen);
  /* what is live now, after the expiry and any commit since: a newer commit can only reach what its parent did, or
     files it wrote itself, so this is a superset of what anyone may still need */
  const live = new Set();
  const refresh = lakeFreshReachable(o, io, live, seen, null);
  await refresh();
  const keys = (/** @type {Set<string>} */ set) => [...set].map((loc) => io.keyOf(loc)).filter((k) => !live.has(k));
  const order = [...keys(dead.files), ...keys(dead.manifests), ...keys(dead.lists)];
  const tally = await lakeDeleteKeys(io, [...new Set(order)], async (key) => {
    await refresh();
    return live.has(key);
  }, now);
  return { candidates: order.length, ...tally };
}

/**
 * Removes orphan files: whatever is under the table's location that the current metadata does not reach (its
 * snapshots, their manifest lists, manifests and live files, the metadata log and statistics files), and that was
 * last modified before `olderThanMs` (or `olderThanDays` ago, 3 days by default). A newer file is never touched,
 * whatever it is: it may be a write about to commit. Before each delete the pointer is read again, and what a newer
 * commit reaches is added. `dryRun` lists without deleting.
 *
 * @param {LakeMaintainOptions & { olderThanMs?: number, olderThanDays?: number, dryRun?: boolean }} o
 * @returns {Promise<{
 *   listed: number,
 *   reachable: number,
 *   orphans: string[],
 *   young: number,
 *   dryRun: boolean,
 *   files: LakeDeleteTally,
 * }>}
 */
export async function lakeRemoveOrphans(o) {
  const name = `${o.namespace}.${o.table}`;
  const io = lakeMaintainIO(o.storage(o.namespace, o.table), "orphan removal");
  const now = (o.now ?? (() => Date.now()))();
  const cutoff = Math.min(now, o.olderThanMs ?? now - (o.olderThanDays ?? 3) * LAKE_DAY_MS);
  const t = await iceLoadTable(o.catalog, o.namespace, o.table, io);
  lakeMaintainable(t, name);
  const seen = new Map();
  const reachable = await iceReachableKeys(t, io, o.codecs, new Set(), seen);
  /* listed after the reachable set is made: a file committed in between is newer than the cut-off, so it is spared */
  const prefix = io.keyOf(t.meta.location).replace(/\/*$/, "/");
  /** @type {BlobEntry[]} */
  const listed = [];
  for await (const e of io.list(prefix)) listed.push(e);
  const unreferenced = listed.filter((e) => !reachable.has(e.key));
  const orphans = unreferenced.filter((e) => e.lastModified != null && e.lastModified < cutoff);
  const young = unreferenced.length - orphans.length;
  const tally = { deleted: 0, bytes: 0, young: 0, referenced: 0, changed: 0, missing: 0, refused: /** @type {string | null} */ (null) };
  if (o.dryRun || !orphans.length) return { listed: listed.length, reachable: reachable.size, orphans: orphans.map((e) => e.key), young, dryRun: !!o.dryRun, files: tally };
  const refresh = lakeFreshReachable(o, io, reachable, seen, t.metadataLocation);
  const isReferenced = async (/** @type {string} */ key) => {
    await refresh();
    return reachable.has(key);
  };
  const files = await lakeDeleteKeys(io, orphans.map((e) => e.key), isReferenced, cutoff, new Map(orphans.map((e) => [e.key, e.size])));
  return { listed: listed.length, reachable: reachable.size, orphans: orphans.map((e) => e.key), young, dryRun: false, files };
}

/** A key equal for equal partition tuples of one spec. @param {number} specId @param {Map<number, unknown>} partition */
function lakePartitionKey(specId, partition) {
  const parts = [...partition].sort((a, b) => a[0] - b[0]).map(([id, v]) => id + "=" + (v === null || v === undefined ? "\u0000" : v instanceof Uint8Array ? "b" + [...v].join(",") : typeof v + ":" + String(v)));
  return specId + "|" + parts.join("\u0001");
}

/**
 * Compacts: in each partition, the data files smaller than `smallFileBytes` (three quarters of the target by
 * default) and every file with deletes are rewritten, deletes applied, into files of about `targetFileBytes`, in the
 * table's current schema and default spec. A partition is rewritten when it has `minFiles` (2) such files, or one
 * with deletes; at most `maxFiles` files in one commit (all by default), the partitions with deletes and the most
 * small files first. One `replace` commit, validated as an overwrite of the files it rewrites: it fails if a commit since
 * it read the table removed one of them or added deletes that may apply to one, and a delete that started before it
 * and commits after fails likewise. The position-delete files of the rewritten files leave the table with them.
 *
 * @param {LakeMaintainOptions & {
 *   parquet: import("./parquet-columns.js").IceParquet & import("./write-files.js").IceParquetWriter,
 *   targetFileBytes?: number,
 *   smallFileBytes?: number,
 *   minFiles?: number,
 *   maxFiles?: number,
 *   bufferBytes?: number,
 *   snapshotProperties?: Record<string, string>,
 * }} o
 * @returns {Promise<{
 *   committed: boolean,
 *   snapshotId: string | null,
 *   metadataLocation: string,
 *   attempts: number,
 *   rewrittenFiles: number,
 *   rewrittenBytes: number,
 *   addedFiles: number,
 *   addedBytes: number,
 *   rows: number,
 *   baseSnapshotId: string | null,
 * }>}
 */
export async function lakeCompact(o) {
  const name = `${o.namespace}.${o.table}`;
  const io = o.storage(o.namespace, o.table);
  /* the table and its inline deletes, read together: a rewritten file's inline deletes are applied in the rewrite and
     taken out of the inline part in the same commit, so none is left on a file the table no longer has (P11) */
  const read = await o.catalog.read(o.namespace, o.table);
  if (!read) throw new LakeCatalogError("missing", `no table ${name} in catalog ${o.catalog.name}`);
  const raw = iceParseJson(new TextDecoder().decode(await io.readAll(read.pointer.metadataLocation)));
  const t = { raw, meta: iceParseMetadata(raw), metadataLocation: read.pointer.metadataLocation };
  lakeMaintainable(t, name);
  const target = o.targetFileBytes ?? 64 * 1024 * 1024;
  const small = o.smallFileBytes ?? Math.floor(target * 0.75);
  const minFiles = Math.max(1, o.minFiles ?? 2);
  const base = t.meta.currentSnapshotId === null ? null : String(t.meta.currentSnapshotId);
  const nothing = { committed: false, snapshotId: null, metadataLocation: t.metadataLocation, attempts: 0, rewrittenFiles: 0, rewrittenBytes: 0, addedFiles: 0, addedBytes: 0, rows: 0, baseSnapshotId: base };
  const scanned = await planIcebergScan({ metadata: t.meta, io, codecs: o.codecs, parquet: o.parquet }, {});
  const { plan } = await iceWithInlinePart(scanned, { rows: [], deletes: read.inline.deletes }, { io, parquet: o.parquet });
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const planned of plan.files) {
    const f = planned.file;
    const withDeletes = planned.liveRows < f.recordCount;
    if (f.format !== "PARQUET" || !(withDeletes || f.fileSize < small)) continue;
    const k = lakePartitionKey(f.specId, f.partition);
    const list = groups.get(k) || [];
    list.push(planned);
    groups.set(k, list);
  }
  /* the partitions with the most to gain first; at most `maxFiles` files in one commit, so a busy table's compaction
     touches few files and rarely meets a concurrent delete of one of them */
  const deletes = (/** @type {any[]} */ g) => g.filter((p) => p.liveRows < p.file.recordCount).length;
  const ranked = [...groups.values()].filter((g) => g.length >= minFiles || deletes(g) > 0).sort((a, b) => deletes(b) - deletes(a) || b.length - a.length);
  const chosen = [];
  for (const g of ranked) {
    const room = (o.maxFiles ?? Infinity) - chosen.length;
    if (room <= 0) break;
    if (g.length > room && room < minFiles && !deletes(g)) continue;
    chosen.push(...g.slice(0, room));
  }
  if (!chosen.length) return nothing;
  const schema = /** @type {any} */ (t.meta.schemas.get(t.meta.currentSchemaId));
  const ids = schema.struct.fields.map((/** @type {any} */ f) => f.id);
  const lineage = t.meta.formatVersion >= 3;
  const snapshotId = iceNewSnapshotId();
  const operationId = crypto.randomUUID();
  const writer = iceDataFileWriter({
    meta: t.meta, schema: lineage ? iceSchemaWithLineage(schema) : schema, specId: t.meta.defaultSpecId, io, parquet: o.parquet, operationId,
    targetFileBytes: target, bufferBytes: o.bufferBytes,
  });
  let rows = 0, expected = 0, rewrittenBytes = 0;
  for (const planned of chosen) {
    expected += planned.liveRows;
    rewrittenBytes += planned.file.fileSize;
    if (!planned.liveRows) continue;
    const { rows: n, values } = await lakeFileValues(planned, ids, plan, io, o.parquet);
    const live = planned.survivors;
    const keep = [];
    for (let r = 0; r < n; r++) if (!live || live[r >>> 3] & (1 << (r & 7))) keep.push(r);
    /** @type {Map<number, unknown[]>} */
    const out = new Map();
    for (const id of ids) {
      const v = /** @type {any} */ (values.get(id));
      out.set(id, Array.isArray(v) ? keep.map((r) => v[r] ?? null) : keep.map(() => v.constant));
    }
    if (lineage) {
      /* moved, not changed: each row keeps its id and the sequence number of its last change */
      const { rowIds, sequences } = await iceRowLineage(planned.file, keep, io, o.parquet);
      out.set(ICE_ROW_ID, rowIds);
      out.set(ICE_LAST_UPDATED_SEQUENCE_NUMBER, sequences);
    }
    rows += keep.length;
    await writer.add({ n: keep.length, values: out });
  }
  if (rows !== expected) throw new IcebergError(`compaction of ${name} read ${rows} live rows where the scan planned ${expected}`);
  const files = await writer.finish();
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
  const removed = new Set(chosen.map((p) => p.file.path));
  const addedBytes = files.reduce((s, f) => s + Number(f.file_size_in_bytes), 0);
  /** @type {IceChange} */
  const change = {
    kind: "replace", snapshotId, operationId, manifests, removed, touched: removed, schemaId: t.meta.currentSchemaId, properties: o.snapshotProperties,
    added: { dataFiles: files.length, records: rows, bytes: addedBytes, deleteFiles: 0, positionDeletes: 0 },
    inline: { removeDeletes: read.inline.deletes.filter((d) => removed.has(d.file)) },
  };
  const done = await iceCommit({ catalog: o.catalog, namespace: o.namespace, table: o.table, io, base: t, change, codecs: o.codecs, now: o.now, retries: o.retries, sleep: o.sleep, onRetry: o.onRetry, commitId: o.commitId });
  return {
    committed: true, snapshotId: done.snapshotId, metadataLocation: done.metadataLocation, attempts: done.attempts, rewrittenFiles: removed.size, rewrittenBytes,
    addedFiles: files.length, addedBytes, rows, baseSnapshotId: base, version: done.version,
  };
}

/**
 * Runs one maintenance operation after asking the catalog whether this session's role may maintain the namespace
 * (a catalog without rights answers null, and the broker's own grant is then the only gate). What the page's
 * `-- @paris::lake::…` commands call.
 *
 * @param {(
 *   ({ action: "expire" } & Parameters<typeof lakeExpireSnapshots>[0])
 *   | ({ action: "orphans" } & Parameters<typeof lakeRemoveOrphans>[0])
 *   | ({ action: "compact" } & Parameters<typeof lakeCompact>[0])
 * )} o
 */
export async function lakeMaintain(o) {
  if (typeof o.catalog.may === "function" && (await o.catalog.may(o.namespace, "maintain")) === false) {
    const role = typeof (/** @type {any} */ (o.catalog).role) === "function" ? await /** @type {any} */ (o.catalog).role().catch(() => null) : null;
    throw new LakeCatalogError("refused", `${role ? "the role " + role : "this session"} may not maintain ${o.namespace}.${o.table} in catalog ${o.catalog.name} (maintenance needs the maintain grant on namespace ${o.namespace})`);
  }
  const run = { expire: lakeExpireSnapshots, orphans: lakeRemoveOrphans, compact: lakeCompact }[o.action];
  if (!run) throw new IcebergError(`no maintenance operation ${/** @type {any} */ (o).action}: expire, orphans or compact`, "invalid");
  const began = performance.now();
  const r = { action: o.action, ...(await lakeExclusive(o, () => run(/** @type {any} */ (o)))) };
  lakeMaintainTrace.on && lakeMaintainTrace.info(o.action + " " + o.namespace + "." + o.table + ": " + lakeMaintainSaid(/** @type {any} */ (r)) + ", " + Math.round(performance.now() - began) + " ms");
  return r;
}

/** The trace: one line per maintenance operation, with the files it wrote and removed. */
const lakeMaintainTrace = traceFor("lake");

/** What an operation did, in files written and removed. @param {any} r */
function lakeMaintainSaid(r) {
  const removed = (/** @type {any} */ f) => (f ? f.deleted + " files removed (" + f.bytes.toLocaleString("en-US") + " bytes)" : "no file removed");
  if (r.action === "expire") return (r.committed ? r.expired.length + " snapshots expired" : "nothing to expire") + ", " + r.retained + " kept, " + removed(r.files) + (r.prunedLog ? ", " + r.prunedLog + " log entries pruned" : "");
  if (r.action === "orphans") return r.orphans.length + " orphans of " + r.listed + " files" + (r.dryRun ? " (dry run)" : ", " + removed(r.files));
  if (!r.committed) return "nothing to compact";
  return r.rewrittenFiles + " files (" + r.rewrittenBytes.toLocaleString("en-US") + " bytes) rewritten into " + r.addedFiles + " (" + r.addedBytes.toLocaleString("en-US") + " bytes), " + r.rows + " rows, snapshot " + r.snapshotId + ", version " + r.version;
}

/**
 * Reads a metadata file of the table's history as parsed metadata (what the harness and the checks use to follow
 * the snapshot log back through versions).
 *
 * @param {{ readAll: (location: string) => Promise<Uint8Array> }} io
 * @param {string} location
 */
export async function iceReadMetadataAt(io, location) {
  const raw = iceParseJson(new TextDecoder().decode(await io.readAll(location)));
  return { raw, meta: iceParseMetadata(raw), metadataLocation: location };
}
