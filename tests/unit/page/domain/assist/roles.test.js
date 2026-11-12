// What a column is for, and the order each slot wants them in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateSlot, columnRole, operatorOrder, rankByRole } from "../../../../../src/page/domain/assist/index.js";

test("a column's role, from its type, distinct count, key and name", () => {
  assert.equal(columnRole({ name: "customer_id", type: "integer" }), "identifier");
  assert.equal(columnRole({ name: "code", type: "integer", unique: true }), "identifier");
  assert.equal(columnRole({ name: "status", type: "string", distinct: 3, rows: 600 }), "category");
  assert.equal(columnRole({ name: "comment", type: "string", distinct: 590, rows: 600 }), "text");
  assert.equal(columnRole({ name: "amount", type: "double", distinct: 400, rows: 600 }), "measure");
  assert.equal(columnRole({ name: "rating", type: "integer", distinct: 5, rows: 600 }), "category");
  assert.equal(columnRole({ name: "ordered_at", type: "timestamp" }), "time");
  assert.equal(columnRole({ name: "paid", type: "boolean" }), "flag");
});

const cols = [
  { name: "order_id", role: "identifier" }, { name: "amount", role: "measure" }, { name: "ordered_at", role: "time" },
  { name: "status", role: "category" }, { name: "note", role: "category", nullShare: 0.9 },
];
const names = (slot) => rankByRole(cols, slot).map((c) => c.name);

test("each slot orders the columns by role (corpus-intelligence §6.7)", () => {
  assert.deepEqual(names("select"), ["status", "note", "ordered_at", "amount", "order_id"], "identifiers last; a mostly-null column after the others of its role");
  assert.deepEqual(rankByRole([{ name: "note", role: "category", nullShare: 0.9 }, { name: "status", role: "category" }], "select").map((c) => c.name), ["status", "note"]);
  assert.deepEqual(names("where").slice(0, 2), ["status", "note"]);
  assert.equal(names("where").at(-1), "order_id");
  assert.deepEqual(names("group-by").slice(0, 3), ["status", "note", "ordered_at"]);
  assert.equal(names("order-by")[0], "ordered_at");
  assert.equal(names("sum")[0], "amount");
  assert.equal(names("count")[0], "order_id");
});

test("comparisons by role, and the slot an aggregate's argument is", () => {
  assert.deepEqual(operatorOrder("category").slice(0, 2), ["=", "IN"]);
  assert.equal(operatorOrder("measure")[0], ">=");
  assert.equal(aggregateSlot("AVG"), "sum");
  assert.equal(aggregateSlot("count"), "count");
  assert.equal(aggregateSlot("max"), null);
});
