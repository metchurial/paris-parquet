// The aggregation kernels (paris-kernels src/aggregate) as the engine runs a grouped aggregate: an instance of its
// own whose arena holds the groups, columns staged into it a call at a time, and the group records read back once the
// work is done. What a value means (an integer, a double, a decimal, text) is the column's AggDomain, which the engine
// derives from the column's type; how it is stored (a typed array, a column batch, dictionary codes, a plain array)
// is found here, per call, so a batch the page kernels did not decode is encoded and folded all the same.
//
// The kernels fold; turning a fold's state into PostgreSQL's value (bigint, numeric, a double) stays with the caller,
// as does choosing what to fold. A value the kernels cannot take as JS would (text that is not its bytes' own
// characters, a value of the wrong kind in a plain array) raises AggDecline, and the caller does the work in JS.

import { specNumberTransform } from "../../domain/predicates/index.js";
import { ColumnBatch, columnRowsOf, rowReader } from "../../domain/values/index.js";
import { KERNEL_STATUS, kernelInstance, kernelSays } from "./loader.js";

/** The folds (paris-kernels src/aggregate/aggregate.h Op). */
export const AGG_OP = Object.freeze({ nonNull: 0, sumNeumaier: 1, welford: 2, sumOrdered: 3, youngs: 4, sumExact: 5, sumSqExact: 6, min: 7, max: 8, distinct: 9, mode: 10 });
/** What a column's values mean (aggregate.h Domain). */
export const AGG_DOMAIN = Object.freeze({ int: 0, float: 1, dec: 2, text: 3, bool: 4 });
/** A fold's flags: real (float4) sums, and PostgreSQL's float order for min, max and mode. */
export const AGG_FOLD_SINGLE = 1, AGG_FOLD_TOTAL = 2;
/** A fold's state reports that an exact sum left 128 bits or a float sum overflowed: JS redoes the work. */
export const AGG_STATE_OVERFLOW = 1;
/** Hash buckets: a slice is a set of them. */
export const AGG_BUCKETS = 1024;
/** How a pass is sliced. */
export const AGG_SLICE = Object.freeze({ none: 0, groups: 1, values: 2 });

const AGG_STORE = { none: 0, i32: 1, i64: 2, f32: 3, f64: 4, i128: 5, bool: 6, view: 7, codes: 8 };
const AGG_TRANSFORM = { none: 0, multiply: 1, divide: 2, nanos: 3 };
/* Column (64 bytes), Spec (48), Feed (32), as aggregate.h lays them out; u32 fields */
const AGG_COL = { store: 0, domain: 1, values: 2, validity: 3, bytes: 4, bytesLo: 5, codeWidth: 6, dictStore: 7, dictValues: 8, dictBytes: 9, dictBytesLo: 10, dictN: 11, transform: 12, scale: 13 };
const AGG_SPEC = { nkeys: 0, keyDomains: 1, nfolds: 2, folds: 3, sliceMode: 4, sliceTable: 5, sliceK: 6, valueOnly: 7, recordBytes: 8, keyWords: 9, rDetail: 10, flags: 11, directMinLo: 12, directMinHi: 13, directN: 14 };
/** Feed (32 bytes, aggregate.h), as u32 fields: what the join kernels (join.js) stage too. */
export const AGG_FEED = { n: 0, sel: 1, selN: 2, keys: 3, args: 4, rDetail: 5, rRows: 6, gids: 7 };
/* Spec.flags: a join's key table, where a NULL key is in no group (aggregate.h kSpecJoin) */
const AGG_SPEC_JOIN = 1;
/* Sketch: rows[1024] u32, bytes[1024] f64, registers[65536] u8, heavy[256] {u64 hash, u32 count, u32 error}, index, then heavy_n */
const AGG_SKETCH = { rows: 0, bytes: 4096, registers: 12288, heavy: 77824, heavyN: 83968, nkeys: 83972, keyDomains: 83976, size: 84000 };
/* rows a call stages at most: what one call's inputs cost in the arena stays a few MB */
const AGG_CALL_ROWS = 1 << 18;
/* records read back per agg_gather */
const AGG_GATHER = 1 << 16;

/** A value the kernels cannot fold exactly as the JS fold would: the caller folds in JS instead. */
export class AggDecline extends Error {}
/** The aggregate's arena is full: the caller slices the work or refuses it with the numbers. */
export class AggFull extends Error {}

/**
 * A kernel status that is not ok, said where this wrapper decides on it (one line per call, never per value), and
 * the error the caller is told with: AggFull where there is no room (it slices the work, or refuses it with the
 * numbers), AggDecline otherwise (it does the work in JavaScript).
 * @param {string} kernel aggregate, join or order: whose instance it is (AggInstance.kernel)
 * @param {number} status a KERNEL_STATUS
 * @param {string} why with the call's sizes
 * @param {boolean} [full] whether the caller is told the arena is full
 * @returns {AggFull | AggDecline}
 */
export function kernelAggRefusal(kernel, status, why, full = status === KERNEL_STATUS.noMemory) {
  /* a full arena is how a large aggregate or join learns to slice its work: the expected path, so chatter, not a
     warning (the trace stays silent while off); a refusal with the numbers is said by the engine */
  kernelSays(kernel, status, why, full ? "the work is sliced, or refused with the numbers" : "JavaScript does this work", full);
  return full ? new AggFull(why) : new AggDecline(why);
}

/**
 * What a column's values mean to the kernels.
 * @typedef {object} AggDom
 * @property {number} domain AGG_DOMAIN
 * @property {number} [scale] a decimal's scale
 * @property {{kind: string, k: number} | null} [transform] how a stored integer becomes a temporal value's double
 * @property {boolean} [values] read the JS values the rows give, never their storage: the domain came from a SQL type,
 *   not from the column's own, so how a batch stores the column is not known to mean the domain
 */

