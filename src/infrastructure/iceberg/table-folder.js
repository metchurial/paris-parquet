// A shared table as a folder of Iceberg files (P11): what the browser shapes export, since browser
// storage can be evicted, and import again, into this browser or another. The folder is the table's location as
// Iceberg lays it out (`metadata/…`, `data/…`): every file its metadata reaches, so any Iceberg reader opens it. To
// carry it as one download it is packed as a tar file (POSIX ustar, with a pax record for a path longer than ustar
// holds), which every system unpacks into the folder.
//
// Export holds the table as of its last flush: the page flushes just before, and rows written inline after that are
// not in it. Import writes the files first and the pointer last, so an import that fails leaves only files no table
// names.
import { LakeCatalogError } from "../../application/ports/index.js";
import { iceLoadTable } from "./commit.js";
import { IcebergError } from "./json.js";
import { iceReachableKeys } from "./maintenance.js";
import { iceParseMetadata } from "./metadata.js";

/**
 * @typedef {import("../../application/ports/table-store.js").TableStore} TableStore
 * @typedef {{ path: string, size: number, bytes: () => Promise<Uint8Array> }} LakeFolderFile one file of the folder,
 *   by its path in it
 */

const LAKE_TAR_BLOCK = 512;
const lakeTarText = new TextEncoder();

/**
 * The files of a table's folder: everything its current metadata reaches, by path under the table's location.
 *
 * @param {{ catalog: TableStore, io: any, namespace: string, table: string, codecs?: Record<string, any> }} o `io`
 *   the table's file access (it must list and key, as maintenance's does)
 * @returns {Promise<LakeFolderFile[]>}
 */
