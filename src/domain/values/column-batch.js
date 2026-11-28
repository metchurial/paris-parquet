// A decoded column as the kernels write it (P7, decision 5), and the one adapter through which code that still
// wants a JS value per row reads it.
//
// A ColumnBatch is typed arrays: values (int32, int64, float32, float64, bits, 16-byte views over UTF-8 bytes, int128
// decimals, or dictionary codes beside a dictionary batch), a validity bitmap (least significant bit first, 1 =
// present, absent when every slot is), and for nested columns Arrow-style offsets per repeated depth. Nothing in it is
// a JS string: text becomes one only when a row is read.
//
// Consumers written against `col.rows` (index, length, iteration, array methods) get a Proxy over ColumnRows, which
// answers each index from the batch. That costs a trap per read, so the loops that read every row ask rowsReader for
// a plain function instead, and numeric ones ask numericRuns for the typed arrays themselves. A consumer that writes
// into the rows turns them into a plain array first, once.

import { decimalString, JULIAN_EPOCH } from "./convert.js";

const TWO32 = 4294967296;
const NANOS_PER_DAY = 86400000000000n;
const BATCH_UTF8 = new TextDecoder("utf-8");
const BATCH_CHR = String.fromCharCode;
/* char codes of a longer ASCII value, reused: String.fromCharCode.apply over an array is half TextDecoder's cost */
const BATCH_CODES = [];

/**
 * len bytes of src from `at` as a JS string, exactly as TextDecoder("utf-8") gives it. Short ASCII (the common case,
 * a code or a key) is built from its char codes, which costs a sixth of a TextDecoder call; anything else, and any
 * byte of 0x80 or above (a BOM, which TextDecoder drops, included), goes to TextDecoder.
 */
function utf8At(src, at, len) {
  if (len <= 12) {
    let or = 0;
    for (let k = 0; k < len; k++) or |= src[at + k];
    if (or < 128) {
      switch (len) {
        case 0: return "";
        case 1: return BATCH_CHR(src[at]);
        case 2: return BATCH_CHR(src[at], src[at + 1]);
        case 3: return BATCH_CHR(src[at], src[at + 1], src[at + 2]);
        case 4: return BATCH_CHR(src[at], src[at + 1], src[at + 2], src[at + 3]);
        case 5: return BATCH_CHR(src[at], src[at + 1], src[at + 2], src[at + 3], src[at + 4]);
        case 6: return BATCH_CHR(src[at], src[at + 1], src[at + 2], src[at + 3], src[at + 4], src[at + 5]);
        case 7: return BATCH_CHR(src[at], src[at + 1], src[at + 2], src[at + 3], src[at + 4], src[at + 5], src[at + 6]);
        case 8: return BATCH_CHR(src[at], src[at + 1], src[at + 2], src[at + 3], src[at + 4], src[at + 5], src[at + 6], src[at + 7]);
        default: {
          BATCH_CODES.length = len;
          for (let k = 0; k < len; k++) BATCH_CODES[k] = src[at + k];
          return BATCH_CHR.apply(null, BATCH_CODES);
        }
      }
    }
  } else if (len <= 64) {
    let or = 0;
    BATCH_CODES.length = len;
    for (let k = 0; k < len; k++) { const c = src[at + k]; or |= c; BATCH_CODES[k] = c; }
    if (or < 128) return BATCH_CHR.apply(null, BATCH_CODES);
  }
  return BATCH_UTF8.decode(src.subarray(at, at + len));
}

/**
 * Slot `j` of a view batch as text: its UTF-8 bytes decoded, with no Uint8Array made for them on the way.
 * @param {ColumnBatch} batch a "view" batch
 * @returns {(j: number) => string}
 */
export function textReader(batch) {
  const v = batch.values, w = new Uint32Array(v.buffer, v.byteOffset, v.length >> 2), bytes = batch.bytes;
  return (j) => {
    const len = w[4 * j];
    return len <= 12 ? utf8At(v, 16 * j + 4, len) : utf8At(bytes, w[4 * j + 2], len);
  };
}

