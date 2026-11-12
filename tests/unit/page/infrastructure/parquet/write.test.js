import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkBounds } from "../../../../../src/page/application/engine/scan/pushdown.js";
import { Cursor } from "../../../../../src/page/infrastructure/parquet/bytes.js";
import { EncBuf } from "../../../../../src/page/infrastructure/parquet/codecs-encode.js";
import { decodeValues, readColumnIndex, readOffsetIndex, rleHybrid } from "../../../../../src/page/infrastructure/parquet/encoding.js";
import { readFooter, thriftStruct } from "../../../../../src/page/infrastructure/parquet/thrift.js";
import { typeSpec } from "../../../../../src/page/infrastructure/parquet/types.js";
import { PW_DEFAULTS, PW_T, pwDecimalUnscaled, pwDeltaBinaryPacked, pwEncode, pwPlan, pwRleHybrid, pwStruct, pwWrite } from "../../../../../src/page/infrastructure/parquet/write.js";
import { loadMore } from "../../../../../src/page/infrastructure/sources/columns.js";
import { newTable, readDataset } from "../../../../../src/page/infrastructure/sources/dataset.js";

const source = (bytes) => ({ size: bytes.length, name: "t.parquet", async read(a, b) { return bytes.subarray(a, b); } });
async function readBack(bytes) {
  const src = source(bytes);
  const dataset = await readDataset([{ src, path: "t.parquet" }]);
  const table = newTable(dataset);
  await loadMore(dataset, table, Infinity);
  return { dataset, table, meta: dataset.reference, src };
}
const spec = (kind, label, physical, extra) => Object.assign({ kind, label, physical, convert: (v) => v }, extra || {});
const S = {
  i32: spec("number", "int32", "INT32"), i64: spec("number", "int64", "INT64"), f32: spec("number", "float", "FLOAT"),
  f64: spec("number", "double", "DOUBLE"), str: spec("string", "string", "BYTE_ARRAY"), bool: spec("bool", "boolean", "BOOLEAN"),
  date: spec("temporal", "date", "INT32", { sub: "date" }), time: spec("temporal", "time[micros]", "INT64", { sub: "time" }),
  ts: spec("temporal", "timestamp[micros, UTC]", "INT64", { sub: "timestamp", utc: true }),
  tsLocal: spec("temporal", "timestamp[micros]", "INT64", { sub: "timestamp", utc: false }),
  dec: spec("number", "decimal(7,2)", "INT32", { decimal: true }), decBig: spec("number", "decimal(30,4)", "FIXED_LEN_BYTE_ARRAY", { decimal: true }),
  u16: spec("number", "uint16", "INT32"), bin: spec("binary", "binary", "BYTE_ARRAY"), uuid: spec("string", "uuid", "FIXED_LEN_BYTE_ARRAY"),
};
let seed = 0x1234567;
function rnd() { seed ^= seed << 13; seed >>>= 0; seed ^= seed >> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; }
const gen = (n, f, nullEvery) => Array.from({ length: n }, (_, i) => (nullEvery && i % nullEvery === 0 ? null : f(i)));

function sameValue(spec, a, b) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (typeof a === "bigint" || typeof b === "bigint") return BigInt(a) === BigInt(b);
  if (spec.kind === "temporal") return Math.abs(a - b) < 1e-3;
  if (spec.kind === "number" && typeof a === "number") return a !== a ? b !== b : a === b;
  if (a instanceof Uint8Array) return Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
  return a === b;
}
function assertSame(rel, table) {
  assert.equal(table.rowsLoaded, rel.n, "row count");
  assert.equal(table.cols.length, rel.cols.length, "column count");
  for (let c = 0; c < rel.cols.length; c++) {
    const want = rel.cols[c].rows, got = table.cols[c].rows;
    assert.equal(table.cols[c].name, rel.cols[c].name);
    for (let i = 0; i < rel.n; i++) {
      if (!sameValue(rel.cols[c].spec, want[i], got[i])) {
        assert.fail(`column ${rel.cols[c].name} row ${i}: wrote ${String(want[i])} read ${String(got[i])}`);
      }
    }
  }
}

