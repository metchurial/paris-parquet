// Wiring the lake (P10): the catalogs a served page is configured with, each a PostgreSQL connection through the
// relay and object storage through the broker, and the hooks the script runner calls when a statement writes a name a
// catalog owns (`lake.sales.orders`). Bootstrap is where concrete adapters meet; the engine sees only the hooks.
//
// The hooks (application/engine/scripts/script.js calls them):
// - owns(nameParts): a three-part name whose first part is a configured catalog;
// - open(nameParts): the table's current snapshot and inline part, read in one transaction of the table store, as a
//   dataset, what `FROM lake.sales.orders` reads (null when the catalog has no such table);
// - createTableAs({ name, relation, ifNotExists, using, storage }), insert({ name, relation, columns }),
//   delete({ name, match }), update({ name, match }): one commit each; `match(relation)` is the engine's WHERE over one
//   data file's rows (for an UPDATE also the new rows). Writes that fit the inline limit go to the table's inline part
//   and write no file (P11, decision 2).
//   `insert` also takes `overwrite` (every row replaced in the same commit), which only the API says: PostgreSQL has
//   no INSERT OVERWRITE (P10, decision 7).
// - maintain({ action, name, options }): the page's `-- @paris::lake::expire|orphans|compact` commands, for a
//   session whose role holds the namespace's maintain grant, and `-- @paris::lake::flush` (P11), for one that may
//   write it.
// - exportTable(catalog, namespace, table) and importTable(catalog, namespace, table, files): a table as a tar file of
//   its Iceberg folder, and back (P11: browser storage can be evicted, so the browser's store offers both).
//
// Catalogs are of two kinds: a served page's, in PostgreSQL through the relay or through the backend's routes, with
// files through the broker (`lakeCatalogEntry`), and the browser's own, everything in one IndexedDB database
// (`lakeBrowserEntry`).
import { indexedDbBlobStore } from "../infrastructure/blob-store/index.js";
import { ParisCatalogThrough } from "../infrastructure/config/index.js";
import {
  iceBlobFileIO, iceLocationKeys, iceOpenDataset, iceStoreFileIO, LAKE_INLINE_LIMIT, lakeCreateNamespace, lakeCreateTableAs, lakeDelete, lakeDescribeTable, lakeFlush, lakeImportFolder, lakeInsert, lakeListTable, lakeListTables, lakeMaintain,
  lakeMetadataFiles, lakeTableFolder, lakeTar, lakeUpdate, openIcebergTable,
} from "../infrastructure/iceberg/index.js";
import { backendLakeCatalog, indexedDbTableStore, postgresLakeCatalog } from "../infrastructure/lake-catalog/index.js";
import { pgsTraceOptions } from "../infrastructure/sources/index.js";

/**
 * @typedef {import("../application/ports/table-store.js").TableStore} TableStore
 * @typedef {{
 *   name: string,
 *   catalog: TableStore,
 *   storage: (namespace: string, table: string) => any,
 *   warehouse?: string,
 *   signerFor?: (namespace: string, table: string) => any,
 *   local?: boolean,
 * }} LakeEntry `local` for the browser's own store, whose files the page reads itself (no signer)
 * @typedef {{
 *   catalogs: LakeEntry[],
 *   parquet: any,
 *   codecs?: Record<string, any>,
 *   relationOf: (dataset: any) => Promise<{ n: number, cols: any[] }>,
 *   onCommit?: (info: { catalog: string, namespace: string, table: string, result: any }) => void | Promise<void>,
 *   targetFileBytes?: number | (() => number),
 *   bufferBytes?: number | (() => number),
 *   inline?: { rows: number, bytes: number } | null,
 * }} LakeEngineOptions `bufferBytes` and `targetFileBytes` may be functions, read at each statement (the page's budget
 *   can change between two); `inline` is the limit of a write that goes to the inline part (LAKE_INLINE_LIMIT by
 *   default; null writes files only)
 */

/**
 * The list a top-level comma splits `text` into, parentheses and quoted text kept whole.
 *
 * @param {string} text
 * @returns {string[]}
 */
