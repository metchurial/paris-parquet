// The page kernels (page_decode, nested_assemble) against their oracle, the JS decoder (P7, decision 7): every
// column chunk of files the page's own writer makes (every physical type, nulls, dictionary with a fallback to plain
// part way, DELTA_BINARY_PACKED, DELTA_LENGTH_BYTE_ARRAY, BYTE_STREAM_SPLIT, page v1 and v2, five codecs) reads back
// through the batch to the rows the oracle assembles; nested levels of four shapes, cut across pages anywhere,
// assemble to the oracle's arrays; and damaged chunks and made-up descriptors (tests/fuzz/fuzz-pages.mjs, fewer cases)
// never trap, never touch memory outside what they were given, and where the kernel accepts a chunk it reads what the
// oracle reads. The fixture corpus and pyarrow's and DuckDB's encodings are checked by tests/integration/check-batches.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { batchRows, ColumnBatch, numericRuns, rowReader, rowsConcat, rowsReader, rowsSlice } from "../../../../../src/page/domain/values/index.js";
import { ChunkBatchDecoder, KERNELS, KernelDecline, kernelArena } from "../../../../../src/page/infrastructure/kernels/index.js";
import { assemble, batchPlan, readColumnChunk, readColumnChunkBatch } from "../../../../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../../../../src/page/infrastructure/parquet/thrift.js";
import { typeSpec } from "../../../../../src/page/infrastructure/parquet/types.js";
import { pwEncode } from "../../../../../src/page/infrastructure/parquet/write.js";
import { rowsFromBatch } from "../../../../../src/page/infrastructure/sources/columns.js";
import { fuzzChunks, fuzzPageDecode } from "../../../../fuzz/fuzz-pages.mjs";

let seed = 20261102;
const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
const randInt = (n) => Math.floor(rnd() * n);

/** Equal as the oracle's values are: NaN and -0 by Object.is, BigInt by value, bytes by content, arrays deeply. */
function same(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a === "bigint" || typeof b === "bigint") return false;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return a.length === b.length && a.every((x, i) => x === b[i]);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object" && a.int96 && b.int96) return a.julian === b.julian && a.nanos === b.nanos;
  return false;
}
const show = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x + "n" : x instanceof Uint8Array ? "bytes:" + Array.from(x).join(",") : x));
function assertRows(got, want, what) {
  assert.equal(got.length, want.length, what + ": row count");
  for (let i = 0; i < want.length; i++) if (!same(got[i], want[i])) assert.fail(what + " row " + i + ": " + show(got[i]) + " where the oracle has " + show(want[i]));
}

const source = (bytes) => ({ size: bytes.length, async read(a, b) { return bytes.subarray(a, b); } });

/** Every column chunk of an in-memory parquet file, through the oracle and through the page kernels (codes too). */
async function compareFile(bytes, what) {
  const src = source(bytes), meta = await readFooter(src);
  let batches = 0;
  for (const leaf of meta.schema.leaves) {
    const spec = typeSpec(leaf);
    for (const rg of meta.rowGroups) {
      const chunk = rg.columns.find((c) => c.meta.path.join("\u0001") === leaf.path.join("\u0001"));
      const raw = await readColumnChunk(src, chunk, leaf, spec.convert);
      const want = assemble(leaf, raw.values, raw.defs, raw.reps, null);
      for (const variant of [{}, { scalar: true }, ...(spec.kind === "string" ? [{ codes: true }] : [])]) {
        const plan = batchPlan(leaf, variant);
        let batch;
        try { batch = await readColumnChunkBatch(src, chunk, leaf, plan); }
        catch (e) {
          if (e instanceof KernelDecline && e.restart && variant.codes) continue;   /* a chunk that fell back to plain */
          throw e;
        }
        const label = what + " " + leaf.path.join(".") + " " + plan.output + (variant.scalar ? " scalar" : "");
        const read = rowReader(batch, spec.convert, { text: !!spec.utf8 });
        assertRows(Array.from({ length: batch.length }, (_, i) => read(i)), want, label);
        assertRows(Array.from(rowsFromBatch(batch, spec)), want, label + " as the page keeps it");
        batches++;
      }
    }
  }
  return batches;
}

