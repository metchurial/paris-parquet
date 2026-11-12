/**
 * Round-trip fuzzing of the parquet writer: random schemas over every
 * supported type, random null density, row counts and writer options, encoded
 * with pwEncode and read back with this project's reader; every cell must match.
 *
 *   node tests/fuzz/fuzz-write.mjs [iterations]      (default 300)
 *
 * The seed is fixed and printed with any failure, so a case can be replayed.
 */

import { pwEncode } from "../../src/page/infrastructure/parquet/write.js";
import { loadMore } from "../../src/page/infrastructure/sources/columns.js";
import { newTable, readDataset } from "../../src/page/infrastructure/sources/dataset.js";

const iterations = +(process.argv[2] || 300);
let seed = 0x5eed1234;
function rnd() {
  seed ^= seed << 13; seed >>>= 0;
  seed ^= seed >> 17;
  seed ^= seed << 5; seed >>>= 0;
  return seed / 4294967296;
}
const pick = (a) => a[(rnd() * a.length) | 0];
const spec = (kind, label, physical, extra) => Object.assign({ kind, label, physical, convert: (v) => v }, extra || {});

const TYPES = {
  int32: { spec: spec("number", "int32", "INT32"), gen: () => Math.floor(rnd() * 4294967296) - 2147483648 },
  int64: { spec: spec("number", "int64", "INT64"), gen: () => (rnd() < 0.3 ? BigInt(Math.floor(rnd() * 2147483648)) * BigInt(Math.floor(rnd() * 4294967296)) * (rnd() < 0.5 ? -1n : 1n) : Math.floor(rnd() * 2e15) - 1e15) },
  uint8: { spec: spec("number", "uint8", "INT32"), gen: () => Math.floor(rnd() * 256) },
  uint32: { spec: spec("number", "uint32", "INT32"), gen: () => Math.floor(rnd() * 4294967296) },
  float: { spec: spec("number", "float", "FLOAT"), gen: () => (rnd() < 0.05 ? pick([NaN, Infinity, -Infinity, -0]) : Math.fround(rnd() * 2e6 - 1e6)) },
  double: { spec: spec("number", "double", "DOUBLE"), gen: () => (rnd() < 0.05 ? pick([NaN, Infinity, -Infinity, -0, 5e-324, 1.7976931348623157e308]) : rnd() * 2e12 - 1e12) },
  string: { spec: spec("string", "string", "BYTE_ARRAY"), gen: () => (rnd() < 0.1 ? "" : rnd() < 0.5 ? "k" + Math.floor(rnd() * 30) : Array.from({ length: Math.floor(rnd() * 12) }, () => pick(["a", "Z", "é", "\u{1F600}", "\u0000", " ", "�", "ß", "中"])).join("")) },
  bool: { spec: spec("bool", "boolean", "BOOLEAN"), gen: () => rnd() < 0.5 },
  date: { spec: spec("temporal", "date", "INT32", { sub: "date" }), gen: () => (Math.floor(rnd() * 100000) - 50000) * 86400000 },
  timeMs: { spec: spec("temporal", "time[millis]", "INT32", { sub: "time" }), gen: () => Math.floor(rnd() * 86400000) },
  timeUs: { spec: spec("temporal", "time[micros]", "INT64", { sub: "time" }), gen: () => Math.floor(rnd() * 86400000000) / 1000 },
  tsUtc: { spec: spec("temporal", "timestamp[micros, UTC]", "INT64", { sub: "timestamp", utc: true }), gen: () => Math.floor(rnd() * 4e15 - 2e15) / 1000 },
  tsLocal: { spec: spec("temporal", "timestamp[millis]", "INT64", { sub: "timestamp", utc: false }), gen: () => Math.floor(rnd() * 4e12 - 2e12) },
  dec9: { spec: spec("number", "decimal(9,3)", "INT32", { decimal: true }), gen: () => ((Math.floor(rnd() * 2e9) - 1e9) / 1000).toFixed(3) },
  dec18: { spec: spec("number", "decimal(18,6)", "INT64", { decimal: true }), gen: () => (rnd() < 0.5 ? "-" : "") + Math.floor(rnd() * 1e12) + "." + String(Math.floor(rnd() * 1e6)).padStart(6, "0") },
  dec38: { spec: spec("number", "decimal(38,10)", "FIXED_LEN_BYTE_ARRAY", { decimal: true }), gen: () => (rnd() < 0.5 ? "-" : "") + Math.floor(rnd() * 1e14) + "" + Math.floor(rnd() * 1e14) + "." + String(Math.floor(rnd() * 1e10)).padStart(10, "0") },
  binary: { spec: spec("binary", "binary", "BYTE_ARRAY"), gen: () => { const b = new Uint8Array(Math.floor(rnd() * 20)); for (let i = 0; i < b.length; i++) b[i] = (rnd() * 256) | 0; return b; } },
  fixed4: { spec: spec("binary", "fixed[4]", "FIXED_LEN_BYTE_ARRAY"), gen: () => new Uint8Array([(rnd() * 256) | 0, (rnd() * 256) | 0, (rnd() * 256) | 0, (rnd() * 256) | 0]) },
  /* a uuid column with no values is written as a STRING column, so only the type-free encodings apply */
  uuid: { spec: spec("string", "uuid", "FIXED_LEN_BYTE_ARRAY"), encodings: ["PLAIN", "RLE_DICTIONARY"], gen: () => "0123abcd-4567-89ef-0123-" + String(Math.floor(rnd() * 1e12)).padStart(12, "0") },
  typedDec: { type: { t: "decimal", p: 12, s: 2 }, spec: { kind: "number", label: "sum" }, gen: () => ((Math.floor(rnd() * 2e10) - 1e10) / 100).toFixed(2) },
  typedInt: { type: { t: "int" }, spec: { kind: "number", label: "avg" }, gen: () => Math.floor(rnd() * 1000) - 500 },
};
const ENCODINGS = {
  INT32: ["PLAIN", "RLE_DICTIONARY", "DELTA_BINARY_PACKED", "BYTE_STREAM_SPLIT"], INT64: ["PLAIN", "RLE_DICTIONARY", "DELTA_BINARY_PACKED", "BYTE_STREAM_SPLIT"],
  FLOAT: ["PLAIN", "RLE_DICTIONARY", "BYTE_STREAM_SPLIT"], DOUBLE: ["PLAIN", "RLE_DICTIONARY", "BYTE_STREAM_SPLIT"],
  BYTE_ARRAY: ["PLAIN", "RLE_DICTIONARY", "DELTA_LENGTH_BYTE_ARRAY"], FIXED_LEN_BYTE_ARRAY: ["PLAIN", "RLE_DICTIONARY", "BYTE_STREAM_SPLIT"], BOOLEAN: ["PLAIN", "RLE"],
};