/**
 * What a column of the page's type `spec` (src/page/infrastructure/parquet/types.js typeSpec) means to the kernels, or null where only JS
 * folds it: an integer or double the column holds as it is, a decimal, a date or time (the double its convert gives),
 * UTF-8 text, a boolean. Unsigned and half-float columns, INT96 timestamps, bytes and nested columns are JS's.
 * @param {any} spec
 * @returns {(AggDom & {precision?: number}) | null}
 */
export function aggDomOfSpec(spec) {
  if (!spec || spec.nested) return null;
  if (spec.kind === "string") return spec.utf8 ? { domain: AGG_DOMAIN.text } : null;
  if (spec.kind === "bool") return { domain: AGG_DOMAIN.bool };
  if (spec.kind === "temporal") {
    const t = specNumberTransform(spec);
    return t ? { domain: AGG_DOMAIN.float, transform: t } : null;
  }
  if (spec.kind !== "number") return null;
  if (spec.decimal) {
    const m = /decimal\((\d+),\s*(\d+)\)/.exec(spec.label || "");
    return m && +m[1] <= 38 ? { domain: AGG_DOMAIN.dec, scale: +m[2], precision: +m[1] } : null;
  }
  if (!spec.identity) return null;
  return spec.physical === "INT32" || spec.physical === "INT64" ? { domain: AGG_DOMAIN.int } : { domain: AGG_DOMAIN.float };
}

/** `len` bits of `src` from bit `at`, moved to start at bit 0. */
function aggBitsFrom(src, at, len) {
  const out = new Uint8Array(((len + 7) >> 3) + 1), s = at & 7, base = at >> 3, nb = (len + 7) >> 3;
  if (!s) out.set(src.subarray(base, Math.min(src.length, base + nb)));
  else for (let i = 0; i < nb; i++) out[i] = (((src[base + i] | 0) >> s) | ((src[base + i + 1] | 0) << (8 - s))) & 255;
  return out;
}

const AGG_UTF8_ENCODE = new TextEncoder();
/** Whether a JS string is its UTF-8 bytes' own text: no lone surrogates, no U+FFFD (which invalid bytes decode to). */
function aggStringExact(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xd800) continue;
    if (c === 0xfffd || c === 0xfeff && i === 0) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

/** A decimal's text at `scale` digits as its unscaled integer, or null when it has more digits than the scale. */
function aggUnscaled(text, scale) {
  const t = String(text), neg = t.startsWith("-"), body = neg ? t.slice(1) : t;
  const dot = body.indexOf(".");
  const ip = dot < 0 ? body : body.slice(0, dot), fp = dot < 0 ? "" : body.slice(dot + 1);
  if (fp.length > scale && /[^0]/.test(fp.slice(scale))) return null;
  if (!/^\d*$/.test(ip) || !/^\d*$/.test(fp)) return null;
  const u = BigInt((ip || "0") + (fp + "0".repeat(scale)).slice(0, scale));
  return neg ? -u : u;
}

/**
 * Where rows [a, a + len) of a column come from: a typed array, a column batch (one segment), or plain values.
 * @returns {{kind: string, values?: any, batch?: ColumnBatch, at: number, read?: (i: number) => any}}
 */
function aggSourceOf(rows, a, len, valuesOnly) {
  if (rows instanceof Float64Array || rows instanceof Float32Array || rows instanceof Int32Array) return { kind: "typed", values: rows, at: a };
  const cr = columnRowsOf(rows);
  if (cr && valuesOnly) return { kind: "values", at: a, read: cr.reader() };
  if (cr) {
    const seg = cr.find(a);
    if (seg && a + len <= seg.start + seg.to - seg.from) {
      const at = seg.from + a - seg.start, src = seg.source;
      if (src instanceof ColumnBatch) {
        if (!src.lists && !src.int96) return { kind: "batch", batch: src, at };
      } else if (src instanceof Float64Array || src instanceof Float32Array || src instanceof Int32Array) return { kind: "typed", values: src, at };
    }
    const read = cr.reader();
    return { kind: "values", at: a, read };
  }
  return { kind: "values", at: a, read: (i) => rows[i] };
}

/** Where a column's segments start, so no call spans two. */
export function aggCuts(cuts, rows, n) {
  const cr = columnRowsOf(rows);
  if (cr) for (const s of cr.segments) if (s.start > 0 && s.start < n) cuts.add(s.start);
}

/**
 * One aggregate's kernel instance: its arena holds every group of the grouping sets it runs, and is given back when
 * dropped. The blocks a call stages its inputs in come from the instance's free lists (agg_block), so nothing a call
 * allocates outlives it except the tables it grew.
 */
export class AggInstance {
  /** @param {import("./arena.js").KernelArena} arena */
  constructor(arena) {
    this.arena = arena;
    this.ex = arena.exports;
    this.blocks = [];
    /* whose instance it is, for the trace's lines: a join's and a ranking's set their own */
    this.kernel = "aggregate";
  }

  /**
   * An instance whose arena may hold `ceiling` bytes, or null where the kernels cannot run.
   * @param {number} ceiling
   * @returns {AggInstance | null}
   */
  static open(ceiling) {
    const arena = kernelInstance(ceiling);
    return arena ? new AggInstance(arena) : null;
  }

  /** @returns {number} bytes the arena holds now (its high-water mark: freed blocks stay with it) */
  used() { return this.arena.used(); }

  /** @returns {number} the most the arena may hold */
  capacity() { return this.arena.capacity(); }

  /** Empties the instance for the next aggregate or slice, keeping the memory it grew. */
  reset() { this.ex.agg_reset(); this.blocks = []; }

  /** A block for this call; released by unstage(). */
  block(bytes) {
    const n = Math.max(16, bytes);
    const p = this.ex.agg_block(n) >>> 0;
    if (!p) throw kernelAggRefusal(this.kernel, KERNEL_STATUS.noMemory, "the arena cannot hold a call's inputs, " + n + " bytes asked of " + this.capacity());
    this.blocks.push([p, n]);
    return p;
  }

  /** Copies a typed array's bytes into a block. */
  put(view) {
    const u8 = view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const p = this.block(u8.byteLength);
    this.arena.u8().set(u8, p);
    return p;
  }

