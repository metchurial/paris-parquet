// Schema resolution, writer to reader, per the specification and Iceberg's field ids.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AvroError, decodeAvroDatum, encodeAvroDatum } from "../../../../../src/page/infrastructure/avro/index.js";

const bytes = (/** @type {string} */ h) => new Uint8Array(Buffer.from(h, "hex"));
/**
 * @param {unknown} writer
 * @param {unknown} reader
 * @param {unknown} value
 */
const resolve = (writer, reader, value) => decodeAvroDatum(/** @type {object} */ (writer), encodeAvroDatum(/** @type {object} */ (writer), value), { readerSchema: /** @type {object} */ (reader) });
const record = (/** @type {string} */ name, /** @type {object[]} */ fields) => ({ type: "record", name, fields });

describe("avro schema resolution", () => {
  it("promotes int, long, float, string and bytes as the specification allows", () => {
    const cases = [
      ["int", "long", 7, 7n],
      ["int", "float", 16777217, 16777216],
      ["int", "double", -5, -5],
      ["long", "float", 2n ** 40n + 1n, Math.fround(2 ** 40)],
      ["long", "double", -(2n ** 53n) - 1n, -(2 ** 53)],
      ["float", "double", 0.1, Math.fround(0.1)],
      ["string", "bytes", "hé", new Uint8Array([0x68, 0xc3, 0xa9])],
      ["bytes", "string", new Uint8Array([0x68, 0x69]), "hi"],
    ];
    for (const [w, r, v, want] of cases) assert.deepEqual(resolve(w, r, v), want, `${w} -> ${r}`);
    for (const [w, r] of [["long", "int"], ["double", "float"], ["string", "int"], ["boolean", "int"], ["null", "int"]]) {
      assert.throws(() => resolve(w, r, w === "long" ? 1n : w === "double" ? 1 : w === "string" ? "x" : w === "boolean" ? true : null), AvroError, `${w} -> ${r}`);
    }
  });

  it("matches fields by name, then by the reader's aliases, and reorders them", () => {
    const writer = record("R", [{ name: "a", type: "int" }, { name: "b", type: "string" }, { name: "old", type: "long" }]);
    const reader = record("R", [{ name: "new", type: "long", aliases: ["old"] }, { name: "b", type: "string" }, { name: "a", type: "long" }]);
    const got = resolve(writer, reader, { a: 1, b: "x", old: 9n });
    assert.deepEqual(got, { new: 9n, b: "x", a: 1n });
    assert.deepEqual(Object.keys(/** @type {object} */ (got)), ["new", "b", "a"]);
  });

  it("matches fields by Iceberg field id before name, so a rename or a reused name reads right", () => {
    const writer = record("w", [
      { name: "a", type: "int", "field-id": 1 },
      { name: "b", type: "int", "field-id": 2 },
    ]);
    const reader = record("r", [
      { name: "b", type: "int", "field-id": 1 },
      { name: "renamed", type: "int", "field-id": 2 },
      { name: "a", type: ["null", "int"], "field-id": 3 },
    ]);
    assert.deepEqual(resolve(writer, reader, { a: 10, b: 20 }), { b: 10, renamed: 20, a: null });
  });

  it("skips writer-only fields of every type, blocks with byte sizes in one step", () => {
    const writer = record("W", [
      { name: "s", type: "string" },
      { name: "keep", type: "int" },
      { name: "arr", type: { type: "array", items: "string" } },
      { name: "map", type: { type: "map", values: ["null", "double"] } },
      { name: "nested", type: record("N", [{ name: "f", type: { type: "fixed", name: "F", size: 3 } }, { name: "e", type: { type: "enum", name: "E", symbols: ["X", "Y"] } }]) },
      { name: "u", type: ["null", "bytes", "float"] },
      { name: "flag", type: "boolean" },
      { name: "tail", type: "string" },
    ]);
    const reader = record("W", [{ name: "keep", type: "int" }, { name: "tail", type: "string" }]);
    const value = {
      s: "skip me",
      keep: 42,
      arr: ["a", "bb"],
      map: new Map([["k", 1.5], ["n", null]]),
      nested: { f: new Uint8Array([1, 2, 3]), e: "Y" },
      u: new Uint8Array([9]),
      flag: true,
      tail: "end",
    };
    assert.deepEqual(resolve(writer, reader, value), { keep: 42, tail: "end" });

    // An array block written with a negative count carries its byte size, as Java's buffered encoders write it.
    const arrays = record("A", [{ name: "xs", type: { type: "array", items: "long" } }, { name: "after", type: "int" }]);
    const encoded = bytes("05" + "06" + "020406" + "00" + "0e");
    assert.deepEqual(decodeAvroDatum(arrays, encoded), { xs: [1n, 2n, 3n], after: 7 });
    assert.deepEqual(decodeAvroDatum(arrays, encoded, { readerSchema: record("A", [{ name: "after", type: "int" }]) }), { after: 7 });
  });

  it("fills reader-only fields from their defaults, of every type", () => {
    const writer = record("R", [{ name: "x", type: "int" }]);
    const reader = record("R", [
      { name: "x", type: "int" },
      { name: "i", type: "int", default: -3 },
      { name: "l", type: "long", default: 12 },
      { name: "d", type: "double", default: "NaN" },
      { name: "b", type: "bytes", default: "ÿ\u0000" },
      { name: "f", type: { type: "fixed", name: "F", size: 2 }, default: "ab" },
      { name: "e", type: { type: "enum", name: "E", symbols: ["P", "Q"] }, default: "Q" },
      { name: "a", type: { type: "array", items: "long" }, default: [1, 2] },
      { name: "m", type: { type: "map", values: "string" }, default: { k: "v" } },
      { name: "r", type: record("Inner", [{ name: "y", type: "string", default: "dflt" }, { name: "z", type: "int" }]), default: { z: 5 } },
      { name: "u", type: ["null", "string"], default: null },
      { name: "u2", type: ["string", "null"], default: "s" },
      { name: "dec", type: { type: "bytes", logicalType: "decimal", precision: 5, scale: 2 }, default: "ÿ\u0001" },
    ]);
    const got = /** @type {Record<string, unknown>} */ (resolve(writer, reader, { x: 1 }));
    assert.equal(got.i, -3);
    assert.equal(got.l, 12n);
    assert.ok(Number.isNaN(got.d));
    assert.deepEqual(got.b, new Uint8Array([255, 0]));
    assert.deepEqual(got.f, new Uint8Array([0x61, 0x62]));
    assert.equal(got.e, "Q");
    assert.deepEqual(got.a, [1n, 2n]);
    assert.deepEqual(got.m, new Map([["k", "v"]]));
    assert.deepEqual(got.r, { y: "dflt", z: 5 });
    assert.equal(got.u, null);
    assert.equal(got.u2, "s");
    assert.equal(got.dec, -255n);
    // Each record gets its own copy of a mutable default.
    const again = /** @type {Record<string, unknown>} */ (resolve(writer, reader, { x: 2 }));
    assert.notEqual(again.a, got.a);
  });

  it("refuses a reader-only field without a default, unless it is an optional Iceberg field", () => {
    const writer = record("R", [{ name: "x", type: "int" }]);
    assert.throws(() => resolve(writer, record("R", [{ name: "y", type: "int" }]), { x: 1 }), /no default/);
    assert.throws(() => resolve(writer, record("R", [{ name: "y", type: ["null", "int"] }]), { x: 1 }), /no default/);
    assert.throws(() => resolve(writer, record("R", [{ name: "y", type: "int", default: "one" }]), { x: 1 }), /does not fit/);
    assert.deepEqual(resolve(writer, record("R", [{ name: "y", type: ["null", "int"], "field-id": 9 }]), { x: 1 }), { y: null });
  });

  it("maps enum symbols by name, to the reader's default when the reader lacks one", () => {
    const writer = { type: "enum", name: "E", symbols: ["A", "B", "C"] };
    const withDefault = { type: "enum", name: "E", symbols: ["C", "A", "Z"], default: "Z" };
    assert.equal(resolve(writer, withDefault, "A"), "A");
    assert.equal(resolve(writer, withDefault, "B"), "Z");
    const strict = { type: "enum", name: "E", symbols: ["A", "C"] };
    assert.equal(resolve(writer, strict, "C"), "C");
    assert.throws(() => resolve(writer, strict, "B"), /no default/);
  });

  it("resolves unions on either side", () => {
    assert.equal(resolve(["null", "int"], "long", 5), 5n);
    assert.throws(() => resolve(["null", "int"], "long", null), AvroError);
    assert.equal(resolve("int", ["null", "string", "long"], 5), 5n);
    assert.equal(resolve("int", ["null", "double", "int"], 5), 5);
    assert.equal(resolve(["int", "string"], ["string", "long", "null"], "x"), "x");
    assert.equal(resolve(["int", "string"], ["string", "long", "null"], 3), 3n);
    assert.throws(() => resolve("boolean", ["null", "int"], true), /matches no branch/);
    assert.throws(() => resolve(["boolean", "bytes"], ["null", "int"], true), /no branch/);
  });

  it("prefers the union branch with the writer's name, and matches named types loosely elsewhere", () => {
    const a = record("A", [{ name: "v", type: "int" }]);
    const b = record("B", [{ name: "v", type: "int" }, { name: "w", type: "int", default: 0 }]);
    assert.deepEqual(resolve(a, [b, record("A", [{ name: "v", type: "long" }])], { v: 1 }), { v: 1n });
    assert.deepEqual(resolve(a, b, { v: 1 }), { v: 1, w: 0 });
    const fixed4 = { type: "fixed", name: "F", size: 4 };
    assert.throws(() => resolve(fixed4, { type: "fixed", name: "F", size: 5 }, new Uint8Array(4)), /size/);
  });

  it("gives decimals as unscaled bigints and fixed uuids as text, or their bytes when asked", () => {
    const dec = { type: "fixed", name: "D", size: 5, logicalType: "decimal", precision: 10, scale: 2 };
    const uuid = { type: "fixed", name: "U", size: 16, logicalType: "uuid" };
    const r = record("R", [{ name: "d", type: dec }, { name: "u", type: uuid }, { name: "b", type: { type: "bytes", logicalType: "decimal", precision: 30, scale: 0 } }]);
    const value = { d: -123456n, u: "00112233-4455-6677-8899-aabbccddeeff", b: -(2n ** 90n) };
    const encoded = encodeAvroDatum(r, value);
    assert.deepEqual(decodeAvroDatum(r, encoded), value);
    const raw = /** @type {Record<string, Uint8Array>} */ (decodeAvroDatum(r, encoded, { logicalTypes: false }));
    assert.deepEqual(raw.d, new Uint8Array([0xff, 0xff, 0xfe, 0x1d, 0xc0]));
    assert.equal(Buffer.from(raw.u).toString("hex"), "00112233445566778899aabbccddeeff");
    assert.equal(raw.b.length, 12);
    assert.throws(() => encodeAvroDatum(dec, 2n ** 40n), /does not fit/);
  });
});