function sameValue(spec, a, b, tolerance) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (typeof a === "bigint" || typeof b === "bigint") return BigInt(a) === BigInt(b);
  if (spec.kind === "temporal") return Math.abs(a - b) <= (spec.sub === "timestamp" ? tolerance : 1e-3);
  if (spec.kind === "number" && typeof a === "number") return a !== a ? b !== b : a === b;
  /* the reader sniffs a type-less byte column that happens to be valid UTF-8 as text: compare the bytes it stands for */
  if (a instanceof Uint8Array && typeof b === "string") b = new TextEncoder().encode(b);
  if (a instanceof Uint8Array) return b instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i]);
  return a === b;
}

function randomCase() {
  const n = pick([0, 1, 2, 7, 8, 9, Math.floor(rnd() * 200), Math.floor(rnd() * 5000)]);
  const ncols = 1 + Math.floor(rnd() * 6);
  const cols = [], encodings = {}, columnCodec = {};
  for (let c = 0; c < ncols; c++) {
    const key = pick(Object.keys(TYPES)), t = TYPES[key];
    const nullRate = pick([0, 0, 0.05, 0.5, 0.95, 1]);
    const lowCard = rnd() < 0.3, few = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => t.gen());
    const rows = Array.from({ length: n }, () => (rnd() < nullRate ? null : lowCard ? pick(few) : t.gen()));
    const name = key + "_" + c;
    const col = { name, spec: t.spec, rows };
    if (t.type) col.type = t.type;
    cols.push(col);
    const phys = t.spec.physical || (t.type && t.type.t === "decimal" ? "INT64" : "INT32");
    const allowed = t.encodings || ENCODINGS[phys];
    if (rnd() < 0.5 && allowed) encodings[name] = pick(allowed);
    if (rnd() < 0.2) columnCodec[name] = pick(["UNCOMPRESSED", "SNAPPY", "GZIP", "LZ4_RAW"]);
  }
  const options = {
    codec: pick(["UNCOMPRESSED", "SNAPPY", "GZIP", "LZ4_RAW"]), pageVersion: pick([1, 2]), dictionary: rnd() < 0.8,
    rowGroupRows: pick([1, 3, 64, 1000, 131072]), pageBytes: pick([64, 1024, 65536, 1048576]), dictionaryMaxBytes: pick([16, 1024, 1048576]),
    statistics: rnd() < 0.9, pageIndex: rnd() < 0.9, timestampUnit: pick(["MICROS", "MILLIS", "NANOS"]), encodings, columnCodec,
  };
  return { rel: { n, cols }, options };
}

