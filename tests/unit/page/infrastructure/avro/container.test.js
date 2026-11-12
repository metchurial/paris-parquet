// Object container files: round trips over generated schemas and every codec, deterministic output, block sizing,
// and the committed PyIceberg files against fastavro's reading of them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AvroError,
  avroCrc32,
  readAvroBlocks,
  readAvroContainer,
  readAvroHeader,
  writeAvroContainer,
} from "../../../../../src/page/infrastructure/avro/index.js";
import { differenceFromFastavro, TEST_CODECS } from "./fastavro-oracle.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const SYNC = Uint8Array.from({ length: 16 }, (_, i) => i * 17);

let seed = 0x2545f491;
function rnd() {
  seed ^= seed << 13;
  seed >>>= 0;
  seed ^= seed >> 17;
  seed ^= seed << 5;
  seed >>>= 0;
  return seed / 4294967296;
}
const pick = (/** @type {any[]} */ xs) => xs[Math.floor(rnd() * xs.length)];
let names = 0;

/**
 * A random schema, nested up to `depth`.
 * @param {number} depth
 * @returns {any}
 */
function randomSchema(depth) {
  const leaves = ["null", "boolean", "int", "long", "float", "double", "bytes", "string"];
  const kinds = depth > 0 ? [...leaves, "record", "enum", "fixed", "array", "map", "union", "decimal", "uuid", "date", "timestamp"] : [...leaves, "enum", "fixed"];
  switch (pick(kinds)) {
    case "record": {
      const n = 1 + Math.floor(rnd() * 4);
      return { type: "record", name: `R${names++}`, fields: Array.from({ length: n }, (_, i) => ({ name: `f${i}`, type: randomSchema(depth - 1) })) };
    }
    case "enum":
      return { type: "enum", name: `E${names++}`, symbols: ["A", "B", "C"].slice(0, 1 + Math.floor(rnd() * 3)) };
    case "fixed":
      return { type: "fixed", name: `F${names++}`, size: Math.floor(rnd() * 6) };
    case "array":
      return { type: "array", items: randomSchema(depth - 1) };
    case "map":
      return { type: "map", values: randomSchema(depth - 1) };
    case "union":
      return ["null", pick([{ type: "array", items: "int" }, "string", "long", { type: "record", name: `U${names++}`, fields: [{ name: "x", type: "double" }] }])];
    case "decimal":
      return { type: "bytes", logicalType: "decimal", precision: 20, scale: 3 };
    case "uuid":
      return { type: "fixed", name: `Uu${names++}`, size: 16, logicalType: "uuid" };
    case "date":
      return { type: "int", logicalType: "date" };
    case "timestamp":
      return { type: "long", logicalType: "timestamp-micros" };
    default:
      return pick(leaves);
  }
}

/**
 * A random value of a schema, in the form the reader gives back.
 * @param {any} s
 * @returns {unknown}
 */
function randomValue(s) {
  if (typeof s === "string") {
    switch (s) {
      case "null":
        return null;
      case "boolean":
        return rnd() < 0.5;
      case "int":
        return pick([0, -1, 2147483647, -2147483648, Math.floor(rnd() * 2000) - 1000]);
      case "long":
        return pick([0n, -1n, 2n ** 63n - 1n, -(2n ** 63n), BigInt(Math.floor(rnd() * 2 ** 53)) * 1000n - 7n]);
      case "float":
        return Math.fround(pick([0, -0, 1.5, Number.POSITIVE_INFINITY, rnd() * 1e6]));
      case "double":
        return pick([0, Number.MIN_VALUE, Number.MAX_VALUE, Number.NEGATIVE_INFINITY, rnd() * -1e300]);
      case "bytes":
        return Uint8Array.from({ length: Math.floor(rnd() * 10) }, () => Math.floor(rnd() * 256));
      case "string":
        return pick(["", "plain", "é中😀", "x".repeat(200)]);
    }
  }
  if (Array.isArray(s)) return rnd() < 0.4 ? null : randomValue(s[1]);
  switch (s.type) {
    case "record":
      return Object.fromEntries(s.fields.map((/** @type {any} */ f) => [f.name, randomValue(f.type)]));
    case "enum":
      return pick(s.symbols);
    case "fixed":
      if (s.logicalType === "uuid") return [8, 4, 4, 4, 12].map((n) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("")).join("-");
      return Uint8Array.from({ length: s.size }, () => Math.floor(rnd() * 256));
    case "array":
      return Array.from({ length: Math.floor(rnd() * 4) }, () => randomValue(s.items));
    case "map":
      return new Map(Array.from({ length: Math.floor(rnd() * 4) }, (_, i) => [`k${i}`, randomValue(s.values)]));
    case "bytes":
      return BigInt(Math.floor(rnd() * 2 ** 50)) * pick([1n, -1n, 10n ** 6n]);
    case "int":
      return Math.floor(rnd() * 40000);
    case "long":
      return BigInt(Math.floor(rnd() * 2 ** 52)) * 1000n;
  }
  throw new Error(`no value for ${JSON.stringify(s)}`);
}

/** Records of a generated schema, as the reader gives them back, so a round trip can compare them whole. */
function randomRecords(/** @type {any} */ schema, /** @type {number} */ n) {
  return Array.from({ length: n }, () => randomValue(schema));
}

