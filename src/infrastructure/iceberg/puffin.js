// Puffin files (Iceberg's "Puffin file format"): blobs, then a footer that lists them as JSON. Format v3 keeps
// deletion vectors in them, one `deletion-vector-v1` blob per data file. A manifest entry already says where a
// vector's blob is (`content_offset`, `content_size_in_bytes`), so reading one is a single ranged read and the
// footer is not needed; the footer reader is for files met without that, and for checking.
//
// A deletion-vector-v1 blob is: its length (4 bytes, big-endian, counting the magic and the bitmap), the magic
// D1 D3 39 64, a 64-bit portable Roaring bitmap of deleted positions, and a CRC-32 of magic and bitmap (big-endian).
//
// Writing: a commit that deletes rows of a v3 table writes one Puffin file holding one such blob per data file
// it deletes from, uncompressed, each blob's footer entry naming its data file (`referenced-data-file`) and how many
// rows it deletes (`cardinality`), with snapshot id and sequence number -1, as Puffin v1 has them unknown when written.
import { avroCrc32 } from "../avro/index.js";
import { IcebergError, iceParseJson, iceStringifyJson } from "./json.js";
import { iceRoaring64Bytes, iceRoaring64Ranges } from "./roaring.js";

const ICE_PUFFIN_MAGIC = [0x50, 0x46, 0x41, 0x31];
const ICE_DV_MAGIC = [0xd1, 0xd3, 0x39, 0x64];
/** The reserved field id of a row's position in its file (`_pos`): what a deletion vector is computed over. */
const ICE_ROW_POSITION_ID = 2147483645;

/**
 * @typedef {{ size: number, read: (start: number, end: number) => Promise<Uint8Array> }} IceByteSource
 * @typedef {{
 *   type: string,
 *   fields: number[],
 *   snapshotId: bigint | null,
 *   sequenceNumber: bigint | null,
 *   offset: number,
 *   length: number,
 *   compression: string | null,
 *   properties: Record<string, string>,
 * }} IcePuffinBlob
 */

/**
 * @param {Uint8Array} b
 * @param {number} at
 * @param {number[]} magic
 */
function iceIsMagic(b, at, magic) {
  return magic.every((m, i) => b[at + i] === m);
}

/**
 * Reads a Puffin file's footer: its blobs and properties. A compressed footer is refused by name.
 *
 * @param {IceByteSource} src
 * @returns {Promise<{ blobs: IcePuffinBlob[], properties: Record<string, string> }>}
 */
export async function iceReadPuffinFooter(src) {
  if (src.size < 16) throw new IcebergError("puffin: too short to be a Puffin file");
  const head = await src.read(0, 4);
  const tail = await src.read(src.size - 12, src.size);
  if (!iceIsMagic(head, 0, ICE_PUFFIN_MAGIC) || !iceIsMagic(tail, 8, ICE_PUFFIN_MAGIC)) throw new IcebergError("puffin: missing the PFA1 magic");
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const payloadSize = view.getInt32(0, true);
  if (tail[4] & 1) throw new IcebergError("puffin: the footer is LZ4-compressed, which this page does not read", "unsupported");
  const start = src.size - 12 - payloadSize - 4;
  if (payloadSize < 0 || start < 4) throw new IcebergError("puffin: the footer size does not fit the file");
  const footer = await src.read(start, src.size - 12);
  if (!iceIsMagic(footer, 0, ICE_PUFFIN_MAGIC)) throw new IcebergError("puffin: the footer does not start with PFA1");
  const json = /** @type {any} */ (iceParseJson(new TextDecoder().decode(footer.subarray(4))));
  if (!json || !Array.isArray(json.blobs)) throw new IcebergError("puffin: the footer lists no blobs");
  return {
    blobs: json.blobs.map((/** @type {any} */ b) => ({
      type: String(b.type),
      fields: Array.isArray(b.fields) ? b.fields.map(Number) : [],
      snapshotId: b["snapshot-id"] == null ? null : BigInt(b["snapshot-id"]),
      sequenceNumber: b["sequence-number"] == null ? null : BigInt(b["sequence-number"]),
      offset: Number(b.offset),
      length: Number(b.length),
      compression: b["compression-codec"] == null ? null : String(b["compression-codec"]),
      properties: b.properties && typeof b.properties === "object" ? Object.fromEntries(Object.entries(b.properties).map(([k, v]) => [k, String(v)])) : {},
    })),
    properties: json.properties && typeof json.properties === "object" ? json.properties : {},
  };
}

