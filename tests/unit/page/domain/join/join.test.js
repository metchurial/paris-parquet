// The pure parts of the key-first join (src/page/domain/join): row ids grouped by key, the factorized output against the
// pairs a nested loop makes (every join type, exact totals, any page, SUM over the factors, heavy keys kept as counted
// runs and refused when heavy on both sides), the ranked bitmaps, the transfer plan and the slice packing.

import assert from "node:assert/strict";
import { test } from "node:test";
import { BitRank, FACTOR_NULL_ROW, FACTOR_RANGED_ROW, FactorizedJoin, FactorRefusal, KeyRows, LIP_FIRST_ROWS, packBuckets, transferPays, transferPlan } from "../../../../../src/page/domain/join/index.js";

const NONE = 0xffffffff;
let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
const randInt = (n) => Math.floor(rnd() * n);

/** Key numbers as a kernel would give them: equal keys one number, numbered as rows meet them; null keys none. */
function number(keys, table) {
  const out = new Uint32Array(keys.length);
  keys.forEach((k, r) => {
    if (k === null) { out[r] = NONE; return; }
    if (!table.has(k)) table.set(k, table.size);
    out[r] = table.get(k);
  });
  return out;
}

/** The pairs a nested loop makes for `type`, as sorted "l,r" strings (-1 for a NULL side). */
function naive(type, left, right) {
  const out = [];
  const hitR = new Set();
  left.forEach((lk, l) => {
    let hit = false;
    right.forEach((rk, r) => {
      if (lk === null || rk === null || lk !== rk) return;
      hit = true;
      hitR.add(r);
      if (type !== "semi" && type !== "anti") out.push(l + "," + r);
    });
    if (type === "semi" && hit) out.push(l + ",-1");
    if (type === "anti" && !hit) out.push(l + ",-1");
    if ((type === "left" || type === "full") && !hit) out.push(l + ",-1");
  });
  if (type === "right" || type === "full") right.forEach((_k, r) => { if (!hitR.has(r)) out.push("-1," + r); });
  return out.sort();
}

/** Builds the factorized join the way the engine does: the build side keyed, the probe side looked up. */
function factorize(type, left, right, opts = {}) {
  const table = new Map();
  /* the right is the build side here: its keys are numbered first, the left's looked up */
  const rg = number(right, table);
  const lg = new Uint32Array(left.length);
  left.forEach((k, r) => { lg[r] = k === null || !table.has(k) ? NONE : table.get(k); });
  const L = new KeyRows({ heavyRows: opts.heavyLeft }), R = new KeyRows({ heavyRows: opts.heavyRight });
  /* in batches of 7 rows, so a heavy key's runs span several */
  for (let a = 0; a < left.length; a += 7) L.add(lg.subarray(a, a + 7), Math.min(7, left.length - a), a, a / 7, 0, NONE);
  for (let a = 0; a < right.length; a += 5) R.add(rg.subarray(a, a + 5), Math.min(5, right.length - a), a, a / 5, 0, NONE);
  /* the probe side kept in the order it was read, as the engine keeps the larger input, or by key */
  L.finish({ byKey: !opts.ordered });
  R.finish();
  const lm = new Uint8Array((left.length + 8) >> 3), rm = new Uint8Array((right.length + 8) >> 3);
  left.forEach((k, r) => { if (k !== null && right.includes(k)) lm[r >> 3] |= 1 << (r & 7); });
  right.forEach((k, r) => { if (k !== null && left.includes(k)) rm[r >> 3] |= 1 << (r & 7); });
  return new FactorizedJoin({ type, left: L, right: R, leftMatched: new BitRank(lm, left.length), rightMatched: new BitRank(rm, right.length) });
}

/** Every output row of a factorized join, paging `size` rows at a time, with ranged rows found by brute force. */
function expand(f, size, left, right) {
  const out = [];
  for (let at = 0; at < f.total; at += size) {
    const p = f.page(at, size);
    for (const g of p.ranged) {
      /* the nth row of key g.key in batch g.batch, as the engine re-reads it */
      const keys = g.side === "left" ? left : right, ids = g.side === "left" ? f.left : f.right, per = g.side === "left" ? 7 : 5;
      const want = keys[ids.firstRow(g.key)];
      const rows = [];
      for (let r = g.batch * per; r < Math.min(keys.length, (g.batch + 1) * per); r++) if (keys[r] === want) rows.push(r);
      (g.side === "left" ? p.left : p.right)[g.at] = rows[g.nth];
    }
    for (let i = 0; i < p.left.length; i++) out.push(p.left[i] + "," + p.right[i]);
  }
  return out.sort();
}

const shapes = {
  uniform: (n, d) => Array.from({ length: n }, () => randInt(d)),
  zipf: (n, d) => Array.from({ length: n }, () => Math.min(d - 1, Math.floor(1 / (rnd() + 1 / d)) - 1)),
  distinct: (n) => Array.from({ length: n }, (_v, i) => i),
  nulls: (n, d) => Array.from({ length: n }, () => (rnd() < 0.3 ? null : randInt(d))),
  empty: () => [],
};

