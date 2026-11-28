// A join's output kept factorized (the key-first memo, phase P item 3; Olteanu & Schleich, SIGMOD Record 2016):
// for each key, the rows of both sides that carry it, never their pairs. The prefix sums of |L_k| x |R_k| give the
// exact number of output rows without making one; a page at offset o is a binary search for its key and a divmod for
// its pair; COUNT and SUM distribute over the factors (SUM(l.x) = sum over k of sumL_k(x) x |R_k|).
//
// The output is, in order: the pairs (inner, left, right, full); then the left rows with no partner (left, full); then
// the right rows with no partner (right, full). A semi join is the left rows with a partner, an anti join those
// without, each once. Rows with no partner are found through a bitmap of the rows that have one, ranked so the i-th of
// them is a lookup and not a scan.
//
// The pairs follow one side's rows in the order they were read when that side was kept so (the larger input: KeyRows
// finish({ byKey: false })): each of its rows with all its partners, then the rows a heavy key did not keep as ids,
// key by key. A page then reads a stretch of the larger side's rows, a row group or two, rather than rows of every
// row group its keys are spread over. Kept by key on both sides, the pairs go key by key.

/** Bits per rank block: a block's set bits are counted once, so finding the i-th set bit scans one block at most. */
const RANK_BLOCK = 2048;
/** Rows of the ordered side per running total of the pairs before them: a row is found by a search and a scan of these. */
const ORDER_BLOCK = 256;

/** A bitmap over a side's rows with the rank of every block: the i-th set (or unset) bit in a search and a scan. */
export class BitRank {
  /**
   * @param {Uint8Array} bits one bit per row, least significant first
   * @param {number} n rows
   */
  constructor(bits, n) {
    this.bits = bits;
    this.n = n;
    const blocks = Math.ceil(n / RANK_BLOCK);
    this.before = new Float64Array(blocks + 1);
    let ones = 0;
    for (let b = 0; b < blocks; b++) {
      this.before[b] = ones;
      const from = (b * RANK_BLOCK) >> 3, to = Math.min(bits.length, ((b + 1) * RANK_BLOCK) >> 3);
      for (let i = from; i < to; i++) ones += BIT_COUNT[bits[i]];
    }
    this.before[blocks] = ones;
    /* bytes past n may hold stray bits: they are not rows */
    for (let r = n; r < Math.min(bits.length * 8, blocks * RANK_BLOCK); r++) if ((bits[r >> 3] >> (r & 7)) & 1) { ones--; this.before[blocks]--; }
    this.ones = ones;
  }

  /** @param {number} r @returns {boolean} */
  has(r) { return ((this.bits[r >> 3] >> (r & 7)) & 1) === 1; }

  /**
   * The row of the i-th set bit (`set`), or of the i-th unset one.
   * @param {number} i
   * @param {boolean} set
   * @returns {number}
   */
  nth(i, set) {
    const before = this.before, blocks = before.length - 1;
    const countBefore = (b) => (set ? before[b] : b * RANK_BLOCK - before[b]);
    let lo = 0, hi = blocks - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (countBefore(mid) <= i) lo = mid; else hi = mid - 1;
    }
    let left = i - countBefore(lo);
    for (let r = lo * RANK_BLOCK, end = Math.min(this.n, (lo + 1) * RANK_BLOCK); r < end; r++) {
      if (this.has(r) === set) { if (left === 0) return r; left--; }
    }
    throw new RangeError("bit " + i + " is past the bitmap");
  }
}
const BIT_COUNT = new Uint8Array(256).map((_v, i) => { let c = 0; for (let x = i; x; x >>= 1) c += x & 1; return c; });

/** A side's row in a page: its id, -1 for the NULLs of an outer join, or where a heavy key's row has to be re-read. */
export const FACTOR_NULL_ROW = -1;
export const FACTOR_RANGED_ROW = -2;

/**
 * The output of one join, factorized.
 */