const N = 700;
const INT32 = [0, 1, -1, 2147483647, -2147483648, 123456, -98765];
const INT64 = [0n, 1n, -1n, 9007199254740991n, -9007199254740991n, 9007199254740992n, -9007199254740992n, 9223372036854775807n, -9223372036854775808n, 1234567890123456789n];
const DOUBLES = [0, -0, 1.5, -2.25, Infinity, -Infinity, NaN, 1e300, -5e-324, Math.PI];
const STRINGS = ["", "a", "short-12byte", "exactly-13-by", "a longer text value, well past the inline twelve bytes", "héllo-世界", "\u{1F600}", "﻿bom-led", "x".repeat(300)];

/** A table of every type the writer writes, with `nullEvery` nulls (0 for none), and values from `pick`. */
function table(nullEvery, distinct) {
  const nul = (i) => nullEvery && i % nullEvery === 0;
  const pick = (list, i) => list[distinct ? i % Math.min(distinct, list.length) : randInt(list.length)];
  const col = (name, type, f) => ({ name, type, rows: Array.from({ length: N }, (_, i) => (nul(i + name.length) ? null : f(i))) });
  return { n: N, cols: [
    col("i32", { t: "int" }, (i) => (rnd() < 0.3 ? pick(INT32, i) : (distinct ? i % distinct : randInt(1e6)) - 5e5)),
    col("i64", { t: "bigint" }, (i) => (rnd() < 0.3 ? pick(INT64, i) : BigInt(distinct ? i % distinct : randInt(1e9)) * 1000003n)),
    col("f64", { t: "double" }, (i) => (rnd() < 0.3 ? pick(DOUBLES, i) : (distinct ? i % distinct : rnd() * 1000) / 7)),
    col("f32", { t: "float" }, (i) => Math.fround(distinct ? i % distinct : rnd() * 100)),
    col("bool", { t: "boolean" }, (i) => (distinct ? i % 3 === 0 : rnd() < 0.5)),
    col("text", { t: "string" }, (i) => (rnd() < 0.5 ? pick(STRINGS, i) : "v" + (distinct ? i % distinct : randInt(1e7)) + "-".repeat(randInt(20)))),
    col("bytes", { t: "binary" }, (i) => Uint8Array.from({ length: distinct ? i % 15 : randInt(30) }, () => randInt(256))),
    col("dec", { t: "decimal", p: 12, s: 2 }, (i) => ((distinct ? i % distinct : randInt(1e9)) / 100 - 1e6).toFixed(2)),
    col("dec_wide", { t: "decimal", p: 30, s: 4 }, (i) => (BigInt(randInt(1e9)) * 10n ** 12n * (i % 2 ? -1n : 1n)).toString() + ".1234"),
    col("day", { t: "date" }, (i) => (distinct ? i % distinct : randInt(40000) - 20000) * 86400000),
    col("ts", { t: "timestamp" }, (i) => 1.6e12 + (distinct ? i % distinct : randInt(1e9)) + 0.5),
  ] };
}

const OPTIONS = [
  { codec: "UNCOMPRESSED", dictionary: false },
  { codec: "SNAPPY" },
  { codec: "ZSTD", pageVersion: 2, pageBytes: 2048 },
  { codec: "GZIP", pageVersion: 2, dictionary: false },
  { codec: "LZ4_RAW", dictionaryMaxBytes: 200, pageBytes: 1024 },
  { codec: "SNAPPY", pageBytes: 700, encodings: { i32: "DELTA_BINARY_PACKED", i64: "DELTA_BINARY_PACKED", day: "DELTA_BINARY_PACKED",
    text: "DELTA_LENGTH_BYTE_ARRAY", bytes: "DELTA_LENGTH_BYTE_ARRAY", f64: "BYTE_STREAM_SPLIT", f32: "BYTE_STREAM_SPLIT", ts: "BYTE_STREAM_SPLIT" } },
  { codec: "ZSTD", pageVersion: 2, pageBytes: 900, encodings: { i32: "BYTE_STREAM_SPLIT", i64: "BYTE_STREAM_SPLIT", dec_wide: "BYTE_STREAM_SPLIT", ts: "DELTA_BINARY_PACKED" } },
];

test("every type, nulls, encoding, codec and page version reads back through the page kernels as the oracle reads it", async () => {
  assert.ok(kernelArena(), "the kernels start: " + KERNELS.reason);
  let batches = 0;
  for (const nullEvery of [0, 3, 1]) {
    for (const distinct of [0, 5]) {
      const rel = table(nullEvery, distinct);
      for (const opts of OPTIONS) {
        const bytes = await pwEncode(rel, { ...opts, rowGroupRows: 400 });
        batches += await compareFile(bytes, `nulls 1/${nullEvery} distinct ${distinct || "many"} ${JSON.stringify(opts)}`);
      }
    }
  }
  assert.ok(batches > 1000, batches + " batches compared");
  assert.equal(KERNELS.reason, null);
});