/**
 * @typedef {"i32" | "i64" | "f32" | "f64" | "bool" | "view" | "i128" | "codes"} BatchKind
 * @typedef {{ offsets: Int32Array, validity: Uint8Array | null }} BatchList
 */

/** One column's decoded values, in typed arrays. */
export class ColumnBatch {
  /**
   * @param {object} init
   * @param {BatchKind} init.kind
   * @param {number} init.length rows (for a nested column, records)
   * @param {Int32Array | BigInt64Array | Float32Array | Float64Array | Uint8Array} init.values one per row, or per leaf
   *   slot of a nested column; booleans are bits; views are 16 bytes each; int128 is two int64 words, low first
   * @param {Uint8Array | null} [init.validity] a bit per row (per leaf slot when nested), 1 = present; null = all present
   * @param {Uint8Array | null} [init.bytes] the out-of-line bytes of views longer than 12 bytes
   * @param {ColumnBatch | null} [init.dictionary] for codes: the values they index
   * @param {BatchList[] | null} [init.lists] for a nested column: offsets and validity per repeated depth, rows first
   * @param {boolean} [init.int96] int64 values are INT96 timestamps as nanoseconds since the epoch
   * @param {boolean} [init.half] float32 values were float16, already converted: they are the final values
   * @param {number | null} [init.scale] for int128: the decimal's scale; the final value is the decimal's text
   */
  constructor(init) {
    this.kind = init.kind;
    this.length = init.length;
    this.values = init.values;
    this.validity = init.validity || null;
    this.bytes = init.bytes || null;
    this.dictionary = init.dictionary || null;
    this.lists = init.lists || null;
    this.int96 = !!init.int96;
    this.half = !!init.half;
    this.scale = init.scale == null ? null : init.scale;
  }

  /** @returns {number} bytes held by the batch's arrays, its dictionary's included */
  byteSize() {
    let n = this.values.byteLength + (this.validity ? this.validity.byteLength : 0) + (this.bytes ? this.bytes.byteLength : 0);
    if (this.dictionary) n += this.dictionary.byteSize();
    if (this.lists) for (const l of this.lists) n += l.offsets.byteLength + (l.validity ? l.validity.byteLength : 0);
    return n;
  }

  /** @returns {ArrayBuffer[]} the buffers to hand to postMessage as transferables */
  buffers() {
    const out = new Set([this.values.buffer]);
    if (this.validity) out.add(this.validity.buffer);
    if (this.bytes) out.add(this.bytes.buffer);
    if (this.lists) for (const l of this.lists) { out.add(l.offsets.buffer); if (l.validity) out.add(l.validity.buffer); }
    if (this.dictionary) for (const b of this.dictionary.buffers()) out.add(b);
    return [...out];
  }

  /**
   * The batch as plain data for postMessage (typed arrays survive the structured clone); batchFromPlain restores it.
   * @returns {object}
   */
  toPlain() {
    return { kind: this.kind, length: this.length, values: this.values, validity: this.validity, bytes: this.bytes,
      dictionary: this.dictionary ? this.dictionary.toPlain() : null, lists: this.lists, int96: this.int96, half: this.half,
      scale: this.scale };
  }
}

/**
 * A batch from what toPlain gave, after a trip through postMessage.
 * @param {any} plain
 * @returns {ColumnBatch}
 */
export function batchFromPlain(plain) {
  return new ColumnBatch({ ...plain, dictionary: plain.dictionary ? batchFromPlain(plain.dictionary) : null });
}

const bitAt = (bits, i) => ((bits[i >> 3] >> (i & 7)) & 1) === 1;

/**
 * Slot `j`'s physical value exactly as the JS decoder (infrastructure/parquet/encoding.js decodePlain) gives it: a number, a BigInt
 * for an int64 beyond 2^53, a boolean, a Uint8Array of the bytes, or INT96's { int96, julian, nanos }. Not for
 * values a kernel already converted (half floats, int128 decimals).
 * @param {ColumnBatch} batch
 * @returns {(j: number) => any}
 */