  unstage() {
    for (const [p, n] of this.blocks) this.ex.agg_unblock(p, n);
    this.blocks = [];
  }
}

/**
 * Writes rows [a, a + len) of a column as a Column descriptor at `d`.
 * @param {AggInstance} inst
 * @param {number} d where the descriptor goes
 * @param {any} rows the column's rows
 * @param {AggDom} dom
 * @param {number} a
 * @param {number} len
 */
export function aggStageColumn(inst, d, rows, dom, a, len) {
  const src = aggSourceOf(rows, a, len, !!dom.values);
  const u32 = () => inst.arena.u32(), i = d >> 2;
  const set = (field, v) => { u32()[i + AGG_COL[field]] = v >>> 0; };
  inst.arena.u8().fill(0, d, d + 64);
  set("domain", dom.domain);
  set("scale", dom.scale || 0);
  const putTransform = () => {
    const t = dom.transform;
    if (!t || t.kind === "none") return;
    set("transform", AGG_TRANSFORM[t.kind]);
    new Float64Array(inst.arena.memory.buffer, d + 56, 1)[0] = t.k || 0;
  };
  if (src.kind === "typed") {
    const v = src.values, store = v instanceof Float64Array ? "f64" : v instanceof Float32Array ? "f32" : "i32";
    if (dom.domain === AGG_DOMAIN.text || dom.domain === AGG_DOMAIN.bool) throw new AggDecline("numbers where the column holds " + (dom.domain === AGG_DOMAIN.text ? "text" : "booleans"));
    set("store", AGG_STORE[store]);
    set("values", inst.put(v.subarray(src.at, src.at + len)));
    return;
  }
  if (src.kind === "batch") {
    const b = src.batch, at = src.at;
    if (b.validity) set("validity", inst.put(aggBitsFrom(b.validity, at, len)));
    switch (b.kind) {
      case "i32": case "f32": case "f64": case "i64": {
        if (dom.domain === AGG_DOMAIN.text || dom.domain === AGG_DOMAIN.bool) throw new AggDecline("numbers where the column holds other values");
        set("store", AGG_STORE[b.kind]);
        set("values", inst.put(b.values.subarray(at, at + len)));
        if (b.kind === "i32" || b.kind === "i64") putTransform();
        return;
      }
      case "i128":
        if (dom.domain !== AGG_DOMAIN.dec) throw new AggDecline("a decimal batch where the column is not one");
        set("store", AGG_STORE.i128);
        set("values", inst.put(b.values.subarray(2 * at, 2 * (at + len))));
        return;
      case "bool":
        if (dom.domain !== AGG_DOMAIN.bool) throw new AggDecline("booleans where the column holds other values");
        set("store", AGG_STORE.bool);
        set("values", inst.put(aggBitsFrom(b.values, at, len)));
        return;
      case "view": {
        if (dom.domain !== AGG_DOMAIN.text) throw new AggDecline("bytes where the column is not text");
        set("store", AGG_STORE.view);
        aggStageViews(inst, b, at, len, (p, lo) => { set("values", p.views); set("bytes", p.bytes); set("bytesLo", lo); });
        return;
      }
      case "codes": {
        const dict = b.dictionary;
        if (dom.domain !== AGG_DOMAIN.text || !dict || dict.kind !== "view") throw new AggDecline("codes over a dictionary the kernels do not read");
        set("store", AGG_STORE.codes);
        const w = b.values.BYTES_PER_ELEMENT;
        set("codeWidth", w);
        set("values", inst.put(b.values.subarray(at, at + len)));
        set("dictStore", AGG_STORE.view);
        set("dictN", dict.length);
        aggStageViews(inst, dict, 0, dict.length, (p, lo) => { set("dictValues", p.views); set("dictBytes", p.bytes); set("dictBytesLo", lo); });
        return;
      }
      default:
        throw new AggDecline("a batch of kind " + b.kind);
    }
  }
  /* plain values: encoded here as the domain says, the way the page kernels would have written them */
  const read = src.read, valid = new Uint8Array(((len + 7) >> 3) + 1);
  let nulls = 0;
  if (dom.domain === AGG_DOMAIN.text) {
    /* each text written where its view says: an ASCII text (the common case) straight from its char codes, anything
       else through TextEncoder; the out-of-line bytes grow by doubling */
    const views = new Uint8Array(16 * len), w = new DataView(views.buffer);
    let out = new Uint8Array(1024), used = 0;
    for (let j = 0; j < len; j++) {
      const v = read(a + j);
      if (v === null || v === undefined) { nulls++; continue; }
      if (typeof v !== "string") throw new AggDecline("a value that is not text as its bytes say");
      let or = 0;
      for (let k = 0; k < v.length; k++) or |= v.charCodeAt(k);
      let bytes = null, n = v.length;
      if (or >= 128) {
        if (!aggStringExact(v)) throw new AggDecline("a value that is not text as its bytes say");
        bytes = AGG_UTF8_ENCODE.encode(v);
        n = bytes.length;
      }
      valid[j >> 3] |= 1 << (j & 7);
      w.setUint32(16 * j, n, true);
      let to = views, at = 16 * j + 4;
      if (n > 12) {
        if (used + n > out.length) { const grown = new Uint8Array(Math.max(2 * out.length, used + n)); grown.set(out.subarray(0, used)); out = grown; }
        w.setUint32(16 * j + 8, used, true);
        to = out;
        at = used;
        used += n;
      }
      if (bytes) to.set(bytes, at);
      else for (let k = 0; k < n; k++) to[at + k] = v.charCodeAt(k);
      if (n > 12) views.set(out.subarray(at, at + 4), 16 * j + 4);
    }
    out = out.subarray(0, Math.max(1, used));
    set("store", AGG_STORE.view);
    set("values", inst.put(views));
    set("bytes", inst.put(out));
    set("bytesLo", 0);
    if (nulls) set("validity", inst.put(valid));
    return;
  }
  if (dom.domain === AGG_DOMAIN.float) {
    /* written straight into the arena, where the kernel reads them: a column of millions is not held twice */
    const p = inst.block(8 * Math.max(1, len)), values = new Float64Array(inst.arena.memory.buffer, p, len);
    values.fill(0);
    for (let j = 0; j < len; j++) {
      const v = read(a + j);
      if (v === null || v === undefined) { nulls++; continue; }
      if (typeof v !== "number") throw new AggDecline("a value that is not a number");
      values[j] = v;
      valid[j >> 3] |= 1 << (j & 7);
    }
    set("store", AGG_STORE.f64);
    set("values", p);
    if (nulls) set("validity", inst.put(valid));
    return;
  }
  let store, values;
  if (dom.domain === AGG_DOMAIN.int) {
    values = new BigInt64Array(len);
    store = "i64";
    /* a JS number is written as its two 32-bit halves, which costs no BigInt per value */
    const halves = new Int32Array(values.buffer);
    for (let j = 0; j < len; j++) {
      const v = read(a + j);
      if (v === null || v === undefined) { nulls++; continue; }
      if (typeof v === "number" && Number.isSafeInteger(v)) {
        const hi = Math.floor(v / 4294967296);
        halves[2 * j] = v - hi * 4294967296;
        halves[2 * j + 1] = hi;
      } else if (typeof v === "bigint") {
        if (v !== BigInt.asIntN(64, v)) throw new AggDecline("an integer past 64 bits");
        values[j] = v;
      } else throw new AggDecline("a value that is not an integer");
      valid[j >> 3] |= 1 << (j & 7);
    }
  } else if (dom.domain === AGG_DOMAIN.dec) {
    values = new BigInt64Array(2 * len);
    store = "i128";
    const scale = dom.scale || 0;
    for (let j = 0; j < len; j++) {
      const v = read(a + j);
      if (v === null || v === undefined) { nulls++; continue; }
      const u = typeof v === "bigint" ? v * 10n ** BigInt(scale) : typeof v === "string" || (typeof v === "number" && Number.isSafeInteger(v)) ? aggUnscaled(v, scale) : null;
      if (u === null || u !== BigInt.asIntN(128, u)) throw new AggDecline("a decimal the column's scale does not hold");
      values[2 * j] = BigInt.asIntN(64, u);
      values[2 * j + 1] = BigInt.asIntN(64, u >> 64n);
      valid[j >> 3] |= 1 << (j & 7);
    }
  } else {
    values = new Uint8Array(((len + 7) >> 3) + 1);
    store = "bool";
    for (let j = 0; j < len; j++) {
      const v = read(a + j);
      if (v === null || v === undefined) { nulls++; continue; }
      if (typeof v !== "boolean") throw new AggDecline("a value that is not a boolean");
      if (v) values[j >> 3] |= 1 << (j & 7);
      valid[j >> 3] |= 1 << (j & 7);
    }
  }
  set("store", AGG_STORE[store]);
  set("values", inst.put(values));
  if (nulls) set("validity", inst.put(valid));
}