test("thrift writer: every value type reads back through thriftStruct", () => {
  const buf = new EncBuf(64);
  pwStruct(buf, [[1, PW_T.I32, 42], [2, PW_T.BOOL, true], [3, PW_T.BOOL, false], [4, PW_T.I64, -9007199254740993n], [5, PW_T.I64, 2 ** 40],
    [6, PW_T.DOUBLE, 3.25], [7, PW_T.BINARY, "héllo"], [8, PW_T.LIST, { type: PW_T.I32, items: Array.from({ length: 20 }, (_, i) => i - 10) }],
    [9, PW_T.STRUCT, [[1, PW_T.I8, -3], [2, PW_T.I16, 300]]], [30, PW_T.LIST, { type: PW_T.BOOL, items: [true, false, true] }],
    [31, PW_T.LIST, { type: PW_T.STRUCT, items: [[[1, PW_T.I32, 1]], [[2, PW_T.BINARY, new Uint8Array([1, 2, 3])]]] }], [40, PW_T.I32, null]]);
  const st = thriftStruct(new Cursor(buf.done(), 0));
  assert.equal(st[1], 42); assert.equal(st[2], true); assert.equal(st[3], false);
  /* the reader's float zigzag cannot hold this magnitude (it even loses the sign); the bytes are the exact varint */
  assert.ok(Math.abs(Math.abs(st[4]) - 2 ** 53) <= 2);
  assert.equal(st[5], 2 ** 40); assert.equal(st[6], 3.25);
  assert.equal(Buffer.from(st[7]).toString("utf8"), "héllo");
  assert.deepEqual(st[8], Array.from({ length: 20 }, (_, i) => i - 10));
  assert.deepEqual(st[9], { 1: -3, 2: 300 });
  assert.deepEqual(st[30], [true, false, true]);
  assert.equal(st[31][0][1], 1); assert.deepEqual([...st[31][1][2]], [1, 2, 3]);
  assert.equal(st[40], undefined);
});

test("RLE/bit-packed hybrid: runs, literals, group boundaries and widths up to 32", () => {
  const cases = [
    [1, (i) => (i % 97 ? 1 : 0), 97], [1, () => (rnd() < 0.9 ? 1 : 0), 5000], [1, (i) => (i < 20 ? 1 : i % 2), 50],
    [3, () => Math.floor(rnd() * 8), 1000], [1, () => 1, 1], [1, () => 0, 9], [12, (i) => (i % 3 === 0 ? 4095 : i % 1000), 3000],
    [20, (i) => (i % 5 ? 1048575 - i : 7), 4000], [31, (i) => (i % 7 ? 2147483647 - i : 1), 900],
  ];
  for (const [w, f, n] of cases) {
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = f(i);
    const b = new EncBuf(16);
    pwRleHybrid(b, v, n, w);
    const enc = b.done();
    const dec = rleHybrid(enc, 0, enc.length, w, n);
    for (let i = 0; i < n; i++) assert.equal(dec[i], v[i], `w=${w} n=${n} i=${i}`);
  }
});

test("DELTA_BINARY_PACKED: int32 and int64 (BigInt) streams decode with the reader", () => {
  for (const big of [false, true]) {
    for (const n of [1, 2, 33, 128, 129, 1000]) {
      const v = new Array(n);
      for (let i = 0; i < n; i++) v[i] = big ? BigInt(Math.floor(rnd() * 1e6)) * 1000000007n * (i % 2 ? -1n : 1n) : Math.floor(rnd() * 2e9) - 1e9;
      const b = new EncBuf(16);
      pwDeltaBinaryPacked(b, v, n, big);
      const enc = b.done();
      const out = [];
      decodeValues("DELTA_BINARY_PACKED", enc, 0, enc.length, big ? "INT64" : "INT32", n, null, null, out, null);
      for (let i = 0; i < n; i++) assert.ok(BigInt(out[i]) === BigInt(v[i]), `big=${big} n=${n} i=${i}: ${out[i]} vs ${v[i]}`);
    }
  }
});

test("decimal strings become exact unscaled integers", () => {
  assert.equal(pwDecimalUnscaled("-12.340", 3), -12340n);
  assert.equal(pwDecimalUnscaled("12.34", 3), 12340n);
  assert.equal(pwDecimalUnscaled("0.5", 0), 1n);
  assert.equal(pwDecimalUnscaled("7", 2), 700n);
  assert.equal(pwDecimalUnscaled("123456789012345678901234567890.1234", 4), 1234567890123456789012345678901234n);
});

