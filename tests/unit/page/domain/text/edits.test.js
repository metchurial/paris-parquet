// Edits of a text (domain/text): the small edits between two texts, applying them in order, and where a position goes
// across them, held to the caret mapping the SQL box used before it had a document (domain/sql's mapCaret).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapCaret } from "../../../../../src/page/domain/sql/index.js";
import { applyEdits, mapPosition, textEdits } from "../../../../../src/page/domain/text/index.js";

/** A small seeded random number generator, so a failing case can be run again. */
function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("textEdits", () => {
  it("is nothing for equal texts, and one edit for a change within one line", () => {
    assert.deepEqual(textEdits("select 1", "select 1"), []);
    assert.deepEqual(textEdits("select 1", "select 12"), [{ at: 8, remove: 0, insert: "2" }]);
    assert.deepEqual(textEdits("select 12", "select 2"), [{ at: 7, remove: 1, insert: "" }]);
  });

  it("changes many lines line by line, the last place first, so each index holds as they apply", () => {
    const a = ["select a", "from t", "where b"].join("\n");
    const b = ["-- select a", "-- from t", "-- where b"].join("\n");
    const edits = textEdits(a, b);
    assert.deepEqual(edits.map((e) => e.insert), ["-- ", "-- ", "-- "]);
    assert.ok(edits.every((e, i) => i === 0 || e.at < edits[i - 1].at), "the last place first");
    assert.equal(applyEdits(a, edits), b);
  });

  it("makes any text into any other", () => {
    const next = random(7);
    const alphabet = "ab\n -;";
    const text = (n) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
    for (let i = 0; i < 2000; i++) {
      const a = text(Math.floor(next() * 30)), b = text(Math.floor(next() * 30));
      assert.equal(applyEdits(a, textEdits(a, b)), b, JSON.stringify([a, b]));
    }
  });
});

describe("applyEdits", () => {
  it("applies each edit at an index of the text the ones before it left", () => {
    assert.equal(applyEdits("abc", [{ at: 1, insert: "X" }, { at: 0, remove: 2 }]), "bc");
  });

  it("refuses an edit outside the text", () => {
    assert.throws(() => applyEdits("abc", [{ at: 2, remove: 5 }]), RangeError);
  });
});

describe("mapPosition", () => {
  it("keeps a position before an edit, moves one after it, and puts one inside a removed stretch after what replaced it", () => {
    const edit = [{ at: 4, remove: 3, insert: "xy" }];
    assert.equal(mapPosition(2, edit), 2);
    assert.equal(mapPosition(9, edit), 8);
    assert.equal(mapPosition(5, edit), 6);
  });

  it("keeps a caret before text typed at it, or moves it past with the bias after", () => {
    assert.equal(mapPosition(3, [{ at: 3, insert: "ab" }]), 3);
    assert.equal(mapPosition(3, [{ at: 3, insert: "ab" }], "after"), 5);
  });

  it("maps a caret across one edit as the box did by comparing the texts", () => {
    const next = random(11);
    for (let i = 0; i < 2000; i++) {
      const a = "select a, b from t where c > 1";
      const at = Math.floor(next() * a.length), remove = Math.floor(next() * (a.length - at)), insert = "xyz".slice(0, Math.floor(next() * 4));
      const b = a.slice(0, at) + insert + a.slice(at + remove);
      if (a === b) continue;
      const edits = textEdits(a, b);
      if (edits.length !== 1) continue;
      for (let p = 0; p <= a.length; p++) assert.equal(mapPosition(p, edits), mapCaret(a, b, p), JSON.stringify({ a, b, p }));
    }
  });
});
