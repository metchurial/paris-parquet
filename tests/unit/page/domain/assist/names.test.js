// What two column names say about a join.
import assert from "node:assert/strict";
import { test } from "node:test";
import { nameJaccard, nameKeyLike, namePattern, nameStem, nameWords } from "../../../../../src/page/domain/assist/index.js";

test("words: snake and camel case split, abbreviations spelled out, plurals made singular", () => {
  assert.deepEqual(nameWords("customerID"), ["customer", "id"]);
  assert.deepEqual(nameWords("CUST_NO"), ["customer", "no"]);
  assert.deepEqual(nameWords("order_number"), ["order", "no"]);
  assert.equal(nameStem("categories"), "category");
  assert.equal(nameStem("addresses"), "address");
  assert.equal(nameStem("status"), "status");
  assert.equal(nameStem("orders"), "order");
});

test("token Jaccard, the key words left out", () => {
  assert.equal(nameJaccard("cust_no", "customer_number"), 1);
  assert.equal(nameJaccard("ship_region_code", "region_code"), 0.5);
  assert.equal(nameJaccard("amount", "customer_id"), 0);
  assert.ok(nameKeyLike("sku_code") && nameKeyLike("customerId") && !nameKeyLike("amount"));
});

test("x_id against x.id: the stem names the other table, singular or plural, abbreviated or not", () => {
  assert.ok(namePattern("customer_id", "id", "lake.demo.customers"));
  assert.ok(namePattern("cust_id", "id", "customers"));
  assert.ok(namePattern("category_id", "id", "categories"));
  assert.ok(!namePattern("customer_id", "id", "orders"));
  assert.ok(!namePattern("customer_id", "code", "customer_types"));
});
