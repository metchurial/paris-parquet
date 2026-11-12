/**
 * Damaged and made-up input for the page kernels (paris-kernels src/parquet/page-decode.cpp, nested.cpp):
 *   - chunks: files the page's own writer makes (dictionary and plain, v1 and v2 pages, the DELTA and BYTE_STREAM_SPLIT
 *     encodings) with a few bits flipped inside one column chunk. Read through the page kernels and through the JS
 *     decoder: the kernel must never trap, and where it accepts the chunk it must read what the oracle reads;
 *   - descriptors: page_decode called directly on random bytes with random encodings, types, level shapes and
 *     capacities. It runs twice, with the 64 bytes around its input filled with 0x00 and then 0xff, and the status and
 *     every byte written must not change (so it read nothing outside its input), and 64 bytes after every output it
 *     was given must be untouched (so it wrote nothing past its capacity).
 *
 *   node tests/fuzz/fuzz-pages.mjs [cases]     (default 3000 of each)
 *
 * tests/unit/page/infrastructure/kernels/pages.test.js runs the same harness with fewer cases on every `npm test`.
 */

import { rowReader } from "../../src/page/domain/values/index.js";
import { KERNELS, kernelArena } from "../../src/page/infrastructure/kernels/index.js";
import { assemble, batchPlan, readColumnChunk, readColumnChunkBatch } from "../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../src/page/infrastructure/parquet/thrift.js";
import { typeSpec } from "../../src/page/infrastructure/parquet/types.js";
import { pwEncode } from "../../src/page/infrastructure/parquet/write.js";

/** A deterministic generator, so a failure names a case that can be run again. */
export function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

function same(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a === "bigint" || typeof b === "bigint") return false;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return a.length === b.length && a.every((x, i) => x === b[i]);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  return false;
}

const source = (bytes) => ({ size: bytes.length, async read(a, b) { return bytes.subarray(a, b); } });

/** Files of every type with nulls, as the writer makes them, to damage. */
async function goodFiles(rnd) {
  const randInt = (k) => Math.floor(rnd() * k);
  const n = 600, nul = (i) => i % 5 === 0;
  const col = (name, type, f) => ({ name, type, rows: Array.from({ length: n }, (_, i) => (nul(i + name.length) ? null : f(i))) });
  const rel = { n, cols: [
    col("i32", { t: "int" }, () => randInt(2e6) - 1e6), col("i64", { t: "bigint" }, () => BigInt(randInt(1e9)) * 99991n),
    col("f64", { t: "double" }, () => rnd() * 1e3), col("bool", { t: "boolean" }, () => rnd() < 0.5),
    col("text", { t: "string" }, (i) => "t" + (i % 13) + "-".repeat(randInt(25))), col("bytes", { t: "binary" }, () => Uint8Array.from({ length: randInt(20) }, () => randInt(256))),
    col("dec", { t: "decimal", p: 30, s: 3 }, () => String(randInt(1e9)) + ".125"), col("day", { t: "date" }, () => randInt(30000) * 86400000),
  ] };
  return [
    await pwEncode(rel, { codec: "UNCOMPRESSED", pageBytes: 700 }),
    await pwEncode(rel, { codec: "UNCOMPRESSED", pageVersion: 2, dictionary: false, pageBytes: 700,
      encodings: { i32: "DELTA_BINARY_PACKED", i64: "DELTA_BINARY_PACKED", text: "DELTA_LENGTH_BYTE_ARRAY", f64: "BYTE_STREAM_SPLIT", dec: "BYTE_STREAM_SPLIT" } }),
  ];
}

/**
 * Flips bits inside column chunks and reads each damaged chunk with the page kernels, and with the oracle where they accept it.
 * @returns {Promise<{accepted: number, declined: number, mismatches: string[]}>}
 */
export async function fuzzChunks(cases, seed = 7) {
  const rnd = prng(seed), randInt = (k) => Math.floor(rnd() * k);
  const files = await goodFiles(rnd);
  let accepted = 0, declined = 0;
  const mismatches = [];
  for (let c = 0; c < cases; c++) {
    const good = files[c % files.length], meta = await readFooter(source(good));
    const rg = meta.rowGroups[randInt(meta.rowGroups.length)], chunk = rg.columns[randInt(rg.columns.length)];
    const leaf = meta.schema.leaves.find((l) => l.path.join("\u0001") === chunk.meta.path.join("\u0001"));
    const lo = chunk.meta.dictionaryPageOffset > 0 ? Math.min(chunk.meta.dictionaryPageOffset, chunk.meta.dataPageOffset) : chunk.meta.dataPageOffset;
    const bad = good.slice();
    for (let k = 1 + randInt(4); k > 0; k--) bad[lo + randInt(chunk.meta.totalCompressedSize)] ^= 1 << randInt(8);
    const src = source(bad), spec = typeSpec(leaf);
    let got = null;
    try {
      const batch = await readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, { codes: spec.kind === "string" && rnd() < 0.5 }));
      const read = rowReader(batch, spec.convert, { text: !!spec.utf8 });
      got = Array.from({ length: batch.length }, (_, i) => read(i));
    } catch (_e) { got = null; }
    if (KERNELS.reason) throw new Error("case " + c + ": the page kernel trapped: " + KERNELS.reason);
    /* the oracle is asked only about what the kernel accepted: on what it declines the page reads the oracle's answer
       anyway, and some damage sends the oracle into a long loop (a length of billions) that the kernel refuses at once */
    if (!got) { declined++; continue; }
    accepted++;
    let want;
    try { const raw = await readColumnChunk(src, chunk, leaf, spec.convert); want = assemble(leaf, raw.values, raw.defs, raw.reps, null); }
    catch (e) { mismatches.push("case " + c + " " + leaf.path.join(".") + ": the kernel read what the oracle refuses (" + e.message + ")"); continue; }
    if (got.length !== want.length || got.some((v, i) => !same(v, want[i]))) mismatches.push("case " + c + " " + leaf.path.join("."));
  }
  return { accepted, declined, mismatches };
}

