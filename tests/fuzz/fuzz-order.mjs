#!/usr/bin/env node
/**
 * Fuzzes the order kernel (paris-kernels src/order) through its wrapper (src/page/infrastructure/kernels/order.js):
 *   - damaged inputs: dictionary codes past the dictionary, selections naming rows past the call: the kernel refuses
 *     (the wrapper answers null, and JS ranks), and never traps;
 *   - text against JS: random byte strings (ASCII, other UTF-8, invalid sequences, byte order marks) as views and as
 *     a dictionary: the kernel's best rows (order_top), its first rows of every row in order (order_sort) or its rows
 *     at a few places of the order (order_select) are the builder's comparator's over what TextDecoder gives, or null
 *     where the bytes are not their text's own; a counting pass (order_count) with nothing pinned gathers every row;
 *   - places past the rows (order_select) are refused.
 *
 *   node tests/fuzz/fuzz-order.mjs [cases]     (default 2000)
 */
import { pathToFileURL } from "node:url";
import { buildComparator } from "../../src/page/application/engine/builder/query.js";
import { ColumnBatch, rowsReader } from "../../src/page/domain/values/index.js";
import { openKernelOrder } from "../../src/page/infrastructure/kernels/index.js";
import { typeSpec } from "../../src/page/infrastructure/parquet/types.js";
import { rowsFromBatch } from "../../src/page/infrastructure/sources/columns.js";

function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return s / 4294967296; };
}

const TEXT = typeSpec({ type: "BYTE_ARRAY", maxRep: 0, maxDef: 1, chain: [], path: ["c"], logical: { name: "STRING" } });

function views(items) {
  const values = new Uint8Array(16 * Math.max(1, items.length)), w = new Uint32Array(values.buffer), long = [];
  let used = 0;
  items.forEach((b, j) => {
    w[4 * j] = b.length;
    if (b.length <= 12) values.set(b, 16 * j + 4);
    else { values.set(b.subarray(0, 4), 16 * j + 4); w[4 * j + 2] = used; long.push(b); used += b.length; }
  });
  const bytes = new Uint8Array(Math.max(1, used));
  let at = 0;
  for (const b of long) { bytes.set(b, at); at += b.length; }
  return new ColumnBatch({ kind: "view", length: items.length, values, bytes });
}

/**
 * @param {number} cases
 * @param {number} [seed]
 * @returns {{kernel: number, js: number, problems: string[]}}
 */
export function fuzzOrder(cases, seed = 11) {
  const rnd = prng(seed), randInt = (k) => Math.floor(rnd() * k);
  const ranker = openKernelOrder(64 * 1048576);
  const out = { kernel: 0, js: 0, problems: [] };
  const word = () => {
    const kind = randInt(4), len = randInt(20);
    if (kind === 0) return Uint8Array.from({ length: len }, () => 97 + randInt(4));
    if (kind === 1) return new TextEncoder().encode(["é", "日本", "😀", "á", "｡"][randInt(5)] + "x".repeat(randInt(14)));
    if (kind === 2) return Uint8Array.from([0xef, 0xbb, 0xbf, 97 + randInt(3)]);
    return Uint8Array.from({ length: len }, () => randInt(256));
  };
  for (let c = 0; c < cases && out.problems.length < 10; c++) {
    const n = randInt(60), damaged = rnd() < 0.2;
    let rows;
    if (rnd() < 0.5) {
      const dict = Array.from({ length: 1 + randInt(8) }, word);
      const codes = Uint8Array.from({ length: n }, () => randInt(dict.length + (damaged ? 3 : 0)));
      rows = rowsFromBatch(new ColumnBatch({ kind: "codes", length: n, values: codes, dictionary: views(dict) }), TEXT);
    } else rows = rowsFromBatch(views(Array.from({ length: n }, word)), TEXT);
    const index = rnd() < 0.3 ? Uint32Array.from({ length: randInt(n + 1) }, (_v, i) => (damaged && i === 0 ? n + randInt(5) : i)) : null;
    const dir = rnd() < 0.5 ? "ASC" : "DESC", k = 1 + randInt(10), keys = [{ rows, spec: TEXT, desc: dir === "DESC", nullsFirst: dir === "DESC" }];
    const op = randInt(4), total = index ? index.length : n;
    const places = Array.from({ length: 1 + randInt(3) }, () => randInt(total + (damaged ? 2 : 0)));
    let got;
    try {
      if (op === 0) got = ranker.top(keys, n, index, k, null, null);
      else if (op === 1) got = ranker.sort(keys, n, index, k);
      else if (op === 2) got = total ? ranker.select(keys, n, index, places) : null;
      else got = ranker.count(keys, n, index, { words: [[]], bits: 0, partial: 0n }, rnd() < 0.5 ? ranker.buckets() : null, n + 1);
    } catch (e) {
      out.problems.push("case " + c + " threw " + e.message);
      continue;
    }
    if (!got) { out.js++; continue; }
    out.kernel++;
    if (op === 2 && places.some((p) => p >= total)) { out.problems.push("case " + c + ": a place past the rows was selected"); continue; }
    /* a damaged call must have been refused; an accepted one is the comparator's answer over the text JS reads */
    if (damaged && (index ? index.some((r) => r >= n) : false)) { out.problems.push("case " + c + ": a selection past the call was ranked"); continue; }
    const read = rowsReader(rows), vals = Array.from({ length: n }, (_v, r) => read(r));
    const pool = index ? [...index] : [...Array(n).keys()];
    if (pool.some((r) => vals[r].includes("\ufffd") || vals[r].charCodeAt(0) === 0xfeff)) { out.problems.push("case " + c + ": text that is not its bytes' own was ranked"); continue; }
    if (op === 3) {
      if ([...got.rows].join() !== pool.join() || got.count !== pool.length) out.problems.push("case " + c + ": a count gathered " + [...got.rows].join() + " of " + pool.join());
      continue;
    }
    const sorted = pool.sort(buildComparator([{ ci: 0, dir }], [{ spec: TEXT, rows: vals }]));
    const want = op === 2 ? places.map((p) => sorted[p]) : sorted.slice(0, k), picked = op === 2 ? got : got.rows;
    if (want.join() !== [...picked].join()) out.problems.push("case " + c + ": " + [...picked].join() + " where the comparator gives " + want.join());
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cases = +(process.argv[2] || 2000);
  const r = fuzzOrder(cases);
  console.log("order: " + cases + " cases, " + r.kernel + " ranked in the kernel, " + r.js + " handed to JS");
  for (const p of r.problems) console.log("  " + p);
  process.exit(r.problems.length ? 1 : 0);
}