export function physicalReader(batch) {
  const v = batch.values;
  switch (batch.kind) {
    case "i32":
    case "f32":
    case "f64":
      return (j) => v[j];
    case "bool":
      return (j) => bitAt(v, j);
    case "codes": {
      const dict = physicalReader(batch.dictionary);
      return (j) => dict(v[j]);
    }
    case "i64": {
      const big = /** @type {BigInt64Array} */ (v);
      if (batch.int96) {
        return (j) => {
          const t = big[j];
          let days = t / NANOS_PER_DAY, nod = t - days * NANOS_PER_DAY;
          if (nod < 0n) { days -= 1n; nod += NANOS_PER_DAY; }
          return { int96: true, julian: Number(days) + JULIAN_EPOCH, nanos: nod };
        };
      }
      const w = new Int32Array(v.buffer, v.byteOffset, v.length * 2);
      return (j) => {
        const hi = w[2 * j + 1], lo = w[2 * j] >>> 0;
        /* inside +-(2^53 - 1) the value is a number, as decodePlain gives it; beyond, a BigInt */
        if ((hi > -2097152 && hi < 2097152) || (hi === -2097152 && lo !== 0)) return hi * TWO32 + lo;
        return big[j];
      };
    }
    case "view": {
      const w = new Uint32Array(v.buffer, v.byteOffset, v.length >> 2), bytes = batch.bytes;
      return (j) => {
        const len = w[4 * j];
        if (len <= 12) return v.subarray(16 * j + 4, 16 * j + 4 + len);
        const off = w[4 * j + 2];
        return bytes.subarray(off, off + len);
      };
    }
    case "i128": {
      const big = /** @type {BigInt64Array} */ (v);
      return (j) => (big[2 * j + 1] << 64n) + BigInt.asUintN(64, big[2 * j]);
    }
    default:
      throw new Error("a column batch of kind " + batch.kind);
  }
}

/**
 * Slot `j`'s final value: `convert` applied to the physical value, as infrastructure/parquet/encoding.js applies a column's
 * conversion, or the value a kernel already converted. A dictionary's entries are converted once each. With `text`,
 * convert is known to be UTF-8 decoding, and views are read by textReader.
 * @param {ColumnBatch} batch
 * @param {((v: any) => any) | null} convert
 * @param {{ text?: boolean }} [opts]
 * @returns {(j: number) => any}
 */
export function cellReader(batch, convert, opts = {}) {
  if (batch.half) { const v = batch.values; return (j) => v[j]; }
  if (batch.kind === "i128") {
    const p = physicalReader(batch), scale = batch.scale || 0;
    return (j) => decimalString(p(j), scale);
  }
  if (batch.kind === "codes") {
    const codes = batch.values, dict = cellReader(batch.dictionary, convert, opts), memo = new Array(batch.dictionary.length);
    return (j) => {
      const c = codes[j];
      let x = memo[c];
      if (x === undefined) x = memo[c] = dict(c);
      return x;
    };
  }
  if (opts.text && batch.kind === "view") return textReader(batch);
  const p = physicalReader(batch);
  return convert ? (j) => convert(p(j)) : p;
}

/**
 * Row `i` as the oracle's assemble gives it: null where absent, the converted value, and for a nested column the
 * arrays it nests (null for a null list, [] for an empty one).
 * @param {ColumnBatch} batch
 * @param {((v: any) => any) | null} convert
 * @param {{ text?: boolean }} [opts] text: convert is UTF-8 decoding (see cellReader)
 * @returns {(i: number) => any}
 */
export function rowReader(batch, convert, opts = {}) {
  const cell = cellReader(batch, convert, opts), leafValid = batch.validity;
  if (!batch.lists) return leafValid ? (i) => (bitAt(leafValid, i) ? cell(i) : null) : cell;
  const lists = batch.lists, depth = lists.length;
  const build = (d, slot) => {
    if (d === depth) return !leafValid || bitAt(leafValid, slot) ? cell(slot) : null;
    const l = lists[d];
    if (l.validity && !bitAt(l.validity, slot)) return null;
    const from = l.offsets[slot], to = l.offsets[slot + 1], arr = new Array(to - from);
    for (let k = from; k < to; k++) arr[k - from] = build(d + 1, k);
    return arr;
  };
  return (i) => build(0, i);
}

