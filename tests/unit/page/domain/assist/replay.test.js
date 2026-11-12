// The replay harness in CI on the synthetic corpus: each kind of slot keeps exactly the levels and factors the
// replay shows to help (SLOT_LEVELS, SLOT_FACTORS are what it measured), what the page runs is never below the data
// alone for any kind of slot and above it where history has something to say, and a slot is ranked well inside the
// ghost's 16 ms main-thread budget.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SLOT_FACTORS, SLOT_LEVELS, slotCounts, slotRank } from "../../../../../src/page/domain/assist/index.js";
import { keptBy, REPLAY_KEPT, REPLAY_STEPS, replay, syntheticCorpus } from "../../../../support/assist-replay.mjs";

const events = syntheticCorpus({ seed: 7 });
const { results, msPerSlot, queries } = replay(events, Object.fromEntries([...REPLAY_STEPS, REPLAY_KEPT]));
const pct = (r) => [(100 * r.hit1) / r.n, (100 * r.hit3) / r.n];

test("each kind of slot keeps only the levels and factors the replay shows to help", () => {
  const kept = keptBy(results);
  const nonEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v.length));
  assert.deepEqual(kept.levels, nonEmpty(SLOT_LEVELS));
  assert.deepEqual(kept.factors, nonEmpty(SLOT_FACTORS));
});

test("what the page runs gains over the data alone: hit@1 and hit@3 never more than half a point and a point below it", () => {
  const data = results["+ scope"], page = results[REPLAY_KEPT[0]], before = results[REPLAY_STEPS[0][0]];
  for (const slot of Object.keys(page)) {
    const [d1, d3] = pct(data[slot]), [p1, p3] = pct(page[slot]);
    assert.ok(p1 >= d1 - 0.5 && p3 >= d3 - 1, `${slot}: ${p1.toFixed(1)}/${p3.toFixed(1)} against the data's ${d1.toFixed(1)}/${d3.toFixed(1)}`);
  }
  for (const slot of ["from", "where-column", "value", "group-by"]) assert.ok(pct(page[slot])[0] >= pct(data[slot])[0] + 5, slot + " gains at least 5 points of hit@1 from history");
  assert.ok(pct(page["where-column"])[0] > pct(before["where-column"])[0] + 40, "the roles alone lift WHERE's column from the schema's order");
});

/* the threshold for whole queries: the person's own earlier query over the table among the first three */
const QUERIES_HIT3 = 20;
test("whole queries after FROM: hit@3 above " + QUERIES_HIT3 + "%", () => {
  const hit3 = (100 * queries.hit3) / queries.n;
  assert.ok(hit3 >= QUERIES_HIT3, "whole queries hit@3 " + hit3.toFixed(1) + "%");
});

test("a slot is ranked in microseconds", () => {
  assert.ok(msPerSlot < 0.05, msPerSlot + " ms per slot");
});

test("the hierarchy: with no history it is the data's order; a person's own choice leads once it is theirs", () => {
  const cands = [{ key: "paid", pData: 71 }, { key: "pending", pData: 12 }, { key: "refunded", pData: 9 }];
  assert.deepEqual(slotRank(cands, {}).map((r) => r.key), ["paid", "pending", "refunded"]);
  /* the worked example of corpus-intelligence §6.7: Dana, refunded 12 of 14; her team paid 40, refunded 10 */
  const r = slotRank(cands, { team: new Map([["paid", 40], ["refunded", 10]]), user: new Map([["refunded", 12], ["paid", 2]]) }, { levels: ["team", "user"] });
  assert.equal(r[0].key, "refunded");
  assert.equal(r[0].led, "user");
  assert.equal(slotRank(cands, { team: new Map([["paid", 40], ["refunded", 10]]) }, { levels: ["team"] })[0].key, "paid", "a newcomer gets the team's");
  const c = slotCounts([["TBL|SALES|ORDERS", 3], ["PRED|ORDERS.STATUS|=", 2], ["GROUPBY|REGION", 1], ["REL|=|CUSTOMERS.ID|ORDERS.CUSTOMER_ID", 4]]);
  assert.equal(c.from.get("ORDERS"), 3);
  assert.equal(c["where-column"].get("STATUS"), 2);
  assert.equal(c.operator.get("STATUS|="), 2);
  assert.equal(c.join.get("CUSTOMER_ID=ID"), 4);
});
