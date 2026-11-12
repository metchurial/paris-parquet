#!/usr/bin/env node
/**
 * Fuzzes the predicate kernels (paris-kernels src/predicates):
 *   - descriptors: pred_numbers, pred_text, pred_codes and pred_codes_in on made-up descriptors, views whose
 *     out-of-line offsets point anywhere, codes past the dictionary, each twice with other bytes around the input:
 *     no trap, nothing written outside the outputs, the same answer both times;
 *   - text against JS: random byte strings (ASCII, other UTF-8, invalid sequences, byte order marks) compared, ordered
 *     and matched with LIKE / ILIKE by the kernel and by the engine's own code (application/engine/expressions/expr.js likeMatcher, query.js
 *     likeRegex and simpleLower, application/engine/expressions/core.js compareText over what TextDecoder gives): equal for every value, the
 *     undecided ones included.
 *
 *   node tests/fuzz/fuzz-predicates.mjs [cases]     (default 3000 of each)
 */
import { pathToFileURL } from "node:url";
import { likeRegex, simpleLower } from "../../src/page/application/engine/builder/query.js";
import { compareText } from "../../src/page/application/engine/expressions/core.js";
import { likeMatcher } from "../../src/page/application/engine/expressions/expr.js";
import { isAsciiText, likeTokens, predCompile, predLeaf, textExact } from "../../src/page/domain/predicates/index.js";
import { ColumnBatch, rowsReader } from "../../src/page/domain/values/index.js";
import { bitsToIndex, kernelArena, predicateBits } from "../../src/page/infrastructure/kernels/index.js";
import { typeSpec } from "../../src/page/infrastructure/parquet/types.js";
import { rowsFromBatch } from "../../src/page/infrastructure/sources/columns.js";

function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return s / 4294967296; };
}

/**
 * The predicate kernels on made-up descriptors and bytes, each twice with other bytes around the input.
 * @returns {{statuses: Record<number, number>, problems: string[]}}
 */
export function fuzzPredicateDescriptors(cases, seed = 5) {
  const rnd = prng(seed), randInt = (k) => Math.floor(rnd() * k);
  const arena = kernelArena(), ex = arena.exports, pad = 64;
  const statuses = {}, problems = [];
  for (let c = 0; c < cases && problems.length < 10; c++) {
    /* at least room for the literals and a dictionary bitset, which JS lays out (only views and codes come from files) */
    const which = randInt(4), n = randInt(80), len = 48 + randInt(400);
    const input = Uint8Array.from({ length: len }, () => (rnd() < 0.5 ? randInt(256) : randInt(20)));
    /* the descriptor's random parts are drawn once, so both runs see the same descriptor */
    const draws = Array.from({ length: 96 }, rnd), results = [];
    for (const fill of [0x00, 0xff]) {
      let di = 0;
      const R = (k) => Math.floor(draws[di++] * k), Rf = () => draws[di++];
      const mark = arena.mark();
      try {
        const at = arena.alloc(len + 2 * pad, 16), outSize = ((n + 7) >> 3) + 16, d = arena.alloc(64, 16);
        const outs = [arena.alloc(outSize + 2 * pad, 16), arena.alloc(outSize + 2 * pad, 16)];
        const u8 = arena.u8();
        u8.fill(fill, at, at + len + 2 * pad);
        u8.set(input, at + pad);
        for (const p of outs) u8.fill(0xa5, p, p + outSize + 2 * pad);
        const [o1, o2] = outs.map((p) => p + pad), inp = at + pad;
        const u32 = arena.u32(), i = d >> 2;
        u32.fill(0, i, i + 16);
        let status;
        if (which === 0) {
          /* NumDesc: kind, op, flags, transform, values, n, lits (in the input), lit count, out */
          const kind = R(6), width = [4, 8, 4, 8, 16, 4][kind];
          const nv = Math.min(n, Math.floor(len / width));
          u32.set([kind, R(14), R(8), R(5), inp, nv, inp, 1 + R(3), o1], i);
          new Float64Array(arena.memory.buffer, d + 48, 1)[0] = Rf() * 1000;
          status = ex.pred_numbers(d);
        } else if (which === 1) {
          /* TextDesc over n views in the input (whatever their bytes say), a byte area, literals and a pattern */
          const nv = Math.min(n, Math.floor(len / 16));
          const lits = arena.alloc(32, 8), pattern = arena.alloc(64, 16);
          const lu = arena.u32();
          for (let k = 0; k < 4; k++) { lu[(lits >> 2) + 2 * k] = inp + R(Math.max(1, len - 20)); lu[(lits >> 2) + 2 * k + 1] = R(20); }
          const pu = new Uint16Array(arena.memory.buffer, pattern, 32);
          for (let k = 0; k < 32; k++) pu[k] = Rf() < 0.3 ? 0x100 + R(2) : R(256);
          arena.u32().set([R(14), R(32), inp, nv, inp, R(64), R(len + 1), lits, 1 + R(4), pattern, R(33), o1, o2], i);
          status = ex.pred_text(d);
        } else if (which === 2) {
          const width = [1, 2, 4, 3][R(4)], nv = Math.min(n, Math.floor(len / Math.max(1, width)));
          status = ex.pred_codes(width, inp, nv, inp, R(Math.min(300, 8 * len)), o1, R(8));
        } else {
          const width = [1, 2, 4][R(3)], nv = Math.min(n, Math.floor(len / width));
          const list = arena.alloc(32, 16);
          arena.u32().set(Array.from({ length: 8 }, () => R(300)), list >> 2);
          status = ex.pred_codes_in(width, inp, nv, list, R(9), o1, R(8));
        }
        const after = arena.u8();
        outs.forEach((p, k) => {
          for (let q = 0; q < pad; q++) {
            if (after[p + q] !== 0xa5 || after[p + pad + outSize + q] !== 0xa5) problems.push("case " + c + " (" + which + "): wrote outside output " + k);
          }
        });
        results.push(status + "/" + Array.from(after.subarray(o1, o1 + outSize)).join(",") + "|" + Array.from(after.subarray(o2, o2 + outSize)).join(","));
        statuses[status] = (statuses[status] || 0) + (fill ? 1 : 0);
      } catch (e) {
        problems.push("case " + c + " (" + which + "): trapped: " + e.message);
      } finally {
        arena.release(mark);
      }
    }
    if (results.length === 2 && results[0] !== results[1]) problems.push("case " + c + " (" + which + "): the answer depends on bytes outside the input");
  }
  return { statuses, problems };
}

