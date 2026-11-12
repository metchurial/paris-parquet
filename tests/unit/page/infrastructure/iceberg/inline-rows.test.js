// Inline rows as Avro records of the table's schema (P11, decision 2): every type the data file writer takes keeps its
// exact value through a record, and a record written under an older schema reads under the current one by field id.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { iceDecodeInlineRows, iceEncodeInlineRows, iceParseSchema, iceRowsFromRelation } from "../../../../../src/page/infrastructure/iceberg/index.js";
import { relation } from "../../../../support/fake-lake.mjs";

const schemaOf = (id, fields) => iceParseSchema({ type: "struct", "schema-id": id, fields });

describe("inline rows", () => {
  it("keep every type's exact value through an Avro record", () => {
    const schema = schemaOf(0, [
      { id: 1, name: "id", required: true, type: "long" },
      { id: 2, name: "n", required: false, type: "int" },
      { id: 3, name: "amt", required: false, type: "decimal(38, 4)" },
      { id: 4, name: "day", required: false, type: "date" },
      { id: 5, name: "at", required: false, type: "timestamptz" },
      { id: 6, name: "local at", required: false, type: "timestamp" },
      { id: 7, name: "t", required: false, type: "time" },
      { id: 8, name: "s", required: false, type: "string" },
      { id: 9, name: "b", required: false, type: "binary" },
      { id: 10, name: "ok", required: false, type: "boolean" },
      { id: 11, name: "x", required: false, type: "double" },
      { id: 12, name: "f", required: false, type: "float" },
      { id: 13, name: "u", required: false, type: "uuid" },
      { id: 14, name: "fx", required: false, type: "fixed[3]" },
    ]);
    const rows = iceRowsFromRelation(relation([
      { name: "id", type: { t: "bigint" }, rows: [2n ** 62n, -1n, 0n] },
      { name: "n", type: { t: "int" }, rows: [-(2 ** 31), null, 7] },
      { name: "amt", type: { t: "decimal", p: 38, s: 4 }, rows: ["12345678901234567890123456789012.3456", "-0.0001", null] },
      { name: "day", type: { t: "date" }, rows: [0, -86400000, null] },
      { name: "at", type: { t: "timestamp", utc: true }, rows: [1700000000123.456, -1, null] },
      { name: "local at", type: { t: "timestamp" }, rows: [1, null, 2] },
      { name: "t", type: { t: "time" }, rows: [86399999.999, null, 0] },
      { name: "s", type: { t: "string" }, rows: ["é\u0000z", "", null] },
      { name: "b", type: { t: "binary" }, rows: [new Uint8Array([0, 255]), new Uint8Array(0), null] },
      { name: "ok", type: { t: "boolean" }, rows: [true, false, null] },
      { name: "x", type: { t: "double" }, rows: [Number.NaN, -0, 1e308] },
      { name: "f", type: { t: "float" }, rows: [1.5, null, Number.POSITIVE_INFINITY] },
      { name: "u", type: { t: "binary" }, rows: [new Uint8Array(16).fill(7), null, null] },
      { name: "fx", type: { t: "binary" }, rows: [new Uint8Array([1, 2, 3]), null, null] },
    ]), schema);
    const records = iceEncodeInlineRows(schema, rows);
    assert.equal(records.length, 3);
    assert.ok(records.every((r) => r.schemaId === 0 && r.record instanceof Uint8Array));
    const back = iceDecodeInlineRows(new Map([[0, schema]]), schema, records.map((r, i) => ({ id: String(i), ...r })));
    assert.equal(back.n, 3);
    for (const [id, values] of rows.values) assert.deepEqual(back.values.get(id), values, `field ${id}`);
  });

  it("read a record written under an older schema by field id: renamed, widened, added with a default, dropped", () => {
    const v0 = schemaOf(0, [
      { id: 1, name: "id", required: false, type: "int" },
      { id: 2, name: "name", required: false, type: "string" },
      { id: 3, name: "gone", required: false, type: "string" },
    ]);
    const v1 = schemaOf(1, [
      { id: 1, name: "id", required: false, type: "long" },
      { id: 2, name: "label", required: false, type: "string" },
      { id: 4, name: "added", required: false, type: "int", "initial-default": 5 },
    ]);
    const old = iceEncodeInlineRows(v0, { n: 1, values: new Map([[1, [41]], [2, ["a"]], [3, ["x"]]]) });
    const now = iceEncodeInlineRows(v1, { n: 1, values: new Map([[1, [42n]], [2, ["b"]], [4, [null]]]) });
    const back = iceDecodeInlineRows(new Map([[0, v0], [1, v1]]), v1, [...old, ...now].map((r, i) => ({ id: String(i), ...r })));
    assert.deepEqual([...back.values], [[1, [41n, 42n]], [2, ["a", "b"]], [4, [5, null]]]);
  });

  it("refuse a nested column, as the data file writer does", () => {
    const nested = schemaOf(0, [{ id: 1, name: "xs", required: false, type: { type: "list", "element-id": 2, "element-required": false, element: "int" } }]);
    assert.throws(() => iceEncodeInlineRows(nested, { n: 0, values: new Map() }), /flat tables only/);
  });
});
