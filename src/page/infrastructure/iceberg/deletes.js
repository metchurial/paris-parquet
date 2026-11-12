// Row-level deletes (specification, "Row-level Deletes" and "Scan Planning"), turned into survivor bitmaps: one bit
// per row of a data file, set when the row is still live, least significant bit first — the currency the kernels'
// predicates use, so a delete is just one more AND.
//
// Which deletes apply to a data file:
// - a deletion vector (v3) naming the file, when the file's data sequence number is at most the vector's; it then
//   replaces every position-delete file for that data file, since a writer folds those into it;
// - a position-delete file, when the data file's sequence number is at most the delete's, and the delete names it
//   (its `referenced_data_file`, or a file_path range that can hold the path, then the rows themselves);
// - an equality-delete file, when the data file's sequence number is strictly less than the delete's, in the same
//   partition (spec and values) or with the delete in an unpartitioned spec. A row is deleted when its values equal
//   a delete row's on every equality field, null equal to null.
import { IcebergError } from "./json.js";
import { iceReadColumnsById } from "./parquet-columns.js";
import { iceDeletionVectorRanges } from "./puffin.js";
import { iceBigEndianInt, iceCompare } from "./values.js";

/**
 * @typedef {import("./manifest.js").IceDataFile} IceDataFile
 * @typedef {import("./types.js").IceType} IceType
 * @typedef {import("./parquet-columns.js").IceParquet} IceParquet
 * @typedef {{ vector: IceDataFile | null, positions: IceDataFile[], equalities: IceDataFile[] }} IceFileDeletes
 * @typedef {{
 *   readAll: (location: string) => Promise<Uint8Array>,
 *   open: (location: string, size?: number) => Promise<{ name?: string, size: number, read: (a: number, b: number) => Promise<Uint8Array> }>,
 * }} IceFileIO
 */

/** The reserved field ids of a position-delete file's file_path and pos columns (specification, "Reserved Field IDs"). */
export const ICE_FILE_PATH_ID = 2147483546;
export const ICE_POS_ID = 2147483545;
const iceUtf8 = new TextDecoder();

/**
 * A survivor bitmap with every one of `n` rows live.
 *
 * @param {number} n
 * @returns {Uint8Array}
 */
export function iceAllSurvive(n) {
  const out = new Uint8Array((n + 7) >>> 3).fill(0xff);
  if (n & 7) out[out.length - 1] = (1 << (n & 7)) - 1;
  return out;
}

/**
 * Clears rows [lo, hi) of a survivor bitmap of `n` rows; positions at or past `n` name no row and are ignored.
 *
 * @param {Uint8Array} bits
 * @param {number} lo
 * @param {number} hi
 * @param {number} n
 */
export function iceClearRows(bits, lo, hi, n) {
  hi = Math.min(hi, n);
  let i = Math.max(0, lo);
  while (i < hi && i & 7) {
    bits[i >>> 3] &= ~(1 << (i & 7));
    i++;
  }
  while (i + 8 <= hi) {
    bits[i >>> 3] = 0;
    i += 8;
  }
  while (i < hi) {
    bits[i >>> 3] &= ~(1 << (i & 7));
    i++;
  }
}

/**
 * How many rows of a survivor bitmap are live.
 *
 * @param {Uint8Array} bits
 * @returns {number}
 */
export function iceCountSurvivors(bits) {
  let n = 0;
  for (let i = 0; i < bits.length; i++) {
    let b = bits[i];
    b = b - ((b >>> 1) & 0x55);
    b = (b & 0x33) + ((b >>> 2) & 0x33);
    n += (b + (b >>> 4)) & 0x0f;
  }
  return n;
}

/**
 * The live rows of [from, to) as ranges relative to `from`; null when all of them are live.
 *
 * @param {Uint8Array} bits
 * @param {number} from
 * @param {number} to
 * @returns {Array<[number, number]> | null}
 */
export function iceSurvivorRanges(bits, from, to) {
  /** @type {Array<[number, number]>} */
  const out = [];
  let start = -1, all = true;
  for (let i = from; i < to; i++) {
    if ((i & 7) === 0 && i + 8 <= to) {
      const b = bits[i >>> 3];
      if (b === 0xff) {
        if (start < 0) start = i;
        i += 7;
        continue;
      }
      if (b === 0) {
        all = false;
        if (start >= 0) {
          out.push([start - from, i - from]);
          start = -1;
        }
        i += 7;
        continue;
      }
    }
    if (bits[i >>> 3] & (1 << (i & 7))) {
      if (start < 0) start = i;
    } else {
      all = false;
      if (start >= 0) {
        out.push([start - from, i - from]);
        start = -1;
      }
    }
  }
  if (start >= 0) out.push([start - from, to - from]);
  return all ? null : out;
}

