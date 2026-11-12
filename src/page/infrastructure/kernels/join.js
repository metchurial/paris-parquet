// The join kernels (the key-first memo, section 5, phase K item 4 and phase P items 2 to 4) as the engine runs a
// join: a key table per slice of the build side, in an instance of its own, that numbers each distinct key and looks
// the probe side's keys up without growing; and blocked Bloom filters, built from one input's surviving keys and tested
// against another's, so rows with no partner go before any table is probed.
//
// Keys are staged exactly as the aggregation kernels stage a grouping key (aggregate.js aggStageColumn: typed arrays,
// column batches, dictionary codes, plain values encoded as their domain says), and hashed by the same function, so a
// slice of hash buckets names the same keys on both sides and in every pass. What comes back is row ids: which key
// each row has (a dense number per distinct key), never a value. Pairing the rows is the caller's (domain/join).

import { AGG_DOMAIN, AGG_FEED, AGG_SLICE, aggCuts, aggStageColumn, KernelAgg, kernelAggRefusal } from "./aggregate.js";
import { KERNEL_STATUS } from "./loader.js";

/** A row in no key's group: a NULL key, a key of another slice, a probe key the build side does not have. */
export const JOIN_NONE = 0xffffffff;
/**
 * Bits a key costs in a Bloom filter. Ten bits gives about 1% false positives for a classic filter; the blocked
 * layout trades a little of that for one cache line a probe, measured at about 1.5% (tests/unit/page/infrastructure/kernels/join.test.js).
 */
export const BLOOM_BITS_PER_KEY = 10;
/* Bloom (32 bytes, bloom.h) as u32 fields */
const BLOOM = { blocks: 0, nblocks: 1, nkeys: 2, keyDomains: 3, rDetail: 4, rCount: 5 };
/* rows a call stages at most: a quarter of what an aggregate stages, so a slice's arena is mostly its keys (65,536 rows
   of keys and their key numbers are under a megabyte; a call costs microseconds) */
export const JOIN_CALL_ROWS = 1 << 16;

/**
 * Splits rows [0, n) into the calls a kernel takes (no call spans two segments of a column, none holds more than
 * JOIN_CALL_ROWS rows) and hands each call its rows `a`, `len` and, with an index, the selection within it.
 */
function joinCalls(keyRows, n, index, each) {
  const cuts = new Set([0, n]);
  for (const r of keyRows) aggCuts(cuts, r, n);
  const bounds = [...cuts].sort((x, y) => x - y);
  let ix = 0;
  for (let s = 0; s + 1 < bounds.length; s++) {
    for (let a = bounds[s]; a < bounds[s + 1]; a += JOIN_CALL_ROWS) {
      const len = Math.min(JOIN_CALL_ROWS, bounds[s + 1] - a);
      let sel = null;
      if (index) {
        const from = ix;
        while (ix < index.length && index[ix] < a + len) ix++;
        if (ix === from) continue;
        sel = new Uint32Array(ix - from);
        for (let j = from; j < ix; j++) sel[j - from] = index[j] - a;
      }
      each(a, len, sel);
    }
  }
}

/**
 * One slice of a join's build side as a key table: every distinct key of the slice numbered densely (0, 1, ...) in
 * the order rows meet it; a probe looks keys up without adding any. A NULL in any key column is in no group.
 */
export class KernelJoinKeys {
  /**
   * @param {import("./aggregate.js").AggInstance} inst an instance of its own (AggInstance.open), sized from the budget
   * @param {import("./aggregate.js").AggDom[]} doms each key column's domain, the same on both sides
   * @param {{table: Uint16Array, k: number} | null} [slice] keep only keys whose hash bucket is in slice k
   * @param {{min: bigint, n: number} | null} [direct] a single integer key the footer bounds densely, found by value
   */
  constructor(inst, doms, slice, direct) {
    inst.kernel = "join";
    this.inst = inst;
    this.doms = doms;
    this.agg = new KernelAgg(inst, { keys: doms, folds: [], join: true, direct: direct || null, callRows: JOIN_CALL_ROWS,
      slice: slice ? { mode: AGG_SLICE.groups, table: slice.table, k: slice.k } : null });
    this.probing = false;
  }

