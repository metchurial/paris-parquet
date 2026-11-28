/**
 * The engine in Node: the SQL front end it reads PostgreSQL's SQL with, the script runner, and the parquet and Avro
 * pieces a lake is handed. Nothing here signs in, serves or holds a person; a server builds those on top.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { specToType } from "../application/engine/expressions/index.js";
import { newSession, runScript } from "../application/engine/scripts/index.js";
import { avroSnappyCodec, avroZstandardCodec } from "../infrastructure/avro/index.js";
import { assemble, pwWrite, readColumnChunk, readFooter, snappyDecompress, zstdDecompress } from "../infrastructure/parquet/index.js";
import { loadMore, newTable } from "../infrastructure/sources/index.js";

export { newSession, runScript };

/** The SQL front end (vendor/metchurial), the package's own copy. */
export const SQL_FRONTEND = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "vendor", "metchurial", "metchurial-postgres.js");

let frontend = null;
/**
 * The SQL front end, evaluated once per process in a context of its own, as a page evaluates it: its `Metchurial`
 * API, which `runScript` takes as `lib`.
 *
 * @returns {any}
 */
export function loadSqlFrontend() {
  if (frontend) return frontend;
  const ctx = { console, TextEncoder, TextDecoder, setTimeout, clearTimeout, performance, AbortController };
  Object.assign(ctx, { self: ctx, globalThis: ctx, window: ctx });
  vm.createContext(ctx);
  vm.runInContext(readFileSync(SQL_FRONTEND, "utf8"), ctx);
  frontend = ctx.Metchurial;
  return frontend;
}

/** The parquet reader and writer, and the Avro codecs, as a lake is handed them. */
export const ENGINE_PARQUET = Object.freeze({ readFooter, readColumnChunk, assemble, write: pwWrite });
export const ENGINE_CODECS = Object.freeze({ snappy: avroSnappyCodec({ decompress: snappyDecompress }), zstandard: avroZstandardCodec({ decompress: (b) => zstdDecompress(b, 0) }) });

/** One data file's rows as the engine's relation. @param {any} dataset */
export async function engineRelationOf(dataset) {
  const table = newTable(dataset);
  await loadMore(dataset, table, Infinity);
  return { n: table.rowsLoaded, cols: table.cols.map((c) => ({ name: c.name, type: specToType(c.spec, c.leaf), rows: c.rows })) };
}