/** Copies views [at, at + len) of a view batch and the out-of-line bytes they point into. */
function aggStageViews(inst, b, at, len, done) {
  const v = b.values, w = new Uint32Array(v.buffer, v.byteOffset + 16 * at, 4 * len);
  let lo = 0xffffffff, hi = 0;
  if (b.bytes && b.bytes.length) {
    for (let j = 0; j < len; j++) {
      const n = w[4 * j];
      if (n > 12) { const off = w[4 * j + 2]; if (off < lo) lo = off; if (off + n > hi) hi = off + n; }
    }
  }
  const views = inst.put(new Uint8Array(v.buffer, v.byteOffset + 16 * at, 16 * len));
  const bytes = hi > lo ? inst.put(b.bytes.subarray(lo, hi)) : 0;
  done({ views, bytes }, hi > lo ? lo : 0);
}

/**
 * One grouped aggregate in an AggInstance.
 * @typedef {object} AggSpec
 * @property {AggDom[]} keys
 * @property {{op: number, dom: AggDom, flags?: number}[]} folds
 * @property {{mode: number, table: Uint16Array, k: number, valueOnly?: boolean} | null} [slice]
 * @property {{min: bigint, n: number} | null} [direct] a single integer key's values (as the footer bounds them) find
 *   their group by value - min among n ids, with no hashing; a value outside is hashed as any other
 * @property {number} [callRows] rows one call stages at most (AGG_CALL_ROWS when not given)
 * @property {boolean} [join] a join's key table: a row whose key has a NULL is in no group, as SQL's NULL never
 *   equals another
 */

