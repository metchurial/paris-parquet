// One join input's row ids grouped by key (the key-first memo, phase P items 3 and 4). A key table numbers each
// distinct key of a slice; this keeps, per key number, the rows that carry it, as a compressed sparse row array: the
// rows of key k are rows[start[k] .. start[k + 1]), ascending. Row ids, never values: a page of the output fetches its
// values by row ranges afterwards.
//
// The larger input is kept in the order its rows were read instead (`finish({ byKey: false })`: each row's id and key,
// as the scan met them), so the join's output can follow that side's rows and a page of it reads a few of its row
// groups, not every one its keys are spread over.
//
// A heavy key (one whose rows alone would take more than its share of the budget) stops keeping ids once it passes
// that share: its later rows are counted per batch instead, and found again by re-reading that batch (a block nested
// loop over row ranges, Flow-Join, ICDE 2016). Its count stays exact, so the output's size does too.

/** @param {Uint32Array} a @param {number} need @returns {Uint32Array} */
function grown(a, need) {
  if (need <= a.length) return a;
  const b = new Uint32Array(Math.max(need, a.length * 2));
  b.set(a);
  return b;
}

/**
 * Row ids by key, built from the key numbers a kernel gave each row of a batch (domain-free: a key is a number).
 */
export class KeyRows {
  /**
   * @param {{heavyRows?: number}} [opts] rows of one key kept as ids at most; past it the key is counted per batch
   */
  constructor(opts) {
    this.cap = opts && opts.heavyRows > 0 ? opts.heavyRows : Infinity;
    this.pairKey = new Uint32Array(1024);
    this.pairRow = new Uint32Array(1024);
    this.pairs = 0;
    /* per key: every row seen, and whether it went over the cap */
    this.counts = new Uint32Array(256);
    this.heavy = new Uint8Array(256);
    this.keyCount = 0;
    /* per heavy key: [batch, rows, batch, rows, ...] of the rows not kept as ids */
    this.runs = new Map();
    this.start = null;
    this.rows = null;
    /** @type {{key: Uint32Array, row: Uint32Array} | null} the ids in the order they were added, when not by key */
    this.order = null;
    this.first = null;
  }

  ensureKeys(n) {
    if (n <= this.counts.length) return;
    const size = Math.max(n, this.counts.length * 2);
    const c = new Uint32Array(size), h = new Uint8Array(size);
    c.set(this.counts);
    h.set(this.heavy);
    this.counts = c;
    this.heavy = h;
  }

  /**
   * Adds a batch: row r (of [0, n)) has key keyBase + gids[r], or none where gids[r] is `none`. Its row id is base + r.
   * @param {Uint32Array} gids
   * @param {number} n
   * @param {number} base the batch's first row id
   * @param {number} batch which batch this is (what a heavy key's later rows are re-read by)
   * @param {number} keyBase added to every key number (a later slice's keys follow the earlier slices')
   * @param {number} none the key number that means "no key"
   * @param {ArrayLike<number>} [rowIds] row r's id where the batch is not a run of rows (a read narrowed to row ranges):
   *   then `base` is not used
   * @returns {number} rows added
   */
  add(gids, n, base, batch, keyBase, none, rowIds) {
    let added = 0, maxKey = -1;
    for (let r = 0; r < n; r++) { const g = gids[r]; if (g !== none && g > maxKey) maxKey = g; }
    if (maxKey < 0) return 0;
    this.ensureKeys(keyBase + maxKey + 1);
    if (keyBase + maxKey + 1 > this.keyCount) this.keyCount = keyBase + maxKey + 1;
    this.pairKey = grown(this.pairKey, this.pairs + n);
    this.pairRow = grown(this.pairRow, this.pairs + n);
    const counts = this.counts, heavy = this.heavy, pk = this.pairKey, pr = this.pairRow, cap = this.cap;
    let p = this.pairs;
    const passed = [];
    for (let r = 0; r < n; r++) {
      const g = gids[r];
      if (g === none) continue;
      const k = keyBase + g;
      added++;
      if (heavy[k]) { this.addRun(k, batch); continue; }
      pk[p] = k;
      pr[p] = rowIds ? rowIds[r] : base + r;
      p++;
      if (++counts[k] === cap) passed.push(k);
    }
    /* a key turns heavy from the next batch on: a batch's rows of a key are then all ids or all one run, so the nth row
       of a run is the nth row of the key that a re-read of its batch finds */
    for (const k of passed) heavy[k] = 1;
    this.pairs = p;
    return added;
  }

