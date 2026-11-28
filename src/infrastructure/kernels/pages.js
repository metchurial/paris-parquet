// The page decoder kernel (paris-kernels src/parquet/page-decode.cpp, nested.cpp) as a column chunk is read: each page goes
// into the arena, is decompressed and decoded there in one synchronous section, and its slice of the batch is copied
// out into arrays this realm owns, so the arena never holds more than one page and nothing in it outlives an await.
// When the chunk is done, the arrays become a ColumnBatch (domain/values).
//
// Anything the kernel will not take (an encoding or a shape it does not decode, a damaged page, an arena too small)
// throws a KernelDecline, and the caller reads the chunk with the JS decoder instead, so the page shows what it always
// showed.

import { ColumnBatch } from "../../domain/values/index.js";
import { codecDecompressInto } from "./codecs.js";
import { KERNEL_STATUS, KERNELS, kernelArena, kernelSays, kernelsDisable } from "./loader.js";

/** What a value becomes in the batch, as paris-kernels src/parquet/page.h numbers it. */
export const PAGE_OUTPUT = Object.freeze({ i32: 0, i64: 1, f32: 2, f64: 3, bool: 4, view: 5, i128: 6, codes: 7, match: 8 });
const OUTPUT_WIDTH = { i32: 4, i64: 8, f32: 4, f64: 8, bool: 0, view: 16, i128: 16, codes: 4, match: 0 };
const PHYSICAL = { BOOLEAN: 0, INT32: 1, INT64: 2, INT96: 3, FLOAT: 4, DOUBLE: 5, BYTE_ARRAY: 6, FIXED_LEN_BYTE_ARRAY: 7 };
const ENCODING = { PLAIN: 0, PLAIN_DICTIONARY: 2, RLE: 3, BIT_PACKED: 4, DELTA_BINARY_PACKED: 5, DELTA_LENGTH_BYTE_ARRAY: 6,
  DELTA_BYTE_ARRAY: 7, RLE_DICTIONARY: 8, BYTE_STREAM_SPLIT: 9 };
const FLAG_DICTIONARY_PAGE = 1, FLAG_V2 = 2, FLAG_SCALAR = 4;
/* PageDesc and NestDesc field indexes (uint32 each), in page.h's order */
const PD = { encoding: 0, physical: 1, typeLength: 2, output: 3, flags: 4, page: 5, pageLen: 6, values: 7, valuesLen: 8,
  numLevels: 9, maxDef: 10, maxRep: 11, repLen: 12, defLen: 13, v2Values: 14, out: 15, outCap: 16, validity: 17,
  validityCap: 18, bitOffset: 19, defsOut: 20, repsOut: 21, bytes: 22, bytesCap: 23, bytesBase: 24, dict: 25, dictCount: 26,
  select: 27, selectOffset: 28, rValues: 29, rBytes: 30, rDetail: 31, rSelected: 32 };
const PD_FIELDS = 33;
const ND = { defs: 0, reps: 1, n: 2, depth: 3, maxDef: 4, thresholds: 5, offsets: 6, validity: 7, counts: 8, values: 9,
  valuesCount: 10, width: 11, leafOut: 12, state: 13, flags: 14, rDetail: 15 };
const ND_FIELDS = 16;
const NEST_FIRST = 1, NEST_LAST = 2;
/* levels per nested_assemble call: a piece's input and outputs (levels, dense values, offsets and bits per depth, leaf
   slots) then stay a few tens of MB however long the chunk */
const NEST_PIECE = 1 << 20;
/* codecs the arena can decompress itself; the others (GZIP) arrive decompressed by the caller */
const ARENA_CODECS = new Set(["UNCOMPRESSED", "SNAPPY", "LZ4_RAW", "LZ4", "ZSTD", "BROTLI"]);

/** The kernel will not decode this chunk; the caller reads it with the JS decoder. */
export class KernelDecline extends Error {
  /**
   * @param {string} why
   * @param {{status?: number, detail?: number, restart?: boolean, bytes?: number}} [info] restart: decode the chunk again
   *   without codes; bytes: what the call asked of the arena or handed the kernel, for the trace
   */
  constructor(why, info = {}) {
    super(why);
    this.name = "KernelDecline";
    this.status = info.status ?? null;
    this.detail = info.detail ?? null;
    this.restart = !!info.restart;
    /* the decision is made where a decline is made, and a decline ends the chunk's kernel read (or starts it once more
       without codes): one line per chunk, never per page */
    kernelSays("pages", this.status ?? KERNEL_STATUS.decline, why + (info.bytes ? ", " + info.bytes + " bytes" : ""),
      this.restart ? "the chunk is read again without dictionary codes" : "JavaScript decodes this chunk");
  }
}

