// The predicate kernels (paris-kernels src/predicates) as the engine runs a predicate program (domain/predicates) over a
// table's columns: rows are taken a piece at a time (at most PRED_PIECE, never across a column's segments), each
// piece in one synchronous arena section. A column held as dictionary codes is decided once per dictionary entry,
// giving a bitset Q, and its rows are then looked up in Q (sixteen byte codes per i8x16.swizzle, or compared with the
// one or few predEntries Q holds); other columns are compared value by value in the kernel. Bitmaps meet in the arena
// (AND, OR, AND NOT sixteen bytes at a time), and the piece's answer is copied out as bits.
//
// Every part the kernels cannot take (a column held as a plain JS array, a leaf with no kernel, a value the text
// kernel leaves undecided) is evaluated by the engine's own per-row test, carried by the program, so the answer is
// exactly the per-row evaluation's. Without kernels the whole program is that per-row test.

import { predNullResult, predUtf8Bytes } from "../../domain/predicates/index.js";
import { ColumnBatch, columnRowsOf, textReader } from "../../domain/values/index.js";
import { KERNEL_STATUS, KERNELS, kernelArena, kernelSays, kernelsDisable } from "./loader.js";

/** Rows evaluated per arena section: a piece's columns and bitmaps stay a few MB however long the table. */
export const PRED_PIECE = 1 << 16;
/** Below this share of survivors a selection vector is worth making from a bitmap; above it, the bitmap is read. */
export const PRED_SELECT_SHARE = 0.1;
/* a piece of text whose out-of-line bytes are larger than this is compared in JS rather than copied in */
const PRED_TEXT_BYTES = 32 * 1048576;

const PRED_OP = { eq: 0, ne: 1, lt: 2, le: 3, gt: 4, ge: 5, between: 6, in: 7, isnan: 8, notnan: 9, all: 10, none: 11, like: 12 };
const PRED_NUM_KIND = { i32: 0, i64: 1, f32: 2, f64: 3, i128: 4 };
const PRED_TRANSFORM = { none: 0, multiply: 1, divide: 2, nanos: 3 };
const PRED_FLAG_TOTAL = 1, PRED_FLAG_EXACT = 2, PRED_FLAG_SCALAR = 4;
const PRED_TEXT_FOLD = 2, PRED_TEXT_ASCII_ONLY = 8, PRED_TEXT_SCALAR = 16;
const PRED_COMBINE_AND = 0, PRED_COMBINE_OR = 1, PRED_COMBINE_ANDNOT = 2;
/* NumDesc (56 bytes) and TextDesc (64 bytes), uint32 fields, as paris-kernels src/predicates/predicates.h lays them out */
const PRED_ND = { kind: 0, op: 1, flags: 2, transform: 3, values: 4, n: 5, lits: 6, litCount: 7, out: 8, rDetail: 9, k: 12 };
const PRED_TD = { op: 0, flags: 1, views: 2, n: 3, bytes: 4, bytesLo: 5, bytesLen: 6, lits: 7, litCount: 8, pattern: 9,
  patternLen: 10, out: 11, undecided: 12, rUndecided: 13, rDetail: 14 };
/* a dictionary predicate true for at most this many predEntries compares codes with those predEntries instead of a table */
const PRED_CODES_IN_MAX = 4;

/** The kernel could not take a piece (no room, a refused call); the piece is evaluated in JS. */
class PredDecline extends Error {
  /**
   * @param {string} why
   * @param {number} [status] the kernel's status, for the trace's one line per call (a decline unless a kernel said)
   */
  constructor(why, status = KERNEL_STATUS.decline) {
    super(why);
    this.status = status;
  }
}