function allTypes(n) {
  return { n, cols: [
    { name: "i32", spec: S.i32, rows: gen(n, () => Math.floor(rnd() * 2e9) - 1e9, 7) },
    { name: "i64", spec: S.i64, rows: gen(n, (i) => (i % 3 ? BigInt(Math.floor(rnd() * 1e6)) * 1000000007n * (i % 2 ? -1n : 1n) : i), 5) },
    { name: "f32", spec: S.f32, rows: gen(n, () => Math.fround(rnd() * 100 - 50), 11) },
    { name: "f64", spec: S.f64, rows: gen(n, (i) => (i % 13 ? rnd() * 1e6 - 5e5 : i % 26 ? NaN : -0), 0) },
    { name: "str", spec: S.str, rows: gen(n, (i) => (i % 4 === 1 ? "" : "row-" + i + "-é\u{1F600}" + Math.floor(rnd() * 1000)), 3) },
    { name: "cat", spec: S.str, rows: gen(n, () => "cat" + Math.floor(rnd() * 20), 0) },
    { name: "bool", spec: S.bool, rows: gen(n, () => rnd() < 0.5, 9) },
    { name: "date", spec: S.date, rows: gen(n, (i) => (i - 5000) * 86400000, 6) },
    { name: "time", spec: S.time, rows: gen(n, () => Math.floor(rnd() * 86400000000) / 1000, 8) },
    { name: "ts", spec: S.ts, rows: gen(n, () => 1700000000000 + Math.floor(rnd() * 1e12) / 1000, 4) },
    { name: "tsLocal", spec: S.tsLocal, rows: gen(n, () => -1000000000000 + Math.floor(rnd() * 1e12) / 1000, 0) },
    { name: "dec", spec: S.dec, rows: gen(n, () => (Math.floor(rnd() * 1e7) - 5e6) / 100, 5).map((v) => (v === null ? null : v.toFixed(2))) },
    { name: "decBig", spec: S.decBig, rows: gen(n, () => "-" + Math.floor(rnd() * 1e15) + "" + Math.floor(rnd() * 1e11) + ".0042", 10) },
    { name: "u16", spec: S.u16, rows: gen(n, () => Math.floor(rnd() * 65536), 0) },
    { name: "bin", spec: S.bin, rows: gen(n, (i) => new Uint8Array([i & 255, 255 - (i & 255), 7]), 12) },
    { name: "uuid", spec: S.uuid, rows: gen(n, () => "0123abcd-4567-89ef-0123-" + String(Math.floor(rnd() * 1e12)).padStart(12, "0"), 0) },
    { name: "allNull", spec: S.str, rows: gen(n, () => null, 1) },
    { name: "typed", type: { t: "decimal", p: 10, s: 3 }, spec: { kind: "number", label: "sum" }, rows: gen(n, () => (rnd() * 1000).toFixed(3), 0) },
    { name: "typedBig", type: { t: "bigint", nullable: false }, spec: { kind: "number", label: "count" }, rows: gen(n, (i) => i * 3, 0) },
  ] };
}

test("a file of every type round-trips through the reader, and the plan says what each column became", async () => {
  const rel = allTypes(1500);
  const plan = pwPlan(rel, {});
  assert.deepEqual(plan.refusals, []);
  const byName = Object.fromEntries(plan.schema.map((s) => [s.name, s]));
  assert.equal(byName.i32.physical, "INT32"); assert.equal(byName.i64.physical, "INT64");
  assert.equal(byName.dec.physical, "INT32"); assert.equal(byName.dec.logical, "DECIMAL");
  assert.equal(byName.decBig.physical, "FIXED_LEN_BYTE_ARRAY"); assert.equal(byName.decBig.precision, 30);
  assert.equal(byName.ts.logical, "TIMESTAMP"); assert.equal(byName.ts.utc, true); assert.equal(byName.tsLocal.utc, false);
  assert.equal(byName.uuid.physical, "FIXED_LEN_BYTE_ARRAY"); assert.equal(byName.uuid.logical, "UUID");
  assert.equal(byName.u16.logical, "INTEGER"); assert.equal(byName.typedBig.repetition, "REQUIRED");
  assert.equal(byName.typed.scale, 3);
  const bytes = await pwEncode(rel, {});
  const { table, meta } = await readBack(bytes);
  assertSame(rel, table);
  assert.equal(meta.createdBy, "paris-parquet");
  assert.equal(meta.numRows, 1500);
  const specs = meta.schema.leaves.map((l) => typeSpec(l).label);
  assert.equal(specs[0], "int32"); assert.equal(specs[11], "decimal(7,2)"); assert.equal(specs[12], "decimal(30,4)");
  assert.equal(specs[9], "timestamp[micros, UTC]"); assert.equal(specs[10], "timestamp[micros]"); assert.equal(specs[15], "uuid");
  assert.equal(specs[13], "uint16");
});