/**
 * @typedef {object} RowsSegment
 * @property {ColumnBatch | ArrayLike<any>} source a batch, or an array (plain or typed) of final values
 * @property {number} from first row of the source in this segment
 * @property {number} to one past the last
 * @property {(j: number) => any} read the source's row j
 * @property {boolean} numeric every row reads as a plain number or null, straight from `values`
 * @property {((v: any) => any) | null} convert what read applies (kept so segments can be re-made)
 * @property {number} start the segment's first row in the column (set by ColumnRows)
 */

/**
 * A segment over rows [from, to) of a batch, read through `convert`.
 * @param {ColumnBatch} batch
 * @param {((v: any) => any) | null} convert
 * @param {{ from?: number, to?: number, numeric?: boolean, text?: boolean }} [opts] numeric: the caller knows convert is
 *   the identity; text: the caller knows it is UTF-8 decoding
 * @returns {RowsSegment}
 */
export function batchSegment(batch, convert, opts = {}) {
  const numeric = !!opts.numeric && !batch.lists && (batch.kind === "i32" || batch.kind === "f32" || batch.kind === "f64");
  return { source: batch, from: opts.from || 0, to: opts.to == null ? batch.length : opts.to,
    read: rowReader(batch, numeric ? null : convert, { text: !!opts.text }), numeric, convert, start: 0 };
}

/**
 * Dictionary codes as rows: `strings` holds each dictionary entry's final value, made once; a row reads its entry (or
 * null where absent). The codes are kept as narrow as the dictionary allows (one byte per row up to 256 entries, two
 * up to 65,536), which is less than a reference per row would cost, and is what a predicate looks up directly.
 * @param {ColumnBatch} batch a "codes" batch
 * @param {any[]} strings the dictionary's entries as values
 * @returns {RowsSegment}
 */
export function codesSegment(batch, strings) {
  const b = narrowCodes(batch), codes = b.values, valid = b.validity;
  const read = valid ? (j) => (((valid[j >> 3] >> (j & 7)) & 1) === 1 ? strings[codes[j]] : null) : (j) => strings[codes[j]];
  return { source: b, from: 0, to: b.length, read, numeric: false, convert: null, start: 0 };
}

/**
 * A codes batch with its codes in the narrowest unsigned array the dictionary's size allows.
 * @param {ColumnBatch} batch
 * @returns {ColumnBatch}
 */
export function narrowCodes(batch) {
  const d = batch.dictionary ? batch.dictionary.length : 0, v = batch.values;
  const Type = d <= 256 ? Uint8Array : d <= 65536 ? Uint16Array : null;
  if (!Type || v instanceof Type) return batch;
  const out = new Type(batch.length);
  for (let j = 0; j < out.length; j++) out[j] = v[j];
  return new ColumnBatch({ ...batch, values: out });
}

/**
 * A segment over rows [from, to) of an array of final values.
 * @param {ArrayLike<any>} array
 * @param {number} [from]
 * @param {number} [to]
 * @returns {RowsSegment}
 */
export function arraySegment(array, from = 0, to = array.length) {
  const numeric = array instanceof Float64Array || array instanceof Float32Array || array instanceof Int32Array;
  return { source: array, from, to, read: (j) => array[j], numeric, convert: null, start: 0 };
}

/** Rows read from one or more segments, in order. */
export class ColumnRows {
  /** @param {RowsSegment[]} segments */
  constructor(segments) {
    let start = 0;
    this.segments = segments.filter((s) => s.to > s.from).map((s) => {
      const out = { ...s, start };
      start += s.to - s.from;
      return out;
    });
    this.length = start;
    this.last = this.segments[0] || null;
    /** @type {any[] | null} the plain array the rows became when something wrote into them */
    this.materialized = null;
  }

  /**
   * @param {number} i
   * @returns {any} row i, or undefined past the end as an array would answer
   */
  get(i) {
    let s = this.last;
    if (!s || i < s.start || i >= s.start + s.to - s.from) {
      s = this.find(i);
      if (!s) return undefined;
      this.last = s;
    }
    return s.read(s.from + i - s.start);
  }

