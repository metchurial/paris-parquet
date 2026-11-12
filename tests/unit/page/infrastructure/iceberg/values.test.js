// Iceberg's single-value binary serialization (specification, appendix D), per type, and the partition transforms
// (appendix B's bucket hash vectors, the truncate examples, and the temporal transforms around the epoch).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  iceApplyTransform, iceBigEndianBytes, iceCivilFromDays, iceCompare, iceDaysFromCivil, iceDecodeValue, iceEncodeValue, iceLiteral,
  iceMurmur3, iceParseTransform, iceParseType, iceValueFromJson,
} from "../../../../../src/page/infrastructure/iceberg/index.js";

/** @param {string} h */
const bytes = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
/** @param {Uint8Array} b */
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const T = (/** @type {string} */ s) => iceParseType(s);

describe("single-value serialization", () => {
  const cases = [
    ["boolean", true, "01"], ["boolean", false, "00"],
    ["int", 34, "22000000"], ["int", -1, "ffffffff"],
    ["long", 34n, "2200000000000000"], ["long", -9223372036854775808n, "0000000000000080"],
    ["float", 1.5, "0000c03f"], ["double", -2.25, "00000000000002c0"],
    ["date", 17486, "4e440000"],
    ["time", 81068000000n, "008307e012000000"],
    ["timestamp", 1510871468000000n, "00c3262d215e0500"], ["timestamptz", 1510871468000001n, "01c3262d215e0500"],
    ["timestamp_ns", 1510871468000001001n, "e9bb695f98b1f714"],
    ["decimal(4, 2)", 1420n, "058c"], ["decimal(9, 2)", -1n, "ff"], ["decimal(9, 2)", 0n, "00"], ["decimal(38, 0)", 128n, "0080"], ["decimal(9, 0)", -129n, "ff7f"],
    ["string", "iceberg", "69636562657267"], ["string", "é😀", "c3a9f09f9880"],
    ["uuid", bytes("f79c3e09677c4bbda4793f349cb785e7"), "f79c3e09677c4bbda4793f349cb785e7"],
    ["fixed[4]", bytes("00010203"), "00010203"], ["binary", bytes(""), ""],
  ];
  for (const [type, value, h] of cases) {
    it(`${type} ${typeof value === "object" ? hex(/** @type {Uint8Array} */ (value)) : String(value)} is ${h || "empty"}`, () => {
      const t = T(/** @type {string} */ (type));
      assert.equal(hex(iceEncodeValue(t, value)), h);
      assert.deepEqual(iceDecodeValue(t, bytes(/** @type {string} */ (h))), value);
    });
  }

  it("reads a bound written before the column was widened (int to long, float to double, date to timestamp)", () => {
    assert.equal(iceDecodeValue(T("long"), bytes("feffffff")), -2n);
    assert.equal(iceDecodeValue(T("double"), bytes("0000c03f")), 1.5);
    assert.equal(iceDecodeValue(T("timestamp"), bytes("01000000")), 86400000000n);
    assert.equal(iceDecodeValue(T("timestamp_ns"), bytes("ffffffff")), -86400000000000n);
  });

  it("refuses a bound of the wrong width, and a type with no single-value form", () => {
    assert.throws(() => iceDecodeValue(T("int"), bytes("0100")), /takes 4 bytes/);
    assert.throws(() => iceDecodeValue(T("uuid"), bytes("00")), /takes 16 bytes/);
    assert.throws(() => iceDecodeValue(iceParseType({ type: "list", "element-id": 2, element: "int" }), bytes("00")), /no single-value form/);
  });

  it("writes the fewest two's-complement bytes, or a fixed width", () => {
    assert.equal(hex(iceBigEndianBytes(127n)), "7f");
    assert.equal(hex(iceBigEndianBytes(-128n)), "80");
    assert.equal(hex(iceBigEndianBytes(255n)), "00ff");
    assert.equal(hex(iceBigEndianBytes(-2n, 4)), "fffffffe");
  });
});