  /**
   * Adds rows [0, n) (those in `index`, ascending, when given) of the build side's key columns.
   * @param {any[]} keyRows each key column's rows
   * @param {number} n
   * @param {Int32Array | Uint32Array | number[] | null} [index]
   * @param {import("./aggregate.js").AggDom[]} [doms] how this side stores its keys, where it differs from the table's
   *   domains (an integer column keyed as a double); the domain itself must be the table's
   * @returns {Uint32Array} each row's key number, JOIN_NONE where it has none
   */
  build(keyRows, n, index, doms) {
    if (this.probing) throw new Error("a join's key table is built before it is probed");
    const gids = new Uint32Array(n).fill(JOIN_NONE);
    this.agg.feed(keyRows, [], n, index || null, gids, doms);
    return gids;
  }

  /**
   * Looks rows [0, n) of the probe side's key columns up.
   * @param {any[]} keyRows
   * @param {number} n
   * @param {Int32Array | Uint32Array | number[] | null} [index]
   * @param {import("./aggregate.js").AggDom[]} [doms] as build()
   * @returns {Uint32Array} each row's key number on the build side, JOIN_NONE where the build side has no such key
   */
  probe(keyRows, n, index, doms) {
    if (!this.probing) { this.agg.lookupOnly(true); this.probing = true; }
    const gids = new Uint32Array(n).fill(JOIN_NONE);
    this.agg.feed(keyRows, [], n, index || null, gids, doms);
    return gids;
  }

  /** @returns {number} distinct keys in the table */
  keys() { return this.agg.groups(); }

  /** @returns {Uint32Array} the build rows of each key */
  rowCounts() { return this.agg.rowCounts(); }

  /**
   * Key column k of every key, as JS values: what a key set pushed to a database or tested against a Parquet Bloom
   * filter is made of.
   * @param {number} k
   * @returns {any[]}
   */
  keyValues(k) { return this.agg.keyValues(k); }
}

/**
 * A blocked Bloom filter over one input's keys, in an instance's arena: built from the rows that survive on that side,
 * tested against another input's rows of the same key domains.
 */
export class KernelBloom {
  /**
   * @param {import("./aggregate.js").AggInstance} inst
   * @param {import("./aggregate.js").AggDom[]} doms
   * @param {number} keys how many keys it will hold (rows are an upper bound): it is sized at BLOOM_BITS_PER_KEY a key
   * @param {number} [nblocks] its size in 32-byte blocks instead, to match another filter for and()
   */
  constructor(inst, doms, keys, nblocks) {
    inst.kernel = "join";
    this.inst = inst;
    this.doms = doms;
    this.nblocks = nblocks || Math.max(1, Math.ceil((Math.max(1, keys) * BLOOM_BITS_PER_KEY) / 256));
    this.bytes = 32 * this.nblocks;
    const arena = inst.arena;
    this.ptr = arena.alloc(32 + 4 * Math.max(1, doms.length), 16);
    const blocks = this.ptr ? arena.alloc(this.bytes, 16) : 0;
    if (!this.ptr || !blocks) throw kernelAggRefusal("join", KERNEL_STATUS.noMemory, "the arena cannot hold a Bloom filter of " + this.bytes + " bytes");
    arena.u8().fill(0, blocks, blocks + this.bytes);
    arena.u8().fill(0, this.ptr, this.ptr + 32);
    const u32 = arena.u32(), i = this.ptr >> 2, kd = this.ptr + 32;
    u32[i + BLOOM.blocks] = blocks;
    u32[i + BLOOM.nblocks] = this.nblocks;
    u32[i + BLOOM.nkeys] = doms.length;
    u32[i + BLOOM.keyDomains] = kd;
    doms.forEach((d, j) => { u32[(kd >> 2) + j] = d.domain; });
    this.added = 0;
  }

  /** Stages one call's key columns and Feed; `run(feed, scratch)` makes the kernel call and returns its status. */
  call(keyRows, a, len, sel, run, doms) {
    const inst = this.inst;
    try {
      const nk = this.doms.length;
      const keys = inst.block(64 * nk), f = inst.block(32), scratch = inst.block(inst.ex.bloom_piece_bytes());
      for (let k = 0; k < nk; k++) aggStageColumn(inst, keys + 64 * k, keyRows[k], (doms || this.doms)[k], a, len);
      const selAt = sel ? inst.put(sel) : 0;
      const u32 = inst.arena.u32(), i = f >> 2;
      u32.fill(0, i, i + 8);
      u32[i + AGG_FEED.n] = len;
      u32[i + AGG_FEED.sel] = selAt;
      u32[i + AGG_FEED.selN] = sel ? sel.length : 0;
      u32[i + AGG_FEED.keys] = keys;
      const status = run(f, scratch);
      if (status === KERNEL_STATUS.decline) throw kernelAggRefusal("join", status, "text the kernels cannot hash as JS reads it, in " + len + " rows");
      if (status !== KERNEL_STATUS.ok) throw kernelAggRefusal("join", status, "a Bloom filter call refused " + len + " rows", true);
      return inst.arena.u32()[(this.ptr >> 2) + BLOOM.rCount];
    } finally {
      inst.unstage();
    }
  }