  /** @param {number} i @returns {RowsSegment | null} */
  find(i) {
    const segs = this.segments;
    if (!(i >= 0 && i < this.length)) return null;
    let lo = 0, hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].start <= i) lo = mid; else hi = mid - 1;
    }
    return segs[lo];
  }

  /** @returns {(i: number) => any} a reader for row i with no Proxy in the way */
  reader() {
    if (this.materialized) { const m = this.materialized; return (i) => m[i]; }
    const segs = this.segments;
    if (segs.length === 1 && segs[0].from === 0) return segs[0].read;
    return (i) => this.get(i);
  }

  /** @returns {any[]} every row as a plain array (what the rows become once something writes into them) */
  toArray() {
    const out = new Array(this.length);
    for (const s of this.segments) for (let j = s.from; j < s.to; j++) out[s.start + j - s.from] = s.read(j);
    return out;
  }
}

/** Each adapter Proxy's ColumnRows. */
const ROWS = new WeakMap();

const isIndexKey = (k) => typeof k === "string" && k.length > 0 && k.charCodeAt(0) >= 48 && k.charCodeAt(0) <= 57;

/**
 * The rows as something today's consumers read like an array (index, length, iteration, Array.isArray, array
 * methods), answering from the segments. Writing into it, deleting from it or listing its keys turns it into the plain
 * array first, once, and from then on it is that array.
 * @param {ColumnRows} cr
 * @returns {any[]}
 */