/**
 * Whether the kernels can decode pages in this realm now.
 * @returns {boolean}
 */
export function pageKernelReady() {
  return !KERNELS.off && !!kernelArena();
}

/**
 * pageKernelReady where a column chunk's reader decides whether the kernels read it, saying so where they will not
 * (KERNELS.off, or no kernels in this realm): once per chunk, as the decision is made, for the readers that never trace.
 * @returns {boolean}
 */
export function pageKernelTakes() {
  if (pageKernelReady()) return true;
  kernelSays("pages", KERNEL_STATUS.decline, KERNELS.off ? "the kernels are switched off" : KERNELS.reason || "no kernels in this realm", "JavaScript decodes this chunk");
  return false;
}

/**
 * Whether the arena can decompress a page of this codec itself.
 * @param {string} codec
 * @returns {boolean}
 */
export function pageCodecInArena(codec) {
  return ARENA_CODECS.has(codec);
}

/**
 * @typedef {object} BatchPlan what a column chunk is decoded into
 * @property {string} physical the parquet physical type
 * @property {number} typeLength
 * @property {"i32" | "i64" | "f32" | "f64" | "bool" | "view" | "i128" | "codes"} output
 * @property {number} maxDef
 * @property {number} maxRep
 * @property {number[]} thresholds for a nested column: the definition level just above each repeated node
 * @property {boolean} [int96]
 * @property {boolean} [half]
 * @property {number | null} [scale]
 * @property {boolean} [scalar] decode with the kernels' scalar paths (the benchmark's comparison)
 * @property {number} [nestPiece] levels per nested_assemble call (tests make it small to cross pieces)
 */

/** Grows a Uint8Array to at least `need` bytes, doubling, keeping what it held. */
function room(buf, used, need) {
  if (need <= buf.length) return buf;
  let n = Math.max(64, buf.length);
  while (n < need) n *= 2;
  const out = new Uint8Array(n);
  out.set(buf.subarray(0, used));
  return out;
}

/** How many of bits [from, from + n) of `bits` are set. */
export function bitsCountRange(bits, from, n) {
  let total = 0, at = from;
  const end = from + n;
  while (at < end && (at & 7)) { total += ((bits[at >> 3] | 0) >> (at & 7)) & 1; at++; }
  for (; at + 8 <= end; at += 8) { let b = bits[at >> 3] | 0; b = b - ((b >> 1) & 0x55); b = (b & 0x33) + ((b >> 2) & 0x33); total += (b + (b >> 4)) & 0x0f; }
  for (; at < end; at++) total += ((bits[at >> 3] | 0) >> (at & 7)) & 1;
  return total;
}

/** Bits [from, from + n) of `src` (bit 0 = src's first bit) ORed into `dst` from bit `at`. */
function mergeBits(dst, at, src, n) {
  for (let k = 0; k < n; k++) if ((src[k >> 3] >> (k & 7)) & 1) dst[(at + k) >> 3] |= 1 << ((at + k) & 7);
}

/** Decodes one column chunk's pages, in order, into a ColumnBatch. */
export class ChunkBatchDecoder {
  /**
   * @param {BatchPlan} plan
   * @param {number} capacity how many levels (flat: rows) to make room for at first; more is made as needed
   * @param {{dictionary?: object | null, select?: {bits: Uint8Array, from: number} | null,
   *   match?: ((dictionary: ColumnBatch) => Uint8Array | null) | null}} [opts] dictionary: one another decoder of the
   *   same chunk already read; select: decode only the rows whose bit is set (selection pushdown, flat columns),
   *   `from` being the row of the chunk this decoder's first page starts at; match (with plan.output "match"): the
   *   dictionary's bitset of entries a predicate holds for, given its entries, against which the data pages' indices
   *   are looked up as they are read (a bit per row comes out, 0 where the row is null)
   */
  constructor(plan, capacity, opts = {}) {
    if (!(plan.output in OUTPUT_WIDTH)) throw new KernelDecline("no batch output " + plan.output);
    if ((plan.output === "match") !== !!opts.match || (opts.match && plan.maxRep > 0)) throw new KernelDecline("a match needs a predicate and a flat column");
    this.match = opts.match || null;
    /** @type {Uint8Array | null} the dictionary's bitset, once its page is read */
    this.q = null;
    if (plan.maxDef > 255 || plan.maxRep > 32) throw new KernelDecline("nesting too deep for the kernel");
    if (opts.select && plan.maxRep > 0) throw new KernelDecline("a selection of a nested column");
    /* the selection over the chunk's rows, and the next page's first row in it */
    this.select = opts.select ? opts.select.bits : null;
    this.row = opts.select ? opts.select.from || 0 : 0;
    this.plan = plan;
    this.width = OUTPUT_WIDTH[plan.output];
    this.flat = plan.maxRep === 0;
    this.slots = 0;
    this.valueCount = 0;
    this.nulls = 0;
    const cap = Math.max(8, capacity | 0);
    this.values = new Uint8Array(this.width ? cap * this.width : (cap + 7) >> 3);
    this.validity = this.flat && plan.maxDef > 0 ? new Uint8Array((cap + 7) >> 3) : null;
    this.defs = this.flat ? null : new Uint8Array(cap);
    this.reps = this.flat ? null : new Uint8Array(cap);
    this.bytes = plan.output === "view" ? new Uint8Array(64) : null;
    this.bytesUsed = 0;
    /** @type {{values: Uint8Array, bytes: Uint8Array | null, count: number} | null} */
    this.dict = null;
    this.pages = 0;
    if (opts.dictionary) this.adopt(opts.dictionary);
  }