let failed = 0;
const t0 = Date.now();
let bytesTotal = 0;
for (let it = 0; it < iterations; it++) {
  const caseSeed = seed;
  const { rel, options } = randomCase();
  try {
    const bytes = await pwEncode(rel, options);
    bytesTotal += bytes.length;
    const again = await pwEncode(rel, options);
    if (again.length !== bytes.length || !again.every((b, i) => b === bytes[i])) throw new Error("two encodes differ");
    const src = { size: bytes.length, name: "f.parquet", async read(a, b) { return bytes.subarray(a, b); } };
    const dataset = await readDataset([{ src, path: "f.parquet" }]);
    const table = newTable(dataset);
    await loadMore(dataset, table, Infinity);
    if (table.rowsLoaded !== rel.n) throw new Error(`rows ${table.rowsLoaded} != ${rel.n}`);
    for (let c = 0; c < rel.cols.length; c++) {
      const col = rel.cols[c], back = table.cols[c];
      if (back.name !== col.name) throw new Error(`column ${c} named ${back.name}, wrote ${col.name}`);
      /* the reader sniffs a type-less byte column from its first values and, when they pass as UTF-8, decodes the
         rest as text too: that is the reader's reading, not the writer's bytes (check-write.mjs compares those via pyarrow) */
      if (col.spec.kind === "binary" && back.spec.label.endsWith("(utf-8)")) continue;
      for (let r = 0; r < rel.n; r++) {
        /* a MILLIS timestamp unit rounds the micro fraction away, on purpose */
        if (!sameValue(col.spec, col.rows[r], back.rows[r], options.timestampUnit === "MILLIS" ? 0.5 : 1e-3)) {
          throw new Error(`${col.name} row ${r}: wrote ${String(col.rows[r])} read ${String(back.rows[r])} (${back.spec.label})`);
        }
      }
    }
  } catch (e) {
    failed++;
    console.log(`FAIL iteration ${it} seed 0x${caseSeed.toString(16)}: ${e.message}`);
    console.log(`     rows ${rel.n} cols ${rel.cols.map((c) => c.name).join(",")} options ${JSON.stringify(options)}`);
    if (process.env.VERBOSE) console.log(e.stack);
    if (failed > 5) break;
  }
}
console.log(`${iterations} iterations, ${(bytesTotal / 1048576).toFixed(1)} MB written, ${Date.now() - t0} ms: ${failed ? failed + " failed" : "all round-trips match"}`);
process.exit(failed ? 1 : 0);