function lakeSplitList(text) {
  const parts = [];
  let depth = 0, from = 0, quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = text[i + 1] === quote ? (i++, quote) : "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

/**
 * A partition spec from the text of the `partitioning` storage parameter: `col`, `year(col)` … `hour(col)` (Spark's
 * `years` … `hours` too), `bucket(N, col)`, `truncate(N, col)` (either order of the two), Iceberg's transforms.
 *
 * @param {string} text e.g. `bucket(16, id), day(ts), status`
 * @returns {{ column: string, transform: string }[]}
 */
export function lakePartitionSpec(text) {
  const ident = (/** @type {string} */ s) => s.trim().replace(/^"(.*)"$/, "$1");
  const parts = lakeSplitList(text);
  if (!parts.length) throw new Error("partitioning names no column");
  return parts.map((p) => {
    const m = /^\s*(\w+)\s*\((.*)\)\s*$/s.exec(p);
    if (!m) return { column: ident(p), transform: "identity" };
    const fn = m[1].toLowerCase();
    const args = m[2].split(",").map((a) => a.trim());
    if (fn === "bucket" || fn === "truncate") {
      const n = args.find((a) => /^\d+$/.test(a)), col = args.find((a) => !/^\d+$/.test(a));
      if (!n || !col || args.length !== 2) throw new Error(`${fn} takes a width and a column: ${p.trim()}`);
      return { column: ident(col), transform: `${fn}[${n}]` };
    }
    if (args.length !== 1) throw new Error(`${fn} takes one column: ${p.trim()}`);
    return { column: ident(args[0]), transform: fn };
  });
}

/** The storage parameters a shared table takes, each with what it is. */
const LAKE_PARAMETERS = new Map([
  ["partitioning", "the partition spec, e.g. 'bucket(16, id), day(ts)'"],
  ["format_version", "the Iceberg format version, 2 (the default) or 3"],
]);

/**
 * What CREATE TABLE … AS says about a shared table's storage: the access method (`USING iceberg`, or none) and the
 * storage parameters of `WITH (…)`, as the front-end reads them (its model's `storage`): `partitioning`
 * and `format_version` (as Trino's Iceberg connector names both). Anything else is an error naming it: PostgreSQL too
 * refuses a parameter it does not know.
 *
 * @param {{ using?: string | null, storage?: { name: string, value?: string }[] }} o
 * @returns {{ spec: { column: string, transform: string }[] | null, formatVersion: 2 | 3 }}
 */
export function lakeTableOptions(o) {
  if (o.using && String(o.using).toLowerCase() !== "iceberg") throw new Error(`a shared table is an Iceberg table: USING ${o.using} is not one (write USING iceberg, or leave it out)`);
  let spec = null;
  /** @type {2 | 3} */
  let formatVersion = 2;
  for (const { name, value } of o.storage || []) {
    if (!LAKE_PARAMETERS.has(name)) throw new Error(`unrecognized parameter "${name}": a shared table takes ${[...LAKE_PARAMETERS].map(([n, what]) => `${n} (${what})`).join(", ")}`);
    if (name === "partitioning") spec = lakePartitionSpec(value === undefined ? "" : value);
    else if (value === "2" || value === "3") formatVersion = value === "3" ? 3 : 2;
    else throw new Error(`invalid value for parameter "format_version": "${value ?? ""}" (this page writes Iceberg format versions 2 and 3)`);
  }
  return { spec, formatVersion };
}

/**
 * The script runner's lake hooks over configured catalogs.
 *
 * @param {LakeEngineOptions} options
 */
export function lakeEngine(options) {
  const byName = new Map(options.catalogs.map((c) => [c.name.toLowerCase(), c]));
  /** @param {any[]} parts */
  const names = (parts) => parts.map((p) => (typeof p === "string" ? p : p.name));
  /** @param {any[]} parts */
  const resolve = (parts) => {
    const [cat, namespace, table] = names(parts);
    const entry = byName.get(String(cat).toLowerCase());
    if (!entry || parts.length !== 3) throw new Error(`${names(parts).join(".")} is not a shared table: name one as <catalog>.<namespace>.<table>`);
    return { entry, namespace, table };
  };
  const inline = options.inline === undefined ? LAKE_INLINE_LIMIT : options.inline;
  /* a metadata file never changes once written, so the engine reads each one once */
  const metadataFiles = lakeMetadataFiles();
  /* a table described for its repository page, by its metadata file: one a snapshot, kept for the last few */
  const described = new Map();
  const common = (/** @type {LakeEntry} */ entry, /** @type {string} */ namespace, /** @type {string} */ table) => ({
    catalog: entry.catalog, namespace, table, storage: entry.storage, parquet: options.parquet, codecs: options.codecs, inline, metadataFiles,
    targetFileBytes: typeof options.targetFileBytes === "function" ? options.targetFileBytes() : options.targetFileBytes,
    bufferBytes: typeof options.bufferBytes === "function" ? options.bufferBytes() : options.bufferBytes,
  });
  const committed = async (/** @type {LakeEntry} */ entry, /** @type {string} */ namespace, /** @type {string} */ table, /** @type {any} */ result) => {
    if (options.onCommit && result.committed) await options.onCommit({ catalog: entry.name, namespace, table, result });
    return result;
  };
  const retried = (/** @type {any} */ r) => (r.attempts > 1 ? ` after ${r.attempts - 1} retr${r.attempts === 2 ? "y" : "ies"}` : "");
  const describe = (/** @type {any} */ r) => {
    if (!r.committed) return "nothing to commit";
    if (r.inline) return `inline, no file written${retried(r)}`;
    return `snapshot ${r.snapshotId}${retried(r)}`;
  };
  /** One data file of a planned scan, every row of it (deleted ones too, so a row's index is its position), as a relation. */
  const fileRelation = async (/** @type {any} */ planned, /** @type {any} */ plan, /** @type {any} */ io) => {
    const one = { ...plan, files: [{ ...planned, survivors: null, liveRows: planned.file.recordCount }] };
    return options.relationOf(await iceOpenDataset(one, { io, parquet: options.parquet }));
  };
  return {
    catalogs: byName,
    /** @param {any[]} parts */
    owns(parts) {
      return Array.isArray(parts) && parts.length === 3 && byName.has(String(names(parts)[0]).toLowerCase());
    },
    /**
     * The table's current snapshot and its inline part, read in one transaction and opened as the engine reads a table
     * (both are pinned: what commits later is not seen by the statement that opened it); null when the catalog has no
     * such table. `rows` says how many rows came from files and how many from the inline part.
     *
     * @param {any[]} parts
     * @returns {Promise<{ dataset: any, snapshotId: string | null, location: string, rows: { files: number, inline: number, deletedInline: number } } | null>}
     */
    async open(parts) {
      const { entry, namespace, table } = resolve(parts);
      const read = await entry.catalog.read(namespace, table);
      if (!read) return null;
      const opened = await openIcebergTable({
        io: entry.storage(namespace, table), metadataLocation: read.pointer.metadataLocation, inline: read.inline, parquet: options.parquet, codecs: options.codecs,
        name: `${entry.name}.${namespace}.${table}`, version: read.version,
      });
      const s = opened.plan.snapshot;
      const counts = opened.dataset.iceberg.inline;
      return {
        dataset: opened.dataset, snapshotId: s ? String(s.snapshotId) : null, location: opened.metadata.location,
        rows: { files: counts.fileRows, inline: counts.inlineRows, deletedInline: counts.inlineDeletes },
      };
    },
    /** @param {{ name: any[], relation: any, ifNotExists?: boolean, using?: string | null, storage?: { name: string, value?: string }[] }} o */
    async createTableAs(o) {
      const { entry, namespace, table } = resolve(o.name);
      const { spec, formatVersion } = lakeTableOptions({ using: o.using, storage: o.storage });
      const r = await lakeCreateTableAs({
        ...common(entry, namespace, table), source: o.relation, spec, formatVersion, warehouse: entry.warehouse, ifNotExists: !!o.ifNotExists,
      });
      await committed(entry, namespace, table, r);
      const where = `${entry.name}.${namespace}.${table}`;
      const note = r.committed
        ? `shared table ${where} created: ${r.rows} row${r.rows === 1 ? "" : "s"} in ${r.dataFiles} file${r.dataFiles === 1 ? "" : "s"}, ${r.snapshotId ? describe(r) : "no snapshot yet"}`
        : `${where} already existed`;
      return { ...r, note };
    },
    /** @param {{ name: any[], relation: any, columns?: string[] | null, overwrite?: boolean }} o */
    async insert(o) {
      const { entry, namespace, table } = resolve(o.name);
      const r = await lakeInsert({ ...common(entry, namespace, table), source: o.relation, columns: o.columns ?? null, overwrite: !!o.overwrite });
      return { ...(await committed(entry, namespace, table, r)), note: describe(r) };
    },
    /** @param {{ name: any[], match: (relation: any) => Promise<Iterable<number>> }} o */
    async delete(o) {
      const { entry, namespace, table } = resolve(o.name);
      const r = await lakeDelete({ ...common(entry, namespace, table), match: async ({ planned, plan, io }) => o.match(await fileRelation(planned, plan, io)) });
      return { ...(await committed(entry, namespace, table, r)), note: describe(r) };
    },
    /**
     * UPDATE: `match(relation)` answers, for one data file's rows, the positions it updates and their new rows.
     *
     * @param {{ name: any[], match: (relation: any) => Promise<{ positions: number[], rows: { n: number, cols: any[] } }> }} o
     */
    async update(o) {
      const { entry, namespace, table } = resolve(o.name);
      const r = await lakeUpdate({ ...common(entry, namespace, table), match: async ({ planned, plan, io }) => o.match(await fileRelation(planned, plan, io)) });
      return { ...(await committed(entry, namespace, table, r)), note: describe(r) };
    },
    /**
     * Runs a maintenance command on one table: `options` as application/examples/commands.js reads them (`olderThanAgeMs` is an
     * age, made a cut-off here). Returns what was done and `note`, one line that says it.
     *
     * @param {{ action: "expire" | "orphans" | "compact" | "flush", name: any[], options?: Record<string, any> }} o
     */
    async maintain(o) {
      const { entry, namespace, table } = resolve(o.name);
      if (o.action === "flush") {
        const f = await lakeFlush(common(entry, namespace, table));
        if (f.committed) await committed(entry, namespace, table, f);
        return { ...f, action: "flush", note: lakeMaintenanceNote(`${entry.name}.${namespace}.${table}`, { ...f, action: "flush" }) };
      }
      const opt = o.options || {};
      const now = Date.now();
      const r = /** @type {any} */ (await lakeMaintain(/** @type {any} */ ({
        ...common(entry, namespace, table), action: o.action, now: () => now,
        olderThanMs: opt.olderThanAgeMs != null ? now - opt.olderThanAgeMs : undefined,
        retainLast: opt.retainLast, dryRun: !!opt.dryRun, minFiles: opt.minFiles, smallFileBytes: opt.smallFileBytes,
        ...(opt.targetFileBytes != null ? { targetFileBytes: opt.targetFileBytes } : {}),
      })));
      if (r.committed) await committed(entry, namespace, table, r);
      return { ...r, note: lakeMaintenanceNote(`${entry.name}.${namespace}.${table}`, r) };
    },
    /** What the Lake section lists: every catalog with its namespaces and tables. */
    async list() {
      const out = [];
      for (const entry of byName.values()) {
        const local = !!entry.local;
        try {
          out.push({ name: entry.name, local, namespaces: (await lakeListTables({ catalog: entry.catalog, storage: entry.storage, metadataFiles })).map((n) => ({ ...n })), error: null });
        } catch (e) {
          out.push({ name: entry.name, local, namespaces: [], error: /** @type {Error} */ (e).message });
        }
      }
      return out;
    },
    /**
     * A table as its repository page shows it: its metadata, its inline part's rows, and its current snapshot's
     * files, rows and columns' bounds from its manifests (lakeDescribeTable), kept by metadata file, so each snapshot
     * is read once. Null when the catalog has no such table.
     *
     * @param {string} catalog @param {string} namespace @param {string} table
     */
    async describeTable(catalog, namespace, table) {
      const { entry } = resolve([catalog, namespace, table]);
      const ref = await entry.catalog.loadTable(namespace, table);
      if (!ref) return null;
      const key = entry.name + "\0" + namespace + "\0" + table + "\0" + ref.metadataLocation;
      if (!described.has(key)) {
        if (described.size >= 16) described.delete(described.keys().next().value);
        described.set(key, lakeDescribeTable({ catalog: entry.catalog, namespace, table, storage: entry.storage, metadataFiles, codecs: options.codecs }).catch((e) => { described.delete(key); throw e; }));
      }
      return described.get(key);
    },
    /**
     * One table as `list` lists it, read again (after a commit to it); null when the catalog has no such table.
     *
     * @param {string} catalog @param {string} namespace @param {string} table
     */
    async listTable(catalog, namespace, table) {
      const { entry } = resolve([catalog, namespace, table]);
      return lakeListTable({ catalog: entry.catalog, namespace, table, storage: entry.storage, metadataFiles });
    },
    /**
     * The table as a tar file of its Iceberg folder, flushed first so the folder holds every row written until then.
     *
     * @param {string} catalog @param {string} namespace @param {string} table
     * @returns {Promise<{ name: string, blob: Blob, files: number }>}
     */
    async exportTable(catalog, namespace, table) {
      const { entry } = resolve([catalog, namespace, table]);
      await lakeFlush(common(entry, namespace, table));
      const files = await lakeTableFolder({ catalog: entry.catalog, io: entry.storage(namespace, table), namespace, table, codecs: options.codecs });
      return { name: `${namespace}.${table}.tar`, blob: await lakeTar(table, files), files: files.length };
    },
    /**
     * A table made from a folder of Iceberg files (`files` by path; `lakeUntar` gives them from a tar file).
     *
     * @param {string} catalog @param {string} namespace @param {string} table
     * @param {{ path: string, bytes: () => Promise<Uint8Array> }[]} files
     */
    async importTable(catalog, namespace, table, files) {
      const { entry } = resolve([catalog, namespace, table]);
      const r = await lakeImportFolder({ catalog: entry.catalog, io: entry.storage(namespace, table), namespace, table, files });
      if (options.onCommit) await options.onCommit({ catalog: entry.name, namespace, table, result: { committed: true, ...r } });
      return r;
    },
    /** @param {string} catalog @param {string} namespace @param {Record<string, string>} [properties] */
    async createNamespace(catalog, namespace, properties) {
      const entry = byName.get(catalog.toLowerCase());
      if (!entry) throw new Error(`no catalog ${catalog}`);
      await lakeCreateNamespace({ catalog: entry.catalog, namespace, properties });
    },
  };
}

/** @param {number} n @param {string} one @param {string} [many] */
const lakeCount = (n, one, many = one + "s") => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** @param {number} b */
const lakeBytesText = (b) => (b >= 1 << 20 ? (b / (1 << 20)).toFixed(1) + " MB" : b >= 1024 ? (b / 1024).toFixed(1) + " KB" : b + " B");

/**
 * One line that says what a maintenance command did.
 *
 * @param {string} where
 * @param {any} r what lakeMaintain answered
 */
export function lakeMaintenanceNote(where, r) {
  const files = (/** @type {any} */ f) => {
    const spared = f.young + f.referenced + f.changed;
    return `deleted ${lakeCount(f.deleted, "file")} (${lakeBytesText(f.bytes)})` + (spared ? `, spared ${spared} found in use or changed` : "") + (f.refused ? `; ${f.refused}` : "");
  };
  if (r.action === "expire") {
    const log = r.prunedLog ? `; ${lakeCount(r.prunedLog, "commit log entry", "commit log entries")} past the retry window removed` : "";
    if (!r.committed) return `${where}: no snapshot old enough to expire (${lakeCount(r.retained, "snapshot")} kept)${log}`;
    return `${where}: expired ${lakeCount(r.expired.length, "snapshot")}, ${lakeCount(r.retained, "snapshot")} kept; ${files(r.files)} only they reached${log}`;
  }
  if (r.action === "orphans") {
    const young = r.young ? `; ${lakeCount(r.young, "unreferenced file")} newer than the window left alone` : "";
    if (!r.orphans.length) return `${where}: no orphan files among ${lakeCount(r.listed, "file")}${young}`;
    if (r.dryRun) return `${where}: ${lakeCount(r.orphans.length, "orphan file")} would go (dry run): ${r.orphans.slice(0, 3).join(", ")}${r.orphans.length > 3 ? ", …" : ""}${young}`;
    return `${where}: ${lakeCount(r.orphans.length, "orphan file")} of ${lakeCount(r.listed, "file")}: ${files(r.files)}${young}`;
  }
  if (r.action === "flush") {
    if (!r.committed) return `${where}: nothing inline to flush`;
    return `${where}: flushed ${lakeCount(r.rows, "inline row")} into ${lakeCount(r.dataFiles, "file")} and ${lakeCount(r.deletes, "inline delete")} into ${lakeCount(r.deleteFiles, "delete file")}: snapshot ${r.snapshotId}`;
  }
  if (!r.committed) return `${where}: nothing to compact`;
  return `${where}: rewrote ${lakeCount(r.rewrittenFiles, "file")} (${lakeBytesText(r.rewrittenBytes)}) into ${lakeCount(r.addedFiles, "file")} (${lakeBytesText(r.addedBytes)}), ${lakeCount(r.rows, "row")}: snapshot ${r.snapshotId}${r.attempts > 1 ? ` after ${r.attempts - 1} retr${r.attempts === 2 ? "y" : "ies"}` : ""}`;
}

/**
 * Where a catalog's tables go, as an Iceberg location: the object store's bucket or container and the catalog's
 * `warehouse` prefix. The broker signs keys, and a location's key is its path (infrastructure/iceberg/file-io.js), so
 * this is the same place other engines find through the catalog: `s3://bucket/warehouse` or
 * `abfs://container@account.dfs.core.windows.net/warehouse`.
 *
 * @param {import("../infrastructure/config/paris-config.js").ParisObjectStore} store
 * @param {string} warehouse
 */
export function lakeWarehouseUri(store, warehouse) {
  const prefix = warehouse.replace(/^\/+|\/+$/g, "");
  if (store.kind === "s3") return `s3://${store.bucket}/${prefix}`;
  /* Azurite names the account in the path (http://host:10000/devstoreaccount1), Azure in the host (account.blob…) */
  const url = new URL(store.endpoint);
  const account = url.pathname.split("/").filter(Boolean)[0] || url.hostname.split(".")[0];
  return `abfs://${store.container}@${account}.dfs.core.windows.net/${prefix}`;
}

/**
 * The lake a connection opens on a served page: the catalogs of `/paris.json` that live in the database it
 * connected to, as the role it connected as (a catalog that names neither takes any). Each is reached through the same
 * relay with the same login, its files through the backend's broker. Null when the connection opens no catalog.
 *
 * @param {import("../infrastructure/config/paris-config.js").ParisConfig} config
 * @param {{ url: string, token: string, user: string, password?: string, database: string }} connection
 * @returns {{ endpoint: string, catalogs: any[] } | null}
 */
export function lakeServedCatalogs(config, connection) {
  if (!config || !config.backend) return null;
  const catalogs = [];
  for (const c of config.catalogs) {
    if (c.through === ParisCatalogThrough.backend) continue;
    if ((c.database && c.database !== connection.database) || (c.role && c.role !== connection.user)) continue;
    const store = config.objectStores.find((s) => s.name === c.objectStore);
    if (!store) continue;
    catalogs.push({
      name: c.name, store: store.name, storeKind: store.kind === "s3" ? "s3" : "azure", warehouse: lakeWarehouseUri(store, c.warehouse),
      relay: { url: connection.url, token: connection.token }, user: connection.user, password: connection.password, database: connection.database,
    });
  }
  return catalogs.length ? { endpoint: config.backend + "/broker/sign", catalogs } : null;
}

/**
 * The lake a sign-in opens on a served page (P17, decision 1): the catalogs of `/paris.json` opened `"through":
 * "backend"`, read and written through the backend's routes as the signed-in person, their files through the broker.
 * Null when there are none, or nobody is signed in.
 *
 * @param {import("../infrastructure/config/paris-config.js").ParisConfig} config
 * @param {string} user who is signed in, or ""
 * @returns {{ endpoint: string, catalogs: any[] } | null}
 */
export function lakeBackendCatalogs(config, user) {
  if (!config || !config.backend || !user) return null;
  const catalogs = [];
  for (const c of config.catalogs) {
    if (c.through !== ParisCatalogThrough.backend) continue;
    const store = config.objectStores.find((s) => s.name === c.objectStore);
    if (!store) continue;
    catalogs.push({ name: c.name, store: store.name, storeKind: store.kind === "s3" ? "s3" : "azure", warehouse: lakeWarehouseUri(store, c.warehouse), through: ParisCatalogThrough.backend, user });
  }
  return catalogs.length ? { endpoint: config.backend + "/broker/sign", catalogs } : null;
}

/**
 * A catalog entry from a served page's configuration: its PostgreSQL connection through the relay (opened on first
 * use, again if it broke, never inside a transaction) and its files through the broker.
 *
 * @param {{
 *   name: string,
 *   catalogName?: string,
 *   schema?: string,
 *   warehouse?: string,
 *   store: string,
 *   storeKind: "s3" | "azure",
 *   relay?: { url: string, token: string },
 *   user: string,
 *   password?: string,
 *   database?: string,
 *   through?: string,
 * }} config `through: "backend"` reads and writes the catalog through the backend (`deps.request`), with no relay,
 *   database or password
 * @param {{
 *   request?: (method: string, path: string, body?: object) => Promise<any>,
 *   pgConnect: Function,
 *   transport: (url: string, token: string) => Promise<any>,
 *   brokerSigner: (o: any) => any,
 *   blobStore: (kind: string) => ((o: any) => any) | null,
 *   endpoint?: string,
 *   http?: any,
 * }} deps
 * @returns {LakeEntry & { close: () => void }}
 */
export function lakeCatalogEntry(config, deps) {
  let conn = /** @type {any} */ (null);
  const connection = async () => {
    if (conn && !conn.broken) return conn;
    const relay = /** @type {{ url: string, token: string }} */ (config.relay);
    conn = await deps.pgConnect(() => deps.transport(relay.url, relay.token), {
      user: config.user, password: config.password, database: config.database, applicationName: "paris-parquet lake", parameters: { TimeZone: "UTC" },
      /* the catalog's own connection says what the page's others say: its connect line, and a NOTICE as a warning */
      ...pgsTraceOptions(),
    });
    return conn;
  };
  const viaBackend = config.through === ParisCatalogThrough.backend;
  if (viaBackend && !deps.request) throw new Error("the catalog " + config.name + " is opened through the backend, and this page has none");
  const catalog = viaBackend
    ? backendLakeCatalog({ request: /** @type {any} */ (deps.request), catalogName: config.catalogName ?? config.name, who: config.user })
    : postgresLakeCatalog({ connection, catalogName: config.catalogName ?? config.name, schema: config.schema });
  const endpoint = deps.endpoint ?? "/broker/sign";
  /* the broker is the backend's, and the backend's sign-in cookie is what it signs for, on its origin or another */
  const signerFor = (/** @type {string} */ namespace, /** @type {string} */ table) => deps.brokerSigner({ endpoint, store: config.store, namespace, table, credentials: "include" });
  const storage = (/** @type {string} */ namespace, /** @type {string} */ table) => {
    const signer = signerFor(namespace, table);
    /* what makes the store is the page's registry's (application/ports, blob-store): Azure Blob's is object storage's */
    const make = deps.blobStore(config.storeKind);
    if (!make) throw new Error("the catalog " + config.name + " keeps its files on " + config.storeKind + ", a kind of store this page has no adapter for (Azure Blob Storage needs the Enterprise tier)");
    return iceStoreFileIO({ signer, store: make({ sign: signer }), http: deps.http });
  };
  return {
    name: config.name, catalog, storage, warehouse: config.warehouse, signerFor,
    close: () => {
      if (conn) conn.close();
      conn = null;
    },
  };
}

/**
 * The browser's own catalog (P11, decision 5): tables whose pointer, inline part and files are all in one IndexedDB
 * database of the page's origin, `database` (one per edition). `onChange` is called when a commit from another tab
 * changed the catalog.
 *
 * A table's files are kept under its own name (`main/orders/` and then the location's path), not under its location
 * alone: an imported table keeps the location it was written with, which may be another table's here, and two tables
 * must never share a folder, or removing one's orphans would take the other's files.
 *
 * @param {{ name: string, database: string, warehouse?: string }} config
 * @param {{ onChange?: () => void }} [hooks]
 * @returns {LakeEntry & { close: () => void }}
 */
export function lakeBrowserEntry(config, hooks = {}) {
  const catalog = indexedDbTableStore({ name: config.name, database: config.database });
  const files = indexedDbBlobStore({ database: config.database });
  const pathOf = iceLocationKeys("", "");
  const storage = (/** @type {string} */ namespace, /** @type {string} */ table) => {
    const folder = encodeURIComponent(namespace) + "/" + encodeURIComponent(table) + "/";
    return iceBlobFileIO({ store: files, keyOf: (location) => folder + pathOf(location) });
  };
  const stop = hooks.onChange ? catalog.watch(hooks.onChange) : () => {};
  return {
    name: config.name, catalog, storage, warehouse: config.warehouse ?? `indexeddb://${config.database}/warehouse`, local: true,
    close: stop,
  };
}