export class FactorizedJoin {
  /**
   * @param {object} o
   * @param {string} o.type inner, left, right, full, semi or anti
   * @param {import("./key-rows.js").KeyRows} o.left the left side's rows by key (finished)
   * @param {import("./key-rows.js").KeyRows} o.right the right side's, with the same key numbers
   * @param {BitRank | null} [o.leftMatched] the left rows that have a partner (left, full, semi, anti)
   * @param {BitRank | null} [o.rightMatched] the right rows that have a partner (right, full)
   */
  constructor(o) {
    this.type = o.type;
    this.left = o.left;
    this.right = o.right;
    this.leftMatched = o.leftMatched || null;
    this.rightMatched = o.rightMatched || null;
    const K = Math.min(o.left.keys(), o.right.keys());
    const pairsOut = this.type !== "semi" && this.type !== "anti";
    const active = [];
    const prefix = [0];
    let total = 0, heavyBoth = null;
    if (pairsOut) {
      for (let k = 0; k < K; k++) {
        const a = o.left.count(k), b = o.right.count(k);
        if (!a || !b) continue;
        active.push(k);
        total += a * b;
        prefix.push(total);
        if (o.left.ranged(k) && o.right.ranged(k) && (!heavyBoth || a * b > heavyBoth.pairs)) heavyBoth = { key: k, left: a, right: b, pairs: a * b };
      }
    }
    this.active = Uint32Array.from(active);
    this.prefix = Float64Array.from(prefix);
    this.pairCount = total;
    /* the side whose read order the pairs follow, if one was kept so */
    this.ordered = pairsOut ? (o.left.order ? "left" : o.right.order ? "right" : null) : null;
    if (this.ordered) this.orderPairs();
    /** a key heavy on both sides: its pairs are counted, never made (the memo's "aggregates only") */
    this.heavyBoth = heavyBoth;
    const lm = this.leftMatched, rm = this.rightMatched;
    this.leftAlone = this.type === "left" || this.type === "full" ? lm.n - lm.ones : 0;
    this.rightAlone = this.type === "right" || this.type === "full" ? rm.n - rm.ones : 0;
    this.filtered = this.type === "semi" ? lm.ones : this.type === "anti" ? lm.n - lm.ones : 0;
    /** the exact number of output rows */
    this.total = pairsOut ? total + this.leftAlone + this.rightAlone : this.filtered;
  }

  /**
   * The pairs in the ordered side's read order: per row it kept as an id, its partners (the other side's rows of its
   * key); a running total of output rows every ORDER_BLOCK of those rows, so a row is found by a search and a short scan;
   * then the rows a heavy key did not keep as ids, key by key.
   */
  orderPairs() {
    const mine = this.ordered === "left" ? this.left : this.right, other = this.ordered === "left" ? this.right : this.left;
    const key = mine.order.key, P = key.length, partners = other.countAll();
    const blocks = new Float64Array(Math.ceil(P / ORDER_BLOCK) + 1);
    let total = 0;
    for (let p = 0; p < P; p++) {
      if (p % ORDER_BLOCK === 0) blocks[p / ORDER_BLOCK] = total;
      const k = key[p];
      if (k < partners.length) total += partners[k];
    }
    blocks[blocks.length - 1] = total;
    const tailKeys = [], tailPrefix = [total];
    for (const k of mine.runs.keys()) {
      const n = k < partners.length ? partners[k] : 0;
      if (!n) continue;
      total += (mine.count(k) - mine.idCount(k)) * n;
      tailKeys.push(k);
      tailPrefix.push(total);
    }
    this.order = { mine, other, key, row: mine.order.row, partners, blocks, idPairs: tailPrefix[0], tailKeys, tailPrefix };
  }

