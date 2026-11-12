/**
 * Decodes PostgreSQL binary values straight into columnar batches (P7, decision 5): a typed values buffer and a validity
 * bitmap per column, and for text-like columns one byte arena with offsets. No JS value is made per cell: integers are
 * assembled from bytes, 64-bit values are written as two 32-bit halves into the buffer under the BigInt64Array or
 * Float64Array, and text stays UTF-8.
 */

import { pgNumericText, pgNumericTextBound } from "./numeric.js";
import { PG_BINARY_TYPES, PG_TEXT_CODE } from "./types.js";
import { pgInt16, pgInt32 } from "./wire.js";

/* 64-bit values are written as two 32-bit halves in the host's order; every browser engine runs little-endian */
if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) throw new Error("the PostgreSQL client needs a little-endian host");

/* PostgreSQL counts days and microseconds from 2000-01-01; batches count from 1970-01-01 like the rest of the engine */
const PG_EPOCH_DAYS = 10957;
const PG_EPOCH_MICROS_HI = 220417;
const PG_EPOCH_MICROS_LO = 993517568; /* 946684800000000 = 220417 * 2^32 + 993517568 */
const PG_HEX_DIGITS = Uint8Array.from("0123456789abcdef", (c) => c.charCodeAt(0));
const pgFloatScratch = new Float32Array(1);
const pgFloatScratchBits = new Int32Array(pgFloatScratch.buffer);

/**
 * A column of a result as the server describes it.
 * @typedef {{ name: string, tableOid: number, column: number, oid: number, size: number, typmod: number }} PgField
 */

/**
 * One column of a batch; see `PgKind` (types.js) for which buffers each kind fills.
 * @typedef {{
 *   name: string, oid: number, typmod: number, kind: import("./types.js").PgKind, format: 0 | 1, length: number,
 *   validity: Uint8Array, nulls: number,
 *   values?: Int32Array | BigInt64Array | Float64Array | Uint8Array,
 *   days?: Int32Array, months?: Int32Array,
 *   offsets?: Int32Array, bytes?: Uint8Array
 * }} PgColumn
 */

/**
 * Rows of a result, by column.
 * @typedef {{ rowCount: number, columns: PgColumn[] }} PgBatch
 */

/** A typed array of `size` elements starting with the contents of `array`. */
function pgResize(array, size) {
  const next = new array.constructor(size);
  next.set(array);
  return next;
}

/** Grows a typed array to hold at least `need` elements, keeping its contents. */
function pgGrow(array, need) {
  if (need <= array.length) return array;
  let size = Math.max(array.length * 2, 64);
  while (size < need) size *= 2;
  const next = new array.constructor(size);
  next.set(array);
  return next;
}

/** Builds one column's buffers, value by value. */
class PgColumnBuilder {
  /**
   * @param {PgField} field
   * @param {0 | 1} format the format the column was asked for
   */
  constructor(field, format) {
    const known = format === 1 ? PG_BINARY_TYPES.get(field.oid) : undefined;
    this.field = field;
    this.format = format;
    this.kind = known ? known.kind : "text";
    this.code = known ? known.code : PG_TEXT_CODE;
    this.reset(1024);
  }

  /** Fresh buffers, after a batch took the last ones. */
  reset(capacity) {
    this.capacity = capacity;
    this.length = 0;
    this.nulls = 0;
    this.validity = new Uint8Array((capacity + 7) >> 3);
    this.values = this.bits = this.days = this.months = this.offsets = this.bytes = null;
    this.used = 0;
    const c = this.code;
    if (c === 1) this.values = new Uint8Array(capacity);
    else if (c <= 4) this.values = new Int32Array(capacity);
    else if (c <= 7 || c === 10) this.values = new BigInt64Array(capacity);
    else if (c <= 9) this.values = new Float64Array(capacity);
    if (c >= 5 && c <= 10 && c !== 8) this.bits = new Int32Array(this.values.buffer);
    if (c === 10) {
      this.days = new Int32Array(capacity);
      this.months = new Int32Array(capacity);
    }
    if (c >= PG_TEXT_CODE) {
      this.offsets = new Int32Array(capacity + 1);
      this.bytes = new Uint8Array(capacity * 16);
    }
  }

  /** @private Grows every per-row buffer together, to one capacity, so none can fall behind the others. */
  room(rows) {
    if (rows <= this.capacity) return;
    let cap = this.capacity * 2;
    while (cap < rows) cap *= 2;
    this.capacity = cap;
    this.validity = pgResize(this.validity, (cap + 7) >> 3);
    if (this.values) {
      this.values = pgResize(this.values, cap);
      if (this.bits) this.bits = new Int32Array(this.values.buffer);
    }
    if (this.days) {
      this.days = pgResize(this.days, cap);
      this.months = pgResize(this.months, cap);
    }
    if (this.offsets) this.offsets = pgResize(this.offsets, cap + 1);
  }

  /** @private */
  arena(extra) {
    if (this.used + extra > this.bytes.length) this.bytes = pgGrow(this.bytes, this.used + extra);
  }

