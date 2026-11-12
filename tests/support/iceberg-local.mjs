// What the Iceberg tests hand the reader in Node: file access over the local disk (locations are file:// URIs or
// plain paths, as PyIceberg's SqlCatalog writes them), the page's own parquet reader and Avro codecs, and a way to
// read a whole dataset through the engine's loadMore into plain rows.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { avroSnappyCodec, avroZstandardCodec } from "../../src/page/infrastructure/avro/index.js";
import { snappyDecompress, zstdDecompress } from "../../src/page/infrastructure/parquet/codecs.js";
import { assemble, readColumnChunk } from "../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../src/page/infrastructure/parquet/thrift.js";
import { loadMore } from "../../src/page/infrastructure/sources/columns.js";
import { newTable } from "../../src/page/infrastructure/sources/dataset.js";

/** The parquet reader the Iceberg module is given (the page wires the same three functions). */
export const ICE_TEST_PARQUET = { readFooter, readColumnChunk, assemble };

/** The Avro codecs PyIceberg's manifests may use beyond deflate. */
export const ICE_TEST_CODECS = {
  snappy: avroSnappyCodec({ decompress: (b) => snappyDecompress(b) }),
  zstandard: avroZstandardCodec({ decompress: (b) => zstdDecompress(b, 0) }),
};

/**
 * A location as a path on this disk.
 *
 * @param {string} location
 * @param {string} [base] what a relative location is relative to
 */
export function localPath(location, base = process.cwd()) {
  if (location.startsWith("file:")) return fileURLToPath(location.replace(/^file:\/\/(?!\/)/, "file:///"));
  return path.isAbsolute(location) ? location : path.join(base, location);
}

/**
 * File access over the local disk, counting what it reads.
 *
 * @param {{ base?: string, remap?: (p: string) => string }} [options] `remap` moves a table read from another folder
 */
export function localFileIO(options = {}) {
  const stats = { opens: 0, reads: 0, bytes: 0, files: new Set() };
  const resolve = (location) => {
    const p = localPath(location, options.base);
    return options.remap ? options.remap(p) : p;
  };
  return {
    stats,
    async open(location, size) {
      const p = resolve(location);
      const buf = readFileSync(p);
      stats.opens++;
      stats.files.add(p);
      if (size != null && size !== buf.length) throw new Error(`${p}: ${buf.length} bytes, the manifest says ${size}`);
      return {
        name: path.basename(p),
        size: buf.length,
        async read(a, b) {
          stats.reads++;
          stats.bytes += b - a;
          return new Uint8Array(buf.subarray(a, b));
        },
      };
    },
    async readAll(location) {
      const p = resolve(location);
      stats.files.add(p);
      stats.reads++;
      stats.bytes += statSync(p).size;
      return new Uint8Array(readFileSync(p));
    },
  };
}

/**
 * Every row of a dataset, read through the engine's own loadMore, as arrays of display-neutral values.
 *
 * @param {any} dataset
 * @returns {Promise<{ names: string[], rows: unknown[][] }>}
 */
export async function readAllRows(dataset) {
  const table = newTable(dataset);
  await loadMore(dataset, table, Infinity);
  const names = table.cols.map((c) => c.name);
  const rows = [];
  for (let r = 0; r < table.rowsLoaded; r++) rows.push(table.cols.map((c) => c.rows[r]));
  return { names, rows, table };
}
