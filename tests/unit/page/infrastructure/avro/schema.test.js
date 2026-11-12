// Schema parsing: names and namespaces, references and recursion, logical types, and refusals.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AvroError, avroSchemaToJson, decodeAvroDatum, encodeAvroDatum, parseAvroSchema } from "../../../../../src/page/infrastructure/avro/index.js";

describe("avro schemas", () => {
  it("resolves names against the enclosing namespace, and dotted names as full names", () => {
    const s = parseAvroSchema({
      type: "record",
      name: "Outer",
      namespace: "a.b",
      fields: [
        { name: "inner", type: { type: "record", name: "Inner", fields: [{ name: "x", type: "int" }] } },
        { name: "again", type: "Inner" },
        { name: "full", type: "a.b.Inner" },
        { name: "other", type: { type: "fixed", name: "c.Hash", namespace: "ignored", size: 2 } },
        { name: "root", type: { type: "enum", name: "E", namespace: "", symbols: ["A"] } },
      ],
    });
    const fields = /** @type {import("../../../../../src/page/infrastructure/avro/schema.js").AvroField[]} */ (s.fields);
    assert.equal(s.fullName, "a.b.Outer");
    assert.equal(fields[0].type.fullName, "a.b.Inner");
    assert.equal(fields[1].type, fields[0].type);
    assert.equal(fields[2].type, fields[0].type);
    assert.equal(fields[3].type.fullName, "c.Hash");
    assert.equal(fields[4].type.fullName, "E");
  });

  it("parses a recursive record and writes and reads its values", () => {
    const list = { type: "record", name: "Node", fields: [{ name: "value", type: "int" }, { name: "next", type: ["null", "Node"] }] };
    const value = { value: 1, next: { value: 2, next: { value: 3, next: null } } };
    assert.deepEqual(decodeAvroDatum(list, encodeAvroDatum(list, value)), value);
  });

  it("keeps attributes it does not know, such as Iceberg's field ids", () => {
    const s = parseAvroSchema({
      type: "record",
      name: "r",
      fields: [
        { name: "a", type: { type: "array", items: "int", "element-id": 7 }, "field-id": 3, doc: "d" },
        { name: "ts", type: { type: "long", logicalType: "timestamp-micros", "adjust-to-utc": true }, "field-id": 4 },
      ],
    });
    const fields = /** @type {import("../../../../../src/page/infrastructure/avro/schema.js").AvroField[]} */ (s.fields);
    assert.equal(fields[0].fieldId, 3);
    assert.equal(fields[0].type.props["element-id"], 7);
    assert.equal(fields[1].type.logicalType, "timestamp-micros");
    assert.equal(fields[1].type.props["adjust-to-utc"], true);
    const again = parseAvroSchema(/** @type {object} */ (avroSchemaToJson(s)));
    assert.deepEqual(avroSchemaToJson(again), avroSchemaToJson(s));
  });

  it("writes a named type once and refers to it after", () => {
    const s = parseAvroSchema({
      type: "record",
      name: "R",
      namespace: "n",
      fields: [
        { name: "a", type: { type: "fixed", name: "F", size: 1 } },
        { name: "b", type: "F" },
        { name: "c", type: ["null", "R"] },
      ],
    });
    assert.deepEqual(avroSchemaToJson(s), {
      type: "record",
      name: "R",
      namespace: "n",
      fields: [
        { name: "a", type: { type: "fixed", name: "F", size: 1 } },
        { name: "b", type: "F" },
        { name: "c", type: ["null", "R"] },
      ],
    });
  });

  it("keeps a logical type only where it is valid", () => {
    const decimal = (/** @type {object} */ extra) => parseAvroSchema({ type: "bytes", logicalType: "decimal", ...extra });
    assert.equal(decimal({ precision: 4, scale: 2 }).logicalType, "decimal");
    assert.equal(decimal({ precision: 4, scale: 5 }).logicalType, undefined);
    assert.equal(decimal({ precision: 0 }).logicalType, undefined);
    assert.equal(parseAvroSchema({ type: "fixed", name: "d", size: 4, logicalType: "decimal", precision: 9 }).logicalType, "decimal");
    assert.equal(parseAvroSchema({ type: "fixed", name: "d", size: 4, logicalType: "decimal", precision: 10 }).logicalType, undefined);
    assert.equal(parseAvroSchema({ type: "fixed", name: "u", size: 16, logicalType: "uuid" }).logicalType, "uuid");
    assert.equal(parseAvroSchema({ type: "fixed", name: "u", size: 8, logicalType: "uuid" }).logicalType, undefined);
    assert.equal(parseAvroSchema({ type: "int", logicalType: "date" }).logicalType, "date");
    assert.equal(parseAvroSchema({ type: "string", logicalType: "date" }).logicalType, undefined);
    assert.equal(parseAvroSchema({ type: "long", logicalType: "no-such-thing" }).props.logicalType, "no-such-thing");
  });

  it("refuses schemas the specification forbids", () => {
    const bad = [
      "nope",
      { type: "record", name: "R" },
      { type: "record", name: "R", fields: [{ name: "a", type: "int" }, { name: "a", type: "int" }] },
      { type: "record", name: "1R", fields: [] },
      { type: "enum", name: "E", symbols: ["A", "A"] },
      { type: "enum", name: "E", symbols: ["A"], default: "B" },
      { type: "fixed", name: "F", size: -1 },
      ["int", "int"],
      ["null", ["int"]],
      { type: "record", name: "R", fields: [{ name: "a", type: { type: "fixed", name: "R", size: 1 } }] },
      { type: "record", name: "int", fields: [] },
      { type: "array" },
      "{ not json",
    ];
    for (const s of bad) assert.throws(() => parseAvroSchema(s), AvroError, JSON.stringify(s));
  });

  it("keeps the JSON text it was given, for writing into a file unchanged", () => {
    const text = '{ "type" : "record", "name": "R", "fields": [ ] }';
    assert.equal(parseAvroSchema(text).json, text);
    const parsed = parseAvroSchema(text);
    assert.equal(parseAvroSchema(parsed), parsed);
  });
});
