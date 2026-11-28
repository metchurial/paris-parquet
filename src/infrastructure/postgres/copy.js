/**
 * `COPY ... TO STDOUT (FORMAT binary)` output: a signature, flags and a header extension, then tuples, then a trailer
 * of -1. A tuple is a field count and each field's length and bytes, the same layout as a DataRow body, so tuples go
 * through the batch builder unchanged. CopyData messages need not line up with tuples, so an unfinished tuple waits for
 * the next one.
 *
 * `COPY ... FROM STDIN (FORMAT binary)` input is the same layout, written by `PgCopyBinaryWriter` from the page's
 * values (P12, decision 3): each field in its type's binary form, so a value goes in exactly, never through text.
 */

import { pgEncode, pgInt16, pgInt32 } from "./wire.js";

const PG_COPY_SIGNATURE = [0x50, 0x47, 0x43, 0x4f, 0x50, 0x59, 0x0a, 0xff, 0x0d, 0x0a, 0x00];

/** Reads binary COPY data into a batch builder, handing out each batch as it fills. */
export class PgCopyBinaryReader {
  /**
   * @param {import("./batch.js").PgBatchBuilder} builder
   * @param {(batch: import("./batch.js").PgBatch) => void} onBatch
   */
  constructor(builder, onBatch) {
    this.builder = builder;
    this.onBatch = onBatch;
    this.header = false;
    this.done = false;
    /** @type {Uint8Array} bytes of an unfinished header or tuple */
    this.carry = new Uint8Array(0);
  }

  /**
   * One CopyData payload.
   * @param {Uint8Array} data
   */
  push(data) {
    let buf = data;
    if (this.carry.length) {
      buf = new Uint8Array(this.carry.length + data.length);
      buf.set(this.carry);
      buf.set(data, this.carry.length);
    }
    let p = 0;
    if (!this.header) {
      if (buf.length < 19) {
        this.carry = buf;
        return;
      }
      for (let i = 0; i < PG_COPY_SIGNATURE.length; i++) {
        if (buf[i] !== PG_COPY_SIGNATURE[i]) throw new Error("COPY binary: the data does not start with the PGCOPY signature");
      }
      const flags = pgInt32(buf, 11);
      /* bit 16 announced an OID per tuple (gone since PostgreSQL 12); bits 0-15 are critical, so an unknown one stops us */
      if (flags & 0x1ffff) throw new Error("COPY binary: unsupported header flags 0x" + (flags >>> 0).toString(16));
      const extension = pgInt32(buf, 15);
      if (buf.length < 19 + extension) {
        this.carry = buf;
        return;
      }
      this.header = true;
      p = 19 + extension;
    }
    const builder = this.builder, n = buf.length;
    while (p + 2 <= n) {
      if (this.done) throw new Error("COPY binary: data after the trailer");
      const count = pgInt16(buf, p);
      if (count === -1) {
        this.done = true;
        p += 2;
        continue;
      }
      let q = p + 2, whole = true;
      for (let c = 0; c < count; c++) {
        if (q + 4 > n) {
          whole = false;
          break;
        }
        const len = pgInt32(buf, q);
        q += 4 + (len > 0 ? len : 0);
        if (q > n) {
          whole = false;
          break;
        }
      }
      if (!whole) break;
      builder.dataRow(buf.subarray(p, q));
      p = q;
      if (builder.full()) this.onBatch(builder.take());
    }
    this.carry = buf.subarray(p);
  }

  /** After CopyDone: hands out the last rows and checks the stream ended cleanly. */
  end() {
    if (!this.done || this.carry.length) throw new Error("COPY binary: the data ended without its trailer");
    if (this.builder.rowCount) this.onBatch(this.builder.take());
  }
}

/** Microseconds and days from the Unix epoch to PostgreSQL's, 2000-01-01. */
const PG_COPY_EPOCH_US = 946684800000000n, PG_COPY_EPOCH_DAYS = 10957, PG_COPY_DAY_MS = 86400000;
const PG_COPY_INT64_MAX = 9223372036854775807n, PG_COPY_INT64_MIN = -9223372036854775808n;

/** The types `PgCopyBinaryWriter` writes, by the name a column list gives them. */
export const PG_COPY_TYPES = Object.freeze(["bool", "int2", "int4", "int8", "float4", "float8", "numeric", "text", "bytea", "date", "time", "timestamp", "timestamptz", "interval"]);

/**
 * A decimal's text (`-123.4500`, `1e3`, `NaN`, `Infinity`) as numeric's binary form: digit count, weight, sign, display
 * scale, then base-10000 digits.
 * @param {string | number | bigint} value
 * @returns {Uint8Array}
 */