  /** Takes a decoded dictionary; outside codes, its long bytes open the chunk's byte area, where its views point. */
  adopt(dict) {
    this.dict = dict;
    if (this.plan.output === "view" && dict.bytes && dict.bytes.length) {
      this.bytes = room(this.bytes, 0, dict.bytes.length);
      this.bytes.set(dict.bytes);
      this.bytesUsed = dict.bytes.length;
    }
  }

  /** @returns {number} levels decoded so far (rows, for a flat column; with a selection, the rows selected) */
  get levels() { return this.slots; }

  /**
   * Whether a data page of `n` rows starting at the next row holds a selected row; one that does not is passed over
   * (skip) without being decompressed.
   * @param {number} n
   * @returns {boolean}
   */
  wants(n) {
    return !this.select || bitsCountRange(this.select, this.row, n) > 0;
  }

  /** Passes over a page of `n` rows no selected row is in. @param {number} n */
  skip(n) {
    this.row += n;
    KERNELS.counts.pageSkipped++;
  }

  /** The dictionary this decoder read, to hand to another decoder of the same chunk. */
  get dictionary() { return this.dict; }

  /**
   * Runs `fn` with this realm's arena inside one mark: everything allocated is given back when it returns.
   * @template T
   * @param {(arena: import("./arena.js").KernelArena) => T} fn
   * @returns {T}
   */
  section(fn) {
    const arena = kernelArena();
    if (!arena || KERNELS.off) throw new KernelDecline("no kernels in this realm");
    const mark = arena.mark();
    try {
      return fn(arena);
    } catch (e) {
      if (!(e instanceof WebAssembly.RuntimeError)) throw e;
      /* a trap is a kernel bug, not a property of the file: this realm stops using the kernels and the page goes on */
      kernelsDisable("the page decoder trapped: " + ((e && e.message) || e));
      throw new KernelDecline("the page decoder trapped");
    } finally {
      arena.release(mark);
    }
  }

  /** Copies a page's bytes into the arena, decompressing them there when the codec allows: [pointer, length]. */
  inflate(arena, codec, raw, size) {
    const at = arena.alloc(Math.max(1, raw.length), 16);
    if (!at) throw new KernelDecline("the arena cannot hold the page", { status: KERNEL_STATUS.noMemory, bytes: raw.length });
    arena.u8().set(raw, at);
    if (codec === "UNCOMPRESSED") return [at, raw.length];
    if (!(size >= 0 && size <= 0x7fffffff)) throw new KernelDecline("a page size out of range");
    const out = arena.alloc(Math.max(1, size), 16);
    if (!out) throw new KernelDecline("the arena cannot hold the page", { status: KERNEL_STATUS.noMemory, bytes: size });
    const r = codecDecompressInto(arena, codec, at, raw.length, out, size);
    if (r.status !== KERNEL_STATUS.ok) {
      KERNELS.counts.codecFallback++;
      throw new KernelDecline("the " + codec + " kernel could not decompress the page", { status: r.status, bytes: raw.length });
    }
    KERNELS.counts.codecKernel++;
    return [out, r.produced];
  }