export class KernelAgg {
  /**
   * @param {AggInstance} inst
   * @param {AggSpec} spec
   */
  constructor(inst, spec) {
    this.inst = inst;
    this.spec = spec;
    const ex = inst.ex, arena = inst.arena;
    const nk = spec.keys.length, nf = spec.folds.length;
    /* the spec and its folds live as long as the aggregate: from the arena, not a staging block */
    const d = arena.alloc(64 + 4 * Math.max(1, nk) + 16 * Math.max(1, nf) + 2 * AGG_BUCKETS, 16);
    if (!d) throw kernelAggRefusal(inst.kernel, KERNEL_STATUS.noMemory, "the aggregate's arena cannot hold its description");
    const kd = d + 64, fd = kd + 4 * Math.max(1, nk), st = fd + 16 * Math.max(1, nf);
    const u32 = arena.u32(), i = d >> 2;
    u32.fill(0, i, i + 16);
    if (spec.direct && spec.direct.n > 0) {
      const lo = BigInt.asUintN(64, spec.direct.min);
      u32[i + AGG_SPEC.directMinLo] = Number(lo & 0xffffffffn);
      u32[i + AGG_SPEC.directMinHi] = Number(lo >> 32n);
      u32[i + AGG_SPEC.directN] = spec.direct.n;
    }
    u32[i + AGG_SPEC.nkeys] = nk;
    if (spec.join) u32[i + AGG_SPEC.flags] = AGG_SPEC_JOIN;
    u32[i + AGG_SPEC.keyDomains] = kd;
    u32[i + AGG_SPEC.nfolds] = nf;
    u32[i + AGG_SPEC.folds] = fd;
    spec.keys.forEach((k, j) => { u32[(kd >> 2) + j] = k.domain; });
    spec.folds.forEach((f, j) => { const b = (fd >> 2) + 4 * j; u32[b] = f.op; u32[b + 1] = f.dom ? f.dom.domain : 0; u32[b + 2] = f.flags || 0; u32[b + 3] = 0; });
    const slice = spec.slice;
    if (slice && slice.mode) {
      new Uint16Array(arena.memory.buffer, st, AGG_BUCKETS).set(slice.table);
      u32[i + AGG_SPEC.sliceMode] = slice.mode;
      u32[i + AGG_SPEC.sliceTable] = st;
      u32[i + AGG_SPEC.sliceK] = slice.k;
      u32[i + AGG_SPEC.valueOnly] = slice.valueOnly ? 1 : 0;
    }
    this.ptr = ex.agg_create(d) >>> 0;
    if (!this.ptr) throw kernelAggRefusal(inst.kernel, KERNEL_STATUS.noMemory, "the aggregate's arena cannot hold its tables, " + nk + " keys and " + nf + " folds");
    const v = arena.u32();
    this.record = v[i + AGG_SPEC.recordBytes];
    this.keyWords = v[i + AGG_SPEC.keyWords];
    this.foldAt = spec.folds.map((_f, j) => v[(fd >> 2) + 4 * j + 3]);
    /* the record's layout before the folds, as agg_create lays it out */
    const singleText = nk === 1 && spec.keys[0].domain === AGG_DOMAIN.text;
    this.rowsAt = this.keyWords * 8 + (singleText ? 8 : 0);
    let at = (this.rowsAt + 4 + 7) & ~7;
    this.repAt = spec.keys.map((k) => { if (k.domain !== AGG_DOMAIN.float) return 0; const r = at; at += 8; return r; });
    this.keyWordAt = [];
    let w = 0;
    for (const k of spec.keys) { this.keyWordAt.push(w); if (!singleText) w += k.domain === AGG_DOMAIN.dec ? 2 : 1; }
    this.singleText = singleText;
    this.rows = 0;
    this.sliceK = slice && slice.mode ? slice.k : 0;
    /* rows a call stages: a join's key table works in a smaller arena than an aggregate's, so it stages fewer at a time */
    this.callRows = spec.callRows || AGG_CALL_ROWS;
    /* a mode is the best of its (group, value) counts only once they are settled into the group's record */
    this.unsettled = spec.folds.some((f) => f.op === AGG_OP.mode);
  }

  /**
   * Folds rows [0, n) of the columns (only those in `index`, ascending, when it is given).
   * @param {any[]} keyRows each key column's rows
   * @param {(any | null)[]} foldRows each fold's column's rows (null for a fold that reads none)
   * @param {number} n
   * @param {Int32Array | Uint32Array | number[] | null} index
   * @param {Uint32Array} [gids] filled in at each row taken: its group, or 0xffffffff where it is in none (a NULL key of
   *   a join, a key of another slice, a key a lookup did not find)
   * @param {AggDom[]} [keyDoms] how this call's key columns are stored, where it differs from the spec's (a join's two
   *   sides: an integer column on one side, a double column on the other, both keyed as doubles)
   * @returns {number} rows folded (those of this slice)
   */
  feed(keyRows, foldRows, n, index, gids, keyDoms) {
    const cuts = new Set([0, n]);
    for (const r of keyRows) aggCuts(cuts, r, n);
    for (const r of foldRows) if (r) aggCuts(cuts, r, n);
    const bounds = [...cuts].sort((x, y) => x - y);
    let folded = 0, ix = 0;
    for (let s = 0; s + 1 < bounds.length; s++) {
      for (let a = bounds[s]; a < bounds[s + 1]; a += this.callRows) {
        const len = Math.min(this.callRows, bounds[s + 1] - a);
        let sel = null;
        if (index) {
          const from = ix;
          while (ix < index.length && index[ix] < a + len) ix++;
          if (ix === from) continue;
          sel = new Uint32Array(ix - from);
          for (let j = from; j < ix; j++) sel[j - from] = index[j] - a;
        }
        folded += this.call(keyRows, foldRows, a, len, sel, gids, keyDoms);
      }
    }
    this.rows += folded;
    if (this.spec.folds.some((f) => f.op === AGG_OP.mode)) this.unsettled = true;
    return folded;
  }

  call(keyRows, foldRows, a, len, sel, gids, keyDoms) {
    const inst = this.inst, ex = inst.ex, spec = this.spec;
    try {
      const nk = spec.keys.length, nf = spec.folds.length;
      const keys = inst.block(64 * Math.max(1, nk)), args = inst.block(64 * Math.max(1, nf)), f = inst.block(32);
      for (let k = 0; k < nk; k++) aggStageColumn(inst, keys + 64 * k, keyRows[k], (keyDoms || spec.keys)[k], a, len);
      for (let j = 0; j < nf; j++) {
        if (foldRows[j]) aggStageColumn(inst, args + 64 * j, foldRows[j], spec.folds[j].dom, a, len);
        else inst.arena.u8().fill(0, args + 64 * j, args + 64 * j + 64);
      }
      const selAt = sel ? inst.put(sel) : 0;
      const u32 = inst.arena.u32(), i = f >> 2;
      u32.fill(0, i, i + 8);
      u32[i + AGG_FEED.n] = len;
      u32[i + AGG_FEED.sel] = selAt;
      u32[i + AGG_FEED.selN] = sel ? sel.length : 0;
      u32[i + AGG_FEED.keys] = keys;
      u32[i + AGG_FEED.args] = args;
      const taken = sel ? sel.length : len, out = gids ? inst.block(4 * taken) : 0;
      u32[i + AGG_FEED.gids] = out;
      const status = ex.agg_feed(this.ptr, f);
      if (status === KERNEL_STATUS.noMemory) throw kernelAggRefusal(inst.kernel, status, "the aggregate's arena is full, " + len + " rows fed, " + inst.used() + " bytes held");
      if (status === KERNEL_STATUS.decline) throw kernelAggRefusal(inst.kernel, status, "text the kernels cannot take as JS reads it, in " + len + " rows");
      if (status !== KERNEL_STATUS.ok) throw kernelAggRefusal(inst.kernel, status, "agg_feed refused " + len + " rows", false);
      if (gids) {
        const got = new Uint32Array(inst.arena.memory.buffer, out, taken);
        if (sel) for (let j = 0; j < taken; j++) gids[a + sel[j]] = got[j];
        else gids.set(got, a);
      }
      return inst.arena.u32()[i + AGG_FEED.rRows];
    } finally {
      inst.unstage();
    }
  }