  /**
   * Where output row `o` (< pairCount) is in the read order: the ordered side's entry and which of its partners, or a
   * heavy key's row past its ids.
   * @returns {{p: number, j: number} | {tail: number, i: number, j: number}}
   */
  locateOrdered(o) {
    const t = this.order;
    if (o < t.idPairs) {
      const b = t.blocks;
      let lo = 0, hi = b.length - 2;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (b[mid] <= o) lo = mid; else hi = mid - 1;
      }
      let p = lo * ORDER_BLOCK, at = b[lo];
      for (;;) {
        const k = t.key[p], n = k < t.partners.length ? t.partners[k] : 0;
        if (o < at + n) return { p, j: o - at };
        at += n;
        p++;
      }
    }
    const tp = t.tailPrefix;
    let lo = 0, hi = t.tailKeys.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (tp[mid] <= o) lo = mid; else hi = mid - 1;
    }
    const k = t.tailKeys[lo], n = t.partners[k], local = o - tp[lo];
    return { tail: lo, i: t.mine.idCount(k) + Math.floor(local / n), j: local % n };
  }

  /**
   * Where output row `o` comes from.
   * @param {number} o
   * @returns {{segment: string, key?: number, at?: number, i?: number, j?: number, row?: number}}
   */
  locate(o) {
    if (o < 0 || o >= this.total) throw new RangeError("row " + o + " is not in the " + this.total + " rows of the join");
    if (this.type === "semi" || this.type === "anti") return { segment: "filtered", row: this.leftMatched.nth(o, this.type === "semi") };
    if (o < this.pairCount) {
      const p = this.prefix;
      let lo = 0, hi = this.active.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (p[mid] <= o) lo = mid; else hi = mid - 1;
      }
      const k = this.active[lo], local = o - p[lo];
      /* the side with more rows of the key is the outer loop: a page then walks few of its rows (a heavy key's rows
         are re-read, the other side's are at hand) */
      const nl = this.left.count(k), nr = this.right.count(k);
      if (nl >= nr) return { segment: "pairs", key: k, at: lo, i: Math.floor(local / nr), j: local % nr };
      return { segment: "pairs", key: k, at: lo, j: Math.floor(local / nl), i: local % nl };
    }
    o -= this.pairCount;
    if (o < this.leftAlone) return { segment: "left", row: this.leftMatched.nth(o, false) };
    return { segment: "right", row: this.rightMatched.nth(o - this.leftAlone, false) };
  }

  /**
   * Output rows [offset, offset + count) as row ids of each side: FACTOR_NULL_ROW where a side is NULL (an outer row),
   * FACTOR_RANGED_ROW where the row is one a heavy key did not keep (`ranged` then says which: its side, key and place).
   * Only the rows asked for are made: a page costs its own size whatever the total.
   * @param {number} offset
   * @param {number} count
   * @returns {{left: Float64Array, right: Float64Array, ranged: {at: number, side: string, key: number, batch: number, nth: number}[]}}
   */
  page(offset, count) {
    const n = Math.max(0, Math.min(count, this.total - offset));
    const left = new Float64Array(n), right = new Float64Array(n), ranged = [];
    const side = (rows, k, i, at, name) => {
      const v = rows.rowAt(k, i);
      if (typeof v === "number") return v;
      ranged.push({ at, side: name, key: k, batch: v.batch, nth: v.nth });
      return FACTOR_RANGED_ROW;
    };
    let x = 0;
    if (this.order) {
      /* the pairs in read order: a run of the ordered side's rows, each with its partners in turn */
      const t = this.order, mineIsLeft = this.ordered === "left", mineName = this.ordered, otherName = mineIsLeft ? "right" : "left";
      const put = (mineRow, otherRow) => { if (mineIsLeft) { left[x] = mineRow; right[x] = otherRow; } else { left[x] = otherRow; right[x] = mineRow; } };
      const refuse = (k) => { if (t.mine.ranged(k) && t.other.ranged(k)) throw new FactorRefusal({ key: k, left: this.left.count(k), right: this.right.count(k), pairs: this.left.count(k) * this.right.count(k) }); };
      while (x < n && offset + x < this.pairCount) {
        const w = this.locateOrdered(offset + x);
        if (w.p !== undefined) {
          for (let p = w.p, j = w.j; x < n && p < t.key.length; p++, j = 0) {
            const k = t.key[p], np = k < t.partners.length ? t.partners[k] : 0;
            if (np && j < np) refuse(k);
            for (; j < np && x < n; j++, x++) put(t.row[p], side(t.other, k, j, x, otherName));
          }
          continue;
        }
        for (let q = w.tail, i = w.i, j = w.j; x < n && q < t.tailKeys.length; q++, i = -1, j = 0) {
          const k = t.tailKeys[q], np = t.partners[k], all = t.mine.count(k);
          if (i < 0) i = t.mine.idCount(k);
          refuse(k);
          for (; i < all && x < n; i++, j = 0) for (; j < np && x < n; j++, x++) put(side(t.mine, k, i, x, mineName), side(t.other, k, j, x, otherName));
        }
      }
    }
    while (x < n) {
      const o = offset + x;
      const w = this.locate(o);
      if (w.segment === "pairs") {
        /* the rest of this key's pairs in one go, without searching for each */
        const k = w.key, nl = this.left.count(k), nr = this.right.count(k), outerLeft = nl >= nr;
        if (this.left.ranged(k) && this.right.ranged(k)) throw new FactorRefusal({ key: k, left: nl, right: nr, pairs: nl * nr });
        let i = w.i, j = w.j;
        const end = Math.min(n, x + (this.prefix[w.at + 1] - o));
        for (; x < end; x++) {
          left[x] = side(this.left, k, i, x, "left");
          right[x] = side(this.right, k, j, x, "right");
          if (outerLeft) { if (++j === nr) { j = 0; i++; } } else if (++i === nl) { i = 0; j++; }
        }
        continue;
      }
      if (w.segment === "right") { left[x] = FACTOR_NULL_ROW; right[x] = w.row; }
      else { left[x] = w.row; right[x] = FACTOR_NULL_ROW; }
      x++;
    }
    return { left, right, ranged };
  }

  /**
   * The rows of one side that are in the output, each with how many output rows it is in, as runs of ascending row ids:
   * a side kept in read order gives a run per pass the scan made over it, a side kept by key one run, and its rows with
   * no partner (an outer join's) one more. COUNT and SUM over the join read a side's column through these, a row group
   * at a time, with no pair made (SUM(l.x) = sum over l of x times its partners). A heavy key's rows not kept as ids
   * are refused: they would have to be re-read to be found.
   * @param {string} side "left" or "right"
   * @returns {{rows: Uint32Array, times: Uint32Array}[]}
   */
  weights(side) {
    const mine = side === "left" ? this.left : this.right, other = side === "left" ? this.right : this.left;
    /* the rows whose bit in a ranked bitmap is `set`, once each */
    const byBit = (rank, set) => {
      const rows = new Uint32Array(set ? rank.ones : rank.n - rank.ones);
      for (let r = 0, i = 0; r < rank.n && i < rows.length; r++) if (rank.has(r) === set) rows[i++] = r;
      return { rows, times: new Uint32Array(rows.length).fill(1) };
    };
    /* a semi or anti join's output is the left side's rows, each once */
    if (this.type === "semi" || this.type === "anti") return side === "left" ? [byBit(this.leftMatched, this.type === "semi")] : [];
    for (const k of this.active) if (mine.ranged(k)) throw new FactorRefusal({ key: k, left: this.left.count(k), right: this.right.count(k), pairs: this.left.count(k) * this.right.count(k) }, "a SUM over a heavy key's rows needs them re-read");
    const runs = [], partners = other.countAll();
    if (mine.order) {
      const key = mine.order.key, row = mine.order.row;
      let from = 0;
      const cut = (to) => {
        const rows = [], times = [];
        for (let p = from; p < to; p++) { const k = key[p], n = k < partners.length ? partners[k] : 0; if (n) { rows.push(row[p]); times.push(n); } }
        if (rows.length) runs.push({ rows: Uint32Array.from(rows), times: Uint32Array.from(times) });
        from = to;
      };
      for (let p = 1; p < key.length; p++) if (row[p] < row[p - 1]) cut(p);
      cut(key.length);
    } else {
      let n = 0;
      for (const k of this.active) for (let i = 0, c = mine.idCount(k); i < c; i++) n = Math.max(n, mine.rowAt(k, i) + 1);
      const w = new Uint32Array(n);
      for (const k of this.active) for (let i = 0, c = mine.idCount(k); i < c; i++) w[mine.rowAt(k, i)] += partners[k];
      let m = 0;
      for (let r = 0; r < n; r++) if (w[r]) m++;
      const rows = new Uint32Array(m), times = new Uint32Array(m);
      for (let r = 0, i = 0; r < n; r++) if (w[r]) { rows[i] = r; times[i++] = w[r]; }
      if (m) runs.push({ rows, times });
    }
    const alone = side === "left" ? this.leftAlone : this.rightAlone;
    if (alone) runs.push(byBit(side === "left" ? this.leftMatched : this.rightMatched, false));
    return runs;
  }

  /**
   * SUM and the non-null count of a column of one side over every output row, computed over the factors (weights): each
   * row's value times the output rows it is in. No pair is made.
   * @param {string} side "left" or "right"
   * @param {(row: number) => number | null} value the column's value at a row id of that side (null for NULL)
   * @returns {{sum: number, n: number}}
   */
  sumOver(side, value) {
    let sum = 0, n = 0;
    for (const run of this.weights(side)) {
      for (let i = 0; i < run.rows.length; i++) {
        const v = value(run.rows[i]);
        if (v === null || v === undefined || Number.isNaN(v)) continue;
        sum += v * run.times[i];
        n += run.times[i];
      }
    }
    return { sum, n };
  }

  /** @returns {number} bytes the factors hold */
  bytes() {
    return this.left.bytes() + this.right.bytes() + 12 * this.active.length +
      (this.leftMatched ? this.leftMatched.bits.length + 8 * this.leftMatched.before.length : 0) +
      (this.rightMatched ? this.rightMatched.bits.length + 8 * this.rightMatched.before.length : 0);
  }
}

/** Expanding a key that is heavy on both sides: its pairs are only counted (the memo's section 5, phase P item 4). */
export class FactorRefusal extends Error {
  /**
   * @param {{key: number, left: number, right: number, pairs: number}} heavy
   * @param {string} [why]
   */
  constructor(heavy, why) {
    super((why || "the rows of one key are too many on both sides to pair") + ": it gives " + heavy.pairs.toExponential(2) +
      " rows (" + heavy.left + " x " + heavy.right + "); its COUNT is exact, and the rows of other keys page as usual");
    this.heavy = heavy;
  }
}