test("a dictionary that falls back to plain part way: codes start over as views, and the rows are the oracle's", async () => {
  const rel = { n: 3000, cols: [{ name: "s", type: { t: "string" }, rows: Array.from({ length: 3000 }, (_, i) => (i < 1000 ? "k" + (i % 7) : "u-" + i + "-" + "z".repeat(i % 30))) }] };
  const bytes = await pwEncode(rel, { codec: "SNAPPY", dictionaryMaxBytes: 2000, pageBytes: 1024 });
  const meta = await readFooter(source(bytes));
  const encodings = meta.rowGroups[0].columns[0].meta.encodings;
  assert.ok(encodings.includes("RLE_DICTIONARY") && encodings.includes("PLAIN"), "the chunk mixes dictionary and plain pages: " + encodings);
  const leaf = meta.schema.leaves[0], chunk = meta.rowGroups[0].columns[0];
  await assert.rejects(readColumnChunkBatch(source(bytes), chunk, leaf, batchPlan(leaf, { codes: true })), (e) => e instanceof KernelDecline && e.restart);
  assert.ok(await compareFile(bytes, "fallback") >= 2);
});

/** Bit-packed RLE/bit-packed hybrid runs of `width` bits (only bit-packed groups, which is all a reader must take). */
function hybrid(values, width) {
  const out = [], groups = Math.ceil(values.length / 8);
  let v = groups * 2 + 1;
  while (v >= 128) { out.push((v & 127) | 128); v >>>= 7; }
  out.push(v);
  let acc = 0, bits = 0;
  for (let i = 0; i < groups * 8; i++) {
    acc |= (i < values.length ? values[i] : 0) << bits;
    bits += width;
    while (bits >= 8) { out.push(acc & 255); acc >>>= 8; bits -= 8; }
  }
  if (bits) out.push(acc & 255);
  return out;
}
const bitWidth = (max) => (max === 0 ? 0 : 32 - Math.clz32(max));

/** Dremel levels for random values of a nested leaf: { reps, defs, values } with values the defined leaves. */
function levels(chain, records) {
  const reps = [], defs = [], values = [];
  const emit = (j, def, depth, rep) => {
    const node = chain[j], leaf = j === chain.length - 1;
    if (node.rep === "OPTIONAL" && rnd() < 0.2) { reps.push(rep); defs.push(def); return; }
    if (node.rep === "REPEATED") {
      const k = randInt(4);
      if (!k) { reps.push(rep); defs.push(def); return; }
      for (let e = 0; e < k; e++) {
        const r = e === 0 ? rep : depth + 1;
        if (leaf) { reps.push(r); defs.push(def + 1); values.push(randInt(1e6) - 5e5); }
        else emit(j + 1, def + 1, depth + 1, r);
      }
      return;
    }
    const d = node.rep === "OPTIONAL" ? def + 1 : def;
    if (leaf) { reps.push(rep); defs.push(d); values.push(randInt(1e6) - 5e5); }
    else emit(j + 1, d, depth, rep);
  };
  for (let r = 0; r < records; r++) emit(0, 0, 0, 0);
  return { reps, defs, values };
}

const NESTED = {
  "list<int>": [{ rep: "OPTIONAL" }, { rep: "REPEATED" }, { rep: "OPTIONAL" }],
  "list<list<int>>": [{ rep: "OPTIONAL" }, { rep: "REPEATED" }, { rep: "OPTIONAL" }, { rep: "REPEATED" }, { rep: "OPTIONAL" }],
  "map<_, int> (required values)": [{ rep: "OPTIONAL" }, { rep: "REPEATED" }, { rep: "REQUIRED" }],
  "struct<list<int>>": [{ rep: "OPTIONAL" }, { rep: "OPTIONAL" }, { rep: "REPEATED" }, { rep: "REQUIRED" }],
  "list<struct<list<int>>>": [{ rep: "REPEATED" }, { rep: "OPTIONAL" }, { rep: "REPEATED" }, { rep: "OPTIONAL" }],
};