  /** A PageDesc in the arena, zeroed, with the plan's fields set. */
  desc(arena, encoding, output, flags) {
    const d = arena.alloc(PD_FIELDS * 4, 16);
    if (!d) throw new KernelDecline("the arena cannot hold a descriptor", { status: KERNEL_STATUS.noMemory });
    const u32 = arena.u32(), i = d >> 2;
    u32.fill(0, i, i + PD_FIELDS);
    const p = this.plan;
    u32[i + PD.encoding] = encoding;
    u32[i + PD.physical] = PHYSICAL[p.physical];
    u32[i + PD.typeLength] = p.typeLength || 0;
    u32[i + PD.output] = PAGE_OUTPUT[output];
    u32[i + PD.flags] = flags | (p.scalar ? FLAG_SCALAR : 0);
    u32[i + PD.maxDef] = p.maxDef;
    u32[i + PD.maxRep] = p.maxRep;
    return d;
  }

  /** Calls page_decode; throws a KernelDecline for anything but ok. */
  run(arena, d) {
    const status = arena.exports.page_decode(d);
    const u32 = arena.u32(), i = d >> 2;
    if (status !== KERNEL_STATUS.ok) {
      throw new KernelDecline("the page decoder refused the page (status " + status + ", check " + u32[i + PD.rDetail] + ")",
        { status, detail: u32[i + PD.rDetail], bytes: u32[i + PD.pageLen] });
    }
    KERNELS.counts.pageKernel++;
    return { values: u32[i + PD.rValues], bytes: u32[i + PD.rBytes] };
  }

  /**
   * The chunk's dictionary page: `count` PLAIN values, kept to resolve the data pages' indices.
   * @param {{codec: string, raw: Uint8Array, size: number, count: number}} page
   */
  dictionaryPage(page) {
    if (this.dict || this.slots) throw new KernelDecline("a dictionary page after data");
    const output = this.plan.output === "codes" || this.plan.output === "match" ? "view" : this.plan.output;
    if (output === "bool") throw new KernelDecline("a dictionary of booleans");
    const width = OUTPUT_WIDTH[output], count = page.count >>> 0;
    this.section((arena) => {
      const [at, len] = this.inflate(arena, page.codec, page.raw, page.size);
      const d = this.desc(arena, ENCODING.PLAIN, output, FLAG_DICTIONARY_PAGE);
      const out = arena.alloc(Math.max(1, count * width), 16);
      const bytesCap = output === "view" ? Math.max(16, len) : 0;
      const bytes = bytesCap ? arena.alloc(bytesCap, 16) : 0;
      if (!out || (bytesCap && !bytes)) throw new KernelDecline("the arena cannot hold the dictionary", { status: KERNEL_STATUS.noMemory, bytes: count * width + bytesCap });
      const u32 = arena.u32(), i = d >> 2;
      u32[i + PD.page] = at;
      u32[i + PD.pageLen] = len;
      u32[i + PD.numLevels] = count;
      u32[i + PD.out] = out;
      u32[i + PD.outCap] = count * width;
      u32[i + PD.bytes] = bytes;
      u32[i + PD.bytesCap] = bytesCap;
      const r = this.run(arena, d);
      const u8 = arena.u8();
      this.adopt({ values: u8.slice(out, out + count * width), bytes: bytesCap ? u8.slice(bytes, bytes + r.bytes) : null, count });
    });
    if (this.match) {
      const d = this.dict;
      this.q = this.match(new ColumnBatch({ kind: "view", length: d.count, values: d.values, bytes: d.bytes }));
      if (!this.q) throw new KernelDecline("no dictionary bitset for the predicate");
    }
  }