/** A column's rows [a, a + len) as the kernels read them, or null where only JS can (a plain array). */
function predSourceOf(rows, a, len) {
  if (rows instanceof Float64Array || rows instanceof Float32Array || rows instanceof Int32Array) {
    return { kind: rows instanceof Float64Array ? "f64" : rows instanceof Float32Array ? "f32" : "i32", values: rows, at: a, validity: null, batch: null };
  }
  const cr = columnRowsOf(rows);
  if (!cr) return null;
  const seg = cr.find(a);
  if (!seg || a + len > seg.start + seg.to - seg.from) return null;
  const at = seg.from + a - seg.start, src = seg.source;
  if (src instanceof ColumnBatch) {
    if (src.lists || src.half || src.int96) return null;
    return { kind: src.kind, values: src.values, at, validity: src.validity, batch: src };
  }
  if (src instanceof Float64Array || src instanceof Float32Array || src instanceof Int32Array) {
    return { kind: src instanceof Float64Array ? "f64" : src instanceof Float32Array ? "f32" : "i32", values: src, at, validity: null, batch: null };
  }
  return null;
}

/** Where the column segments of the columns read start, so no piece spans two. */
function predBoundaries(cols, cis, n) {
  const cuts = new Set([0, n]);
  for (const ci of cis) {
    const cr = columnRowsOf(cols[ci].rows);
    if (cr) for (const s of cr.segments) if (s.start > 0 && s.start < n) cuts.add(s.start);
  }
  return [...cuts].sort((x, y) => x - y);
}

/** `len` bits of `src` from bit `at`, as bytes from bit 0 (a validity or boolean stretch, moved to start a byte). */
function predBitsFrom(src, at, len) {
  const out = new Uint8Array((len + 7) >> 3), s = at & 7, base = at >> 3;
  if (!s) out.set(src.subarray(base, Math.min(src.length, base + out.length)));
  else for (let i = 0; i < out.length; i++) out[i] = (((src[base + i] | 0) >> s) | ((src[base + i + 1] | 0) << (8 - s))) & 255;
  if (len & 7) out[out.length - 1] &= (1 << (len & 7)) - 1;
  return out;
}

/** ORs `len` bits (from bit 0 of src) into dst from bit `at`. */
function predBitsInto(dst, at, src, len) {
  const s = at & 7, base = at >> 3, nb = (len + 7) >> 3;
  const lastMask = len & 7 ? (1 << (len & 7)) - 1 : 255;
  if (!s) {
    for (let i = 0; i < nb; i++) dst[base + i] |= i === nb - 1 ? src[i] & lastMask : src[i];
    return;
  }
  for (let i = 0; i < nb; i++) {
    const b = i === nb - 1 ? src[i] & lastMask : src[i];
    dst[base + i] |= (b << s) & 255;
    if (base + i + 1 < dst.length) dst[base + i + 1] |= b >> (8 - s);
  }
}

/** One evaluation's state: the arena, the piece's length, its all-ones bitmap. */
class PredSection {
  constructor(arena, len, scalar) {
    this.arena = arena;
    this.len = len;
    this.nb = (len + 7) >> 3;
    this.scalar = !!scalar;
    this.ones = this.bits();
    this.arena.u8().fill(255, this.ones, this.ones + this.nb);
  }

  alloc(n, align = 16) {
    const p = this.arena.alloc(Math.max(1, n), align);
    if (!p) throw new PredDecline("the arena cannot hold the piece, " + n + " bytes asked", KERNEL_STATUS.noMemory);
    return p;
  }

  /** A zeroed bitmap for the piece. */
  bits() {
    const p = this.alloc(this.nb + 16);
    this.arena.u8().fill(0, p, p + this.nb + 16);
    return p;
  }

  put(src) {
    const p = this.alloc(src.byteLength);
    this.arena.u8().set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength), p);
    return p;
  }

  combine(which, a, b) {
    const out = this.bits();
    this.arena.exports.bits_combine(which, a, b, out, this.nb);
    return out;
  }

  and(a, b) { return this.combine(PRED_COMBINE_AND, a, b); }
  or(a, b) { return this.combine(PRED_COMBINE_OR, a, b); }
  andNot(a, b) { return this.combine(PRED_COMBINE_ANDNOT, a, b); }
  not(a) { return this.combine(PRED_COMBINE_ANDNOT, this.ones, a); }
}