  /**
   * Appends one value: `len` bytes at `src[at..]`, or a NULL when `len` is -1.
   * @param {Uint8Array} src
   * @param {number} at
   * @param {number} len
   */
  append(src, at, len) {
    const i = this.length++;
    this.room(i + 1);
    const c = this.code;
    if (len < 0) {
      this.nulls++;
      if (this.offsets) this.offsets[i + 1] = this.used;
      return;
    }
    this.validity[i >> 3] |= 1 << (i & 7);
    switch (c) {
      case 1:
        this.values[i] = src[at] ? 1 : 0;
        return;
      case 2:
        this.values[i] = pgInt16(src, at);
        return;
      case 3:
        this.values[i] = pgInt32(src, at);
        return;
      case 4: {
        const v = pgInt32(src, at);
        this.values[i] = v === 0x7fffffff || v === -0x80000000 ? v : v + PG_EPOCH_DAYS;
        return;
      }
      case 5:
      case 9:
        this.bits[2 * i + 1] = pgInt32(src, at);
        this.bits[2 * i] = pgInt32(src, at + 4);
        return;
      case 6:
        /* oid is unsigned 32-bit; widened to int64 it keeps values above 2^31 positive */
        this.bits[2 * i + 1] = 0;
        this.bits[2 * i] = pgInt32(src, at);
        return;
      case 7: {
        const hi = pgInt32(src, at), lo = pgInt32(src, at + 4) >>> 0;
        if ((hi === 0x7fffffff && lo === 0xffffffff) || (hi === -0x80000000 && lo === 0)) {
          this.bits[2 * i + 1] = hi;
          this.bits[2 * i] = lo;
          return;
        }
        let low = lo + PG_EPOCH_MICROS_LO, high = hi + PG_EPOCH_MICROS_HI;
        if (low >= 4294967296) {
          low -= 4294967296;
          high += 1;
        }
        /* PostgreSQL's last timestamps (after 294247-01-10) do not fit in int64 once counted from 1970 */
        if (high > 0x7fffffff) throw new RangeError("a timestamp after 294247-01-10 cannot be counted in microseconds from 1970 in 64 bits");
        this.bits[2 * i + 1] = high;
        this.bits[2 * i] = low;
        return;
      }
      case 8:
        pgFloatScratchBits[0] = pgInt32(src, at);
        this.values[i] = pgFloatScratch[0];
        return;
      case 10:
        this.bits[2 * i + 1] = pgInt32(src, at);
        this.bits[2 * i] = pgInt32(src, at + 4);
        this.days[i] = pgInt32(src, at + 8);
        this.months[i] = pgInt32(src, at + 12);
        return;
      case 21:
        /* jsonb's binary form is a version byte (1) and then the same text jsonb_out prints */
        if (src[at] !== 1) throw new Error("jsonb: unknown binary format version " + src[at]);
        this.text(src, at + 1, len - 1, i);
        return;
      case 22: {
        this.arena(pgNumericTextBound(src, at));
        this.used = pgNumericText(src, at, this.bytes, this.used);
        this.offsets[i + 1] = this.used;
        return;
      }
      case 23: {
        this.arena(36);
        const out = this.bytes;
        let p = this.used;
        for (let k = 0; k < 16; k++) {
          if (k === 4 || k === 6 || k === 8 || k === 10) out[p++] = 45;
          const b = src[at + k];
          out[p++] = PG_HEX_DIGITS[b >> 4];
          out[p++] = PG_HEX_DIGITS[b & 15];
        }
        this.used = p;
        this.offsets[i + 1] = p;
        return;
      }
      default:
        this.text(src, at, len, i);
    }
  }

  /** @private */
  text(src, at, len, i) {
    this.arena(len);
    this.bytes.set(src.subarray(at, at + len), this.used);
    this.used += len;
    this.offsets[i + 1] = this.used;
  }

  /** The column so far, as a batch column, and fresh buffers for the next batch. @returns {PgColumn} */
  take(nextCapacity) {
    const n = this.length;
    /** @type {PgColumn} */
    const col = {
      name: this.field.name, oid: this.field.oid, typmod: this.field.typmod, kind: this.kind, format: this.format,
      length: n, validity: this.validity.subarray(0, (n + 7) >> 3), nulls: this.nulls,
    };
    if (this.values) col.values = this.values.subarray(0, n);
    if (this.days) {
      col.days = this.days.subarray(0, n);
      col.months = this.months.subarray(0, n);
    }
    if (this.offsets) {
      col.offsets = this.offsets.subarray(0, n + 1);
      col.bytes = this.bytes.subarray(0, this.used);
    }
    this.reset(nextCapacity);
    return col;
  }
}

/**
 * Accumulates rows into batches of at most `batchRows` rows (or fewer, once the text arenas pass `batchBytes`).
 */
export class PgBatchBuilder {
  /**
   * @param {PgField[]} fields
   * @param {(0 | 1)[]} formats the result format each column was asked for
   * @param {{ batchRows?: number, batchBytes?: number }} [options]
   */
  constructor(fields, formats, options = {}) {
    this.batchRows = options.batchRows ?? 65536;
    this.batchBytes = options.batchBytes ?? 32 * 1024 * 1024;
    this.initial = Math.min(this.batchRows, 4096);
    this.columns = fields.map((f, i) => new PgColumnBuilder(f, formats[i]));
    this.rowCount = 0;
  }

  /**
   * Appends the row of a DataRow message body (a column count, then each value's length and bytes).
   * @param {Uint8Array} body
   */
  dataRow(body) {
    const n = pgInt16(body, 0), cols = this.columns;
    if (n !== cols.length) throw new Error("DataRow has " + n + " columns, the description " + cols.length);
    let p = 2;
    for (let c = 0; c < n; c++) {
      const len = pgInt32(body, p);
      p += 4;
      cols[c].append(body, p, len);
      if (len > 0) p += len;
    }
    this.rowCount++;
  }

  /** Whether the batch has reached its size and should be taken. */
  full() {
    if (this.rowCount >= this.batchRows) return true;
    let bytes = 0;
    for (const c of this.columns) if (c.bytes) bytes += c.used;
    return bytes >= this.batchBytes;
  }

  /** The rows so far as a batch; the builder starts empty again. @returns {PgBatch} */
  take() {
    const batch = { rowCount: this.rowCount, columns: this.columns.map((c) => c.take(this.initial)) };
    this.rowCount = 0;
    return batch;
  }
}