/**
 * Indexes a snapshot's delete files so each data file finds its own quickly.
 *
 * @param {IceDataFile[]} deleteFiles
 */
export function iceDeleteIndex(deleteFiles) {
  /** @type {Map<string, IceDataFile[]>} */
  const vectors = new Map();
  /** @type {Map<string, IceDataFile[]>} */
  const positionsByFile = new Map();
  /** @type {IceDataFile[]} */
  const positions = [];
  /** @type {IceDataFile[]} */
  const equalities = [];
  for (const d of deleteFiles) {
    if (d.content === 2) equalities.push(d);
    else if (d.content === 1 && d.format === "PUFFIN") {
      if (!d.referencedDataFile) throw new IcebergError(`deletion vector ${d.path} names no data file`);
      const list = vectors.get(d.referencedDataFile) || [];
      list.push(d);
      vectors.set(d.referencedDataFile, list);
    } else if (d.content === 1) {
      if (d.referencedDataFile) {
        const list = positionsByFile.get(d.referencedDataFile) || [];
        list.push(d);
        positionsByFile.set(d.referencedDataFile, list);
      } else {
        positions.push(d);
      }
    }
  }
  return { vectors, positionsByFile, positions, equalities };
}

/**
 * Whether two partition tuples are the same.
 *
 * @param {Map<number, unknown>} a
 * @param {Map<number, unknown>} b
 */
function iceSamePartition(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (!b.has(k)) return false;
    const w = b.get(k);
    if ((v === null) !== (w === null)) return false;
    if (v !== null && iceCompare(v, w) !== 0) return false;
  }
  return true;
}

/**
 * The deletes that apply to one data file.
 *
 * @param {IceDataFile} data
 * @param {ReturnType<typeof iceDeleteIndex>} index
 * @param {(specId: number) => boolean} unpartitioned whether a spec has no partition fields
 * @returns {IceFileDeletes}
 */
export function iceDeletesFor(data, index, unpartitioned) {
  const seq = data.dataSequenceNumber;
  let vector = null;
  for (const v of index.vectors.get(data.path) || []) {
    if (seq <= v.dataSequenceNumber && (!vector || v.dataSequenceNumber > vector.dataSequenceNumber)) vector = v;
  }
  /** @type {IceDataFile[]} */
  const positions = [];
  if (!vector) {
    for (const p of index.positionsByFile.get(data.path) || []) if (seq <= p.dataSequenceNumber) positions.push(p);
    for (const p of index.positions) {
      if (seq > p.dataSequenceNumber) continue;
      /* the delete's file_path bounds say which data files it can name; a path outside them is not in it */
      const lo = p.lowerBounds.get(ICE_FILE_PATH_ID), hi = p.upperBounds.get(ICE_FILE_PATH_ID);
      if (lo && iceCompare(data.path, iceUtf8.decode(lo)) < 0) continue;
      if (hi && iceCompare(data.path, iceUtf8.decode(hi)) > 0) continue;
      positions.push(p);
    }
  }
  const equalities = index.equalities.filter(
    (e) => seq < e.dataSequenceNumber && (unpartitioned(e.specId) || (e.specId === data.specId && iceSamePartition(e.partition, data.partition))),
  );
  return { vector, positions, equalities };
}

/**
 * A canonical text for one value of an equality field, so a data file's value and a delete file's compare equal
 * whatever physical form each was written in (an int widened to long, a decimal as an int or as bytes).
 *
 * @param {IceType | null} type
 * @param {unknown} v physical, as the parquet reader gives it
 * @returns {string}
 */
export function iceEqualityKey(type, v) {
  if (v === null || v === undefined) return "\u0000";
  const name = type && type.kind === "primitive" ? type.name : null;
  if (name === "decimal") return "d" + (v instanceof Uint8Array ? iceBigEndianInt(v) : BigInt(/** @type {any} */ (v))).toString();
  if (name === "float" || name === "double") return "f" + (Object.is(v, -0) ? "-0" : String(v));
  if (v instanceof Uint8Array) {
    let s = "b";
    for (let i = 0; i < v.length; i++) s += (v[i] < 16 ? "0" : "") + v[i].toString(16);
    return s;
  }
  if (typeof v === "boolean") return v ? "t" : "f";
  if (typeof v === "number" || typeof v === "bigint") return "i" + BigInt(v).toString();
  return "s" + String(v);
}