export function pgNumericBinary(value) {
  let text = typeof value === "number" && Number.isFinite(value) && /e/i.test(String(value)) ? pgNumericPlain(value) : String(value).trim();
  const head = (sign) => {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setUint16(4, sign);
    return out;
  };
  if (/^nan$/i.test(text)) return head(0xc000);
  if (/^\+?inf(inity)?$/i.test(text)) return head(0xd000);
  if (/^-inf(inity)?$/i.test(text)) return head(0xf000);
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!m || (!m[2] && !m[3])) throw new Error("not a number for a numeric column: " + text);
  let int = m[2] || "", frac = m[3] || "";
  if (m[4]) {
    /* an exponent moves the point: 1.5e3 is 1500, 15e-3 is 0.015 */
    const shift = Number(m[4]);
    const all = int + frac, point = int.length + shift;
    text = point <= 0 ? "0." + "0".repeat(-point) + all : point >= all.length ? all + "0".repeat(point - all.length) : all.slice(0, point) + "." + all.slice(point);
    [int, frac] = text.split(".").concat("").slice(0, 2);
  }
  int = int.replace(/^0+/, "");
  const dscale = frac.length;
  const intPad = int.length ? "0".repeat((4 - (int.length % 4)) % 4) + int : "";
  const fracPad = frac + "0".repeat((4 - (frac.length % 4)) % 4);
  /** @type {number[]} */
  const digits = [];
  for (let i = 0; i < intPad.length; i += 4) digits.push(Number(intPad.slice(i, i + 4)));
  for (let i = 0; i < fracPad.length; i += 4) digits.push(Number(fracPad.slice(i, i + 4)));
  let weight = intPad.length / 4 - 1;
  while (digits.length && digits[0] === 0) {
    digits.shift();
    weight--;
  }
  while (digits.length && digits[digits.length - 1] === 0) digits.pop();
  const negative = m[1] === "-" && digits.length > 0;
  if (!digits.length) weight = 0;
  const out = new Uint8Array(8 + 2 * digits.length);
  const view = new DataView(out.buffer);
  view.setInt16(0, digits.length);
  view.setInt16(2, weight);
  view.setUint16(4, negative ? 0x4000 : 0);
  view.setInt16(6, dscale);
  for (let i = 0; i < digits.length; i++) view.setInt16(8 + 2 * i, digits[i]);
  return out;
}
/** A number's plain decimal text, with no exponent. @param {number} v */
function pgNumericPlain(v) {
  const abs = Math.abs(v);
  return abs >= 1 ? BigInt(Math.round(v)).toString() : v.toFixed(20).replace(/0+$/, "");
}

/**
 * Writes the page's values as `COPY … FROM STDIN (FORMAT binary)` data: the header before the first tuple, each batch's
 * rows as tuples, and the trailer at the end. One batch's bytes are made at a time, so what is held is one batch.
 *
 * Values are the engine's: numbers (BigInts past 2^53), decimal strings, milliseconds for dates, times and timestamps,
 * `{ months, days, ms }` intervals, strings, byte arrays. A value that does not fit its column's type, or text holding
 * a NUL (which PostgreSQL's text cannot hold), is an error naming the column and the row.
 */
export class PgCopyBinaryWriter {
  /**
   * @param {string[]} types each column's type, one of PG_COPY_TYPES
   * @param {string[]} [names] the columns' names, for the errors
   */
  constructor(types, names) {
    for (const t of types) if (!PG_COPY_TYPES.includes(t)) throw new Error("COPY binary: no writer for the type " + t);
    this.types = types;
    this.names = names || types.map((_t, i) => "column " + (i + 1));
    this.started = false;
    this.rows = 0;
    this.buf = new Uint8Array(1 << 16);
    this.view = new DataView(this.buf.buffer);
    this.at = 0;
  }

  /** @private */
  room(n) {
    if (this.at + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.at + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.at));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  /** @private */
  header() {
    if (this.started) return;
    this.started = true;
    this.room(19);
    this.buf.set(PG_COPY_SIGNATURE, 0);
    this.view.setInt32(11, 0);
    this.view.setInt32(15, 0);
    this.at = 19;
  }

  /** @private */
  field(bytes) {
    this.room(4 + bytes.length);
    this.view.setInt32(this.at, bytes.length);
    this.buf.set(bytes, this.at + 4);
    this.at += 4 + bytes.length;
  }