  /**
   * Moves a value-sliced aggregate to slice `k`; every slice after the first adds no groups and folds only distinct
   * and mode values.
   * @param {number} k
   */
  setSlice(k) { this.sliceK = k; this.inst.ex.agg_slice(this.ptr, k, k > 0 ? 1 : 0); }

  /**
   * Whether calls from now on may add groups: a join's probe only looks keys up, so a key the build side did not have
   * is in no group and the table does not grow.
   * @param {boolean} on
   */
  lookupOnly(on) { this.inst.ex.agg_slice(this.ptr, this.sliceK, on ? 1 : 0); }

  /** Settles a value slice: modes take what it counted, and its (group, value) tables are emptied. */
  settle() {
    if (this.inst.ex.agg_settle(this.ptr) !== KERNEL_STATUS.ok) throw kernelAggRefusal(this.inst.kernel, KERNEL_STATUS.noMemory, "the aggregate's arena is full, settling a slice of " + this.groups() + " groups");
    this.unsettled = false;
  }

  /** @returns {number} the groups made so far */
  groups() { return this.inst.ex.agg_groups(this.ptr) >>> 0; }

  /** @returns {number} the group of a single key's NULL, or -1 */
  nullGroup() { const g = this.inst.ex.agg_null_group(this.ptr) >>> 0; return g === 0xffffffff ? -1 : g; }

  /**
   * Reads `width` bytes at `offset` of every record, handing each chunk to `each(u8, base, from, n)` where record
   * from + j starts at base + j * width in u8.
   */
  gather(offset, width, each) {
    if (this.unsettled) this.settle();
    const inst = this.inst, total = this.groups();
    for (let from = 0; from < total; from += AGG_GATHER) {
      const n = Math.min(AGG_GATHER, total - from);
      try {
        const out = inst.block(n * width);
        inst.ex.agg_gather(this.ptr, offset, width, from, n, out);
        each(inst.arena.u8(), out, from, n);
      } finally {
        inst.unstage();
      }
    }
  }

  /** @returns {Uint32Array} each group's rows */
  rowCounts() { return this.u32At(this.rowsAt); }

  /** @returns {Uint32Array} a u32 of every record at `offset` */
  u32At(offset) {
    const out = new Uint32Array(this.groups());
    this.gather(offset, 4, (u8, base, from, n) => { out.set(new Uint32Array(u8.buffer, base, n), from); });
    return out;
  }

  /** @returns {Float64Array} a double of every record at `offset` */
  f64At(offset) {
    const out = new Float64Array(this.groups());
    this.gather(offset, 8, (u8, base, from, n) => { out.set(new Float64Array(u8.buffer, base, n), from); });
    return out;
  }

  /** @returns {BigInt64Array} the 128-bit integer of every record at `offset`, as low and high words */
  i128At(offset) {
    const out = new BigInt64Array(2 * this.groups());
    this.gather(offset, 16, (u8, base, from, n) => { out.set(new BigInt64Array(u8.buffer, base, 2 * n), 2 * from); });
    return out;
  }

  /**
   * The value a min, max or mode fold keeps (its state at `offset`: u32 has-or-count, u32 len, u32 ptr, pad, i128), for
   * every group, as a column batch of `dom`: absent where there is none. Nothing becomes a JS value until a row is read.
   * @param {number} offset
   * @param {AggDom} dom
   * @returns {ColumnBatch}
   */
  valueBatch(offset, dom) {
    const G = this.groups(), out = new AggBatchOut(dom, G);
    this.gather(offset, 32, (u8, base, from, n) => {
      const w = new Uint32Array(u8.buffer, base, 8 * n), w32 = new Int32Array(u8.buffer, base, 8 * n), f = new Float64Array(u8.buffer, base, 4 * n);
      for (let j = 0; j < n; j++) {
        const g = from + j;
        if (!w[8 * j]) out.absent(g);
        else if (dom.domain === AGG_DOMAIN.text) out.text(g, u8, w[8 * j + 2], w[8 * j + 1]);
        else if (dom.domain === AGG_DOMAIN.float) out.f64[g] = f[4 * j + 2];
        else out.words(g, w32, 8 * j + 4);
      }
    });
    return out.batch();
  }