  addRun(k, batch) {
    let list = this.runs.get(k);
    if (!list) { list = []; this.runs.set(k, list); }
    if (list.length && list[list.length - 2] === batch) list[list.length - 1]++;
    else list.push(batch, 1);
  }

  /**
   * Ends the adding. By key (the default): the ids are sorted by key, stably, so each key's rows stay ascending. Not by
   * key: the ids stay in the order they were added, each beside its key (`order`), with each key's first id kept for a
   * heavy key's re-read; key k's i-th id is then not looked up by key.
   * @param {{byKey?: boolean}} [opts]
   */
  finish(opts) {
    const K = this.keyCount;
    if (opts && opts.byKey === false) {
      const key = this.pairKey.slice(0, this.pairs), row = this.pairRow.slice(0, this.pairs), first = new Uint32Array(K);
      for (let p = this.pairs - 1; p >= 0; p--) first[key[p]] = row[p];
      this.order = { key, row };
      this.first = first;
    } else {
      const start = new Uint32Array(K + 1);
      for (let p = 0; p < this.pairs; p++) start[this.pairKey[p] + 1]++;
      for (let k = 0; k < K; k++) start[k + 1] += start[k];
      const at = start.slice(0, K), rows = new Uint32Array(this.pairs);
      for (let p = 0; p < this.pairs; p++) rows[at[this.pairKey[p]]++] = this.pairRow[p];
      this.start = start;
      this.rows = rows;
    }
    /* the pairs were only the way there */
    this.pairKey = new Uint32Array(0);
    this.pairRow = new Uint32Array(0);
    return this;
  }

  /** @returns {number} distinct keys */
  keys() { return this.keyCount; }

  /** @param {number} k @returns {number} rows of key k kept as ids */
  idCount(k) { return k < this.keyCount ? this.counts[k] : 0; }

  /** @param {number} k @returns {number} key k's first row id (what a heavy key's later rows are compared with) */
  firstRow(k) { return this.order ? this.first[k] : this.rows[this.start[k]]; }

  /** @returns {Uint32Array} every key's rows, ids and runs alike (count(k) for each k) */
  countAll() {
    const out = this.counts.slice(0, this.keyCount);
    for (const [k, list] of this.runs) for (let i = 1; i < list.length; i += 2) out[k] += list[i];
    return out;
  }

  /** @param {number} k @returns {number} every row of key k: its ids and the rows of its runs */
  count(k) {
    if (k >= this.keyCount) return 0;
    let n = this.idCount(k);
    const list = this.runs.get(k);
    if (list) for (let i = 1; i < list.length; i += 2) n += list[i];
    return n;
  }

  /** @param {number} k @returns {boolean} whether some rows of key k are found only by re-reading their batch */
  ranged(k) { return this.runs.has(k); }

  /**
   * The i-th row of key k: its id, or for a row past the ids of a heavy key, the batch it is in and which of that
   * batch's rows of the key it is (counting from 0).
   * @param {number} k
   * @param {number} i
   * @returns {number | {batch: number, nth: number}}
   */
  rowAt(k, i) {
    const ids = this.idCount(k);
    if (i < ids) {
      if (this.order) throw new RangeError("the rows of key " + k + " are kept in the order they were read, not by key");
      return this.rows[this.start[k] + i];
    }
    let j = i - ids;
    const list = this.runs.get(k) || [];
    for (let x = 0; x < list.length; x += 2) {
      if (j < list[x + 1]) return { batch: list[x], nth: j };
      j -= list[x + 1];
    }
    throw new RangeError("row " + i + " of key " + k + " is past its " + this.count(k) + " rows");
  }

  /** @returns {number} bytes the ids hold */
  bytes() {
    const held = this.order ? 2 * this.order.row.length + this.first.length : this.rows ? this.rows.length + this.start.length : 2 * this.pairKey.length;
    return 4 * held + 5 * this.counts.length;
  }
}