function predNumLits(sec, k) {
  if (k.exact === "i128") {
    const p = sec.alloc(16 * k.lits.length, 16), big = new BigInt64Array(sec.arena.memory.buffer, p, 2 * k.lits.length);
    k.lits.forEach((v, i) => { big[2 * i] = BigInt.asIntN(64, v); big[2 * i + 1] = BigInt.asIntN(64, v >> 64n); });
    return p;
  }
  if (k.exact === "i64") {
    const p = sec.alloc(8 * k.lits.length, 8);
    new BigInt64Array(sec.arena.memory.buffer, p, k.lits.length).set(k.lits.map((v) => BigInt.asIntN(64, BigInt(v))));
    return p;
  }
  const p = sec.alloc(8 * k.lits.length, 8);
  new Float64Array(sec.arena.memory.buffer, p, k.lits.length).set(k.lits);
  return p;
}

/* which stored kinds a numeric leaf reads, and as what */
const PRED_NUM_SOURCES = { i32: "i32", i64: "i64", f32: "f32", f64: "f64", i128: "i128" };

/** The condition bits of a numeric leaf over a values source, written by pred_numbers. */
function predNumberBits(sec, k, src, len) {
  const kind = PRED_NUM_SOURCES[src.kind];
  if (!kind) return null;
  if (k.exact === "i128" ? kind !== "i128" : kind === "i128") return null;
  if (k.exact === "i64" && kind !== "i32" && kind !== "i64") return null;
  const op = k.op;
  if (op === "like" || !(op in PRED_OP)) return null;
  const width = kind === "i128" ? 16 : kind === "i64" || kind === "f64" ? 8 : 4;
  const view = new Uint8Array(src.values.buffer, src.values.byteOffset + src.at * width, len * width);
  const values = sec.put(view);
  const lits = predNumLits(sec, k);
  const out = sec.bits(), d = sec.alloc(56, 8);
  const u32 = sec.arena.u32(), i = d >> 2;
  u32.fill(0, i, i + 14);
  u32[i + PRED_ND.kind] = PRED_NUM_KIND[kind];
  u32[i + PRED_ND.op] = PRED_OP[op];
  u32[i + PRED_ND.flags] = (k.total ? PRED_FLAG_TOTAL : 0) | (k.exact ? PRED_FLAG_EXACT : 0) | (sec.scalar ? PRED_FLAG_SCALAR : 0);
  const t = k.transform || null;
  u32[i + PRED_ND.transform] = t ? PRED_TRANSFORM[t.kind] : 0;
  u32[i + PRED_ND.values] = values;
  u32[i + PRED_ND.n] = len;
  u32[i + PRED_ND.lits] = lits;
  u32[i + PRED_ND.litCount] = k.lits.length;
  u32[i + PRED_ND.out] = out;
  new Float64Array(sec.arena.memory.buffer, d + 4 * PRED_ND.k, 1)[0] = t ? t.k || 0 : 0;
  const status = sec.arena.exports.pred_numbers(d);
  if (status !== KERNEL_STATUS.ok) throw new PredDecline("pred_numbers refused " + len + " values", status);
  return out;
}