test("nested levels of five shapes, cut into pages and into assembler pieces anywhere (inside a record too), assemble to the oracle's arrays", () => {
  for (const [name, chain] of Object.entries(NESTED)) {
    let maxDef = 0, maxRep = 0;
    for (const c of chain) { if (c.rep !== "REQUIRED") maxDef++; if (c.rep === "REPEATED") maxRep++; }
    const leaf = { type: "INT32", typeLength: 0, chain, maxDef, maxRep, logical: null, converted: null };
    for (let round = 0; round < 30; round++) {
      const { reps, defs, values } = levels(chain, 1 + randInt(200));
      const want = assemble(leaf, values, defs, reps, null);
      /* most rounds assemble in one call; the others in pieces of a few levels, cutting records and runs anywhere */
      const dec = new ChunkBatchDecoder({ ...batchPlan(leaf), nestPiece: round % 2 ? 1 + randInt(9) : 0 }, 4);
      /* split the entries into pages at random points, a value section per page */
      let at = 0, vat = 0;
      while (at < reps.length) {
        const n = Math.min(reps.length - at, 1 + randInt(60));
        const r = reps.slice(at, at + n), d = defs.slice(at, at + n);
        const k = d.filter((x) => x === maxDef).length;
        const rl = hybrid(r, bitWidth(maxRep)), dl = hybrid(d, bitWidth(maxDef));
        const body = new Uint8Array(k * 4), dv = new DataView(body.buffer);
        for (let q = 0; q < k; q++) dv.setInt32(q * 4, values[vat + q], true);
        const raw = Uint8Array.from([...rl, ...dl, ...body]);
        dec.dataPage({ v2: true, encoding: "PLAIN", n, nulls: n - k, repLen: rl.length, defLen: dl.length, compressed: false,
          codec: "UNCOMPRESSED", raw, size: raw.length });
        at += n;
        vat += k;
      }
      const batch = dec.finish();
      const read = rowReader(batch, null);
      assertRows(Array.from({ length: batch.length }, (_, i) => read(i)), want, name + " round " + round);
    }
  }
});

test("damaged chunks: the kernel never traps, and where it accepts one it reads what the oracle reads", async () => {
  const r = await fuzzChunks(600);
  assert.deepEqual(r.mismatches, []);
  assert.ok(r.accepted > 0 && r.declined > 0, r.accepted + " accepted, " + r.declined + " declined");
  assert.equal(KERNELS.reason, null);
});

test("page_decode never reads past its input nor writes past its output: the same answer whatever surrounds them", () => {
  const r = fuzzPageDecode(1000);
  assert.deepEqual(r.problems, []);
  assert.ok(r.statuses[0] > 0 && r.statuses[2] > 0, JSON.stringify(r.statuses));
  assert.equal(KERNELS.reason, null);
});

test("the rows adapter: index, length, iteration, slices, joins and writes behave as an array's", () => {
  const values = new Float64Array([1.5, 0, 3, 4, 5]), validity = Uint8Array.of(0b11101);
  const batch = new ColumnBatch({ kind: "f64", length: 5, values, validity });
  const rows = batchRows(batch, null, { identity: true });
  assert.ok(Array.isArray(rows));
  assert.equal(rows.length, 5);
  assert.deepEqual([...rows], [1.5, null, 3, 4, 5]);
  assert.deepEqual(rows.slice(1, 3), [null, 3]);
  assert.deepEqual(rows.map((v) => v), [1.5, null, 3, 4, 5]);
  assert.equal(rows[7], undefined);
  assert.ok(2 in rows && !(9 in rows));
  assert.equal(JSON.stringify(rows), "[1.5,null,3,4,5]");
  assert.deepEqual(numericRuns(rows), [{ values, validity, from: 0, to: 5 }]);
  const joined = rowsConcat(rowsConcat(rows, Float64Array.of(9, 10)), ["x"]);
  assert.deepEqual(Array.from(joined), [1.5, null, 3, 4, 5, 9, 10, "x"]);
  assert.deepEqual(Array.from(rowsSlice(joined, 4, 7)), [5, 9, 10]);
  const read = rowsReader(joined);
  assert.equal(read(6), 10);
  assert.equal(read(1), null);
  joined[1] = "written";
  assert.equal(joined[1], "written");
  assert.equal(joined.length, 8);
  assert.equal(numericRuns(joined), null);
  assert.deepEqual(rowsFromBatch(batch, typeSpec({ type: "DOUBLE", maxRep: 0, maxDef: 1, chain: [] })).slice(), [1.5, null, 3, 4, 5]);
});
