// The binary encoding against the specification's examples and the edges of int and long.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AvroCursor, AvroSink } from "../../../../../src/page/infrastructure/avro/binary.js";
import { AvroError, decodeAvroDatum, encodeAvroDatum } from "../../../../../src/page/infrastructure/avro/index.js";

const hex = (/** @type {Uint8Array} */ b) => Buffer.from(b).toString("hex");
const bytes = (/** @type {string} */ h) => new Uint8Array(Buffer.from(h, "hex"));

describe("avro binary encoding", () => {
  it("zig-zags ints and longs as the specification's table shows", () => {
    const table = [
      [0, "00"],
      [-1, "01"],
      [1, "02"],
      [-2, "03"],
      [2, "04"],
      [-64, "7f"],
      [64, "8001"],
    ];
    for (const [v, h] of table) {
      assert.equal(hex(encodeAvroDatum("int", v)), h);
      assert.equal(hex(encodeAvroDatum("long", BigInt(v))), h);
      assert.equal(decodeAvroDatum("int", bytes(String(h))), v);
      assert.equal(decodeAvroDatum("long", bytes(String(h))), BigInt(v));
    }
  });

  it("encodes the specification's string and record examples", () => {
    assert.equal(hex(encodeAvroDatum("string", "foo")), "06666f6f");
    const schema = { type: "record", name: "test", fields: [{ name: "a", type: "long" }, { name: "b", type: "string" }] };
    assert.equal(hex(encodeAvroDatum(schema, { a: 27n, b: "foo" })), "3606666f6f");
    const array = { type: "array", items: "long" };
    assert.equal(hex(encodeAvroDatum(array, [3n, 27n])), "04063600");
    const union = ["null", "string"];
    assert.equal(hex(encodeAvroDatum(union, null)), "00");
    assert.equal(hex(encodeAvroDatum(union, "a")), "020261");
  });

  it("reads and writes the extreme longs, and numbers only where they are exact", () => {
    const min = -(2n ** 63n);
    const max = 2n ** 63n - 1n;
    assert.equal(hex(encodeAvroDatum("long", max)), "feffffffffffffffff01");
    assert.equal(hex(encodeAvroDatum("long", min)), "ffffffffffffffffff01");
    assert.equal(decodeAvroDatum("long", bytes("feffffffffffffffff01")), max);
    assert.equal(decodeAvroDatum("long", bytes("ffffffffffffffffff01")), min);
    for (const v of [2n ** 52n, -(2n ** 52n), 2n ** 53n + 1n, -(2n ** 53n) - 1n, 2n ** 62n, -(2n ** 62n) + 7n]) {
      assert.equal(decodeAvroDatum("long", encodeAvroDatum("long", v)), v);
    }
    assert.equal(hex(encodeAvroDatum("long", 2 ** 52)), hex(encodeAvroDatum("long", 2n ** 52n)));
    assert.equal(hex(encodeAvroDatum("long", -(2 ** 53))), hex(encodeAvroDatum("long", -(2n ** 53n))));
    assert.throws(() => encodeAvroDatum("long", max + 1n), AvroError);
    assert.throws(() => encodeAvroDatum("long", min - 1n), AvroError);
    assert.throws(() => encodeAvroDatum("long", 1.5), AvroError);
  });

  it("refuses varints that overflow 64 bits or run past ten bytes", () => {
    assert.throws(() => decodeAvroDatum("long", bytes("ffffffffffffffffff02")), /overflows 64 bits/);
    assert.throws(() => decodeAvroDatum("long", bytes("ffffffffffffffffff8001")), /overflows 64 bits/);
    assert.throws(() => decodeAvroDatum("long", bytes("ffffffffffffffffffff")), /overflows 64 bits/);
  });

  it("keeps ints to 32 bits", () => {
    assert.equal(decodeAvroDatum("int", encodeAvroDatum("int", 2147483647)), 2147483647);
    assert.equal(decodeAvroDatum("int", encodeAvroDatum("int", -2147483648)), -2147483648);
    assert.equal(hex(encodeAvroDatum("int", -2147483648)), "ffffffff0f");
    assert.throws(() => decodeAvroDatum("int", bytes("ffffffff1f")), /int overflows/);
    assert.throws(() => decodeAvroDatum("int", bytes("8080808080808000")), /int overflows/);
    assert.throws(() => encodeAvroDatum("int", 2147483648), AvroError);
    assert.throws(() => encodeAvroDatum("int", 0.5), AvroError);
  });

  it("writes floats and doubles little-endian", () => {
    assert.equal(hex(encodeAvroDatum("float", 1)), "0000803f");
    assert.equal(hex(encodeAvroDatum("double", 1)), "000000000000f03f");
    assert.ok(Number.isNaN(decodeAvroDatum("double", encodeAvroDatum("double", Number.NaN))));
    assert.equal(decodeAvroDatum("float", encodeAvroDatum("float", 0.1)), Math.fround(0.1));
    assert.ok(Object.is(decodeAvroDatum("double", encodeAvroDatum("double", -0)), -0));
  });

  it("ends a read that runs out of bytes with an AvroError", () => {
    for (const [schema, h] of [["long", "80"], ["string", "06666f"], ["double", "000000"], ["bytes", "05"], ["boolean", ""], [{ type: "fixed", name: "f", size: 4 }, "0102"]]) {
      assert.throws(() => decodeAvroDatum(schema, bytes(String(h))), AvroError, `${JSON.stringify(schema)} ${h}`);
    }
    assert.throws(() => decodeAvroDatum("string", bytes("01")), /negative length/);
    assert.throws(() => decodeAvroDatum("string", bytes("04c328")), /not UTF-8/);
    assert.throws(() => decodeAvroDatum("boolean", bytes("02")), /boolean byte/);
    assert.throws(() => decodeAvroDatum("int", bytes("0200")), /left after/);
  });

  it("grows its sink and copies what it reads", () => {
    const sink = new AvroSink(1);
    for (let i = 0; i < 1000; i++) sink.long(BigInt(i) * 2n ** 40n);
    const c = new AvroCursor(sink.done());
    for (let i = 0; i < 1000; i++) assert.equal(c.long(), BigInt(i) * 2n ** 40n);
    assert.equal(c.remaining(), 0);
    const source = Buffer.from("0461626364", "hex");
    const read = new AvroCursor(source).bytesValue();
    assert.equal(Object.getPrototypeOf(read), Uint8Array.prototype);
    source[1] = 0;
    assert.equal(hex(read), "6162");
  });
});