test("the factorized output is the nested loop's pairs, for every join type and key shape, paged at any size", () => {
  for (const ordered of [false, true]) {
    for (const type of ["inner", "left", "right", "full", "semi", "anti"]) {
      for (const [ls, rs] of [["uniform", "uniform"], ["zipf", "zipf"], ["distinct", "uniform"], ["nulls", "nulls"], ["empty", "uniform"], ["uniform", "empty"], ["empty", "empty"]]) {
        const left = shapes[ls](randInt(600) + 1, 12), right = shapes[rs](randInt(60) + 1, 12);
        const f = factorize(type, left, right, { ordered });
        const want = naive(type, left, right);
        const what = type + " " + ls + "/" + rs + (ordered ? " in read order" : " by key");
        assert.equal(f.total, want.length, what + ": the exact total");
        for (const size of [1, 3, 64, 1000]) assert.deepEqual(expand(f, size, left, right), want, what + " paged by " + size);
      }
    }
  }
});

test("kept in read order, the pairs follow the larger side's rows: a page is a stretch of them, each with its partners", () => {
  const left = shapes.uniform(5000, 40), right = shapes.uniform(300, 40);
  for (const type of ["inner", "left", "full"]) {
    const f = factorize(type, left, right, { ordered: true });
    const pairs = f.page(0, f.total), rows = [...pairs.left].filter((r) => r >= 0);
    const pairsEnd = type === "inner" ? rows.length : f.pairCount;
    for (let i = 1; i < pairsEnd; i++) assert.ok(rows[i] >= rows[i - 1], type + ": the left rows ascend through the pairs (" + rows[i - 1] + " then " + rows[i] + ")");
    /* a page in the middle reads a narrow stretch of the larger side, not rows from all over it */
    const mid = f.page(Math.floor(f.pairCount / 2), 100), span = Math.max(...mid.left) - Math.min(...mid.left.filter((r) => r >= 0));
    assert.ok(span < 100, type + ": 100 output rows come from " + span + " consecutive left rows");
  }
});

test("a heavy key keeps its first rows as ids and the rest as counted runs: the total stays exact and every pair comes out", () => {
  for (const type of ["inner", "left", "right"]) {
    const left = Array.from({ length: 200 }, (_v, i) => (i % 3 ? 1 : i % 5)), right = Array.from({ length: 40 }, (_v, i) => (i % 4 ? 1 : 2));
    /* one side heavy at a time (both is the refused case below); a preserved side keeps every id, as the engine has it */
    for (const ordered of [false, true]) {
      const f = factorize(type, left, right, { ordered, heavyLeft: type === "inner" || type === "right" ? 10 : undefined, heavyRight: type === "left" ? 6 : undefined });
      assert.equal(f.total, naive(type, left, right).length);
      assert.deepEqual(expand(f, 17, left, right), naive(type, left, right), type + (ordered ? " in read order" : ""));
      const p = f.page(0, f.total);
      assert.ok(p.ranged.length > 0 && [...p.left, ...p.right].includes(FACTOR_RANGED_ROW), type + ": a page of a heavy key asks for its rows to be re-read");
    }
  }
});

test("a key heavy on both sides is counted, and expanding it is refused with its number; other keys still page", () => {
  const left = Array.from({ length: 100 }, (_v, i) => (i < 90 ? 7 : i)), right = Array.from({ length: 100 }, (_v, i) => (i < 80 ? 7 : 1000 + i));
  right[99] = 95;
  for (const ordered of [false, true]) {
    const f = factorize("inner", left, right, { ordered, heavyLeft: 4, heavyRight: 4 });
    assert.equal(f.total, 90 * 80 + 1);
    assert.equal(f.heavyBoth.pairs, 7200);
    assert.throws(() => f.page(0, 10), (e) => e instanceof FactorRefusal && /7\.20e\+3 rows \(90 x 80\)/.test(e.message));
    /* by key the other key's one pair is last; in read order it comes where its left row (95) is, after the heavy key's (key 0's) ids */
    const at = ordered ? f.left.idCount(0) * 80 : f.total - 1, one = f.page(at, 1);
    assert.deepEqual([one.left[0], one.right[0]], [95, 99]);
  }
});

test("SUM over the factors equals the sum over the expanded rows, NULLs and outer rows included", () => {
  for (const type of ["inner", "left", "right", "full", "semi", "anti"]) {
    const left = shapes.nulls(80, 9), right = shapes.zipf(50, 9);
    const lv = left.map((_k, r) => (r % 11 === 0 ? null : r * 1.5)), rv = right.map((_k, r) => r - 20);
    for (const ordered of [false, true]) {
    const f = factorize(type, left, right, { ordered });
    for (const [side, vals] of [["left", lv], ["right", rv]]) {
      let sum = 0, n = 0;
      for (const pair of naive(type, left, right)) {
        const id = +pair.split(",")[side === "left" ? 0 : 1];
        if (id === FACTOR_NULL_ROW || vals[id] === null) continue;
        if ((type === "semi" || type === "anti") && side === "right") continue;
        sum += vals[id]; n++;
      }
      const got = f.sumOver(side, (row) => vals[row]);
      assert.equal(got.n, n, type + " " + side + " count");
      assert.ok(Math.abs(got.sum - sum) < 1e-9 * Math.max(1, Math.abs(sum)), type + " " + side + " sum");
    }
    }
  }
});