/** The condition and undecided bits of a text leaf over a views source, written by pred_text. */
function predTextBits(sec, k, src, len) {
  if (src.kind !== "view") return null;
  const v = src.values, viewAt = v.byteOffset + src.at * 16;
  const w = new Uint32Array(v.buffer, viewAt, len * 4);
  let lo = 0xffffffff, hi = 0;
  /* a batch with no value longer than a view holds has no bytes to copy, and its views need no look */
  const longValues = !!(src.batch && src.batch.bytes && src.batch.bytes.length);
  for (let j = 0; longValues && j < len; j++) {
    const n = w[4 * j];
    if (n > 12) {
      const off = w[4 * j + 2];
      if (off < lo) lo = off;
      if (off + n > hi) hi = off + n;
    }
  }
  if (hi > lo && hi - lo > PRED_TEXT_BYTES) return null;
  const views = sec.put(new Uint8Array(v.buffer, viewAt, len * 16));
  const bytes = hi > lo ? sec.put(src.batch.bytes.subarray(lo, hi)) : sec.alloc(16);
  if (!k.litBytes) k.litBytes = (k.lits || []).map((s) => predUtf8Bytes(s));
  const lits = k.litBytes;
  const litAt = sec.alloc(8 * Math.max(1, lits.length), 8);
  const ptrs = [];
  for (const b of lits) ptrs.push(sec.put(b.length ? b : new Uint8Array(1)), b.length);
  const pattern = k.tokens ? sec.put(k.tokens) : 0;
  const out = sec.bits(), und = sec.bits(), d = sec.alloc(64, 8);
  const u32 = sec.arena.u32(), i = d >> 2;
  u32.fill(0, i, i + 16);
  u32.set(ptrs, litAt >> 2);
  u32[i + PRED_TD.op] = PRED_OP[k.op];
  u32[i + PRED_TD.flags] = (k.fold ? PRED_TEXT_FOLD : 0) | (k.asciiOnly ? PRED_TEXT_ASCII_ONLY : 0) | (sec.scalar ? PRED_TEXT_SCALAR : 0);
  u32[i + PRED_TD.views] = views;
  u32[i + PRED_TD.n] = len;
  u32[i + PRED_TD.bytes] = bytes;
  u32[i + PRED_TD.bytesLo] = hi > lo ? lo : 0;
  u32[i + PRED_TD.bytesLen] = hi > lo ? hi - lo : 0;
  u32[i + PRED_TD.lits] = litAt;
  u32[i + PRED_TD.litCount] = lits.length;
  u32[i + PRED_TD.pattern] = pattern;
  u32[i + PRED_TD.patternLen] = k.tokens ? k.tokens.length : 0;
  u32[i + PRED_TD.out] = out;
  u32[i + PRED_TD.undecided] = und;
  const status = sec.arena.exports.pred_text(d);
  if (status !== KERNEL_STATUS.ok) throw new PredDecline("pred_text refused " + len + " values", status);
  return { out, und, undecided: sec.arena.u32()[i + PRED_TD.rUndecided] };
}

/**
 * A tree of leaves over one column's values (a piece of rows, or a dictionary's predEntries), as T and F bitmaps in the
 * arena; null where a leaf cannot read this source (the caller then evaluates in JS). `valid` is the validity bitmap
 * (null: every value present); `oracle(leaf, j)` is the engine's verdict for value j where a kernel left it undecided.
 */