  /**
   * Key k of every group as a column batch (the NULL group absent): an integer key as int64, a double as float64, a
   * decimal as int128 at its scale, a boolean as bits, text as views over bytes copied out of the arena, or a multi-column
   * key's interned text as codes into those views.
   * @param {number} k
   * @returns {ColumnBatch}
   */
  keyBatch(k) {
    const dom = this.spec.keys[k], G = this.groups(), inst = this.inst;
    const multi = this.spec.keys.length > 1, maskAt = (this.keyWords - 1) * 8;
    let out;
    if (this.singleText) {
      out = new AggBatchOut(dom, G);
      this.gather(0, 8, (u8, base, from, n) => {
        const w = new Uint32Array(u8.buffer, base, 2 * n);
        for (let j = 0; j < n; j++) out.text(from + j, u8, w[2 * j], w[2 * j + 1]);
      });
    } else if (dom.domain === AGG_DOMAIN.text) {
      /* interned ids, dense from 0: the codes of a dictionary of each id's text, read once per id */
      out = new AggBatchOut(dom, G, true);
      const codes = out.codes;
      let ids = 0;
      this.gather(this.keyWordAt[k] * 8, 8, (u8, base, from, n) => {
        const w = new Uint32Array(u8.buffer, base, 2 * n);
        for (let j = 0; j < n; j++) { const id = w[2 * j]; codes[from + j] = id; if (id >= ids) ids = id + 1; }
      });
      const dict = new AggBatchOut(dom, ids), pair = inst.block(8);
      try {
        for (let id = 0; id < ids; id++) {
          inst.ex.agg_interned(this.ptr, k, id, pair);
          const pw = inst.arena.u32();
          dict.text(id, inst.arena.u8(), pw[pair >> 2], pw[(pair >> 2) + 1]);
        }
      } finally {
        inst.unstage();
      }
      out.dictionary = dict.batch();
    } else {
      out = new AggBatchOut(dom, G);
      const at = dom.domain === AGG_DOMAIN.float ? this.repAt[k] : this.keyWordAt[k] * 8, width = dom.domain === AGG_DOMAIN.dec ? 16 : 8;
      this.gather(at, width, (u8, base, from, n) => {
        if (dom.domain === AGG_DOMAIN.float) out.f64.set(new Float64Array(u8.buffer, base, n), from);
        else if (dom.domain === AGG_DOMAIN.bool) { const w32 = new Int32Array(u8.buffer, base, 2 * n); for (let j = 0; j < n; j++) out.words(from + j, w32, 2 * j); }
        else out.w32.set(new Int32Array(u8.buffer, base, (width / 4) * n), (width / 4) * from);
      });
    }
    /* NULL keys: a single key's NULL group, or the null mask of a multi-column key */
    if (!multi) { const g = this.nullGroup(); if (g >= 0) out.absent(g); }
    else {
      const bit = BigInt(k);
      this.gather(maskAt, 8, (u8, base, from, n) => { const b = new BigInt64Array(u8.buffer, base, n); for (let j = 0; j < n; j++) if ((b[j] >> bit) & 1n) out.absent(from + j); });
    }
    return out.batch();
  }

  /** @returns {any[]} keyBatch's values as JS values, every group's (the NULL group's null included) */
  keyValues(k) { return aggValues(this.keyBatch(k)); }
}

/**
 * A column batch being filled a group at a time from the arena, in the representation a domain's values have once
 * read: int64, float64, int128 at a scale, bits, or 16-byte views whose longer text is copied into a bytes area of its
 * own (as the page kernels lay views out: length, the first four bytes, the offset), since the arena goes with the
 * aggregate.
 */
class AggBatchOut {
  /**
   * @param {AggDom} dom
   * @param {number} n
   * @param {boolean} [codes] the rows are codes into a dictionary (set later) rather than values
   */
  constructor(dom, n, codes) {
    this.dom = dom;
    this.n = n;
    this.validity = null;
    this.codes = codes ? new Uint32Array(n) : null;
    this.dictionary = null;
    const d = codes ? -1 : dom.domain;
    this.f64 = d === AGG_DOMAIN.float ? new Float64Array(n) : null;
    this.i64 = d === AGG_DOMAIN.int || d === AGG_DOMAIN.dec ? new BigInt64Array(d === AGG_DOMAIN.dec ? 2 * n : n) : null;
    this.w32 = this.i64 ? new Int32Array(this.i64.buffer) : null;
    this.bits = d === AGG_DOMAIN.bool ? new Uint8Array((n + 7) >> 3) : null;
    this.views = d === AGG_DOMAIN.text ? new Uint8Array(16 * n) : null;
    this.v32 = this.views ? new Uint32Array(this.views.buffer) : null;
    this.bytes = d === AGG_DOMAIN.text ? new Uint8Array(1024) : null;
    this.used = 0;
  }

  /** Group g has no value. */
  absent(g) {
    if (!this.validity) { this.validity = new Uint8Array((this.n + 7) >> 3); this.validity.fill(255); }
    this.validity[g >> 3] &= ~(1 << (g & 7));
  }

  /** Group g's integer, decimal or boolean from the 32-bit words of `src` at `at`, lowest first (no BigInt made). */
  words(g, src, at) {
    const d = this.dom.domain, dst = this.w32;
    if (d === AGG_DOMAIN.int) { dst[2 * g] = src[at]; dst[2 * g + 1] = src[at + 1]; }
    else if (d === AGG_DOMAIN.dec) { for (let k = 0; k < 4; k++) dst[4 * g + k] = src[at + k]; }
    else if (src[at] | src[at + 1]) this.bits[g >> 3] |= 1 << (g & 7);
  }

  /** Group g's text: `len` bytes at `at` of `u8` (copied a byte at a time: most keys are short, and a subarray costs more). */
  text(g, u8, at, len) {
    const slot = 16 * g, v = this.views;
    this.v32[4 * g] = len;
    if (len <= 12) { for (let k = 0; k < len; k++) v[slot + 4 + k] = u8[at + k]; return; }
    for (let k = 0; k < 4; k++) v[slot + 4 + k] = u8[at + k];
    if (this.used + len > this.bytes.length) {
      const grown = new Uint8Array(Math.max(2 * this.bytes.length, this.used + len));
      grown.set(this.bytes.subarray(0, this.used));
      this.bytes = grown;
    }
    const b = this.bytes, off = this.used;
    for (let k = 0; k < len; k++) b[off + k] = u8[at + k];
    this.v32[4 * g + 2] = off;
    this.used += len;
  }

  /** @returns {ColumnBatch} */
  batch() {
    const n = this.n, validity = this.validity;
    if (this.codes) return new ColumnBatch({ kind: "codes", length: n, values: this.codes, validity, dictionary: this.dictionary });
    switch (this.dom.domain) {
      case AGG_DOMAIN.float: return new ColumnBatch({ kind: "f64", length: n, values: this.f64, validity });
      case AGG_DOMAIN.int: return new ColumnBatch({ kind: "i64", length: n, values: this.i64, validity });
      case AGG_DOMAIN.dec: return new ColumnBatch({ kind: "i128", length: n, values: this.i64, validity, scale: this.dom.scale || 0 });
      case AGG_DOMAIN.bool: return new ColumnBatch({ kind: "bool", length: n, values: this.bits, validity });
      default: return new ColumnBatch({ kind: "view", length: n, values: this.views, validity, bytes: this.bytes.slice(0, this.used) });
    }
  }
}

