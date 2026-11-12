// The date and time patterns the SQL box offers: every one is a template the engine's to_char runs, and the
// example the line shows is what a query would write.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dchExample } from "../../../../../src/page/application/engine/expressions/index.js";
import { DATE_PATTERNS } from "../../../../../src/page/domain/assist/index.js";

const ms = Date.UTC(2024, 0, 2, 13, 5, 9);

test("every pattern offered is one the engine's to_char runs", () => {
  for (const p of DATE_PATTERNS) assert.notEqual(dchExample(ms, p, true), null, p);
  assert.equal(dchExample(Number.NaN, "YYYY", true) === null || typeof dchExample(Number.NaN, "YYYY", true) === "string", true, "never throws");
});

test("the examples are the engine's own writing", () => {
  assert.equal(dchExample(ms, "YYYY-MM-DD", true), "2024-01-02");
  assert.equal(dchExample(ms, "FMMonth YYYY", true), "January 2024");
  assert.equal(dchExample(ms, 'YYYY"Q"Q', true), "2024Q1");
  assert.equal(DATE_PATTERNS.filter((p) => p.toLowerCase().startsWith("yy"))[0], "YYYY-MM-DD", "'YY offers YYYY-MM-DD first");
});