const SPEC = typeSpec({ type: "BYTE_ARRAY", logical: { name: "STRING" }, maxRep: 0, maxDef: 1, chain: [], path: ["t"] });
const PIECES = ["a", "b", "A", "é", "É", "😀", "\uE000", "\uFFFF", "%", "_", " ", "ab", "日", "K", "\u212A", "ſ", "\\", "-", ".", "["];
const enc = new TextEncoder();

function viewBatch(items) {
  const values = new Uint8Array(16 * items.length), w = new Uint32Array(values.buffer), long = [];
  let used = 0;
  items.forEach((b, j) => {
    if (!b) return;
    w[4 * j] = b.length;
    if (b.length <= 12) values.set(b, 16 * j + 4);
    else { values.set(b.subarray(0, 4), 16 * j + 4); w[4 * j + 2] = used; long.push(b); used += b.length; }
  });
  const bytes = new Uint8Array(Math.max(1, used));
  let at = 0;
  for (const b of long) { bytes.set(b, at); at += b.length; }
  const valid = new Uint8Array((items.length + 7) >> 3);
  items.forEach((b, j) => { if (b) valid[j >> 3] |= 1 << (j & 7); });
  return new ColumnBatch({ kind: "view", length: items.length, values, validity: valid, bytes });
}

/**
 * Random text through the text kernel and through JS: every value's verdict must agree.
 * @returns {{values: number, undecided: number, problems: string[]}}
 */