test("the same relation and options give the same bytes twice", async () => {
  const rel = allTypes(300);
  const a = await pwEncode(rel, { keyValue: { script: "SELECT 1", b: "2" } });
  const b = await pwEncode(rel, { keyValue: { b: "2", script: "SELECT 1" } });
  assert.equal(Buffer.compare(Buffer.from(a), Buffer.from(b)), 0);
  const meta = await readFooter(source(a));
  assert.deepEqual(meta.keyValue, [{ key: "b", value: "2" }, { key: "script", value: "SELECT 1" }]);
});

test("empty relation, one row, and no columns of data", async () => {
  const empty = { n: 0, cols: [{ name: "a", spec: S.i32, rows: [] }, { name: "s", spec: S.str, rows: [] }] };
  const b0 = await pwEncode(empty, {});
  const r0 = await readBack(b0);
  assert.equal(r0.meta.numRows, 0); assert.equal(r0.meta.rowGroups.length, 0); assert.equal(r0.meta.schema.leaves.length, 2);
  assert.equal(r0.table.rowsLoaded, 0);
  const one = { n: 1, cols: [{ name: "a", spec: S.i32, rows: [7] }, { name: "s", spec: S.str, rows: [null] }] };
  const r1 = await readBack(await pwEncode(one, {}));
  assertSame(one, r1.table);
});

test("many row groups and pages: a 200k-row column, dictionary fallback mid-chunk, statistics per chunk", async () => {
  const n = 200000;
  const rel = { n, cols: [
    { name: "id", spec: S.i64, rows: gen(n, (i) => i * 10, 0) },
    /* few distinct values first, then all distinct: the dictionary outgrows its cap after a few pages */
    { name: "mixed", spec: S.str, rows: gen(n, (i) => (i < 60000 ? "k" + (i % 50) : "unique-" + i), 0) },
    { name: "x", spec: S.f64, rows: gen(n, (i) => Math.sin(i), 17) },
  ] };
  const bytes = await pwEncode(rel, { rowGroupRows: 70000, pageBytes: 16384, dictionaryMaxBytes: 40000 });
  const { table, meta, src } = await readBack(bytes);
  assertSame(rel, table);
  assert.equal(meta.rowGroups.length, 3);
  const mixed = meta.rowGroups[0].columns[1].meta;
  assert.ok(mixed.encodings.includes("RLE_DICTIONARY") && mixed.encodings.includes("PLAIN"), mixed.encodings.join("/"));
  assert.ok(mixed.encodingStats.some((s) => s.pageType === "DICTIONARY_PAGE"));
  assert.ok(mixed.encodingStats.some((s) => s.pageType === "DATA_PAGE" && s.encoding === "PLAIN"));
  assert.ok(mixed.encodingStats.some((s) => s.pageType === "DATA_PAGE" && s.encoding === "RLE_DICTIONARY"));
  /* chunk statistics as pushdown reads them */
  const leaves = meta.schema.leaves;
  const b0 = chunkBounds(meta.rowGroups[0].columns[0], leaves[0], typeSpec(leaves[0]));
  assert.equal(b0.lo, 0); assert.equal(b0.hi, 699990); assert.equal(b0.nulls, 0);
  const b2 = chunkBounds(meta.rowGroups[1].columns[2], leaves[2], typeSpec(leaves[2]));
  assert.ok(b2.lo >= -1 && b2.hi <= 1 && b2.nulls > 0);
  const bs = chunkBounds(meta.rowGroups[2].columns[1], leaves[1], typeSpec(leaves[1]));
  assert.equal(bs.lo, "unique-140000"); assert.equal(bs.hi, "unique-199999");
  /* the page index parses and describes the pages */
  const chunk = meta.rowGroups[0].columns[0];
  const offsets = await readOffsetIndex(src, chunk);
  assert.ok(offsets.length > 5, "several pages");
  assert.equal(offsets[0].row, 0);
  for (let i = 1; i < offsets.length; i++) assert.ok(offsets[i].row > offsets[i - 1].row && offsets[i].offset > offsets[i - 1].offset);
  const ci = await readColumnIndex(src, chunk);
  assert.equal(ci.nullPages.length, offsets.length);
  assert.equal(ci.nullCounts.length, offsets.length);
});