function predTreeBits(sec, node, src, valid, oracle) {
  if (node.kind === "not") {
    const r = predTreeBits(sec, node.arg, src, valid, oracle);
    return r && { t: r.f, f: r.t };
  }
  if (node.kind === "and" || node.kind === "or") {
    let acc = null;
    for (const a of node.args) {
      const r = predTreeBits(sec, a, src, valid, oracle);
      if (!r) return null;
      acc = !acc ? r : node.kind === "and" ? { t: sec.and(acc.t, r.t), f: sec.or(acc.f, r.f) } : { t: sec.or(acc.t, r.t), f: sec.and(acc.f, r.f) };
    }
    return acc;
  }
  const k = node.kernel, len = sec.len;
  const V = valid || sec.ones;
  if (k.type === "null") return k.negated ? { t: V, f: sec.not(V) } : { t: sec.not(V), f: V };
  if (k.type === "unknown") { const z = sec.bits(); return { t: z, f: z }; }
  if (k.type === "bool") {
    if (src.kind !== "bool") return null;
    const B = sec.put(predBitsFrom(src.values, src.at, len));
    const pick = (v) => (v === true ? 1 : v === false ? 2 : 0);
    const c1 = pick(node.testValue(true)), c0 = pick(node.testValue(false));
    const nb = sec.not(B);
    const z = sec.bits();
    const t = sec.and(V, sec.or(c1 === 1 ? B : z, c0 === 1 ? nb : z));
    const f = sec.and(V, sec.or(c1 === 2 ? B : z, c0 === 2 ? nb : z));
    KERNELS.counts.predKernel++;
    return { t, f };
  }
  let cond, und = 0, undecided = 0;
  if (k.type === "num") {
    cond = predNumberBits(sec, k, src, len);
    if (cond === null) return null;
  } else if (k.type === "text") {
    const r = predTextBits(sec, k, src, len);
    if (!r) return null;
    cond = r.out;
    und = r.und;
    undecided = r.undecided;
  } else return null;
  KERNELS.counts.predKernel++;
  let known = V;
  if (undecided) known = sec.andNot(V, und);
  const t = sec.and(cond, known);
  const f = k.missUnknown ? sec.bits() : sec.andNot(known, cond);
  if (undecided) {
    KERNELS.counts.predUndecided += undecided;
    /* the values the kernel could not decide as JS would: the engine's own test decides them */
    const u8 = sec.arena.u8(), vb = valid ? u8.slice(valid, valid + sec.nb) : null, ub = u8.slice(und, und + sec.nb);
    for (let j = 0; j < len; j++) {
      if (!((ub[j >> 3] >> (j & 7)) & 1) || (vb && !((vb[j >> 3] >> (j & 7)) & 1))) continue;
      const r = oracle(node, j), m = 1 << (j & 7), cur = sec.arena.u8();
      if (r === true) cur[t + (j >> 3)] |= m;
      else if (r === false) cur[f + (j >> 3)] |= m;
    }
  }
  return { t, f };
}

/** The verdict bitmaps of a dictionary's predEntries for a "col" node, made once per dictionary and kept with it. */
const PRED_DICT_Q = new WeakMap();

function predDictionaryQ(arena, node, dict, scalar) {
  let per = PRED_DICT_Q.get(dict);
  if (!per) { per = new WeakMap(); PRED_DICT_Q.set(dict, per); }
  let q = per.get(node);
  if (q !== undefined) return q;
  const count = dict.length;
  const mark = arena.mark();
  try {
    const sec = new PredSection(arena, count, scalar);
    const text = textReader(dict);
    const src = { kind: dict.kind, values: dict.values, at: 0, validity: null, batch: dict };
    const r = predTreeBits(sec, node.tree, src, null, (leaf, e) => leaf.testValue(text(e)));
    if (!r) q = null;
    else {
      const u8 = arena.u8(), nb = sec.nb;
      const t = u8.slice(r.t, r.t + nb), f = u8.slice(r.f, r.f + nb);
      if (count & 7) { t[nb - 1] &= (1 << (count & 7)) - 1; f[nb - 1] &= (1 << (count & 7)) - 1; }
      q = { t, f, count, tList: predEntries(t, count), fList: predEntries(f, count) };
    }
  } finally {
    arena.release(mark);
  }
  per.set(node, q);
  return q;
}

/** The predEntries a bitset holds, when there are at most PRED_CODES_IN_MAX of them (else null). */
function predEntries(bits, count) {
  const out = [];
  for (let e = 0; e < count; e++) {
    if ((bits[e >> 3] >> (e & 7)) & 1) {
      if (out.length === PRED_CODES_IN_MAX) return null;
      out.push(e);
    }
  }
  return out;
}