describe("avro object container files", () => {
  it("round-trips generated schemas through every codec", async () => {
    for (let i = 0; i < 60; i++) {
      const schema = { type: "record", name: `Top${i}`, fields: Array.from({ length: 1 + (i % 5) }, (_, j) => ({ name: `c${j}`, type: randomSchema(3) })) };
      const records = randomRecords(schema, 1 + Math.floor(rnd() * 50));
      for (const codec of ["null", "deflate", "snappy"]) {
        const file = await writeAvroContainer(schema, records, { codec, codecs: TEST_CODECS, syncMarker: SYNC, blockRecords: 7 });
        const back = await readAvroContainer(file, { codecs: TEST_CODECS });
        assert.deepEqual(back.records, records, `schema ${i} codec ${codec}`);
        assert.equal(back.codec, codec);
      }
    }
  });

  it("writes the same bytes for the same input, and the sync marker it is given", async () => {
    const schema = { type: "record", name: "R", fields: [{ name: "id", type: "long" }, { name: "name", type: "string" }] };
    const records = Array.from({ length: 1000 }, (_, i) => ({ id: BigInt(i), name: `row ${i}` }));
    for (const codec of ["null", "deflate", "snappy"]) {
      const a = await writeAvroContainer(schema, records, { codec, codecs: TEST_CODECS, syncMarker: SYNC, metadata: { k: "v" } });
      const b = await writeAvroContainer(schema, records, { codec, codecs: TEST_CODECS, syncMarker: SYNC, metadata: { k: "v" } });
      assert.deepEqual(a, b, codec);
      const header = readAvroHeader(a);
      assert.deepEqual(header.syncMarker, SYNC);
      assert.deepEqual(Object.keys(header.metadata), ["avro.schema", "avro.codec", "k"]);
    }
    const random1 = await writeAvroContainer(schema, records.slice(0, 1));
    const random2 = await writeAvroContainer(schema, records.slice(0, 1));
    assert.notDeepEqual(readAvroHeader(random1).syncMarker, readAvroHeader(random2).syncMarker);
  });

  it("closes a block at its record count or its byte size, and streams blocks one at a time", async () => {
    const schema = { type: "record", name: "R", fields: [{ name: "s", type: "string" }] };
    const records = Array.from({ length: 25 }, (_, i) => ({ s: "x".repeat(i) }));
    const byCount = await writeAvroContainer(schema, records, { blockRecords: 10, syncMarker: SYNC });
    const counts = [];
    for await (const block of readAvroBlocks(byCount)) counts.push(block.count);
    assert.deepEqual(counts, [10, 10, 5]);
    const bySize = await writeAvroContainer(schema, records, { blockBytes: 50, syncMarker: SYNC });
    const sizes = [];
    for await (const block of readAvroBlocks(bySize)) sizes.push(block.records.length);
    assert.equal(sizes.reduce((a, b) => a + b, 0), 25);
    assert.ok(sizes.length > 3);
    const empty = await writeAvroContainer(schema, [], { syncMarker: SYNC });
    assert.equal(empty.length, readAvroHeader(empty).dataOffset);
    assert.deepEqual((await readAvroContainer(empty.buffer)).records, []);
  });

  it("writes records from an async iterable", async () => {
    async function* gen() {
      for (let i = 0; i < 3; i++) yield i;
    }
    const file = await writeAvroContainer("int", gen(), { codec: "deflate" });
    assert.deepEqual((await readAvroContainer(file)).records, [0, 1, 2]);
  });

  it("refuses unknown codecs, reserved metadata and bad values by name", async () => {
    const file = await writeAvroContainer("int", [1], { codec: "snappy", codecs: TEST_CODECS });
    await assert.rejects(readAvroContainer(file), /codec "snappy" is not available/);
    await assert.rejects(writeAvroContainer("int", [1], { codec: "zstandard", codecs: TEST_CODECS }), /cannot write/);
    await assert.rejects(writeAvroContainer("int", [1], { codec: "toString" }), /cannot write/);
    await assert.rejects(writeAvroContainer("int", [1], { metadata: { "avro.x": "y" } }), /reserved/);
    await assert.rejects(writeAvroContainer("int", [1], { syncMarker: new Uint8Array(3) }), /16 bytes/);
    const schema = { type: "record", name: "R", fields: [{ name: "a", type: "int" }] };
    await assert.rejects(writeAvroContainer(schema, [{ a: "x" }]), (e) => e instanceof AvroError && /field "a"/.test(e.message));
    await assert.rejects(writeAvroContainer(schema, [{}]), /no value and no default/);
  });

  it("checks the CRC32 of snappy blocks", async () => {
    assert.equal(avroCrc32(new TextEncoder().encode("123456789")), 0xcbf43926);
    const file = await writeAvroContainer("string", ["hello hello hello"], { codec: "snappy", codecs: TEST_CODECS, syncMarker: SYNC });
    const broken = file.slice();
    broken[broken.length - 17] ^= 1;
    await assert.rejects(readAvroContainer(broken, { codecs: TEST_CODECS }), /CRC32/);
  });

  it("reads the committed PyIceberg manifests as fastavro does", async () => {
    for (const name of ["pyiceberg-v2-delete-manifest.avro", "pyiceberg-v2-manifest-list-snappy.avro", "pyiceberg-v1-manifest-list.avro"]) {
      const want = JSON.parse(readFileSync(path.join(fixtures, `${name}.fastavro.json`), "utf8"));
      const got = await readAvroContainer(readFileSync(path.join(fixtures, name)), { codecs: TEST_CODECS, logicalTypes: false });
      assert.equal(got.codec, want.codec);
      assert.deepEqual(got.metadata, want.metadata);
      assert.equal(differenceFromFastavro(got.records, want.records), null, name);
    }
    const deletes = await readAvroContainer(readFileSync(path.join(fixtures, "pyiceberg-v2-delete-manifest.avro")));
    const entry = /** @type {any} */ (deletes.records[0]);
    assert.equal(deletes.metadata.content, "deletes");
    assert.equal(entry.data_file.content, 1);
    assert.equal(typeof entry.data_file.record_count, "bigint");
    assert.equal(typeof entry.data_file.partition.amount, "bigint");
  });
});