  /**
   * One data page.
   * @param {object} page
   * @param {boolean} page.v2
   * @param {string} page.encoding the values' encoding
   * @param {string} [page.defEncoding] v1: the definition levels' encoding
   * @param {string} [page.repEncoding] v1: the repetition levels' encoding
   * @param {number} page.n level entries (values, nulls included)
   * @param {number} [page.nulls] v2
   * @param {number} [page.repLen] v2
   * @param {number} [page.defLen] v2
   * @param {boolean} [page.compressed] v2: whether the values section is compressed
   * @param {string} page.codec the codec of what `raw` holds ("UNCOMPRESSED" for bytes already decompressed)
   * @param {Uint8Array} page.raw the page's bytes after its header
   * @param {number} page.size the uncompressed size from the header
   */
  dataPage(page) {
    const p = this.plan, enc = ENCODING[page.encoding];
    if (enc === undefined) throw new KernelDecline("values encoded " + page.encoding);
    const dictEncoded = enc === ENCODING.PLAIN_DICTIONARY || enc === ENCODING.RLE_DICTIONARY;
    if ((p.output === "codes" || p.output === "match") && !dictEncoded) throw new KernelDecline("a page without the dictionary", { restart: true });
    if (dictEncoded && !this.dict) throw new KernelDecline("a dictionary-encoded page with no dictionary page");
    if (!page.v2 && ((p.maxRep > 0 && page.repEncoding === "BIT_PACKED") || (p.maxDef > 0 && page.defEncoding === "BIT_PACKED"))) {
      throw new KernelDecline("levels in the legacy BIT_PACKED encoding");
    }
    const n = page.n >>> 0, width = this.width, flat = this.flat;
    const bitOffset = flat ? this.slots & 7 : 0;
    const gather = dictEncoded && p.output !== "codes" && p.output !== "match";
    const matching = p.output === "match";
    const sel = this.select, row = this.row;
    if (sel && !this.wants(n)) { this.skip(n); return; }
    /* with a selection, the page gives as many slots as it has rows selected */
    const slotsOut = sel ? bitsCountRange(sel, row, n) : n;
    let bytesCap = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const done = this.section((arena) => {
        let page0, pageLen, values = 0, valuesLen = 0;
        if (page.v2) {
          const levels = (page.repLen >>> 0) + (page.defLen >>> 0);
          if (levels > page.raw.length) throw new KernelDecline("v2 levels longer than the page");
          [page0, pageLen] = this.inflate(arena, "UNCOMPRESSED", page.raw.subarray(0, levels), levels);
          const body = page.raw.subarray(levels);
          [values, valuesLen] = this.inflate(arena, page.compressed ? page.codec : "UNCOMPRESSED", body, page.size - levels);
        } else {
          [page0, pageLen] = this.inflate(arena, page.codec, page.raw, page.size);
        }
        const d = this.desc(arena, enc, p.output, page.v2 ? FLAG_V2 : 0);
        const outCap = width ? slotsOut * width : (bitOffset + slotsOut + 7) >> 3;
        const out = arena.alloc(Math.max(1, outCap), 16);
        const valCap = flat && p.maxDef > 0 ? (bitOffset + slotsOut + 7) >> 3 : 0;
        const selBytes = sel ? ((row & 7) + n + 7) >> 3 : 0;
        const selAt = sel ? arena.alloc(selBytes + 1, 16) : 0;
        if (sel && !selAt) throw new KernelDecline("the arena cannot hold the page's selection", { status: KERNEL_STATUS.noMemory });
        const validity = valCap ? arena.alloc(valCap, 16) : 0;
        const levelsOut = flat ? 0 : arena.alloc(Math.max(1, 2 * n), 16);
        if (!bytesCap) bytesCap = p.output === "view" && !gather ? Math.max(64, page.v2 ? valuesLen : pageLen) : 0;
        const bytes = bytesCap ? arena.alloc(bytesCap, 16) : 0;
        const dictWidth = p.output === "codes" ? 0 : width;
        const dict = gather ? arena.alloc(Math.max(1, this.dict.count * dictWidth), 16) : matching ? arena.alloc(this.q.length + 16, 16) : 0;
        if (!out || (valCap && !validity) || (!flat && !levelsOut) || (bytesCap && !bytes) || ((gather || matching) && !dict)) {
          throw new KernelDecline("the arena cannot hold the page's batch", { status: KERNEL_STATUS.noMemory, bytes: outCap + valCap + bytesCap });
        }
        const u8 = arena.u8();
        if (gather) u8.set(this.dict.values, dict);
        if (matching) u8.set(this.q, dict);
        if (sel) {
          const from = row >> 3, src = sel.subarray(from, Math.min(sel.length, from + selBytes));
          u8.fill(0, selAt, selAt + selBytes + 1);
          u8.set(src, selAt);
        }
        /* the first byte of the page's bits carries the rows before it: the kernel leaves those bits alone */
        if (validity) u8[validity] = this.validity[this.slots >> 3] || 0;
        if (!width && flat) u8[out] = this.values[this.slots >> 3] || 0;
        const u32 = arena.u32(), i = d >> 2;
        u32[i + PD.page] = page0;
        u32[i + PD.pageLen] = pageLen;
        u32[i + PD.values] = values;
        u32[i + PD.valuesLen] = valuesLen;
        u32[i + PD.numLevels] = n;
        u32[i + PD.repLen] = page.repLen >>> 0;
        u32[i + PD.defLen] = page.defLen >>> 0;
        u32[i + PD.v2Values] = (n - (page.nulls >>> 0)) >>> 0;
        u32[i + PD.out] = out;
        u32[i + PD.outCap] = outCap;
        u32[i + PD.validity] = validity;
        u32[i + PD.validityCap] = valCap;
        u32[i + PD.bitOffset] = bitOffset;
        u32[i + PD.defsOut] = levelsOut;
        u32[i + PD.repsOut] = levelsOut + n;
        u32[i + PD.bytes] = bytes;
        u32[i + PD.bytesCap] = bytesCap;
        u32[i + PD.bytesBase] = this.bytesUsed;
        u32[i + PD.dict] = dict;
        u32[i + PD.dictCount] = this.dict ? this.dict.count : 0;
        u32[i + PD.select] = selAt;
        u32[i + PD.selectOffset] = row & 7;
        const status = arena.exports.page_decode(d);
        const view = arena.u32();
        if (status === KERNEL_STATUS.noMemory && attempt === 0 && view[i + PD.rBytes] > bytesCap) {
          bytesCap = view[i + PD.rBytes];
          return false;
        }
        if (status !== KERNEL_STATUS.ok) {
          throw new KernelDecline("the page decoder refused the page (status " + status + ", check " + view[i + PD.rDetail] + ")",
            { status, detail: view[i + PD.rDetail], bytes: pageLen });
        }
        KERNELS.counts.pageKernel++;
        if (sel && view[i + PD.rSelected] !== slotsOut) throw new KernelDecline("the page decoder selected " + view[i + PD.rSelected] + " rows of " + slotsOut);
        this.take(arena.u8(), { out, validity, levelsOut, bytes, n: slotsOut, bitOffset,
          decoded: view[i + PD.rValues], byteCount: view[i + PD.rBytes] });
        return true;
      });
      if (done) { this.pages++; this.row = row + n; return; }
    }
    throw new KernelDecline("the page's text does not fit the arena", { status: KERNEL_STATUS.noMemory, bytes: bytesCap });
  }

  /** Copies one decoded page's results out of the arena, after the rows before it. */
  take(u8, r) {
    const width = this.width, n = r.n, at = this.slots;
    if (this.flat) {
      const need = width ? (at + n) * width : (at + n + 7) >> 3;
      if (need > this.values.length) this.values = room(this.values, width ? at * width : (at + 7) >> 3, Math.max(need, this.values.length * 2));
      if (width) this.values.set(u8.subarray(r.out, r.out + n * width), at * width);
      else this.values.set(u8.subarray(r.out, r.out + ((r.bitOffset + n + 7) >> 3)), at >> 3);
      if (this.validity) {
        const vneed = (at + n + 7) >> 3;
        if (vneed > this.validity.length) this.validity = room(this.validity, (at + 7) >> 3, Math.max(vneed, this.validity.length * 2));
        this.validity.set(u8.subarray(r.validity, r.validity + ((r.bitOffset + n + 7) >> 3)), at >> 3);
      }
      this.nulls += n - r.decoded;
    } else {
      if (at + n > this.defs.length) {
        const grow = Math.max(at + n, this.defs.length * 2);
        this.defs = room(this.defs, at, grow);
        this.reps = room(this.reps, at, grow);
      }
      this.defs.set(u8.subarray(r.levelsOut, r.levelsOut + n), at);
      this.reps.set(u8.subarray(r.levelsOut + n, r.levelsOut + 2 * n), at);
      const vc = this.valueCount, k = r.decoded;
      if (width) {
        if ((vc + k) * width > this.values.length) this.values = room(this.values, vc * width, Math.max((vc + k) * width, this.values.length * 2));
        this.values.set(u8.subarray(r.out, r.out + k * width), vc * width);
      } else {
        if ((vc + k + 7) >> 3 > this.values.length) this.values = room(this.values, (vc + 7) >> 3, Math.max((vc + k + 7) >> 3, this.values.length * 2));
        mergeBits(this.values, vc, u8.subarray(r.out), k);
      }
      this.valueCount = vc + k;
    }
    if (r.byteCount) {
      this.bytes = room(this.bytes, this.bytesUsed, this.bytesUsed + r.byteCount);
      this.bytes.set(u8.subarray(r.bytes, r.bytes + r.byteCount), this.bytesUsed);
      this.bytesUsed += r.byteCount;
    }
    this.slots = at + n;
  }

  /**
   * The chunk's batch, from what the pages decoded.
   * @returns {ColumnBatch}
   */
  finish() {
    const p = this.plan;
    const bytes = this.bytes ? this.bytes.slice(0, this.bytesUsed) : null;
    const meta = { int96: !!p.int96, half: !!p.half, scale: p.scale == null ? null : p.scale };
    let dictionary = null;
    if (p.output === "match") {
      /* a predicate's verdict per row, as bits; the validity says which rows were null */
      const rows = this.slots;
      return new ColumnBatch({ kind: "bool", length: rows, values: exact(this.values, (rows + 7) >> 3),
        validity: this.validity && this.nulls ? exact(this.validity, (rows + 7) >> 3) : null });
    }
    if (p.output === "codes") {
      /* a chunk with no values at all may have no dictionary page: its codes index an empty one */
      if (!this.dict && this.slots - this.nulls > 0) throw new KernelDecline("codes without a dictionary");
      const dict = this.dict || { values: new Uint8Array(0), bytes: null, count: 0 };
      dictionary = new ColumnBatch({ kind: "view", length: dict.count, values: dict.values, bytes: dict.bytes });
    }
    if (this.flat) {
      const rows = this.slots;
      return new ColumnBatch({ kind: p.output, length: rows, values: typed(p.output, this.values, rows),
        validity: this.validity && this.nulls ? exact(this.validity, (rows + 7) >> 3) : null,
        bytes, dictionary, ...meta });
    }
    return this.assemble(bytes, meta);
  }

  /**
   * A nested chunk's levels into offsets and validity per depth (the nested_assemble kernel), a piece of at most
   * NEST_PIECE levels per call so the arena holds one piece; the kernel carries the slots made so far from one to the
   * next, and each piece's outputs are appended here.
   */
  assemble(bytes, meta) {
    const p = this.plan, n = this.slots, depth = p.maxRep, width = this.width, maxDef = p.maxDef;
    if (p.thresholds.length !== depth) throw new KernelDecline("thresholds do not match the nesting");
    const grow = (buf, used, need) => (need <= buf.length ? buf : room(buf, used, Math.max(need, buf.length * 2)));
    const offsets = Array.from({ length: depth }, () => new Uint8Array(4 * (n + 1)));
    const validity = Array.from({ length: depth + 1 }, () => new Uint8Array((n + 7) >> 3));
    let leaf = new Uint8Array(width ? n * width : (n + 7) >> 3);
    const made = new Array(depth + 1).fill(0), state = new Uint32Array(depth + 2);
    let vat = 0;
    const piece = p.nestPiece > 0 ? p.nestPiece : NEST_PIECE;
    for (let from = 0; from < n || from === 0; from += piece) {
      const len = Math.min(piece, n - from), last = from + len >= n;
      let k = 0;
      for (let i = from; i < from + len; i++) k += this.defs[i] === maxDef;
      this.section((arena) => {
        const words = ND_FIELDS + 3 * depth + 1 + (depth + 1) + (depth + 2);
        const d = arena.alloc(words * 4, 16);
        const defs = arena.alloc(Math.max(1, len), 16), reps = arena.alloc(Math.max(1, len), 16);
        const valuesBytes = width ? k * width : (k + 7) >> 3;
        const values = arena.alloc(Math.max(1, valuesBytes), 16);
        const bitBytes = (len + 15) >> 3;
        const leafOut = arena.alloc(Math.max(1, width ? len * width : bitBytes), 16);
        const offs = [], vals = [];
        for (let x = 0; x < depth; x++) offs.push(arena.alloc((len + 1) * 4, 16));
        for (let x = 0; x <= depth; x++) vals.push(arena.alloc(bitBytes, 16));
        if (!d || !defs || !reps || !values || !leafOut || offs.some((o) => !o) || vals.some((v) => !v)) {
          throw new KernelDecline("the arena cannot hold a piece of the nested chunk", { status: KERNEL_STATUS.noMemory });
        }
        const u8 = arena.u8();
        u8.set(this.defs.subarray(from, from + len), defs);
        u8.set(this.reps.subarray(from, from + len), reps);
        if (width) u8.set(this.values.subarray(vat * width, (vat + k) * width), values);
        else {
          u8.fill(0, values, values + valuesBytes);
          for (let q = 0; q < k; q++) if ((this.values[(vat + q) >> 3] >> ((vat + q) & 7)) & 1) u8[values + (q >> 3)] |= 1 << (q & 7);
        }
        /* each bitmap's first byte carries the bits of the slots before the piece */
        for (let x = 0; x <= depth; x++) { u8.fill(0, vals[x], vals[x] + bitBytes); u8[vals[x]] = validity[x][made[x] >> 3] || 0; }
        if (!width) { u8.fill(0, leafOut, leafOut + bitBytes); u8[leafOut] = leaf[made[depth] >> 3] || 0; }
        const u32 = arena.u32(), i = d >> 2, extra = i + ND_FIELDS;
        u32.fill(0, i, i + words);
        for (let x = 0; x < depth; x++) {
          u32[extra + x] = p.thresholds[x];
          u32[extra + depth + x] = offs[x];
        }
        for (let x = 0; x <= depth; x++) u32[extra + 2 * depth + x] = vals[x];
        const counts = extra + 3 * depth + 1, st = counts + depth + 1;
        u32.set(state, st);
        u32[i + ND.defs] = defs;
        u32[i + ND.reps] = reps;
        u32[i + ND.n] = len;
        u32[i + ND.depth] = depth;
        u32[i + ND.maxDef] = maxDef;
        u32[i + ND.thresholds] = extra << 2;
        u32[i + ND.offsets] = (extra + depth) << 2;
        u32[i + ND.validity] = (extra + 2 * depth) << 2;
        u32[i + ND.counts] = counts << 2;
        u32[i + ND.values] = values;
        u32[i + ND.valuesCount] = k;
        u32[i + ND.width] = width;
        u32[i + ND.leafOut] = leafOut;
        u32[i + ND.state] = st << 2;
        u32[i + ND.flags] = (from === 0 ? NEST_FIRST : 0) | (last ? NEST_LAST : 0);
        const status = arena.exports.nested_assemble(d);
        const view = arena.u32(), out = arena.u8();
        if (status !== KERNEL_STATUS.ok) {
          throw new KernelDecline("the nested assembler refused the chunk (status " + status + ")", { status, detail: view[i + ND.rDetail] });
        }
        state.set(view.subarray(st, st + depth + 2));
        for (let x = 0; x <= depth; x++) {
          const c = view[counts + x], at = made[x];
          if (x < depth) {
            const entries = c + (last ? 1 : 0);
            offsets[x] = grow(offsets[x], 4 * at, 4 * (at + entries));
            offsets[x].set(out.subarray(offs[x], offs[x] + 4 * entries), 4 * at);
          }
          validity[x] = grow(validity[x], (at + 7) >> 3, (at + c + 7) >> 3);
          validity[x].set(out.subarray(vals[x], vals[x] + (((at & 7) + c + 7) >> 3)), at >> 3);
          if (x === depth) {
            if (width) {
              leaf = grow(leaf, at * width, (at + c) * width);
              leaf.set(out.subarray(leafOut, leafOut + c * width), at * width);
            } else {
              leaf = grow(leaf, (at + 7) >> 3, (at + c + 7) >> 3);
              leaf.set(out.subarray(leafOut, leafOut + (((at & 7) + c + 7) >> 3)), at >> 3);
            }
          }
          made[x] = at + c;
        }
      });
      vat += k;
      if (last) break;
    }
    const lists = [];
    for (let x = 0; x < depth; x++) {
      lists.push({ offsets: new Int32Array(exact(offsets[x], 4 * (made[x] + 1)).slice().buffer), validity: exact(validity[x], (made[x] + 7) >> 3) });
    }
    const slots = made[depth];
    return new ColumnBatch({ kind: p.output, length: made[0], values: typed(p.output, leaf, slots),
      validity: exact(validity[depth], (slots + 7) >> 3), bytes, lists, ...meta });
  }
}

/** `n` bytes of `buf`, copied when the rest is worth giving back. */
function exact(buf, n) {
  return buf.length - n > (n >> 3) + 64 ? buf.slice(0, n) : buf.subarray(0, n);
}

/** The first `rows` values of a byte buffer as the typed array the output kind reads as. */
function typed(output, buf, rows) {
  const width = OUTPUT_WIDTH[output];
  const b = exact(buf, width ? rows * width : (rows + 7) >> 3);
  switch (output) {
    case "i32":
    case "codes":
      return new Int32Array(b.buffer, b.byteOffset, rows);
    case "i64":
      return new BigInt64Array(b.buffer, b.byteOffset, rows);
    case "f32":
      return new Float32Array(b.buffer, b.byteOffset, rows);
    case "f64":
      return new Float64Array(b.buffer, b.byteOffset, rows);
    case "i128":
      return new BigInt64Array(b.buffer, b.byteOffset, rows * 2);
    default:
      return b;
  }
}
