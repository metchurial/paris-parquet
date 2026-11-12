// The column batch kernels exchange (P7, decision 5), laid out in a kernel arena:
//
//   values    rows x 4 or 8 bytes (i32, i64, f64), or rows x 16-byte views for text and binary
//   validity  one bit per row, least significant bit first, 1 = present; absent when every row is present
//   bytes     text and binary longer than 12 bytes, which their views point into
//
// A view is the value's length (u32), then either the value itself when it is 12 bytes or fewer, or its first four
// bytes and its offset into `bytes` (u32), then four zero bytes. Comparing two short values or two prefixes is then a
// compare of fixed-width words, and a value becomes a JS string only when a cell on screen needs it.

/** Bytes per text or binary view. */
export const VIEW_BYTES = 16;
/** Longest value a view holds inline. */
export const VIEW_INLINE = 12;
const BATCH_WIDTH = { i32: 4, i64: 8, f64: 8, view: VIEW_BYTES };

/**
 * @typedef {object} KernelBatch
 * @property {"i32" | "i64" | "f64" | "view"} kind
 * @property {number} rows
 * @property {number} values byte offset of the values (or views)
 * @property {number} validity byte offset of the validity bitmap, 0 when every row is present
 * @property {number} bytes byte offset of the out-of-line text bytes, 0 when there are none
 * @property {number} byteLength how many out-of-line bytes there are room for
 */

/**
 * Makes room for a batch in the arena.
 * @param {import("./arena.js").KernelArena} arena
 * @param {"i32" | "i64" | "f64" | "view"} kind
 * @param {number} rows
 * @param {{nullable?: boolean, textBytes?: number}} [opts] whether rows may be absent; out-of-line text bytes
 * @returns {KernelBatch | null} null when it does not fit
 */
export function batchAlloc(arena, kind, rows, opts = {}) {
  const width = BATCH_WIDTH[kind];
  if (!width || !(rows >= 0)) return null;
  const mark = arena.mark();
  const values = arena.alloc(rows * width, 16);
  const validity = opts.nullable ? arena.alloc((rows + 7) >> 3, 16) : 0;
  const byteLength = kind === "view" ? opts.textBytes || 0 : 0;
  const bytes = byteLength ? arena.alloc(byteLength, 16) : 0;
  if (!values || (opts.nullable && !validity) || (byteLength && !bytes)) {
    arena.release(mark);
    return null;
  }
  if (validity) arena.u8().fill(0, validity, validity + ((rows + 7) >> 3));
  return { kind, rows, values, validity, bytes, byteLength };
}

/**
 * Copies fixed-width values into a batch.
 * @param {import("./arena.js").KernelArena} arena
 * @param {KernelBatch} batch
 * @param {Int32Array | BigInt64Array | Float64Array} values one per row
 */
export function batchPutValues(arena, batch, values) {
  if (batch.kind === "view" || values.length !== batch.rows) throw new Error("batchPutValues: a " + batch.kind + " batch of " + batch.rows + " rows");
  arena.u8().set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), batch.values);
}

/**
 * The batch's fixed-width values, copied out.
 * @param {import("./arena.js").KernelArena} arena
 * @param {KernelBatch} batch
 * @returns {Int32Array | BigInt64Array | Float64Array}
 */
export function batchGetValues(arena, batch) {
  const Type = batch.kind === "i32" ? Int32Array : batch.kind === "i64" ? BigInt64Array : batch.kind === "f64" ? Float64Array : null;
  if (!Type) throw new Error("batchGetValues: a view batch holds text, not numbers");
  return arena.copyOut(Type, batch.values, batch.rows);
}

/**
 * Sets the validity bitmap from one flag per row.
 * @param {import("./arena.js").KernelArena} arena
 * @param {KernelBatch} batch
 * @param {ArrayLike<boolean | number>} present truthy where the row has a value
 */
export function batchPutValidity(arena, batch, present) {
  if (!batch.validity) throw new Error("batchPutValidity: the batch was made without a validity bitmap");
  const u8 = arena.u8(), at = batch.validity;
  for (let i = 0; i < batch.rows; i++) if (present[i]) u8[at + (i >> 3)] |= 1 << (i & 7);
}

/**
 * One flag per row, 1 where the row has a value.
 * @param {import("./arena.js").KernelArena} arena
 * @param {KernelBatch} batch
 * @returns {Uint8Array}
 */
export function batchGetValidity(arena, batch) {
  const out = new Uint8Array(batch.rows);
  if (!batch.validity) return out.fill(1);
  const u8 = arena.u8(), at = batch.validity;
  for (let i = 0; i < batch.rows; i++) out[i] = (u8[at + (i >> 3)] >> (i & 7)) & 1;
  return out;
}

/**
 * Writes text or binary values as views, the long ones' bytes into the batch's byte area.
 * @param {import("./arena.js").KernelArena} arena
 * @param {KernelBatch} batch
 * @param {(Uint8Array | null)[]} items one per row; null for an absent row, which needs a validity bitmap
 * @returns {boolean} false when the long values do not fit the byte area
 */
export function batchPutText(arena, batch, items) {
  if (batch.kind !== "view" || items.length !== batch.rows) throw new Error("batchPutText: a " + batch.kind + " batch of " + batch.rows + " rows");
  const u8 = arena.u8(), dv = new DataView(u8.buffer);
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    const v = items[i], at = batch.values + i * VIEW_BYTES;
    u8.fill(0, at, at + VIEW_BYTES);
    if (v === null || v === undefined) continue;
    if (batch.validity) u8[batch.validity + (i >> 3)] |= 1 << (i & 7);
    dv.setUint32(at, v.length, true);
    if (v.length <= VIEW_INLINE) { u8.set(v, at + 4); continue; }
    if (used + v.length > batch.byteLength) return false;
    u8.set(v.subarray(0, 4), at + 4);
    dv.setUint32(at + 8, used, true);
    u8.set(v, batch.bytes + used);
    used += v.length;
  }
  return true;
}

/**
 * Row `i`'s text or binary value, copied out, or null where the row is absent.
 * @param {import("./arena.js").KernelArena} arena
 * @param {KernelBatch} batch
 * @param {number} i
 * @returns {Uint8Array | null}
 */
export function batchGetText(arena, batch, i) {
  const u8 = arena.u8();
  if (batch.validity && !((u8[batch.validity + (i >> 3)] >> (i & 7)) & 1)) return null;
  const at = batch.values + i * VIEW_BYTES, dv = new DataView(u8.buffer);
  const len = dv.getUint32(at, true);
  const from = len <= VIEW_INLINE ? at + 4 : batch.bytes + dv.getUint32(at + 8, true);
  return u8.slice(from, from + len);
}
