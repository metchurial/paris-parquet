// Row lineage (Iceberg format version 3, specification "Row Lineage"). Every row of a v3 table has an id,
// `_row_id`, and the sequence number of the commit that last changed it, `_last_updated_sequence_number`. A new row
// carries neither: it inherits its file's first_row_id plus its position, and its file's data sequence number. So a
// commit that only adds rows writes nothing more (commit.js gives the manifests their row ids).
//
// A row written again keeps its id. That happens twice here:
// - a compaction moves rows unchanged, so it writes both values as they were;
// - an UPDATE writes a changed row, so it writes the row's id and no sequence number (the new file's is inherited).
//   An UPDATE that goes inline keeps the id with the inline row (its lineage id), and the flush writes it then.
// Both read the values a row has now (iceRowLineage) and write them as two more columns of the new data file, under
// the reserved field ids, which readers that do not ask for them never see.
import { iceReadColumnsById } from "./parquet-columns.js";

/** The reserved field ids of `_row_id` and `_last_updated_sequence_number`. */
export const ICE_ROW_ID = 2147483540;
export const ICE_LAST_UPDATED_SEQUENCE_NUMBER = 2147483539;

/**
 * The lineage of some rows of one data file: the values the file holds where it holds them (a file a compaction or an
 * UPDATE wrote), else its first_row_id plus the row's position and its data sequence number; null for a file that has
 * no first_row_id (one written before its table was version 3, read through a manifest that has none either).
 *
 * @param {import("./manifest.js").IceDataFile} f
 * @param {number[]} positions
 * @param {{ open: (location: string, size?: number) => Promise<any> }} io
 * @param {import("./parquet-columns.js").IceParquet} parquet
 * @returns {Promise<{ rowIds: (bigint | null)[], sequences: (bigint | null)[] }>}
 */
export async function iceRowLineage(f, positions, io, parquet) {
  const { columns } = await iceReadColumnsById(await io.open(f.path, f.fileSize), [ICE_ROW_ID, ICE_LAST_UPDATED_SEQUENCE_NUMBER], parquet);
  const ids = columns.get(ICE_ROW_ID), seqs = columns.get(ICE_LAST_UPDATED_SEQUENCE_NUMBER);
  const big = (/** @type {unknown} */ v) => (v === null || v === undefined ? null : BigInt(/** @type {any} */ (v)));
  const known = f.firstRowId !== null;
  return {
    rowIds: positions.map((p) => big(ids?.[p]) ?? (known ? /** @type {bigint} */ (f.firstRowId) + BigInt(p) : null)),
    sequences: positions.map((p) => big(seqs?.[p]) ?? (known ? f.dataSequenceNumber : null)),
  };
}

/**
 * A table schema with the two lineage columns after its own, for the data file writer to write them.
 *
 * @param {import("./types.js").IceSchema} schema
 * @returns {import("./types.js").IceSchema}
 */
export function iceSchemaWithLineage(schema) {
  const long = /** @type {import("./types.js").IceType} */ ({ kind: "primitive", name: "long", readable: true });
  const extra = [
    { id: ICE_ROW_ID, name: "_row_id", required: false, type: long },
    { id: ICE_LAST_UPDATED_SEQUENCE_NUMBER, name: "_last_updated_sequence_number", required: false, type: long },
  ];
  return /** @type {any} */ ({ ...schema, struct: { ...schema.struct, fields: [...schema.struct.fields, ...extra] } });
}
