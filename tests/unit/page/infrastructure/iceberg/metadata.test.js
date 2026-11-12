// Table metadata, versions 1 to 3: ids kept exact, schemas indexed by field id, specs and snapshots read the way each
// version writes them, and the snapshot (and schema) a scan reads.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { IcebergError, iceFieldByName, iceParseJson, iceParseMetadata, iceParseType, iceSelectSnapshot, iceTypeName } from "../../../../../src/page/infrastructure/iceberg/index.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tables");

describe("iceParseJson", () => {
  it("keeps integers past 2^53 exact, and everything else as JSON.parse does", () => {
    const text = '{"snapshot-id": 8783245589172369222, "small": 42, "neg": -9223372036854775808, "f": 1.5e3, "s": "a\\"\\u00e9\\n", "a": [true, false, null, {}], "e": []}';
    const v = iceParseJson(text);
    assert.equal(v["snapshot-id"], 8783245589172369222n);
    assert.equal(v.neg, -9223372036854775808n);
    assert.equal(v.small, 42);
    assert.equal(v.f, 1500);
    assert.equal(v.s, 'a"é\n');
    assert.deepEqual(v.a, [true, false, null, {}]);
    assert.deepEqual(v.e, []);
  });

  it("keeps a key such as __proto__ as data", () => {
    const v = iceParseJson('{"__proto__": {"x": 1}}');
    assert.deepEqual(Object.keys(v), ["__proto__"]);
    assert.equal(Object.getPrototypeOf(v), Object.prototype);
  });

  it("refuses text that is not JSON, saying where", () => {
    for (const bad of ['{"a": 1,}', "[1 2]", '{"a" 1}', '"open', "01", "{} x", "nul"]) {
      assert.throws(() => iceParseJson(bad), IcebergError, bad);
    }
  });
});

describe("types", () => {
  it("parses primitives with parameters, and nested types with their ids", () => {
    assert.deepEqual(iceParseType("decimal(10, 2)"), { kind: "primitive", name: "decimal", precision: 10, scale: 2, readable: true });
    assert.deepEqual(iceParseType("fixed[16]"), { kind: "primitive", name: "fixed", length: 16, readable: true });
    const map = iceParseType({ type: "map", "key-id": 5, key: "string", "value-id": 6, value: { type: "list", "element-id": 7, element: "long", "element-required": true }, "value-required": false });
    assert.equal(iceTypeName(map), "map<string, list<long>>");
  });

  it("keeps a type it cannot read, by name, so the table still opens", () => {
    for (const name of ["variant", "geometry(srid:4326)", "geography(srid:4326, spherical)", "mystery"]) {
      const t = iceParseType(name);
      assert.equal(t.readable, false, name);
    }
    assert.equal(iceParseType("unknown").readable, true);
    assert.equal(iceParseType("timestamptz_ns").readable, true);
  });
});

const V1 = {
  "format-version": 1,
  "table-uuid": "d20125c8-7284-442c-9aea-15fee620737c",
  location: "s3://bucket/test/location/",
  "last-updated-ms": 1602638573874,
  "last-column-id": 3,
  schema: { type: "struct", fields: [
    { id: 1, name: "x", required: true, type: "long" }, { id: 2, name: "y", required: true, type: "long", doc: "comment" },
    { id: 3, name: "z", required: true, type: "long" },
  ] },
  "partition-spec": [{ name: "x", transform: "identity", "source-id": 1 }, { name: "z_bucket", transform: "bucket[4]", "source-id": 3 }],
  properties: { owner: "x" },
  "current-snapshot-id": -1,
  snapshots: [],
};