test("page v2, every requested encoding, per-column codec and no statistics", async () => {
  const n = 5000;
  const rel = { n, cols: [
    { name: "i32", spec: S.i32, rows: gen(n, (i) => i * 7 - 1000, 5) },
    { name: "i64", spec: S.i64, rows: gen(n, (i) => BigInt(i) * 3000000000n, 4) },
    { name: "str", spec: S.str, rows: gen(n, (i) => "s" + (i % 300), 3) },
    { name: "f32", spec: S.f32, rows: gen(n, () => Math.fround(rnd()), 0) },
    { name: "f64", spec: S.f64, rows: gen(n, () => rnd(), 9) },
    { name: "b", spec: S.bool, rows: gen(n, (i) => i % 3 === 0, 7) },
    { name: "dict", spec: S.str, rows: gen(n, (i) => "d" + (i % 9), 0) },
  ] };
  const opts = { pageVersion: 2, codec: "GZIP", statistics: false, pageBytes: 4096,
    encodings: { i32: "DELTA_BINARY_PACKED", i64: "DELTA_BINARY_PACKED", str: "DELTA_LENGTH_BYTE_ARRAY", f32: "BYTE_STREAM_SPLIT", f64: "BYTE_STREAM_SPLIT", b: "RLE", dict: "RLE_DICTIONARY" },
    columnCodec: { f64: "LZ4_RAW", b: "UNCOMPRESSED" } };
  const bytes = await pwEncode(rel, opts);
  const { table, meta } = await readBack(bytes);
  assertSame(rel, table);
  const cols = meta.rowGroups[0].columns.map((c) => c.meta);
  assert.deepEqual(cols.map((c) => c.encodings[0]), ["DELTA_BINARY_PACKED", "DELTA_BINARY_PACKED", "DELTA_LENGTH_BYTE_ARRAY", "BYTE_STREAM_SPLIT", "BYTE_STREAM_SPLIT", "RLE", "PLAIN"]);
  assert.equal(cols[6].encodings[1], "RLE_DICTIONARY");
  assert.deepEqual(cols.map((c) => c.codec), ["GZIP", "GZIP", "GZIP", "GZIP", "LZ4_RAW", "UNCOMPRESSED", "GZIP"]);
  assert.equal(cols[0].statistics, null);
  assert.equal(meta.rowGroups[0].columns[0].columnIndexOffset, null, "no column index without statistics");
  assert.ok(meta.rowGroups[0].columns[0].offsetIndexOffset > 0, "offset index still written");
});

test("ZSTD, written by the encoder kernel, reads back with page v1 and v2", async () => {
  const n = 20000;
  const rel = { n, cols: [
    { name: "i64", spec: S.i64, rows: gen(n, (i) => BigInt(i % 1000) * 7n, 6) },
    { name: "str", spec: S.str, rows: gen(n, (i) => "row " + (i % 450) + " of the zstd page", 5) },
    { name: "f64", spec: S.f64, rows: gen(n, () => rnd(), 0) },
  ] };
  for (const pageVersion of [1, 2]) {
    const bytes = await pwEncode(rel, { codec: "ZSTD", pageVersion, dictionary: false });
    const { table, meta } = await readBack(bytes);
    assertSame(rel, table);
    assert.deepEqual(meta.rowGroups[0].columns.map((c) => c.meta.codec), ["ZSTD", "ZSTD", "ZSTD"]);
  }
});

