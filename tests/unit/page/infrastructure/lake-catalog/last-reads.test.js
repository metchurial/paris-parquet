// The read a store keeps per table (last-reads.js), and how its own commit moves it forward: by the
// commit rule, only over the commit right after it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lakeLastReads } from "../../../../../src/page/infrastructure/lake-catalog/last-reads.js";

const row = (id) => ({ id, schemaId: 0, record: new Uint8Array([Number(id)]) });
const read = (version, rows, deletes = [], at = "m0") => ({ pointer: { namespace: "s", table: "t", metadataLocation: at, previousMetadataLocation: null }, inline: { rows, deletes }, version });

describe("the last read of a table", () => {
  it("moves forward over the commit right after it, as the commit rule applies it", () => {
    const reads = lakeLastReads();
    reads.keep("s", "t", read(3, [row("1"), row("2")], [{ file: "f", position: 4 }]));
    reads.advance("s", "t", { addRows: [{ schemaId: 0, record: new Uint8Array([9]) }] }, { version: 4, rowIds: ["7"] });
    const a = reads.same("s", "t", "m0", 4);
    assert.ok(a && Object.isFrozen(a));
    assert.deepEqual(a.inline.rows.map((r) => r.id), ["1", "2", "7"]);
    assert.deepEqual(a.inline.deletes, [{ file: "f", position: 4 }]);
    /* a flush: the rows and deletes go, the pointer moves */
    reads.advance("s", "t", { expected: "m0", next: "m1", removeRows: ["1", "2", "7"], removeDeletes: [{ file: "f", position: 4 }] }, { version: 5, rowIds: [] });
    const b = reads.same("s", "t", "m1", 5);
    assert.ok(b);
    assert.deepEqual(b.inline, { rows: [], deletes: [] });
    assert.deepEqual(b.pointer, { namespace: "s", table: "t", metadataLocation: "m1", previousMetadataLocation: "m0" });
  });

  it("stays as it was over a commit that is not the next one: another came between, so the next read reads again", () => {
    const reads = lakeLastReads();
    const kept = reads.keep("s", "t", read(3, [row("1")]));
    reads.advance("s", "t", { addRows: [{ schemaId: 0, record: new Uint8Array([9]) }] }, { version: 5, rowIds: ["8"] });
    assert.equal(reads.get("s", "t"), kept);
    assert.equal(reads.same("s", "t", "m0", 5), null);
  });

  it("forgets a read the commit does not apply to by the rule", () => {
    const reads = lakeLastReads();
    reads.keep("s", "t", read(3, [row("1")]));
    reads.advance("s", "t", { removeRows: ["2"] }, { version: 4, rowIds: [] });
    assert.equal(reads.get("s", "t"), undefined);
  });
});