export function fuzzPredicateText(cases, seed = 9) {
  const rnd = prng(seed), randInt = (k) => Math.floor(rnd() * k), pick = (a) => a[randInt(a.length)];
  const str = (k) => Array.from({ length: k }, () => pick(PIECES)).join("");
  const bytesOf = () => {
    const r = rnd();
    if (r < 0.1) return Uint8Array.from({ length: randInt(16) }, () => randInt(256));
    if (r < 0.15) return Uint8Array.of(0xef, 0xbb, 0xbf, ...enc.encode(str(randInt(4))));
    return enc.encode(str(randInt(18)));
  };
  let values = 0;
  const problems = [];
  for (let c = 0; c < cases && problems.length < 10; c++) {
    const items = Array.from({ length: 1 + randInt(40) }, () => (rnd() < 0.1 ? null : bytesOf()));
    const rows = rowsFromBatch(viewBatch(items), SPEC), read = rowsReader(rows), n = items.length;
    const lit = str(randInt(5)), lit2 = str(randInt(5));
    const shape = randInt(5);
    let kernel, test;
    if (shape === 0) {
      const op = pick(["eq", "ne", "lt", "le", "gt", "ge"]);
      const cmp = { eq: (v) => v === lit, ne: (v) => v !== lit, lt: (v) => compareText(v, lit) < 0, le: (v) => compareText(v, lit) <= 0,
        gt: (v) => compareText(v, lit) > 0, ge: (v) => compareText(v, lit) >= 0 }[op];
      kernel = textExact(lit) ? { type: "text", op, lits: [lit] } : null;
      test = (v) => (v === null ? null : cmp(v));
    } else if (shape === 1) {
      kernel = textExact(lit) && textExact(lit2) ? { type: "text", op: "between", lits: [lit, lit2] } : null;
      test = (v) => (v === null ? null : compareText(v, lit) >= 0 && compareText(v, lit2) <= 0);
    } else if (shape === 2) {
      /* SQL LIKE / ILIKE, as PostgreSQL matches them (a backslash escape; a pattern ending in it raises while matching,
         so it is not drawn here) */
      const fold = rnd() < 0.5;
      let pattern = str(randInt(6));
      if (/(^|[^\\])(\\\\)*\\$/.test(pattern)) pattern += "a";
      const m = likeMatcher(pattern, "\\", !fold);
      const tokens = !fold || isAsciiText(pattern) ? likeTokens(pattern, { escape: "\\", fold, trailingEscape: "refuse" }) : null;
      kernel = tokens && { type: "text", op: "like", tokens, fold, asciiOnly: fold };
      test = (v) => (v === null ? null : m(v));
    } else if (shape === 3) {
      /* the builder's LIKE pattern: a backslash escape, one at the end taken as written */
      const pattern = str(randInt(6)), re = likeRegex(pattern), tokens = likeTokens(pattern, { escape: "\\" });
      kernel = tokens && { type: "text", op: "like", tokens };
      test = (v) => (v === null ? null : re.test(v));
    } else {
      /* the builder's "contains", without regard to case (simpleLower, as compileFilter folds) */
      const needle = simpleLower(str(1 + randInt(3))), lit3 = isAsciiText(needle) ? likeTokens(needle, { literal: true }) : null;
      kernel = lit3 && { type: "text", op: "like", tokens: Uint16Array.of(0x100, ...lit3, 0x100), fold: true, asciiOnly: true };
      test = (v) => (v === null ? null : simpleLower(v).indexOf(needle) >= 0);
    }
    const program = predCompile(predLeaf(0, kernel, (r) => test(read(r)), test));
    const got = predicateBits(program, [{ rows }], n);
    const idx = bitsToIndex(got.bits, n, got.count), want = [];
    for (let r = 0; r < n; r++) if (test(read(r)) === true) want.push(r);
    values += n;
    if (idx.length !== want.length || want.some((x, k) => idx[k] !== x)) {
      problems.push("case " + c + " shape " + shape + " " + JSON.stringify(kernel && { ...kernel, tokens: kernel.tokens && Array.from(kernel.tokens) }) + ": kernel " + JSON.stringify(Array.from(idx)) + " JS " + JSON.stringify(want) + " values " + JSON.stringify(Array.from({ length: n }, (_, r) => read(r))));
    }
  }
  return { values, problems };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const cases = +(process.argv[2] || 3000);
  const t0 = performance.now();
  const a = fuzzPredicateDescriptors(cases);
  console.log("predicate descriptors: " + cases + " cases, statuses " + JSON.stringify(a.statuses) + "; problems: " + (a.problems.length ? a.problems.join("; ") : "none"));
  const b = fuzzPredicateText(cases);
  console.log("text against JS: " + cases + " cases, " + b.values + " values; problems: " + (b.problems.length ? b.problems.join("\n") : "none"));
  console.log(((performance.now() - t0) / 1000).toFixed(1) + " s");
  process.exit(a.problems.length || b.problems.length ? 1 : 0);
}
