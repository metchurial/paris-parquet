// How long a table's commit log keeps its entries (domain/lake/commit-log.js): those older than the retry window
// go, the newest never does.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COMMIT_LOG_WINDOW_MS, commitLogExpired } from "../../../../../src/page/domain/lake/index.js";

const log = (/** @type {number[]} */ ats) => ats.map((at, i) => ({ version: i + 1, at }));

describe("the commit log's retry window", () => {
  it("removes the entries older than the window and keeps the newest, however old", () => {
    const now = 10 * COMMIT_LOG_WINDOW_MS;
    const entries = log([0, now - COMMIT_LOG_WINDOW_MS - 1, now - COMMIT_LOG_WINDOW_MS, now - 5, now]);
    assert.deepEqual(commitLogExpired(entries, now).map((e) => e.version), [1, 2], "older than an hour; one exactly an hour old stays");
    assert.deepEqual(commitLogExpired(log([0, 1, 2]), now).map((e) => e.version), [1, 2], "the newest of an idle table stays");
    assert.deepEqual(commitLogExpired(log([0, 1, 2]), 3, 0).map((e) => e.version), [1, 2]);
    assert.deepEqual(commitLogExpired([], now), []);
    /* the order of the entries does not matter */
    assert.deepEqual(commitLogExpired([...entries].reverse(), now).map((e) => e.version).sort(), [1, 2]);
  });

  it("refuses a window that is not a number of milliseconds from 0", () => {
    for (const w of [-1, NaN, /** @type {any} */ ("1h")]) assert.throws(() => commitLogExpired(log([0]), 1, w), /number of milliseconds/);
  });
});