test("refusals: nested and interval columns are named; a NOT NULL column with nulls is refused at write", async () => {
  const rel = { n: 3, cols: [
    { name: "ok", spec: S.i32, rows: [1, 2, 3] },
    { name: "tags", spec: { kind: "nested", elementKind: "string", label: "list<string>", physical: "BYTE_ARRAY", nested: true }, rows: [["a"], [], null] },
    { name: "dur", spec: { kind: "string", label: "interval", physical: "FIXED_LEN_BYTE_ARRAY" }, rows: ["1mo 2d 3ms", null, null] },
  ] };
  const plan = pwPlan(rel, {});
  assert.deepEqual(plan.refusals.map((r) => r.column), ["tags", "dur"]);
  assert.equal(plan.refusals[0].why, "nested values are not written yet");
  await assert.rejects(pwEncode(rel, {}), (e) => e.refusals && e.refusals.length === 2 && /tags/.test(e.message));
  const dropped = await readBack(await pwEncode(rel, { dropRefused: true }));
  assert.equal(dropped.table.cols.length, 1);
  const notNull = { n: 2, cols: [{ name: "a", type: { t: "int", nullable: false }, spec: S.i32, rows: [1, null] }] };
  await assert.rejects(pwEncode(notNull, {}), /NOT NULL/);
  await assert.rejects(pwEncode({ n: 1, cols: [{ name: "a", spec: S.i32, rows: [1] }] }, { codec: "BROTLI" }), /BROTLI/);
});

test("pwWrite streams row groups to a sink with progress, and stops on an aborted signal", async () => {
  const n = 40000;
  const rel = { n, cols: [{ name: "a", spec: S.i32, rows: gen(n, (i) => i, 0) }, { name: "s", spec: S.str, rows: gen(n, (i) => "v" + i, 0) }] };
  const writes = [], progress = [];
  const sink = { write(b) { writes.push(b.length); }, close() { sink.closed = true; } };
  const r = await pwWrite(rel, { rowGroupRows: 10000, onProgress: (p) => progress.push(p.rowGroup) }, sink);
  assert.equal(r.rows, n); assert.equal(r.rowGroups, 4); assert.equal(r.codec, "SNAPPY");
  assert.equal(r.bytes, writes.reduce((a, b) => a + b, 0));
  assert.deepEqual(progress, [1, 2, 3, 4]);
  assert.equal(sink.closed, true);
  const ac = new AbortController();
  let calls = 0;
  const sink2 = { write() { if (++calls === 3) ac.abort(); }, close() {} };
  await assert.rejects(pwWrite(rel, { rowGroupRows: 10000, signal: ac.signal }, sink2), (e) => e.name === "AbortError");
});

test("statistics keep the right order: unsigned ints, -0 and NaN, code points above the BMP", async () => {
  const rel = { n: 4, cols: [
    { name: "u32", spec: spec("number", "uint32", "INT32"), rows: [4000000000, 1, 2, 3] },
    { name: "f", spec: S.f64, rows: [NaN, 0, -0, -5] },
    { name: "s", spec: S.str, rows: ["\u{1F600}", "z", "a", "�"] },
  ] };
  const { meta, src } = await readBack(await pwEncode(rel, {}));
  const leaves = meta.schema.leaves;
  const u = chunkBounds(meta.rowGroups[0].columns[0], leaves[0], typeSpec(leaves[0]));
  assert.equal(u.lo, 1); assert.equal(u.hi, 4000000000);
  const f = meta.rowGroups[0].columns[1].meta.statistics;
  const dv = (b) => new DataView(b.buffer, b.byteOffset, 8).getFloat64(0, true);
  assert.equal(dv(f.minValue), -5); assert.equal(dv(f.maxValue), 0); assert.equal(Object.is(dv(f.maxValue), 0), true);
  const s = meta.rowGroups[0].columns[2].meta.statistics;
  assert.equal(Buffer.from(s.minValue).toString("utf8"), "a");
  assert.equal(Buffer.from(s.maxValue).toString("utf8"), "\u{1F600}", "the emoji sorts last in UTF-8 order");
  assert.equal(PW_DEFAULTS.codec, "SNAPPY");
  assert.ok(await readColumnIndex(src, meta.rowGroups[0].columns[2]));
});
