// The commit and read rules of one store (P11), case by case. The generated runs that hold a store to them are in
// tests/unit/page/infrastructure/table-store/memory.test.js.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyTableChange, emptyInlinePart, inlineDeletesByFile, readTableRows } from "../../../../../src/page/domain/lake/index.js";

const bytes = (s) => new TextEncoder().encode(s);
const counter = () => {
  let n = 0;
  return () => String(++n);
};
const state = (pointer = "m1", inline = emptyInlinePart()) => ({ pointer, inline, version: 0, log: new Map() });

describe("the commit rule", () => {
  it("appends rows whatever the pointer is, giving each an id in order", () => {
    const next = counter();
    const a = applyTableChange(state("m1"), { addRows: [{ schemaId: 0, record: bytes("a") }, { schemaId: 0, record: bytes("b") }] }, next);
    assert.ok(a.ok);
    assert.deepEqual(a.rowIds, ["1", "2"]);
    assert.equal(a.state.pointer, "m1");
    const b = applyTableChange(a.state, { addRows: [{ schemaId: 1, record: bytes("c") }] }, next);
    assert.deepEqual(b.ok && b.state.inline.rows.map((r) => [r.id, r.schemaId]), [["1", 0], ["2", 0], ["3", 1]]);
  });

  it("applies a change that names the pointer only while the pointer still says it", () => {
    const s = state("m2");
    assert.deepEqual(applyTableChange(s, { expected: "m1", addDeletes: [{ file: "f", position: 0 }] }, counter()).reason, "moved");
    const ok = applyTableChange(s, { expected: "m2", next: "m3", addDeletes: [{ file: "f", position: 0 }] }, counter());
    assert.ok(ok.ok);
    assert.equal(ok.state.pointer, "m3");
    assert.equal(s.pointer, "m2", "the state given is not changed");
  });

  it("refuses to remove an inline row or delete that is no longer there, and to delete a row twice", () => {
    const s = state("m1", { rows: [{ id: "7", schemaId: 0, record: bytes("x") }], deletes: [{ file: "f", position: 3 }] });
    assert.equal(applyTableChange(s, { removeRows: ["8"] }, counter()).reason, "gone");
    assert.equal(applyTableChange(s, { expected: "m1", removeDeletes: [{ file: "f", position: 4 }] }, counter()).reason, "gone");
    assert.equal(applyTableChange(s, { expected: "m1", addDeletes: [{ file: "f", position: 3 }] }, counter()).reason, "duplicate");
    assert.equal(applyTableChange(s, { expected: "m1", addDeletes: [{ file: "g", position: 1 }, { file: "g", position: 1 }] }, counter()).reason, "duplicate");
    const removed = applyTableChange(s, { removeRows: ["7"] }, counter());
    assert.deepEqual(removed.ok && removed.state.inline.rows, []);
  });

  it("keeps every inline delete pointing at a file the table still has", () => {
    const s = state("m1", { rows: [], deletes: [{ file: "f", position: 3 }] });
    const lost = applyTableChange(s, { expected: "m1", next: "m2", removedFiles: ["f"] }, counter());
    assert.equal(lost.reason, "dangling");
    /* a compaction that takes the file's inline deletes with it applies */
    const kept = applyTableChange(s, { expected: "m1", next: "m2", removedFiles: ["f"], removeDeletes: [{ file: "f", position: 3 }] }, counter());
    assert.ok(kept.ok);
    assert.equal(applyTableChange(s, { expected: "m1", next: "m2", removedFiles: ["g"] }, counter()).ok, true);
  });

  it("is a flush: the pointer moves and what moved into files leaves the inline part, in one change", () => {
    const s = state("m1", { rows: [{ id: "1", schemaId: 0, record: bytes("a") }, { id: "2", schemaId: 0, record: bytes("b") }], deletes: [{ file: "f", position: 0 }] });
    const r = applyTableChange(s, { expected: "m1", next: "m2", removeRows: ["1"], removeDeletes: [{ file: "f", position: 0 }] }, counter());
    assert.ok(r.ok);
    assert.deepEqual(r.state.pointer, "m2");
    assert.deepEqual(r.state.inline, { rows: [s.inline.rows[1]], deletes: [] });
  });

  it("gives every commit the next version and logs it by id; a commit sent again is answered, not applied twice", () => {
    const next = counter();
    const a = applyTableChange(state(), { commitId: "c1", addRows: [{ schemaId: 0, record: bytes("a") }] }, next);
    assert.ok(a.ok);
    assert.equal(a.version, 1);
    const b = applyTableChange(a.state, { commitId: "c2", expected: "m1", next: "m2" }, next);
    assert.equal(b.ok && b.version, 2);
    assert.deepEqual(b.ok && [...b.state.log], [["c1", 1], ["c2", 2]]);
    const again = applyTableChange(b.state, { commitId: "c1", addRows: [{ schemaId: 0, record: bytes("a") }] }, next);
    assert.ok(again.ok && again.again);
    assert.equal(again.ok && again.version, 1);
    assert.equal(again.ok && again.state, b.state, "nothing changed");
    /* a change sent again after it lost is still refused for what it is: only an applied one is in the log */
    assert.equal(applyTableChange(b.state, { commitId: "c3", expected: "m1", next: "m9" }, next).reason, "moved");
  });

  it("refuses a malformed change: moving the pointer or deleting without naming the pointer", () => {
    assert.throws(() => applyTableChange(state(), { next: "m2" }, counter()), /expected/);
    assert.throws(() => applyTableChange(state(), { addDeletes: [{ file: "f", position: 0 }] }, counter()), /expected/);
    assert.throws(() => applyTableChange(state(), { expected: "m1", removedFiles: ["f"] }, counter()), /next/);
    assert.throws(() => applyTableChange(state(), { expected: "m1", addDeletes: [{ file: "f", position: -1 }] }, counter()), /position/);
  });
});

describe("the read rule", () => {
  it("is the files, minus their deletes and the inline deletes, plus the inline rows", () => {
    const files = [
      { path: "a", rows: ["a0", "a1", "a2", "a3"], deleted: [1] },
      { path: "b", rows: ["b0", "b1"] },
    ];
    const inline = { rows: ["i0", "i1"], deletes: [{ file: "a", position: 3 }, { file: "b", position: 0 }, { file: "a", position: 1 }] };
    assert.deepEqual(readTableRows(files, inline), ["a0", "a2", "b1", "i0", "i1"]);
    assert.deepEqual([...inlineDeletesByFile(inline.deletes)], [["a", [1, 3]], ["b", [0]]]);
  });
});