describe("ordering and literals", () => {
  it("orders strings by code point, as their UTF-8 bytes order", () => {
    assert.ok(iceCompare("�", "😀") < 0, "U+FFFD sorts before U+1F600, though UTF-16 says otherwise");
    assert.ok("�" > "😀");
    assert.ok(iceCompare("ab", "abc") < 0 && iceCompare("abc", "ab") > 0 && iceCompare("x", "x") === 0);
    assert.ok(iceCompare(bytes("ff"), bytes("0100")) > 0, "bytes compare unsigned");
  });

  it("rounds a literal both ways when the type cannot hold it", () => {
    assert.deepEqual(iceLiteral(T("int"), 1.5), { floor: 1, ceil: 2 });
    assert.deepEqual(iceLiteral(T("long"), "-1.5"), { floor: -2n, ceil: -1n });
    assert.deepEqual(iceLiteral(T("decimal(9, 2)"), "10.655"), { floor: 1065n, ceil: 1066n });
    assert.deepEqual(iceLiteral(T("decimal(9, 2)"), 10.5), { floor: 1050n, ceil: 1050n });
    const f = /** @type {{ floor: number, ceil: number }} */ (iceLiteral(T("float"), 0.1));
    assert.ok(f.floor < 0.1 && f.ceil > 0.1 && Math.fround(f.floor) === f.floor && Math.fround(f.ceil) === f.ceil);
    assert.equal(iceLiteral(T("int"), 2 ** 40), null, "an int literal no int can be is not judged");
  });

  it("reads dates, times and timestamps from text, offsets applied", () => {
    assert.deepEqual(iceLiteral(T("date"), "2017-11-16"), { floor: 17486, ceil: 17486 });
    assert.deepEqual(iceLiteral(T("time"), "22:31:08"), { floor: 81068000000n, ceil: 81068000000n });
    assert.deepEqual(iceLiteral(T("timestamptz"), "2017-11-16T14:31:08-08:00"), { floor: 1510871468000000n, ceil: 1510871468000000n });
    assert.deepEqual(iceLiteral(T("timestamp"), "2017-11-16 22:31:08.0000015"), { floor: 1510871468000001n, ceil: 1510871468000002n });
    assert.deepEqual(iceLiteral(T("timestamp_ns"), "1969-12-31T23:59:59.999999999Z"), { floor: -1n, ceil: -1n });
    assert.equal(iceLiteral(T("date"), "16/11/2017"), null);
  });

  it("reads defaults in their JSON single-value form", () => {
    assert.equal(iceValueFromJson(T("decimal(9, 2)"), "14.20"), 1420n);
    assert.equal(iceValueFromJson(T("long"), 34), 34n);
    assert.equal(hex(/** @type {Uint8Array} */ (iceValueFromJson(T("binary"), "00010203"))), "00010203");
    assert.equal(iceValueFromJson(T("date"), "1970-01-02"), 1);
    assert.throws(() => iceValueFromJson(T("int"), "x"), /is not a int/);
  });

  it("converts days and civil dates both ways, across the epoch and leap years", () => {
    for (const [y, m, d] of [[1970, 1, 1], [1969, 12, 31], [2000, 2, 29], [1900, 3, 1], [2400, 12, 31], [1, 1, 1]]) {
      const days = iceDaysFromCivil(y, m, d);
      assert.deepEqual(iceCivilFromDays(days), [y, m, d]);
      const utc = new Date(0);
      utc.setUTCFullYear(y, m - 1, d);
      assert.equal(days, Math.floor(utc.getTime() / 86400000));
    }
  });
});

describe("transforms", () => {
  const bucketOf = (/** @type {string} */ type, /** @type {unknown} */ v) =>
    iceApplyTransform(iceParseTransform("bucket[2147483647]"), T(type), v);
  const hashes = [
    ["int", 34, 2017239379], ["long", 34n, 2017239379], ["decimal(4, 2)", 1420n, -500754589], ["date", 17486, -653330422],
    ["time", 81068000000n, -662762989], ["timestamp", 1510871468000000n, -2047944441], ["timestamp", 1510871468000001n, -1207196810],
    ["timestamptz", 1510871468000000n, -2047944441], ["string", "iceberg", 1210000089],
    ["uuid", bytes("f79c3e09677c4bbda4793f349cb785e7"), 1488055340], ["fixed[4]", bytes("00010203"), -188683207], ["binary", bytes("00010203"), -188683207],
  ];
  for (const [type, v, hash] of hashes) {
    it(`bucket hashes a ${type} as appendix B says (${hash})`, () => {
      const want = (/** @type {number} */ (hash) & 0x7fffffff) % 2147483647;
      assert.equal(bucketOf(/** @type {string} */ (type), v), want);
    });
  }

  it("hashes Murmur3 over every tail length (the values mmh3 gives)", () => {
    assert.equal(iceMurmur3(bytes("")), 0);
    assert.equal(iceMurmur3(new TextEncoder().encode("a")), 1009084850);
    assert.equal(iceMurmur3(new TextEncoder().encode("ab")), -1681926305);
    assert.equal(iceMurmur3(new TextEncoder().encode("abc")), -1277324294);
  });

  it("truncates as the specification's examples do", () => {
    const tr = (/** @type {number} */ w, /** @type {string} */ type, /** @type {unknown} */ v) => iceApplyTransform(iceParseTransform(`truncate[${w}]`), T(type), v);
    assert.equal(tr(10, "int", 1), 0);
    assert.equal(tr(10, "int", -1), -10);
    assert.equal(tr(10, "long", -1n), -10n);
    assert.equal(tr(50, "decimal(9, 2)", 1065n), 1050n);
    assert.equal(tr(3, "string", "iceberg"), "ice");
    assert.equal(tr(2, "string", "😀😀😀"), "😀😀", "a string truncates by code point");
    assert.equal(hex(/** @type {Uint8Array} */ (tr(3, "binary", bytes("01020304")))), "010203");
  });

  it("counts years, months, days and hours from the epoch, flooring before it", () => {
    const at = (/** @type {string} */ t, /** @type {string} */ type, /** @type {unknown} */ v) => iceApplyTransform(iceParseTransform(t), T(type), v);
    assert.equal(at("year", "date", iceDaysFromCivil(2017, 11, 16)), 47);
    assert.equal(at("month", "date", iceDaysFromCivil(2017, 11, 16)), 47 * 12 + 10);
    assert.equal(at("day", "date", -1), -1);
    assert.equal(at("year", "date", -1), -1);
    assert.equal(at("month", "timestamp", -1n), -1);
    assert.equal(at("day", "timestamp", -1n), -1);
    assert.equal(at("hour", "timestamp", -1n), -1);
    assert.equal(at("hour", "timestamptz", 1510871468000000n), 419686);
    assert.equal(at("day", "timestamp_ns", 1510871468000000001n), 17486);
    assert.equal(at("void", "int", 5), null);
    assert.equal(at("identity", "string", null), null);
    assert.throws(() => at("hour", "date", 1), /does not take a date/);
    assert.throws(() => iceApplyTransform(iceParseTransform("bucket[4]"), T("double"), 1.5), /does not take a double/);
    assert.throws(() => iceApplyTransform(iceParseTransform("zorder"), T("int"), 1), /not supported/);
  });
});