test("a 10^9-row output is counted and paged without making it: 1,000 keys x 1,000 x 1,000 rows", () => {
  const n = 1000000, L = new KeyRows(), R = new KeyRows(), g = new Uint32Array(n);
  for (let r = 0; r < n; r++) g[r] = r % 1000;
  L.add(g, n, 0, 0, 0, NONE);
  R.add(g, n, 0, 0, 0, NONE);
  L.finish();
  R.finish();
  const f = new FactorizedJoin({ type: "inner", left: L, right: R });
  assert.equal(f.total, 1e9);
  const p = f.page(999999990, 20);
  assert.equal(p.left.length, 10);
  /* the last key is 999: its rows are 999, 1999, ..., and the last pair is its last row with its last row */
  assert.equal(p.left[9], 999999);
  assert.equal(p.right[9], 999999);
  assert.ok(f.bytes() < 32 * 1048576, "two million ids and their keys, not a billion pairs");
});

test("BitRank finds the i-th set and unset bit across blocks", () => {
  const n = 10000, bits = new Uint8Array((n + 7) >> 3), set = [], unset = [];
  for (let r = 0; r < n; r++) if (rnd() < 0.3) { bits[r >> 3] |= 1 << (r & 7); set.push(r); } else unset.push(r);
  const rank = new BitRank(bits, n);
  assert.equal(rank.ones, set.length);
  for (let i = 0; i < set.length; i += 97) assert.equal(rank.nth(i, true), set[i]);
  for (let i = 0; i < unset.length; i += 89) assert.equal(rank.nth(i, false), unset[i]);
});

test("the transfer plan roots at the largest input, goes up then down the tree, and never reduces a preserved side", () => {
  const p = transferPlan([{ id: "fact", rows: 1e8 }, { id: "dim", rows: 1e3 }, { id: "date", rows: 3e3 }, { id: "store", rows: 400 }],
    [{ a: "fact", b: "dim" }, { a: "fact", b: "date" }, { a: "date", b: "store", preserves: ["date"] }, { a: "dim", b: "store" }]);
  assert.equal(p.root, "fact");
  assert.equal(p.tree.length, 3, "a spanning tree: the cycle's fourth edge is left out");
  const sent = (list) => list.map((s) => s.from + ">" + s.to);
  /* store reaches the tree under date (its larger neighbour) and date is preserved by that LEFT join: store never filters it */
  assert.ok(!sent(p.forward).includes("store>date"));
  assert.deepEqual(sent(p.forward).slice(-2).sort(), ["date>fact", "dim>fact"]);
  assert.ok(sent(p.backward).includes("fact>dim") && sent(p.backward).includes("fact>date"));
  assert.ok(sent(p.backward).includes("date>store"));
});

test("LIP abandons a filter that keeps more than 90% of its first rows, and only then", () => {
  assert.equal(transferPays(LIP_FIRST_ROWS - 1, LIP_FIRST_ROWS - 1), true);
  assert.equal(transferPays(LIP_FIRST_ROWS, LIP_FIRST_ROWS * 0.95), false);
  assert.equal(transferPays(LIP_FIRST_ROWS, LIP_FIRST_ROWS * 0.5), true);
});

test("packBuckets fits every slice, puts each bucket in one, and gives up past the most slices", () => {
  const sizes = Float64Array.from({ length: 1024 }, () => rnd() * 100);
  const p = packBuckets(sizes, 6000, 64);
  assert.ok(p && p.P >= Math.ceil(p.total / 6000));
  for (const l of p.load) assert.ok(l <= 6000);
  assert.equal(packBuckets(sizes, 50, 64), null, "a bucket alone over the capacity");
  assert.equal(packBuckets(sizes, 600, 64), null, "more slices than allowed");
});

test("KeyRows keeps each key's rows ascending, row ids as given", () => {
  const k = new KeyRows();
  k.add(Uint32Array.from([1, 0, NONE, 1]), 4, 100, 0, 0, NONE);
  k.add(Uint32Array.from([0, 2]), 2, 0, 1, 3, NONE, [500, 501]);
  k.finish();
  assert.equal(k.keys(), 6);
  assert.deepEqual([k.rowAt(1, 0), k.rowAt(1, 1), k.rowAt(0, 0), k.rowAt(3, 0), k.rowAt(5, 0)], [100, 103, 101, 500, 501]);
  assert.equal(k.count(2), 0);
});