/**
 * page_decode on made-up descriptors and bytes, each twice with other bytes around the input.
 * @returns {{statuses: Record<number, number>, problems: string[]}}
 */
export function fuzzPageDecode(cases, seed = 11) {
  const rnd = prng(seed), randInt = (k) => Math.floor(rnd() * k);
  const arena = kernelArena(), ex = arena.exports, FIELDS = 33, pad = 64;
  const statuses = {}, problems = [];
  for (let c = 0; c < cases && problems.length < 10; c++) {
    const len = randInt(300), input = Uint8Array.from({ length: len }, () => (rnd() < 0.5 ? randInt(256) : randInt(4)));
    const physical = randInt(8), encoding = [0, 2, 3, 5, 6, 7, 8, 9][randInt(8)];
    /* codes, and a dictionary bitset's verdicts (match, 8), on any page */
    const output = rnd() < 0.2 ? 7 : rnd() < 0.1 ? 8 : physical === 1 ? 0 : physical === 2 || physical === 3 ? 1 : physical === 4 ? 2 : physical === 5 ? 3
      : physical === 0 ? 4 : rnd() < 0.3 ? 6 : 5;
    const n = randInt(60), typeLength = 1 + randInt(18);
    const f = { flags: (rnd() < 0.5 ? 2 : 0) | (rnd() < 0.5 ? 4 : 0) | (rnd() < 0.1 ? 1 : 0), maxDef: randInt(4), maxRep: randInt(3),
      repLen: randInt(len + 1), defLen: randInt(16), v2Values: randInt(n + 1), bitOffset: randInt(8), dictCount: randInt(6), bytesCap: randInt(300),
      /* selection pushdown: a random selection of the page's rows, from a random bit */
      select: rnd() < 0.3, selectOffset: randInt(8), selection: Array.from({ length: 16 }, () => (rnd() < 0.3 ? 0 : randInt(256))) };
    const results = [];
    for (const fill of [0x00, 0xff]) {
      const mark = arena.mark();
      try {
        const outs = [n * 16, n + 8, 2 * n + 8, f.bytesCap];
        const at = arena.alloc(len + 2 * pad, 16), dict = arena.alloc(16 * 8, 16), d = arena.alloc(FIELDS * 4, 16), sel = arena.alloc(16, 16);
        const where = outs.map((size) => arena.alloc(size + 2 * pad, 16));
        const u8 = arena.u8();
        u8.fill(fill, at, at + len + 2 * pad);
        u8.set(input, at + pad);
        for (let q = 0; q < 16 * 8; q++) u8[dict + q] = q * 13;
        u8.set(f.selection, sel);
        outs.forEach((size, k) => { u8.fill(0xa5, where[k], where[k] + size + 2 * pad); });
        const [out, val, lv, bytes] = where.map((p) => p + pad);
        const u32 = arena.u32(), i = d >> 2;
        u32.fill(0, i, i + FIELDS);
        const set = [encoding, physical, typeLength, output, f.flags, at + pad, len, at + pad, len, n, f.maxDef, f.maxRep, f.repLen, f.defLen,
          f.v2Values, out, outs[0], val, outs[1], f.bitOffset, lv, lv + (n + 4), bytes, f.bytesCap, 0, dict, f.dictCount,
          f.select ? sel : 0, f.selectOffset];
        set.forEach((v, k) => { u32[i + k] = v; });
        const status = ex.page_decode(d);
        const after = arena.u8();
        outs.forEach((size, k) => {
          for (let q = 0; q < pad; q++) {
            if (after[where[k] + q] !== 0xa5 || after[where[k] + pad + size + q] !== 0xa5) problems.push("case " + c + ": wrote outside output " + k);
          }
        });
        const written = outs.map((size, k) => Array.from(after.subarray(where[k] + pad, where[k] + pad + size)).join(",")).join("|");
        results.push(status + "/" + arena.u32()[i + 29] + "/" + arena.u32()[i + 30] + "/" + arena.u32()[i + 32] + "/" + written);
        statuses[status] = (statuses[status] || 0) + (fill ? 1 : 0);
      } catch (e) {
        problems.push("case " + c + ": trapped: " + e.message);
      } finally { arena.release(mark); }
    }
    if (results.length === 2 && results[0] !== results[1]) problems.push("case " + c + ": the answer depends on bytes outside the input");
  }
  return { statuses, problems };
}

if (process.argv[1] && process.argv[1].endsWith("fuzz-pages.mjs")) {
  const cases = +(process.argv[2] || 3000);
  const t0 = performance.now();
  const chunks = await fuzzChunks(cases);
  console.log(`damaged chunks: ${cases} cases, ${chunks.accepted} accepted (equal to the oracle unless listed), ${chunks.declined} declined; mismatches: ${chunks.mismatches.length ? chunks.mismatches.join(", ") : "none"}`);
  const pages = fuzzPageDecode(cases);
  console.log(`page_decode descriptors: ${cases} cases, statuses ${JSON.stringify(pages.statuses)} (0 ok, 1 no memory, 2 corrupt, 3 bad argument); problems: ${pages.problems.length ? pages.problems.join("; ") : "none"}`);
  console.log(`${((performance.now() - t0) / 1000).toFixed(1)} s`);
  process.exit(chunks.mismatches.length || pages.problems.length ? 1 : 0);
}