export function rowsProxy(cr) {
  const target = [];
  const settle = () => {
    if (!cr.materialized) {
      const all = cr.toArray();
      for (let i = 0; i < all.length; i++) target[i] = all[i];
      cr.materialized = target;
    }
  };
  const proxy = new Proxy(target, {
    get(t, k, recv) {
      if (!cr.materialized) {
        if (isIndexKey(k)) return cr.get(+k);
        if (k === "length") return cr.length;
      }
      return Reflect.get(t, k, recv);
    },
    has(t, k) {
      if (!cr.materialized && isIndexKey(k)) { const i = +k; return i >= 0 && i < cr.length && Number.isInteger(i); }
      return Reflect.has(t, k);
    },
    getOwnPropertyDescriptor(t, k) {
      if (!cr.materialized && isIndexKey(k)) {
        const i = +k;
        return i >= 0 && i < cr.length && Number.isInteger(i) ? { value: cr.get(i), writable: true, enumerable: true, configurable: true } : undefined;
      }
      if (!cr.materialized && k === "length") return { value: cr.length, writable: true, enumerable: false, configurable: false };
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
    set(t, k, v) { settle(); t[k] = v; return true; },
    deleteProperty(t, k) { settle(); return Reflect.deleteProperty(t, k); },
    defineProperty(t, k, d) { settle(); return Reflect.defineProperty(t, k, d); },
    ownKeys(t) { settle(); return Reflect.ownKeys(t); },
  });
  ROWS.set(proxy, cr);
  return proxy;
}

/**
 * Rows over segments, as the array-like adapter.
 * @param {RowsSegment[]} segments
 * @returns {any[]}
 */
export function rowsOf(segments) {
  return rowsProxy(new ColumnRows(segments));
}

/**
 * Rows whose value is worked out only when a row is read (a quotient, say), so nothing is made for rows nobody reads.
 * @param {number} n
 * @param {(i: number) => any} read
 * @returns {any[]}
 */
export function computedRows(n, read) {
  return rowsOf([{ source: [], from: 0, to: n, read, numeric: false, convert: null, start: 0 }]);
}

/**
 * The ColumnRows behind an adapter, or null for a plain or typed array (or an adapter something wrote into).
 * @param {any} rows
 * @returns {ColumnRows | null}
 */
export function columnRowsOf(rows) {
  const cr = rows && typeof rows === "object" ? ROWS.get(rows) : null;
  return cr && !cr.materialized ? cr : null;
}

/**
 * A function reading row i of any rows (adapter, plain array or typed array) without going through the Proxy: what a
 * loop over every row should use.
 * @param {any} rows
 * @returns {(i: number) => any}
 */
export function rowsReader(rows) {
  const cr = rows && typeof rows === "object" ? ROWS.get(rows) : null;
  if (cr) return cr.reader();
  return (i) => rows[i];
}

/**
 * Bytes the rows hold now: the batches and typed arrays behind them, each counted once however many segments share it
 * (a slice of a batch keeps the whole batch), and `perValue` bytes for each row of a plain array of JS values, which
 * has no buffer to measure.
 * @param {any} rows
 * @param {number} perValue
 * @returns {number}
 */
export function rowsHeldBytes(rows, perValue) {
  if (ArrayBuffer.isView(rows)) return rows.byteLength;
  const cr = columnRowsOf(rows);
  if (!cr) return (rows ? rows.length : 0) * perValue;
  let bytes = 0;
  const seen = new Set();
  for (const s of cr.segments) {
    const src = s.source;
    if (seen.has(src)) continue;
    seen.add(src);
    if (src instanceof ColumnBatch) bytes += src.byteSize();
    else if (ArrayBuffer.isView(src)) bytes += src.byteLength;
    else bytes += (s.to - s.from) * perValue;
  }
  return bytes;
}

/**
 * The segments behind any rows: an adapter's own, or one segment over a plain or typed array.
 * @param {any} rows
 * @returns {RowsSegment[]}
 */
export function rowsSegments(rows) {
  const cr = columnRowsOf(rows);
  if (cr) return cr.segments;
  return rows.length ? [arraySegment(rows)] : [];
}

/**
 * @typedef {object} NumericRun
 * @property {Int32Array | Float32Array | Float64Array} values
 * @property {Uint8Array | null} validity null when every row of the run is present
 * @property {number} from first index into values (and validity)
 * @property {number} to one past the last
 */

/**
 * For rows that all read as plain numbers or null straight from typed arrays (a numeric column with the identity
 * conversion), those arrays: what an aggregate or a filter over numbers can loop over directly. Null for anything
 * else (text, int64 that may be a BigInt, temporal or converted values, plain arrays): read those with rowsReader.
 * @param {any} rows
 * @returns {NumericRun[] | null}
 */
export function numericRuns(rows) {
  if (rows instanceof Float64Array || rows instanceof Float32Array || rows instanceof Int32Array) {
    return [{ values: rows, validity: null, from: 0, to: rows.length }];
  }
  const cr = columnRowsOf(rows);
  if (!cr) return null;
  const out = [];
  for (const s of cr.segments) {
    if (!s.numeric) return null;
    const src = s.source;
    if (src instanceof ColumnBatch) out.push({ values: /** @type {any} */ (src.values), validity: src.validity, from: s.from, to: s.to });
    else out.push({ values: /** @type {any} */ (src), validity: null, from: s.from, to: s.to });
  }
  return out;
}

/* Up to this many rows, two typed or two plain arrays are joined into one; past it they stay segments. Joining copies
   everything held so far once per row group appended, so a 10 M-row column would briefly exist twice. */
const ROWS_JOIN_MAX = 1 << 20;

/**
 * `a` followed by `b`. Two small typed arrays of one type are copied into one (as the page always joined a worker's
 * numbers), two small plain arrays concatenated; anything else becomes segments, with nothing copied.
 * @param {any} a
 * @param {any} b
 * @returns {any}
 */
export function rowsConcat(a, b) {
  if (!a.length) return b;
  if (!b.length) return a;
  if (a.length + b.length > ROWS_JOIN_MAX) return rowsOf(rowsSegments(a).concat(rowsSegments(b)));
  const ta = ArrayBuffer.isView(a), tb = ArrayBuffer.isView(b);
  if (ta && tb && a.constructor === b.constructor) {
    const out = new a.constructor(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b) && !columnRowsOf(a) && !columnRowsOf(b)) return a.concat(b);
  return rowsOf(rowsSegments(a).concat(rowsSegments(b)));
}

/**
 * Rows [from, to) of any rows, sharing the source's memory where it can.
 * @param {any} rows
 * @param {number} from
 * @param {number} to
 * @returns {any}
 */
export function rowsSlice(rows, from, to) {
  if (from === 0 && to === rows.length) return rows;
  const cr = columnRowsOf(rows);
  if (!cr) return ArrayBuffer.isView(rows) ? rows.slice(from, to) : rows.slice(from, to);
  const out = [];
  for (const s of cr.segments) {
    const lo = Math.max(from, s.start), hi = Math.min(to, s.start + s.to - s.from);
    if (lo < hi) out.push({ ...s, from: s.from + lo - s.start, to: s.from + hi - s.start });
  }
  return rowsOf(out);
}

/**
 * Rows idx[0], idx[1], ... of any rows, in the representation they had: a plain array copied into a plain array (null
 * where a row is missing), a typed array into one of its type, and rows read from batches as an index over them, so
 * nothing becomes a JS value until a row is read.
 * @param {any} rows
 * @param {ArrayLike<number>} idx
 * @returns {any}
 */
export function rowsGather(rows, idx) {
  const n = idx.length;
  if (ArrayBuffer.isView(rows)) {
    const out = new /** @type {any} */ (rows.constructor)(n);
    for (let i = 0; i < n; i++) out[i] = rows[idx[i]];
    return out;
  }
  const read = rowsReader(rows);
  if (!columnRowsOf(rows)) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) { const v = read(idx[i]); out[i] = v === undefined ? null : v; }
    return out;
  }
  const at = idx instanceof Int32Array ? idx : Int32Array.from(idx);
  return computedRows(n, (i) => read(at[i]));
}