/** Rows' codes looked up in a dictionary bitset (or compared with its few predEntries). */
function predCodesBits(sec, src, len, bits, list, count) {
  const codes = src.values, width = codes.BYTES_PER_ELEMENT;
  const at = sec.put(new Uint8Array(codes.buffer, codes.byteOffset + src.at * width, len * width));
  const out = sec.bits();
  let status;
  if (list && count > PRED_CODES_IN_MAX) {
    const lp = sec.alloc(4 * Math.max(1, list.length), 4);
    sec.arena.u32().set(list, lp >> 2);
    status = sec.arena.exports.pred_codes_in(width, at, len, lp, list.length, out, sec.scalar ? PRED_FLAG_SCALAR : 0);
  } else {
    const q = sec.put(bits);
    status = sec.arena.exports.pred_codes(width, at, len, q, count, out, sec.scalar ? PRED_FLAG_SCALAR : 0);
  }
  if (status !== KERNEL_STATUS.ok) throw new PredDecline("pred_codes refused " + len + " codes", status);
  return out;
}

/**
 * A "col" node over a piece: T and F bitmaps (F only with `wantF`; else an empty bitmap stands in), or null where its
 * column is one only JS reads here.
 */
function predColBits(sec, node, cols, a, wantF) {
  const src = predSourceOf(cols[node.ci].rows, a, sec.len);
  if (!src) return null;
  const valid = src.validity ? sec.put(predBitsFrom(src.validity, src.at, sec.len)) : null;
  if (src.kind === "codes") {
    const q = predDictionaryQ(sec.arena, node, src.batch.dictionary, sec.scalar);
    if (!q) return null;
    const V = valid || sec.ones;
    const nullR = valid ? predNullResult(node) : null;
    let t = predCodesBits(sec, src, sec.len, q.t, q.tList, q.count);
    if (valid) t = sec.and(t, V);
    let f = wantF ? sec.and(predCodesBits(sec, src, sec.len, q.f, q.fList, q.count), V) : sec.bits();
    if (nullR === true) t = sec.or(t, sec.not(V));
    else if (nullR === false && wantF) f = sec.or(f, sec.not(V));
    KERNELS.counts.predKernel++;
    return { t, f };
  }
  return predTreeBits(sec, node.tree, src, valid, (leaf, j) => leaf.testRow(a + j));
}

/** A node evaluated in JS for the rows set in `mask`: T and F bitmaps. */
function predJsBits(sec, test, a, mask) {
  const t = sec.bits(), f = sec.bits();
  const m = mask === null ? null : sec.arena.u8().slice(mask, mask + sec.nb);
  for (let j = 0; j < sec.len; j++) {
    if (m && !((m[j >> 3] >> (j & 7)) & 1)) continue;
    const r = test(a + j);
    if (r === true) sec.arena.u8()[t + (j >> 3)] |= 1 << (j & 7);
    else if (r === false) sec.arena.u8()[f + (j >> 3)] |= 1 << (j & 7);
  }
  KERNELS.counts.predJs++;
  return { t, f };
}

/**
 * A program node over a piece of rows: T and F bitmaps in the arena. `mask` (null: every row) is the rows a JS node
 * must be evaluated for, as the engine's short-circuits would reach them; kernels evaluate every row, having nothing
 * to raise.
 */
function predNodeBits(sec, node, cols, a, mask, wantF) {
  switch (node.kind) {
    case "col":
      return predColBits(sec, node, cols, a, wantF) || predJsBits(sec, node.testRow, a, null);
    case "js":
      return predJsBits(sec, node.testRow, a, mask);
    case "not": {
      /* NOT's T is its argument's F */
      const r = predNodeBits(sec, node.arg, cols, a, mask, true);
      return { t: r.f, f: r.t };
    }
    default: {
      let acc = null;
      const args = node.args;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        let m = mask;
        if (acc && arg.js) {
          /* AND reaches an argument where none before it was false (strict: where all were true); OR where none was true */
          const reach = node.kind === "or" ? sec.not(acc.t) : node.strict ? acc.t : sec.not(acc.f);
          m = m === null ? reach : sec.and(m, reach);
        }
        /* an argument's F is wanted where this node's is, and where a later JS argument's reach is made from it */
        const later = node.kind === "and" && !node.strict && args.slice(i + 1).some((x) => x.js);
        const r = predNodeBits(sec, arg, cols, a, m, wantF || later);
        acc = !acc ? r : node.kind === "and" ? { t: sec.and(acc.t, r.t), f: wantF || later ? sec.or(acc.f, r.f) : acc.f }
          : { t: sec.or(acc.t, r.t), f: wantF ? sec.and(acc.f, r.f) : acc.f };
      }
      return acc;
    }
  }
}

