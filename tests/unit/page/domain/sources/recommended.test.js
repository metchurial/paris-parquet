// A recommended dataset on the Datasets page (src/page/domain/sources/recommended.js): the facts a row is named by in
// the SQL event log, as the backend names a ref (the Enterprise tests hold the two to each other), and each reason in
// plain words.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recFactParts, recFactsOfRow, recReasonsText, recReasonText } from "../../../../../src/page/domain/sources/index.js";

describe("recFactsOfRow", () => {
  it("names a row as the backend names its ref: a lake table, a database relation, public's by its name alone, a file", () => {
    const lake = { source: "lake-lake", schema: "tpcds", name: "store_sales" };
    assert.deepEqual(recFactsOfRow(lake), ["TBL|TPCDS|STORE_SALES"]);
    assert.deepEqual(recFactsOfRow({ source: "db-1", schema: "public", name: "Orders" }), ["TBL|PUBLIC|ORDERS", "TBL|(no-schema)|ORDERS"]);
    assert.deepEqual(recFactsOfRow({ source: "db-1", schema: "shop", name: "orders" }), ["TBL|SHOP|ORDERS"]);
    assert.deepEqual(recFactsOfRow({ source: "files", schema: "", name: "sales-2024.parquet" }), ["TBL|(no-schema)|SALES_2024"]);
    assert.deepEqual(recFactsOfRow({ source: "files", schema: "", name: "x.csv.gz" }), ["TBL|(no-schema)|X"]);
    assert.deepEqual(recFactsOfRow({ source: "store-s3", schema: "", name: "a" }), []);
  });
  it("splits a fact into what a source is asked for", () => {
    assert.deepEqual(recFactParts("TBL|TPCDS|STORE_SALES"), { schema: "TPCDS", name: "STORE_SALES" });
    assert.deepEqual(recFactParts("TBL|(no-schema)|ORDERS"), { schema: null, name: "ORDERS" });
    assert.equal(recFactParts("PRED|X|="), null);
  });
});

describe("recReasonText", () => {
  const today = "2026-11-10";
  it("says the person's own use: this month's, else how long ago", () => {
    assert.equal(recReasonText({ kind: "personal", runs: 40, runs30: 12, last: today }, today), "You used it 12 times in the last 30 days");
    assert.equal(recReasonText({ kind: "personal", runs: 1, runs30: 1, last: today }, today), "You used it 1 time in the last 30 days");
    assert.equal(recReasonText({ kind: "personal", runs: 7, runs30: 0, last: "2026-09-26" }, today), "You last used it 45 days ago, 7 times in all");
    assert.equal(recReasonText({ kind: "personal", runs: 7, runs30: 0, last: "2026-05-14" }, today), "You last used it 6 months ago, 7 times in all");
  });
  it("says a group's and everyone's in people, others when the person used it too, and what it is used with", () => {
    assert.equal(recReasonText({ kind: "team", group: "Analysts", people: 6, others: false }), "Used by 6 people in Analysts");
    assert.equal(recReasonText({ kind: "team", group: "Analysts", people: 6, others: true }), "Used by 6 others in Analysts");
    assert.equal(recReasonText({ kind: "enterprise", people: 14, others: false }), "Used by 14 people across the organization");
    assert.equal(recReasonText({ kind: "enterprise", people: 1, others: true }), "Used by 1 other across the organization");
    assert.equal(recReasonText({ kind: "co-use", with: "TBL|TPCDS|STORE_SALES", name: "tpcds.store_sales" }), "Often used with tpcds.store_sales");
    assert.equal(recReasonText({ kind: "who-knows" }), "");
  });
  it("joins the strongest two", () => {
    const item = { reasons: [{ kind: "co-use", name: "demo.orders" }, { kind: "team", group: "analysts", people: 2, others: false }, { kind: "enterprise", people: 4 }] };
    assert.equal(recReasonsText(item), "Often used with demo.orders · Used by 2 people in analysts");
    assert.equal(recReasonsText({}), "");
  });
});