describe("iceParseMetadata", () => {
  it("reads version 1's single schema and spec, numbering partition fields from 1000", () => {
    const m = iceParseMetadata(JSON.stringify(V1));
    assert.equal(m.formatVersion, 1);
    assert.equal(m.location, "s3://bucket/test/location");
    assert.equal(m.schemas.get(0)?.byId.get(2)?.field.doc, "comment");
    assert.deepEqual(m.specs.get(0)?.fields.map((f) => [f.fieldId, f.sourceId, f.transform.text]), [[1000, 1, "identity"], [1001, 3, "bucket[4]"]]);
    assert.equal(m.currentSnapshotId, null);
    assert.equal(iceSelectSnapshot(m).snapshot, null);
  });

  it("reads a version 1 snapshot that lists its manifests inline, with sequence number 0", () => {
    const m = iceParseMetadata({ ...V1, "current-snapshot-id": 3051729675574597004n, snapshots: [{ "snapshot-id": 3051729675574597004n, "timestamp-ms": 1515100955770, manifests: ["s3://a/m1.avro"] }] });
    const s = iceSelectSnapshot(m).snapshot;
    assert.equal(s?.sequenceNumber, 0n);
    assert.deepEqual(s?.manifests, ["s3://a/m1.avro"]);
    assert.equal(m.refs.get("main")?.snapshotId, 3051729675574597004n);
  });

  it("reads a statistics file's distinct counts per snapshot and field from the metadata alone", () => {
    const m = iceParseMetadata({ ...V1, statistics: [{ "snapshot-id": 3051729675574597004n, "statistics-path": "s3://a/s.puffin", "file-size-in-bytes": 10, "file-footer-size-in-bytes": 4,
      "blob-metadata": [{ type: "apache-datasketches-theta-v1", "snapshot-id": 3051729675574597004n, "sequence-number": 1, fields: [2], properties: { ndv: "17" } }, { type: "x", fields: [1, 2], properties: { ndv: "3" } }] }] });
    assert.deepEqual([...m.ndv.get("3051729675574597004")], [[2, 17]], "a sketch over one field only, its ndv a number");
  });

  it("refuses a version it does not read, and a partition field over two columns, by name", () => {
    assert.throws(() => iceParseMetadata({ ...V1, "format-version": 4 }), /format version 4/);
    const multi = { ...V1, "format-version": 3, "partition-specs": [{ "spec-id": 0, fields: [{ name: "b", transform: "bucket[4]", "source-ids": [1, 2], "field-id": 1000 }] }] };
    assert.throws(() => iceParseMetadata(multi), /takes 2 source columns/);
  });

  it("reads a version 3 table PyIceberg's metadata was rewritten into: row lineage, refs, the snapshot's own schema", () => {
    const dir = path.join(fixtures, "warehouse", "lake", "tiny_v3", "metadata");
    const file = readFileSync(path.join(dir, readdirMetadata(dir)), "utf8");
    const m = iceParseMetadata(file);
    assert.equal(m.formatVersion, 3);
    assert.ok(m.nextRowId !== null && m.nextRowId > 0n);
    assert.ok([...m.snapshots.values()].every((s) => typeof s.snapshotId === "bigint" && s.firstRowId !== null));
    const first = [...m.snapshots.values()].sort((a, b) => Number(a.sequenceNumber - b.sequenceNumber))[0];
    const picked = iceSelectSnapshot(m, { snapshotId: first.snapshotId });
    assert.equal(picked.schema.schemaId, 0, "time travel reads the schema the snapshot was written with");
    assert.ok(iceFieldByName(picked.schema, "n"));
    const now = iceSelectSnapshot(m);
    assert.ok(iceFieldByName(now.schema, "count"), "the current snapshot reads the current schema, where n is count");
    assert.equal(iceFieldByName(now.schema, "COUNT")?.field.id, 3, "an unquoted name folds to the one column it can mean");
  });

  it("picks snapshots by id, by branch or tag, and by time", () => {
    const base = { ...V1, "format-version": 2, "last-sequence-number": 2, schemas: [{ ...V1.schema, "schema-id": 0 }, { type: "struct", "schema-id": 1, fields: [{ id: 1, name: "x", required: true, type: "long" }] }], "current-schema-id": 1 };
    delete base.schema;
    const meta = iceParseMetadata({
      ...base, "current-snapshot-id": 2,
      snapshots: [
        { "snapshot-id": 1, "sequence-number": 1, "timestamp-ms": 1000, "manifest-list": "l1", "schema-id": 0 },
        { "snapshot-id": 2, "parent-snapshot-id": 1, "sequence-number": 2, "timestamp-ms": 2000, "manifest-list": "l2", "schema-id": 1 },
      ],
      "snapshot-log": [{ "snapshot-id": 1, "timestamp-ms": 1000 }, { "snapshot-id": 2, "timestamp-ms": 2000 }],
      refs: { main: { "snapshot-id": 2, type: "branch" }, v1: { "snapshot-id": 1, type: "tag" }, dev: { "snapshot-id": 1, type: "branch" } },
    });
    assert.equal(iceSelectSnapshot(meta).snapshot?.snapshotId, 2n);
    assert.equal(iceSelectSnapshot(meta, { snapshotId: "1" }).schema.schemaId, 0);
    assert.equal(iceSelectSnapshot(meta, { ref: "v1" }).schema.schemaId, 0, "a tag reads its snapshot's schema");
    assert.equal(iceSelectSnapshot(meta, { ref: "dev" }).schema.schemaId, 1, "a branch reads the current schema");
    assert.equal(iceSelectSnapshot(meta, { asOfMs: 1500 }).snapshot?.snapshotId, 1n);
    assert.throws(() => iceSelectSnapshot(meta, { asOfMs: 10 }), /no snapshot at or before/);
    assert.throws(() => iceSelectSnapshot(meta, { snapshotId: 3 }), /no snapshot 3/);
    assert.throws(() => iceSelectSnapshot(meta, { ref: "nope" }), /no branch or tag/);
  });
});

/** @param {string} dir */
function readdirMetadata(dir) {
  return readdirSync(dir).filter((n) => n.endsWith(".metadata.json")).sort().at(-1) ?? "";
}
