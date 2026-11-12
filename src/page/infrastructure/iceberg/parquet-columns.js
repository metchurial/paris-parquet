// Reading whole columns of a small parquet file by field id: what delete files need (a position-delete file's
// file_path and pos, an equality-delete file's key columns) and what equality deletes need from the data files they
// apply to. The parquet decoder itself is not this module's: it is handed in (`IceParquet`), since it lives in the
// parquet module the engine reads data files with, and the layers keep infrastructure from reaching into it directly.
import { IcebergError } from "./json.js";

/**
 * The parquet reader the page already has: a footer reader and a column-chunk decoder. Values come back physical
 * (BYTE_ARRAY as bytes, INT64 as a number when it is safe and a bigint when not), one per row after `assemble`.
 *
 * @typedef {{
 *   readFooter: (src: any) => Promise<any>,
 *   readColumnChunk: (src: any, chunk: any, leaf: any) => Promise<{ values: any[], defs: any, reps: any }>,
 *   assemble: (leaf: any, values: any[], defs: any, reps: any, convert: any) => any[],
 * }} IceParquet
 */

/**
 * The file's leaves by Iceberg field id. Leaves without an id are left out; `nameMapping` (from
 * `schema.name-mapping.default`) gives ids to files written without any.
 *
 * @param {any} meta a parquet footer as readFooter gives it
 * @param {((path: string[]) => number | null) | null} [nameMapping]
 * @returns {Map<number, any>}
 */
export function iceLeavesById(meta, nameMapping) {
  const out = new Map();
  const leaves = meta.schema.leaves;
  const anyIds = leaves.some((/** @type {any} */ l) => l.fieldId != null);
  for (const leaf of leaves) {
    let id = leaf.fieldId;
    if (id == null && !anyIds && nameMapping && leaf.maxRep === 0) id = nameMapping(leaf.path);
    if (id != null) out.set(id, leaf);
  }
  return out;
}

/**
 * A reader of `schema.name-mapping.default`: a field's id from its path of names (aliases included).
 *
 * @param {string | undefined} json
 * @returns {((path: string[]) => number | null) | null}
 */
export function iceNameMapping(json) {
  if (!json) return null;
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new IcebergError("schema.name-mapping.default is not JSON");
  }
  /** @param {any[]} fields @param {string[]} path */
  const find = (fields, path) => {
    const [head, ...rest] = path;
    const hit = (fields || []).find((f) => Array.isArray(f.names) && f.names.includes(head));
    if (!hit) return null;
    if (!rest.length) return hit["field-id"] ?? null;
    return find(hit.fields, rest);
  };
  return (path) => find(parsed, path);
}

/**
 * Reads the given columns of a parquet file whole, by field id. A column the file does not have reads as null.
 *
 * @param {any} src a source the parquet reader takes
 * @param {number[]} ids
 * @param {IceParquet} parquet
 * @param {{ meta?: any, nameMapping?: ((path: string[]) => number | null) | null }} [options]
 * @returns {Promise<{ rows: number, columns: Map<number, any[] | null> }>}
 */
export async function iceReadColumnsById(src, ids, parquet, options = {}) {
  const meta = options.meta ?? (await parquet.readFooter(src));
  const byId = iceLeavesById(meta, options.nameMapping);
  const rows = Number(meta.numRows);
  /** @type {Map<number, any[] | null>} */
  const columns = new Map();
  for (const id of ids) {
    const leaf = byId.get(id);
    if (!leaf) {
      columns.set(id, null);
      continue;
    }
    if (leaf.maxRep > 0) throw new IcebergError(`column ${id} of ${src.name ?? "a delete file"} is repeated, and cannot be a delete key`, "unsupported");
    const key = leaf.path.join("\u0001");
    const out = [];
    for (const rg of meta.rowGroups) {
      const chunk = rg.columns.find((/** @type {any} */ c) => c.meta && c.meta.path.join("\u0001") === key);
      if (!chunk) {
        for (let i = 0; i < rg.numRows; i++) out.push(null);
        continue;
      }
      const raw = await parquet.readColumnChunk(src, chunk, leaf);
      const values = parquet.assemble(leaf, raw.values, raw.defs, raw.reps, null);
      for (let i = 0; i < values.length; i++) out.push(values[i]);
    }
    if (out.length !== rows) throw new IcebergError(`column ${id} of ${src.name ?? "a delete file"} has ${out.length} values for ${rows} rows`);
    columns.set(id, out);
  }
  return { rows, columns };
}
