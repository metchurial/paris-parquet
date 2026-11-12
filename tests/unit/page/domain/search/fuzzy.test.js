// The search's fuzzy matcher (src/page/domain/search/fuzzy.js): fzf's subsequence scoring (bonuses for a word's
// start, a camelCase or snake_case start, consecutive characters and an exact prefix; a cost per gap), one typo
// forgiven in a word of five letters or more, frecency, and the budget: 30 ms a keystroke over 10,000 entries.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fuzzyEntry, fuzzyFrecency, fuzzyOneEdit, fuzzyScore, fuzzySearch, fuzzyWords } from "../../../../../src/page/domain/search/index.js";

const names = (rows) => rows.map((r) => r.item);
const index = (list) => list.map((x) => fuzzyEntry(x, [x]));

describe("fuzzyScore", () => {
  it("matches a subsequence, in order, and nothing else", () => {
    assert.ok(fuzzyScore("ord", "orders"));
    assert.ok(fuzzyScore("ods", "orders"));
    assert.equal(fuzzyScore("dor", "orders"), null);
    assert.equal(fuzzyScore("ordersx", "orders"), null);
    assert.deepEqual(fuzzyScore("", "orders"), { score: 0, positions: [] });
  });
  it("says which characters matched", () => {
    assert.deepEqual(fuzzyScore("ors", "orders").positions, [0, 1, 5]);
  });
  it("prefers consecutive characters to scattered ones", () => {
    assert.ok(fuzzyScore("ord", "orders").score > fuzzyScore("ord", "o_r_d").score);
  });
  it("prefers a word's start, and a camelCase or snake_case start", () => {
    assert.ok(fuzzyScore("st", "sales_total").score > fuzzyScore("st", "fastest").score);
    assert.ok(fuzzyScore("ot", "orderTotal").score > fuzzyScore("ot", "oxxxt").score);
    assert.ok(fuzzyScore("cs", "customer_status").score > fuzzyScore("cs", "cxxxxs").score);
  });
  it("finds the match at a word's start over a tighter one inside a word", () => {
    const s = fuzzyScore("ta", "data_table");
    assert.deepEqual(s.positions, [5, 6]);
  });
  it("costs a gap's start more than its length", () => {
    assert.ok(fuzzyScore("ab", "a_b").score > fuzzyScore("ab", "a___b").score);
    assert.ok(fuzzyScore("ab", "a___b").score - fuzzyScore("ab", "a_____b").score < fuzzyScore("ab", "ab").score - fuzzyScore("ab", "a_b").score);
  });
  it("adds for an exact prefix, and more for the whole text", () => {
    assert.ok(fuzzyScore("order", "orders").score > fuzzyScore("order", "my_orders").score);
    assert.ok(fuzzyScore("orders", "orders").score > fuzzyScore("orders", "orders_2024").score);
  });
});

describe("fuzzyOneEdit and fuzzyWords", () => {
  it("allows a letter in, out, changed, or two swapped, and no more", () => {
    for (const [a, b] of [["orders", "orders"], ["ordrs", "orders"], ["orderss", "orders"], ["ordezs", "orders"], ["odrers", "orders"]]) assert.ok(fuzzyOneEdit(a, b), a + " ~ " + b);
    for (const [a, b] of [["odrrs", "orders"], ["ordersxx", "orders"], ["sredro", "orders"]]) assert.ok(!fuzzyOneEdit(a, b), a + " !~ " + b);
  });
  it("cuts words at punctuation and camelCase", () => {
    assert.deepEqual(fuzzyWords("sales.orderTotal-2024"), ["sales", "ordertotal", "order", "total", "2024"]);
  });
});

describe("fuzzySearch", () => {
  const list = ["orders", "order_items", "customers", "sales.orders", "monthly revenue", "Dark", "Connect database", "products"];
  it("ranks the best match first", () => {
    assert.equal(names(fuzzySearch("ord", index(list)))[0], "orders");
    assert.equal(names(fuzzySearch("cust", index(list)))[0], "customers");
  });
  it("needs every word of the query", () => {
    assert.deepEqual(names(fuzzySearch("sales ord", index(list))), ["sales.orders"]);
    assert.deepEqual(names(fuzzySearch("connect db", index(list))), ["Connect database"]);
  });
  it("forgives one typo in a word of five letters or more", () => {
    const r = fuzzySearch("custmoers", index(list));
    assert.equal(r[0].item, "customers");
    assert.ok(r[0].typo);
    assert.equal(names(fuzzySearch("revnue", index(list)))[0], "monthly revenue");
  });
  it("takes no word scattered over a long text", () => {
    assert.deepEqual(names(fuzzySearch("revenoe", index(["older snapshots go but the newest kept, then the files only they reached"]))), []);
  });
  it("forgives no typo in a short word", () => {
    assert.deepEqual(names(fuzzySearch("drak", index(list))), []);
  });
  it("finds by any field, the label worth most", () => {
    const entries = [fuzzyEntry("Mode", ["Mode", "theme dark light"]), fuzzyEntry("Dark", ["Dark", "theme"])];
    assert.deepEqual(names(fuzzySearch("dark", entries)), ["Dark", "Mode"]);
  });
  it("lifts what the person opened before", () => {
    const entries = index(["orders_a", "orders_b"]);
    assert.equal(names(fuzzySearch("orders", entries))[0], "orders_a");
    const seen = { orders_b: { n: 5, at: Date.now() } };
    assert.equal(names(fuzzySearch("orders", entries, { frecency: (x) => seen[x], now: Date.now() }))[0], "orders_b");
    const now = Date.now();
    assert.ok(fuzzyFrecency({ n: 5, at: now }, now) > fuzzyFrecency({ n: 5, at: now - 30 * 86400000 }, now));
    assert.equal(fuzzyFrecency(undefined, now), 1);
  });
  it("answers a keystroke within 30 ms over 10,000 entries", () => {
    const words = ["orders", "customers", "sales", "items", "revenue", "monthly", "status", "region", "product", "invoice", "payment", "shipment", "inventory", "supplier", "warehouse"];
    let seed = 7;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const entries = [];
    for (let i = 0; i < 10000; i++) {
      const a = words[Math.floor(rnd() * words.length)], b = words[Math.floor(rnd() * words.length)];
      entries.push(fuzzyEntry({ i }, [a + "_" + b + "_" + i, "db / sales / " + a + "." + b, b + " " + a]));
    }
    /* the keystrokes of a search typed out, and a typo, each timed alone; the worst counts */
    const typed = ["o", "or", "ord", "orde", "order", "orders", "orders s", "orders st", "custmoers", "warehuose", "x"];
    for (let i = 0; i < 3; i++) for (const q of typed) fuzzySearch(q, entries, { limit: 50 });
    /* each keystroke's cost is its best of five runs (a busy machine's pauses are not the search's), the worst of them
       held to the budget */
    let worst = 0;
    for (const q of typed) {
      let best = Infinity;
      for (let k = 0; k < 5; k++) {
        const t = performance.now();
        fuzzySearch(q, entries, { limit: 50 });
        best = Math.min(best, performance.now() - t);
      }
      worst = Math.max(worst, best);
    }
    assert.ok(worst < 30, "the slowest keystroke took " + worst.toFixed(1) + " ms");
  });
});