/** The whole program in JS for rows [a, b), setting the bits of the rows it holds true for. */
function predJsPiece(program, a, b, out) {
  const test = program.testRow;
  for (let r = a; r < b; r++) if (test(r) === true) out[r >> 3] |= 1 << (r & 7);
  KERNELS.counts.predJs++;
}

/**
 * Evaluates a predicate program over rows [0, n) of `cols` (each with its `rows`): the rows it holds true for, as a
 * bitmap (bit r = row r), and how many there are. Exactly the per-row evaluation's answer, made by the kernels where
 * they can read the columns.
 * @param {import("../../domain/predicates/index.js").PredProgram} program
 * @param {{rows: any}[]} cols
 * @param {number} n
 * @param {{kernels?: boolean, scalar?: boolean, piece?: number}} [opts] kernels: false evaluates in JS only (the
 *   oracle); scalar: the kernels' scalar paths (the benchmark's comparison); piece: rows per section (tests)
 * @returns {{bits: Uint8Array, count: number}}
 */
export function predicateBits(program, cols, n, opts = {}) {
  const out = new Uint8Array((n + 7) >> 3 || 1);
  const arena = opts.kernels === false || KERNELS.off || !program.colNodes ? null : kernelArena();
  if (!arena) {
    /* switched off for the realm (a test's oracle run): said once per call, which is once per chunk or batch */
    if (KERNELS.off && opts.kernels !== false) kernelSays("predicates", KERNEL_STATUS.decline, "the kernels are switched off, " + n + " rows", "JavaScript evaluates them");
    predJsPiece(program, 0, n, out);
    return { bits: out, count: countBits(out, n) };
  }
  const piece = opts.piece || PRED_PIECE;
  const cuts = predBoundaries(cols, program.columns, n);
  /* the first refusal and how many pieces refused, for one line after the loop, not one per piece */
  let refused = null, refusedPieces = 0, pieces = 0;
  for (let c = 0; c + 1 < cuts.length; c++) {
    for (let a = cuts[c]; a < cuts[c + 1]; a += piece) {
      const b = Math.min(cuts[c + 1], a + piece), len = b - a;
      const mark = arena.mark();
      pieces++;
      try {
        const sec = new PredSection(arena, len, opts.scalar);
        const r = predNodeBits(sec, program.root, cols, a, null, false);
        predBitsInto(out, a, arena.u8().subarray(r.t, r.t + sec.nb), len);
      } catch (e) {
        if (e instanceof WebAssembly.RuntimeError) kernelsDisable("a predicate kernel trapped: " + ((e && e.message) || e));
        else if (!(e instanceof PredDecline)) throw e;
        else if (!refusedPieces++) refused = e;
        /* the rows of this piece are decided by the engine's own test instead (nothing of it was written yet) */
        predJsPiece(program, a, b, out);
      } finally {
        arena.release(mark);
      }
    }
  }
  if (refused) kernelSays("predicates", refused.status, refused.message + "; " + refusedPieces + " of " + pieces + " pieces of " + n + " rows", "JavaScript evaluates those pieces");
  return { bits: out, count: countBits(out, n) };
}

/** How many of bits [0, n) are set. */
export function countBits(bits, n) {
  let total = 0;
  const whole = n >> 3;
  for (let i = 0; i < whole; i++) {
    let b = bits[i];
    if (!b) continue;
    b = b - ((b >> 1) & 0x55);
    b = (b & 0x33) + ((b >> 2) & 0x33);
    total += (b + (b >> 4)) & 0x0f;
  }
  for (let r = whole << 3; r < n; r++) total += (bits[r >> 3] >> (r & 7)) & 1;
  return total;
}