/**
 * Works out a data file's survivor bitmap from the deletes that apply to it. Delete files are read once per scan:
 * `cache` keeps what each one said.
 *
 * @param {IceDataFile} data
 * @param {IceFileDeletes} deletes
 * @param {{
 *   io: IceFileIO,
 *   parquet: IceParquet,
 *   typeOf: (id: number) => IceType | null,
 *   cache: Map<string, any>,
 *   nameMapping?: ((path: string[]) => number | null) | null,
 * }} ctx
 * @returns {Promise<{ survivors: Uint8Array | null, deleted: number, read: string[] }>}
 */
export async function iceApplyDeletes(data, deletes, ctx) {
  const n = data.recordCount;
  if (!deletes.vector && !deletes.positions.length && !deletes.equalities.length) return { survivors: null, deleted: 0, read: [] };
  const bits = iceAllSurvive(n);
  const read = [];
  if (deletes.vector) {
    const v = deletes.vector;
    if (v.contentOffset == null || v.contentSize == null) throw new IcebergError(`deletion vector ${v.path} has no content offset and size`);
    const src = await ctx.io.open(v.path, v.fileSize);
    const blob = await src.read(v.contentOffset, v.contentOffset + v.contentSize);
    iceDeletionVectorRanges(blob, (lo, hi) => iceClearRows(bits, lo, hi, n));
    read.push(v.path);
  }
  for (const p of deletes.positions) {
    let byFile = ctx.cache.get(p.path);
    if (!byFile) {
      if (p.format !== "PARQUET") throw new IcebergError(`position deletes in ${p.format} (${p.path}) are not read by this page`, "unsupported");
      const src = await ctx.io.open(p.path, p.fileSize);
      const { columns } = await iceReadColumnsById(src, [ICE_FILE_PATH_ID, ICE_POS_ID], ctx.parquet);
      const paths = columns.get(ICE_FILE_PATH_ID), pos = columns.get(ICE_POS_ID);
      if (!paths || !pos) throw new IcebergError(`position delete file ${p.path} lacks file_path or pos`);
      byFile = new Map();
      for (let i = 0; i < paths.length; i++) {
        const path = paths[i] instanceof Uint8Array ? iceUtf8.decode(paths[i]) : String(paths[i]);
        const list = byFile.get(path);
        if (list) list.push(Number(pos[i]));
        else byFile.set(path, [Number(pos[i])]);
      }
      ctx.cache.set(p.path, byFile);
      read.push(p.path);
    }
    for (const at of byFile.get(data.path) || []) if (at >= 0 && at < n) bits[at >>> 3] &= ~(1 << (at & 7));
  }
  if (deletes.equalities.length) {
    /** @type {Map<string, { ids: number[], keys: Set<string> }>} */
    const sets = new Map();
    const wanted = new Set();
    for (const e of deletes.equalities) {
      let entry = ctx.cache.get(e.path);
      if (!entry) {
        if (e.format !== "PARQUET") throw new IcebergError(`equality deletes in ${e.format} (${e.path}) are not read by this page`, "unsupported");
        const ids = e.equalityIds || [];
        if (!ids.length) throw new IcebergError(`equality delete file ${e.path} names no equality fields`);
        const src = await ctx.io.open(e.path, e.fileSize);
        const { rows, columns } = await iceReadColumnsById(src, ids, ctx.parquet);
        const keys = new Set();
        for (let r = 0; r < rows; r++) keys.add(ids.map((id) => iceEqualityKey(ctx.typeOf(id), columns.get(id)?.[r] ?? null)).join("\u0001"));
        entry = { ids, keys };
        ctx.cache.set(e.path, entry);
        read.push(e.path);
      }
      sets.set(e.path, entry);
      for (const id of entry.ids) wanted.add(id);
    }
    const src = await ctx.io.open(data.path, data.fileSize);
    const { rows, columns } = await iceReadColumnsById(src, [...wanted], ctx.parquet, { nameMapping: ctx.nameMapping });
    if (rows !== n) throw new IcebergError(`${data.path} has ${rows} rows where its manifest says ${n}`);
    for (const { ids, keys } of sets.values()) {
      for (let r = 0; r < n; r++) {
        if (!(bits[r >>> 3] & (1 << (r & 7)))) continue;
        const key = ids.map((id) => iceEqualityKey(ctx.typeOf(id), columns.get(id)?.[r] ?? null)).join("\u0001");
        if (keys.has(key)) bits[r >>> 3] &= ~(1 << (r & 7));
      }
    }
  }
  const live = iceCountSurvivors(bits);
  return { survivors: live === n ? null : bits, deleted: n - live, read };
}
