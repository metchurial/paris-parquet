// The product's tiers and the features of its paid tier (domain/tier).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { entitled, FEATURES, Feature, isFeature, isTier, TIERS, Tier } from "../../../../../src/page/domain/tier/index.js";

describe("tiers", () => {
  it("are Community and Enterprise, from the free tier up", () => {
    assert.deepEqual(TIERS, ["community", "enterprise"]);
  });

  it("recognize only their own wire names", () => {
    assert.equal(isTier(Tier.ENTERPRISE), true);
    assert.equal(isTier("team"), false);
    assert.equal(isTier(undefined), false);
  });

  it("cannot be changed at run time", () => {
    /* a module's code is strict, so writing to a frozen object throws */
    assert.throws(() => {
      Tier.COMMUNITY = "free";
    }, TypeError);
    assert.equal(Object.isFrozen(TIERS), true);
  });
});

describe("features", () => {
  it("have distinct wire names", () => {
    assert.equal(new Set(FEATURES).size, FEATURES.length);
  });

  it("are lowercase words joined by hyphens", () => {
    for (const name of FEATURES) assert.match(name, /^[a-z]+(-[a-z]+)*$/);
  });

  it("recognize only their own wire names", () => {
    assert.equal(isFeature(Feature.LIVE_EDITING), true);
    assert.equal(isFeature("LIVE_EDITING"), false);
  });
});

describe("entitlement", () => {
  it("lets the Enterprise tier run every feature", () => {
    for (const feature of FEATURES) assert.equal(entitled(Tier.ENTERPRISE, feature), true);
  });

  it("lets the Community tier run none", () => {
    for (const feature of FEATURES) assert.equal(entitled(Tier.COMMUNITY, feature), false);
  });

  it("treats a missing or unknown tier as Community", () => {
    assert.equal(entitled(undefined, Feature.AUDIT), false);
    assert.equal(entitled("team", Feature.AUDIT), false);
  });

  it("refuses a name that is not a feature", () => {
    assert.throws(() => entitled(Tier.ENTERPRISE, "teleport"), TypeError);
  });
});
