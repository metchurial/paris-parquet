// A column's value index: prefix lookup folded for case and accents, ranked by frequency, then length, then
// text; bounded in memory, which is measured here per column.
import assert from "node:assert/strict";
import { test } from "node:test";
import { assistFold, newValueIndex, VI_KEEP, valueIndexBytes, valueIndexMerge, valueLookup } from "../../../../../src/page/domain/assist/index.js";

const cities = newValueIndex([
  { value: "Paris", count: 20 }, { value: "Lyon", count: 10 }, { value: "Porto", count: 12 }, { value: "Prague", count: 6 },
  { value: "Pamplona", count: 1 }, { value: "París", count: 2 }, { value: "Pau", count: 6 },
], { total: 57, complete: true, tier: "data" });

test("folding takes case and accents off", () => {
  assert.equal(assistFold("París"), "paris");
  assert.equal(assistFold("ÉCOLE Ångström"), "ecole angstrom");
});

test("'P finds the P values most frequent first, ties by length then text", () => {
  assert.deepEqual(valueLookup(cities, "P").map((v) => v.text), ["Paris", "Porto", "Pau", "Prague", "París", "Pamplona"]);
  assert.deepEqual(valueLookup(cities, "par").map((v) => v.text), ["Paris", "París"], "'par finds París");
  assert.deepEqual(valueLookup(cities, "por").map((v) => v.text), ["Porto"]);
  assert.deepEqual(valueLookup(cities, "").map((v) => v.text).slice(0, 2), ["Paris", "Porto"]);
  assert.deepEqual(valueLookup(cities, "x"), []);
  assert.equal(valueLookup(cities, "P", 2).length, 2);
});

test("a prefix query's answer widens the index, the larger count kept", () => {
  const more = valueIndexMerge(cities, [{ value: "Pskov", count: 3 }, { value: "Paris", count: 4 }]);
  assert.deepEqual(valueLookup(more, "ps").map((v) => [v.text, v.count]), [["Pskov", 3]]);
  assert.equal(valueLookup(more, "pari")[0].count, 20);
  assert.equal(more.complete, false);
});

test("a column of many values keeps VI_KEEP of them, the most frequent, and its memory is bounded", () => {
  const many = [];
  for (let i = 0; i < 100000; i++) many.push({ value: "customer-" + String(i).padStart(6, "0"), count: 100000 - i });
  const index = newValueIndex(many, { total: 5e9 });
  assert.equal(index.byCount.length, VI_KEEP);
  assert.equal(valueLookup(index, "customer-00000")[0].text, "customer-000000");
  const bytes = valueIndexBytes(index);
  /* 4,096 values of 15 characters: about 1 MB at most per column (measured: printed below) */
  assert.ok(bytes < 1024 * 1024, "a column's index holds " + bytes + " bytes");
  const small = valueIndexBytes(cities);
  console.log("value index memory: " + VI_KEEP + " values of 15 chars, " + (bytes / 1024).toFixed(0) + " KiB; 7 city names, " + small + " bytes");
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) valueLookup(index, "customer-0" + (i % 10));
  const per = (performance.now() - t0) / 1000;
  assert.ok(per < 2, "a lookup takes " + per.toFixed(3) + " ms");
});