/**
 * Walks a deletion-vector-v1 blob's deleted positions as ranges, after checking its length, magic and CRC.
 *
 * @param {Uint8Array} blob
 * @param {(lo: number, hi: number) => void} onRange
 * @returns {void}
 */
export function iceDeletionVectorRanges(blob, onRange) {
  if (blob.length < 12) throw new IcebergError("deletion vector: shorter than its framing");
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const length = view.getUint32(0, false);
  if (length + 8 !== blob.length) throw new IcebergError(`deletion vector: says ${length} bytes, holds ${blob.length - 8}`);
  if (!iceIsMagic(blob, 4, ICE_DV_MAGIC)) throw new IcebergError("deletion vector: wrong magic");
  const body = blob.subarray(4, 4 + length);
  const crc = view.getUint32(4 + length, false);
  if (avroCrc32(body) !== crc) throw new IcebergError("deletion vector: CRC mismatch");
  const end = iceRoaring64Ranges(body.subarray(4), onRange);
  if (end !== length - 4) throw new IcebergError("deletion vector: bytes after the bitmap");
}

/**
 * A deletion-vector-v1 blob of the given positions.
 *
 * @param {number[]} positions sorted, distinct, from 0
 * @returns {Uint8Array}
 */
export function iceDeletionVectorBlob(positions) {
  const vector = iceRoaring64Bytes(positions);
  const out = new Uint8Array(12 + vector.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 4 + vector.length, false);
  out.set(ICE_DV_MAGIC, 4);
  out.set(vector, 8);
  view.setUint32(8 + vector.length, avroCrc32(out.subarray(4, 8 + vector.length)), false);
  return out;
}

/**
 * A Puffin file of deletion vectors, one blob per data file, and where each blob is in it: what a manifest entry
 * names as `content_offset` and `content_size_in_bytes`.
 *
 * @param {{ dataFile: string, positions: number[] }[]} vectors
 * @returns {{ bytes: Uint8Array, blobs: { dataFile: string, offset: number, length: number, cardinality: number }[] }}
 */
export function iceWriteDeletionVectors(vectors) {
  const parts = vectors.map((v) => iceDeletionVectorBlob(v.positions));
  /** @type {{ dataFile: string, offset: number, length: number, cardinality: number }[]} */
  const blobs = [];
  let at = 4;
  vectors.forEach((v, i) => {
    blobs.push({ dataFile: v.dataFile, offset: at, length: parts[i].length, cardinality: v.positions.length });
    at += parts[i].length;
  });
  const footer = new TextEncoder().encode(iceStringifyJson({
    blobs: blobs.map((b) => ({
      type: "deletion-vector-v1", fields: [ICE_ROW_POSITION_ID], "snapshot-id": -1, "sequence-number": -1, offset: b.offset, length: b.length,
      properties: { "referenced-data-file": b.dataFile, cardinality: String(b.cardinality) },
    })),
    properties: { "created-by": "paris-parquet" },
  }));
  const out = new Uint8Array(at + 4 + footer.length + 12);
  out.set(ICE_PUFFIN_MAGIC, 0);
  parts.forEach((p, i) => {
    out.set(p, blobs[i].offset);
  });
  out.set(ICE_PUFFIN_MAGIC, at);
  out.set(footer, at + 4);
  const view = new DataView(out.buffer);
  view.setInt32(at + 4 + footer.length, footer.length, true);
  /* the four flag bytes stay 0: the footer is not compressed */
  out.set(ICE_PUFFIN_MAGIC, out.length - 4);
  return { bytes: out, blobs };
}