/** Every row of a batch the aggregate read back, as the JS values the JS fold gives (null where absent). */
function aggValues(batch) {
  const read = rowReader(batch, null, { text: true }), out = new Array(batch.length);
  for (let g = 0; g < out.length; g++) out[g] = read(g);
  return out;
}

/**
 * Phase K's sketch over keys alone (the memo's section 5, phase K item 3): per hash bucket its rows, key bytes and a
 * distinct estimate; the heaviest keys.
 */
export class KernelSketch {
  /**
   * @param {AggInstance} inst
   * @param {AggDom[]} keys
   */
  constructor(inst, keys) {
    this.inst = inst;
    this.keys = keys;
    const arena = inst.arena;
    this.ptr = arena.alloc(AGG_SKETCH.size + 4 * Math.max(1, keys.length), 16);
    if (!this.ptr) throw kernelAggRefusal(inst.kernel, KERNEL_STATUS.noMemory, "the arena cannot hold a sketch, " + AGG_SKETCH.size + " bytes asked");
    arena.u8().fill(0, this.ptr, this.ptr + AGG_SKETCH.size);
    const kd = this.ptr + AGG_SKETCH.size, u32 = arena.u32();
    keys.forEach((k, j) => { u32[(kd >> 2) + j] = k.domain; });
    u32[(this.ptr + AGG_SKETCH.nkeys) >> 2] = keys.length;
    u32[(this.ptr + AGG_SKETCH.keyDomains) >> 2] = kd;
    this.rowsSeen = 0;
  }

  /** Adds rows [0, n) (those in `index` when given) of the key columns. */
  feed(keyRows, n, index) {
    const cuts = new Set([0, n]);
    for (const r of keyRows) aggCuts(cuts, r, n);
    const bounds = [...cuts].sort((x, y) => x - y);
    const inst = this.inst;
    let ix = 0;
    for (let s = 0; s + 1 < bounds.length; s++) {
      for (let a = bounds[s]; a < bounds[s + 1]; a += AGG_CALL_ROWS) {
        const len = Math.min(AGG_CALL_ROWS, bounds[s + 1] - a);
        let sel = null;
        if (index) {
          const from = ix;
          while (ix < index.length && index[ix] < a + len) ix++;
          if (ix === from) continue;
          sel = new Uint32Array(ix - from);
          for (let j = from; j < ix; j++) sel[j - from] = index[j] - a;
        }
        try {
          const keys = inst.block(64 * Math.max(1, this.keys.length)), f = inst.block(32);
          for (let k = 0; k < this.keys.length; k++) aggStageColumn(inst, keys + 64 * k, keyRows[k], this.keys[k], a, len);
          const selAt = sel ? inst.put(sel) : 0;
          const u32 = inst.arena.u32(), i = f >> 2;
          u32.fill(0, i, i + 8);
          u32[i + AGG_FEED.n] = len;
          u32[i + AGG_FEED.sel] = selAt;
          u32[i + AGG_FEED.selN] = sel ? sel.length : 0;
          u32[i + AGG_FEED.keys] = keys;
          const status = inst.ex.agg_sketch(this.ptr, f);
          if (status === KERNEL_STATUS.decline) throw kernelAggRefusal(inst.kernel, status, "text the kernels cannot hash as JS reads it, in " + len + " rows");
          if (status !== KERNEL_STATUS.ok) throw kernelAggRefusal(inst.kernel, status, "agg_sketch refused " + len + " rows", true);
          this.rowsSeen += sel ? sel.length : len;
        } finally {
          inst.unstage();
        }
      }
    }
  }

  /**
   * What the sketch saw: per bucket the rows, the key bytes and an estimate of the distinct keys (HyperLogLog over the
   * bucket's 64 registers, linear counting while registers are empty), and the heavy keys' counts.
   * @returns {{rows: Uint32Array, bytes: Float64Array, distinct: Float64Array, heavy: {hash: bigint, count: number, error: number}[]}}
   */
  read() {
    const arena = this.inst.arena, p = this.ptr, buf = arena.memory.buffer;
    const rows = new Uint32Array(AGG_BUCKETS), bytes = new Float64Array(AGG_BUCKETS), distinct = new Float64Array(AGG_BUCKETS);
    rows.set(new Uint32Array(buf, p + AGG_SKETCH.rows, AGG_BUCKETS));
    bytes.set(new Float64Array(buf, p + AGG_SKETCH.bytes, AGG_BUCKETS));
    const regs = new Uint8Array(buf, p + AGG_SKETCH.registers, AGG_BUCKETS * 64);
    const m = 64, alpha = 0.709;
    for (let b = 0; b < AGG_BUCKETS; b++) {
      if (!rows[b]) continue;
      let sum = 0, zeros = 0;
      for (let r = 0; r < m; r++) { const v = regs[64 * b + r]; sum += 2 ** -v; if (!v) zeros++; }
      let e = (alpha * m * m) / sum;
      if (e <= 2.5 * m && zeros) e = m * Math.log(m / zeros);
      distinct[b] = Math.min(rows[b], e);
    }
    const hn = new Uint32Array(buf, p + AGG_SKETCH.heavyN, 1)[0], heavy = [];
    const hv = new DataView(buf, p + AGG_SKETCH.heavy, 16 * 256);
    for (let i = 0; i < hn; i++) heavy.push({ hash: hv.getBigUint64(16 * i, true), count: hv.getUint32(16 * i + 8, true), error: hv.getUint32(16 * i + 12, true) });
    heavy.sort((x, y) => y.count - x.count);
    return { rows, bytes, distinct, heavy };
  }
}

/**
 * A key hash's bucket (the top 10 bits), for the heavy keys the sketch names.
 * @param {bigint} hash
 * @returns {number}
 */
export const aggBucketOf = (hash) => Number(hash >> 54n);