export async function lakeTableFolder(o) {
  const t = await iceLoadTable(o.catalog, o.namespace, o.table, o.io);
  const keys = await iceReachableKeys(t, o.io, o.codecs, new Set(), new Map());
  const prefix = o.io.keyOf(t.meta.location).replace(/\/*$/, "/");
  const sizes = new Map();
  for await (const e of o.io.list(prefix)) sizes.set(e.key, e.size);
  return [...keys].sort().map((key) => {
    if (!key.startsWith(prefix)) throw new IcebergError(`${o.namespace}.${o.table} names ${key}, outside its location ${t.meta.location}: a folder holds only what is under it`, "unsupported");
    if (!sizes.has(key)) throw new IcebergError(`${o.namespace}.${o.table} names ${key}, which its store does not have`, "missing");
    return { path: key.slice(prefix.length), size: sizes.get(key), bytes: () => o.io.readAll(t.meta.location + "/" + key.slice(prefix.length)) };
  });
}

/**
 * Makes a table from a folder of Iceberg files: the newest metadata file under `metadata/` (by its `last-updated-ms`)
 * is the table's pointer, and every file under the folder is written to the store at the place that metadata's
 * location gives it. A namespace that is not there yet is made.
 *
 * @param {{ catalog: TableStore, io: any, namespace: string, table: string, files: { path: string, bytes: () => Promise<Uint8Array> }[] }} o
 *   `files` by their path in the folder; a leading folder name (the table's own, as a folder picker or tar gives it)
 *   is found and left out
 * @returns {Promise<{ metadataLocation: string, files: number, bytes: number }>}
 */
export async function lakeImportFolder(o) {
  const found = o.files.map((f) => ({ f, m: /^(.*?)metadata\/[^/]+\.metadata\.json$/.exec(f.path) })).filter((x) => x.m);
  if (!found.length) throw new IcebergError("the folder has no metadata/*.metadata.json: is it an Iceberg table's folder?", "invalid");
  let best = null;
  for (const { f, m } of found) {
    const meta = iceParseMetadata(await f.bytes());
    if (!best || meta.lastUpdatedMs > best.meta.lastUpdatedMs || (meta.lastUpdatedMs === best.meta.lastUpdatedMs && f.path > best.path)) best = { meta, root: m[1], path: f.path };
  }
  const { meta, root, path } = /** @type {{ meta: any, root: string, path: string }} */ (best);
  if (await o.catalog.loadTable(o.namespace, o.table)) throw new LakeCatalogError("exists", `table ${o.namespace}.${o.table} already exists in catalog ${o.catalog.name}`);
  if ((await o.catalog.namespaceProperties(o.namespace)) === null) {
    await o.catalog.createNamespace(o.namespace, {}).catch((e) => {
      if (!(e instanceof LakeCatalogError && e.code === "exists")) throw e;
    });
  }
  const location = String(meta.location).replace(/\/+$/, "");
  let files = 0, bytes = 0;
  for (const f of o.files) {
    if (!f.path.startsWith(root)) continue;
    const data = await f.bytes();
    await o.io.put(location + "/" + f.path.slice(root.length), data);
    files++;
    bytes += data.length;
  }
  const metadataLocation = location + "/" + path.slice(root.length);
  await o.catalog.createTable(o.namespace, o.table, metadataLocation);
  return { metadataLocation, files, bytes };
}

/**
 * One 512-byte tar header.
 *
 * @param {string} name at most 100 bytes
 * @param {number} size
 * @param {string} type "0" a file, "x" a pax record
 * @param {number} mtime seconds
 */
function lakeTarHeader(name, size, type, mtime) {
  const h = new Uint8Array(LAKE_TAR_BLOCK);
  const put = (/** @type {string} */ text, /** @type {number} */ at, /** @type {number} */ width) => h.set(lakeTarText.encode(text).subarray(0, width), at);
  const octal = (/** @type {number} */ n, /** @type {number} */ width) => n.toString(8).padStart(width - 1, "0") + "\0";
  put(name, 0, 100);
  put("0000644\0", 100, 8);
  put("0000000\0", 108, 8);
  put("0000000\0", 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(mtime, 12), 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put("ustar\0" + "00", 257, 8);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

/** Zeros up to the next block. @param {number} size */
const lakeTarPad = (size) => new Uint8Array((LAKE_TAR_BLOCK - (size % LAKE_TAR_BLOCK)) % LAKE_TAR_BLOCK);

/**
 * The folder as one tar file, under a folder named `name`.
 *
 * @param {string} name
 * @param {LakeFolderFile[]} files
 * @param {number} [mtimeMs]
 * @returns {Promise<Blob>}
 */
export async function lakeTar(name, files, mtimeMs = Date.now()) {
  const mtime = Math.floor(mtimeMs / 1000);
  /** @type {BlobPart[]} */
  const parts = [];
  for (const f of files) {
    const path = name + "/" + f.path;
    const encoded = lakeTarText.encode(path);
    if (encoded.length > 100) {
      /* a pax record: "<length> path=<path>\n", the length counting its own digits */
      const body = " path=" + path + "\n";
      let n = lakeTarText.encode(body).length;
      n += String(n + String(n).length).length;
      const record = lakeTarText.encode(n + body);
      parts.push(lakeTarHeader("PaxHeader/" + f.path.split("/").pop()?.slice(0, 80), record.length, "x", mtime), record, lakeTarPad(record.length));
    }
    const data = await f.bytes();
    parts.push(lakeTarHeader(path, data.length, "0", mtime), /** @type {BlobPart} */ (data), lakeTarPad(data.length));
  }
  parts.push(new Uint8Array(2 * LAKE_TAR_BLOCK));
  return new Blob(parts, { type: "application/x-tar" });
}

/**
 * The files of a tar file, by path. Files only (folders and links are left out); pax `path` records are followed.
 *
 * @param {Blob} tar
 * @returns {Promise<{ path: string, bytes: () => Promise<Uint8Array> }[]>}
 */
export async function lakeUntar(tar) {
  const text = new TextDecoder();
  const field = (/** @type {Uint8Array} */ h, /** @type {number} */ at, /** @type {number} */ width) => {
    const s = h.subarray(at, at + width);
    const end = s.indexOf(0);
    return text.decode(end < 0 ? s : s.subarray(0, end));
  };
  const out = [];
  let at = 0, long = /** @type {string | null} */ (null);
  while (at + LAKE_TAR_BLOCK <= tar.size) {
    const h = new Uint8Array(await tar.slice(at, at + LAKE_TAR_BLOCK).arrayBuffer());
    if (h.every((b) => b === 0)) break;
    const size = parseInt(field(h, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(h[156]);
    const prefix = field(h, 257, 6) === "ustar" ? field(h, 345, 155) : "";
    const start = at + LAKE_TAR_BLOCK;
    at = start + Math.ceil(size / LAKE_TAR_BLOCK) * LAKE_TAR_BLOCK;
    if (!Number.isFinite(size) || at > tar.size + LAKE_TAR_BLOCK) throw new IcebergError("the tar file is cut short or is not a tar file", "invalid");
    if (type === "x") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text.decode(await tar.slice(start, start + size).arrayBuffer()));
      long = m ? m[1] : null;
      continue;
    }
    const path = long ?? (prefix ? prefix + "/" : "") + field(h, 0, 100);
    long = null;
    if (type !== "0" && type !== "\0") continue;
    out.push({ path, bytes: async () => new Uint8Array(await tar.slice(start, start + size).arrayBuffer()) });
  }
  return out;
}
