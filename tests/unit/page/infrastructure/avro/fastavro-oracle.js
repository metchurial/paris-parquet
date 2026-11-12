// Compares what our reader gives with fastavro's reading as tests/support/avro-interop.py saves it: every value tagged
// by its Python type, so an int is checked as an integer and a float bit for bit.

import { avroSnappyCodec, avroZstandardCodec } from "../../../../../src/page/infrastructure/avro/index.js";
import { snappyDecompress, zstdDecompress } from "../../../../../src/page/infrastructure/parquet/codecs.js";
import { encSnappy } from "../../../../../src/page/infrastructure/parquet/codecs-encode.js";

/** The codecs the tests read and write with: the parquet kernels behind Avro's framing. */
export const TEST_CODECS = {
  snappy: avroSnappyCodec({ decompress: (b) => snappyDecompress(b), compress: encSnappy }),
  zstandard: avroZstandardCodec({ decompress: (b) => zstdDecompress(b, 0) }),
};

/** @param {number} v */
function doubleHex(v) {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, v);
  return [...new Uint8Array(view.buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** @param {Uint8Array} v */
function hex(v) {
  return [...v].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The first difference between our value and fastavro's tagged one, as a path and both sides, or null.
 * @param {unknown} ours
 * @param {unknown} theirs
 * @param {string} [path]
 * @returns {string | null}
 */
export function differenceFromFastavro(ours, theirs, path = "$") {
  const show = (/** @type {unknown} */ v) => (typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? `bytes ${hex(v)}` : JSON.stringify(v));
  const fail = () => `${path}: ours ${show(ours)}, fastavro ${JSON.stringify(theirs)}`;
  if (theirs === null || typeof theirs === "boolean" || typeof theirs === "string") return ours === theirs ? null : fail();
  if (Array.isArray(theirs)) {
    if (!Array.isArray(ours) || ours.length !== theirs.length) return fail();
    for (let i = 0; i < theirs.length; i++) {
      const d = differenceFromFastavro(ours[i], theirs[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const tagged = /** @type {Record<string, any>} */ (theirs);
  if ("i" in tagged) return (typeof ours === "bigint" || Number.isInteger(ours)) && String(ours) === tagged.i ? null : fail();
  if ("f" in tagged) return typeof ours === "number" && doubleHex(ours) === tagged.f ? null : fail();
  if ("b" in tagged) return ours instanceof Uint8Array && hex(ours) === tagged.b ? null : fail();
  const entries = ours instanceof Map ? [...ours.entries()] : ours && typeof ours === "object" ? Object.entries(ours) : null;
  if (!entries) return fail();
  const want = Object.entries(tagged.o);
  if (entries.length !== want.length) return `${path}: ours has keys ${entries.map((e) => e[0])}, fastavro ${want.map((e) => e[0])}`;
  const mine = new Map(entries);
  for (const [k, v] of want) {
    if (!mine.has(k)) return `${path}: no key "${k}" in ours`;
    const d = differenceFromFastavro(mine.get(k), v, `${path}.${k}`);
    if (d) return d;
  }
  return null;
}