  /** @private One value of column c, its length first. */
  value(c, v, row) {
    if (v === null || v === undefined) {
      this.room(4);
      this.view.setInt32(this.at, -1);
      this.at += 4;
      return;
    }
    const fail = (why) => new Error("row " + row + ", " + this.names[c] + ": " + why);
    const fixed = (n, put) => {
      this.room(4 + n);
      this.view.setInt32(this.at, n);
      put(this.view, this.at + 4);
      this.at += 4 + n;
    };
    const int = (lo, hi) => {
      const x = typeof v === "bigint" ? v : typeof v === "number" && Number.isInteger(v) ? BigInt(v) : /^[+-]?\d+$/.test(String(v)) ? BigInt(String(v)) : null;
      if (x === null || x < lo || x > hi) throw fail("not a whole number in the column's range: " + String(v));
      return x;
    };
    const ms = () => {
      if (typeof v !== "number") throw fail("not a date or time: " + String(v));
      return v;
    };
    switch (this.types[c]) {
      case "bool":
        if (typeof v !== "boolean") throw fail("not a boolean: " + String(v));
        return fixed(1, (d, p) => d.setUint8(p, v ? 1 : 0));
      case "int2": { const x = int(-32768n, 32767n); return fixed(2, (d, p) => d.setInt16(p, Number(x))); }
      case "int4": { const x = int(-2147483648n, 2147483647n); return fixed(4, (d, p) => d.setInt32(p, Number(x))); }
      case "int8": { const x = int(PG_COPY_INT64_MIN, PG_COPY_INT64_MAX); return fixed(8, (d, p) => d.setBigInt64(p, x)); }
      case "float4": return fixed(4, (d, p) => d.setFloat32(p, Number(v)));
      case "float8": return fixed(8, (d, p) => d.setFloat64(p, Number(v)));
      case "numeric":
        try {
          return this.field(pgNumericBinary(/** @type {any} */ (v)));
        } catch (e) {
          throw fail(/** @type {Error} */ (e).message);
        }
      case "text": {
        const s = typeof v === "string" ? v : String(v);
        if (s.includes("\u0000")) throw fail("text holds a NUL character (U+0000), which PostgreSQL's text cannot hold");
        return this.field(pgEncode(s));
      }
      case "bytea":
        if (!(v instanceof Uint8Array)) throw fail("not bytes");
        return this.field(v);
      case "date": {
        const t = ms();
        const days = t === Infinity ? 0x7fffffff : t === -Infinity ? -0x80000000 : Math.floor(t / PG_COPY_DAY_MS) - PG_COPY_EPOCH_DAYS;
        return fixed(4, (d, p) => d.setInt32(p, days));
      }
      case "time": return fixed(8, (d, p) => d.setBigInt64(p, BigInt(Math.round(ms() * 1000))));
      case "timestamp":
      case "timestamptz": {
        const t = ms();
        const us = t === Infinity ? PG_COPY_INT64_MAX : t === -Infinity ? PG_COPY_INT64_MIN : BigInt(Math.round(t * 1000)) - PG_COPY_EPOCH_US;
        return fixed(8, (d, p) => d.setBigInt64(p, us));
      }
      case "interval": {
        const iv = /** @type {{ months?: number, days?: number, ms?: number }} */ (v);
        if (typeof iv !== "object") throw fail("not an interval: " + String(v));
        return fixed(16, (d, p) => {
          d.setBigInt64(p, BigInt(Math.round((iv.ms || 0) * 1000)));
          d.setInt32(p + 8, iv.days || 0);
          d.setInt32(p + 12, iv.months || 0);
        });
      }
      default: throw fail("no writer for " + this.types[c]);
    }
  }

  /**
   * The bytes of `n` rows given by column (`columns[c][r]`), the header first when these are the first. The bytes are
   * this writer's own until the next call.
   * @param {unknown[][]} columns
   * @param {number} n
   * @returns {Uint8Array}
   */
  rowsOf(columns, n) {
    this.at = 0;
    this.header();
    const width = this.types.length;
    if (columns.length !== width) throw new Error("COPY binary: " + columns.length + " columns given for " + width);
    for (let r = 0; r < n; r++) {
      this.room(2);
      this.view.setInt16(this.at, width);
      this.at += 2;
      for (let c = 0; c < width; c++) this.value(c, columns[c][r], this.rows + r + 1);
    }
    this.rows += n;
    return this.buf.subarray(0, this.at);
  }

  /** The trailer (and the header, when no rows came). @returns {Uint8Array} */
  end() {
    this.at = 0;
    this.header();
    this.room(2);
    this.view.setInt16(this.at, -1);
    this.at += 2;
    return this.buf.subarray(0, this.at);
  }
}