/**
 * Rows of a batch in the representation the page keeps: the typed array itself where every row is a present plain
 * number (identity conversion), and the adapter otherwise.
 * @param {ColumnBatch} batch
 * @param {((v: any) => any) | null} convert
 * @param {{ identity?: boolean, text?: boolean }} [opts] identity: convert returns its argument, so numbers may be
 *   read straight; text: convert is UTF-8 decoding
 * @returns {any}
 */
export function batchRows(batch, convert, opts = {}) {
  const plain = !!opts.identity && !batch.lists && !batch.validity && (batch.kind === "i32" || batch.kind === "f32" || batch.kind === "f64");
  if (plain) return batch.values.length === batch.length ? batch.values : batch.values.subarray(0, batch.length);
  return rowsOf([batchSegment(batch, convert, { numeric: opts.identity, text: opts.text })]);
}

/**
 * Turns an int64 batch into one of plain numbers where every value is a number decodePlain would give as a number
 * (within +-(2^53 - 1)): int32 when they all fit it (half the bytes, as small counts usually do), float64 otherwise.
 * The batch is returned unchanged where a value would be a BigInt.
 * @param {ColumnBatch} batch
 * @returns {ColumnBatch}
 */
export function int64AsDouble(batch) {
  if (batch.kind !== "i64" || batch.int96) return batch;
  const big = batch.values, w = new Int32Array(big.buffer, big.byteOffset, big.length * 2), n = big.length;
  let fits32 = true;
  for (let j = 0; j < n; j++) {
    const hi = w[2 * j + 1];
    if (!((hi > -2097152 && hi < 2097152) || (hi === -2097152 && w[2 * j] !== 0))) return batch;
    if (fits32 && hi !== w[2 * j] >> 31) fits32 = false;
  }
  if (fits32) {
    const narrow = new Int32Array(n);
    for (let j = 0; j < n; j++) narrow[j] = w[2 * j];
    return new ColumnBatch({ ...batch, kind: "i32", values: narrow, dictionary: null });
  }
  /* the same eight bytes per value, rewritten in place: a value read is replaced only after it is read */
  const f = new Float64Array(big.buffer, big.byteOffset, n);
  for (let j = 0; j < n; j++) f[j] = w[2 * j + 1] * TWO32 + (w[2 * j] >>> 0);
  return new ColumnBatch({ ...batch, kind: "f64", values: f, dictionary: null });
}