  /**
   * Adds the keys of rows [0, n) (those in `index` when given); rows with a NULL key add nothing.
   * @param {any[]} keyRows
   * @param {number} n
   * @param {Int32Array | Uint32Array | number[] | null} [index]
   * @param {import("./aggregate.js").AggDom[]} [doms] how these rows store their keys (KernelJoinKeys.build)
   * @returns {number} keys added
   */
  add(keyRows, n, index, doms) {
    let added = 0;
    joinCalls(keyRows, n, index || null, (a, len, sel) => {
      added += this.call(keyRows, a, len, sel, (f, scratch) => this.inst.ex.bloom_add(this.ptr, f, scratch), doms);
    });
    this.added += added;
    return added;
  }

  /**
   * Tests rows [0, n) (those in `index` when given): a row passes where its key may be in the filter. A row with a NULL
   * key never passes; a row that fails has no partner on the side the filter was built from.
   * @param {any[]} keyRows
   * @param {number} n
   * @param {Int32Array | Uint32Array | number[] | null} [index]
   * @param {import("./aggregate.js").AggDom[]} [doms] as add()
   * @returns {{bits: Uint8Array, passed: number}} one bit per row, least significant first
   */
  test(keyRows, n, index, doms) {
    const bits = new Uint8Array((n + 7) >> 3);
    let passed = 0;
    joinCalls(keyRows, n, index || null, (a, len, sel) => {
      const inst = this.inst;
      let out = 0;
      passed += this.call(keyRows, a, len, sel, (f, scratch) => {
        out = inst.block(((len + 7) >> 3) + 1);
        const status = inst.ex.bloom_test(this.ptr, f, scratch, out);
        if (status === KERNEL_STATUS.ok) {
          const got = new Uint8Array(inst.arena.memory.buffer, out, (len + 7) >> 3);
          /* calls start on a multiple of 8 rows only when a segment does: the bits are shifted into place otherwise */
          if ((a & 7) === 0) { for (let j = 0; j < got.length; j++) bits[(a >> 3) + j] |= got[j]; }
          else for (let r = 0; r < len; r++) if ((got[r >> 3] >> (r & 7)) & 1) bits[(a + r) >> 3] |= 1 << ((a + r) & 7);
        }
        return status;
      }, doms);
    });
    return { bits, passed };
  }

  /**
   * Keeps in this filter only what `other` (of the same size) also holds: a side that hears from several neighbours of
   * the transfer tree tests one filter.
   * @param {KernelBloom} other
   */
  and(other) {
    if (other.inst !== this.inst) throw new Error("Bloom filters of two instances cannot be intersected");
    if (this.inst.ex.bloom_and(this.ptr, other.ptr) !== KERNEL_STATUS.ok) throw new Error("Bloom filters of different sizes cannot be intersected");
  }
}

/**
 * The kernels' domain for a join key of SQL type `type` (application/engine/expressions/core.js), read from the JS values the rows give, or null
 * where only the JS join compares it (a padded char(n), numeric of no declared scale, intervals, arrays, bytes).
 * @param {any} type
 * @returns {import("./aggregate.js").AggDom | null}
 */
export function joinDomOfType(type) {
  switch (type && type.t) {
    case "smallint": case "int": case "bigint": return { domain: AGG_DOMAIN.int, values: true };
    case "float": case "double": case "date": case "timestamp": case "time": return { domain: AGG_DOMAIN.float, values: true };
    case "decimal": return type.s === null || type.s === undefined ? null : { domain: AGG_DOMAIN.dec, scale: type.s, precision: type.p || 38, values: true };
    case "string": return type.fixed || type.padded ? null : { domain: AGG_DOMAIN.text, values: true };
    case "boolean": return { domain: AGG_DOMAIN.bool, values: true };
    default: return null;
  }
}