/**
 * The rows whose bit is set, in order: a selection vector, made by the kernel (count trailing zeros a word at a time)
 * where it can, else in JS.
 * @param {Uint8Array} bits
 * @param {number} n
 * @param {number} count how many are set
 * @returns {Int32Array}
 */
export function bitsToIndex(bits, n, count) {
  const out = new Int32Array(count);
  if (!count) return out;
  const arena = KERNELS.off ? null : kernelArena();
  if (arena) {
    const mark = arena.mark();
    try {
      const nb = (n + 7) >> 3, at = arena.alloc(nb + 8, 16), idx = arena.alloc(4 * count, 16);
      if (at && idx) {
        const u8 = arena.u8();
        u8.set(bits.subarray(0, nb), at);
        u8.fill(0, at + nb, at + nb + 8);
        const got = arena.exports.bits_select(at, n, 0, idx);
        if (got === count) { out.set(arena.i32().subarray(idx >> 2, (idx >> 2) + count)); return out; }
      }
    } finally {
      arena.release(mark);
    }
  }
  let k = 0;
  for (let i = 0; i < bits.length && k < count; i++) {
    let b = bits[i];
    while (b) {
      const z = 31 - Math.clz32(b & -b);
      const r = (i << 3) + z;
      if (r >= n) break;
      out[k++] = r;
      b &= b - 1;
    }
  }
  return out;
}

/**
 * The program's selection: the rows it holds true for, as a selection vector (Int32Array of row numbers).
 * @param {import("../../domain/predicates/index.js").PredProgram} program
 * @param {{rows: any}[]} cols
 * @param {number} n
 * @param {{kernels?: boolean, scalar?: boolean}} [opts]
 * @returns {Int32Array}
 */
export function predicateIndex(program, cols, n, opts = {}) {
  const r = predicateBits(program, cols, n, opts);
  return bitsToIndex(r.bits, n, r.count);
}

/**
 * For a program that is one column's predicate (its root a "col" node), the bitset of the dictionary entries it holds
 * for, to look a dictionary-encoded page's indices up in as the page is read (ChunkBatchDecoder's match); null for any
 * other program, or where the kernels cannot decide the dictionary.
 * @param {import("../../domain/predicates/index.js").PredProgram} program
 * @param {ColumnBatch} dictionary the chunk's dictionary, as views
 * @returns {Uint8Array | null}
 */
export function predicateDictionaryBits(program, dictionary) {
  const node = program.root, arena = KERNELS.off ? null : kernelArena();
  if (node.kind !== "col" || !arena) return null;
  try {
    const q = predDictionaryQ(arena, node, dictionary, false);
    return q ? q.t : null;
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) kernelsDisable("a predicate kernel trapped: " + ((e && e.message) || e));
    else if (!(e instanceof PredDecline)) throw e;
    else kernelSays("predicates", e.status, e.message + ", a dictionary of " + dictionary.length, "the chunk's rows are tested in JavaScript");
    return null;
  }
}

/**
 * The rows a one-column program holds true for, from the verdict bits a match read gave (null rows have a 0 there):
 * those bits, and the null rows too where the program holds for NULL (`x IS NULL OR x = 'a'`).
 * @param {import("../../domain/predicates/index.js").PredProgram} program
 * @param {ColumnBatch} verdicts a "bool" batch of verdicts with its validity
 * @returns {{bits: Uint8Array, count: number}}
 */
export function predicateMatchRows(program, verdicts) {
  const n = verdicts.length, nb = (n + 7) >> 3, bits = new Uint8Array(nb || 1);
  bits.set(verdicts.values.subarray(0, nb));
  const valid = verdicts.validity;
  if (valid && predNullResult(/** @type {any} */ (program.root)) === true) for (let i = 0; i < nb; i++) bits[i] |= ~valid[i] & 255;
  if (n & 7) bits[nb - 1] &= (1 << (n & 7)) - 1;
  return { bits, count: countBits(bits, n) };
}
