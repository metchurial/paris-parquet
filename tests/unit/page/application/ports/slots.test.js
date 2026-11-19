// The page's feature slots: a feature registers with its Feature id, starts once with what the page lends it,
// and fills the slots the page declares; an empty slot answers as the page without the feature.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { featureSlots, SLOTS, Slot } from "../../../../../src/page/application/ports/index.js";
import { Feature } from "../../../../../src/page/domain/tier/index.js";

/** A filling of the admin pages' slot that records its calls. */
function adminPages(calls = []) {
  return { show: (view) => calls.push(["show", view]), hide: () => calls.push(["hide"]), signedIn: () => true };
}

describe("slots", () => {
  it("are named once, as lowercase words joined by hyphens, and cannot be changed", () => {
    assert.equal(new Set(SLOTS).size, SLOTS.length);
    for (const name of SLOTS) assert.match(name, /^[a-z]+(-[a-z]+)*$/);
    assert.equal(Object.isFrozen(Slot), true);
    assert.equal(Object.isFrozen(SLOTS), true);
  });

  it("answer as the page without the feature while none fills them", () => {
    const { slotOf } = featureSlots();
    assert.equal(slotOf(Slot.ADMIN_PAGES).signedIn({ user: "a", role: "admin" }), false);
    assert.equal(slotOf(Slot.SQL_DOCUMENT).keepsOwn(), false);
    assert.equal(slotOf(Slot.SQL_DOCUMENT).sharedText("doc"), null);
    assert.deepEqual(slotOf(Slot.SQL_DOCUMENT).pageVersions({}), []);
    assert.equal(slotOf(Slot.SHARED_SQLS).client({ backend: "http://b" }), null);
    assert.equal(slotOf(Slot.PROFILES).reachable(), false);
    assert.equal(slotOf(Slot.PROFILES).signedIn(), undefined);
    assert.deepEqual(slotOf(Slot.COMMENTS).embeds(), { runs: [], frames: [] });
    assert.equal(slotOf(Slot.SYSTEM_TABLES).open({ id: 1 }, "paris_system", "principals"), null);
    assert.equal(slotOf(Slot.SYSTEM_TABLES).gate("SELECT 1"), null);
    assert.equal(slotOf(Slot.SYSTEM_TABLES).locked({ id: 1 }, "paris_system"), false);
    assert.equal(slotOf(Slot.BROWSER_STORE).workspace(), null);
  });

  it("open no page of a feature and show no link, card or mark to one while none fills them", async () => {
    const { slotOf, slotFilled } = featureSlots();
    assert.equal(slotOf(Slot.REPOSITORY_PAGES).open("lake", "c/ns/t"), false);
    assert.equal(slotOf(Slot.REPOSITORY_PAGES).openAt("sql", "7", "comments", "", "c1"), false);
    assert.equal((await slotOf(Slot.REPOSITORY_PAGES).lookup([{ kind: "lake-table", ref: "lake/c/ns/t" }])).size, 0);
    assert.equal(await slotOf(Slot.REPOSITORY_PAGES).recommended(50), null);
    assert.equal(slotOf(Slot.PROFILES).open("ann"), false);
    assert.equal(slotOf(Slot.PROFILES).home(), undefined);
    assert.equal(slotOf(Slot.ACCESS_PAGES).card(), null);
    assert.equal(await slotOf(Slot.ACCESS_PAGES).permissions(async () => ({ items: [] })), null);
    assert.equal(slotOf(Slot.MONITOR_PAGES).card(), null);
    assert.equal(slotOf(Slot.DATA_QUALITY).icon("failed"), "");
    assert.equal(slotOf(Slot.DATA_QUALITY).available(), false);
    for (const name of SLOTS) assert.equal(slotFilled(name), false, name);
  });

  it("lend the SQL editor no document, and draw no person, comment or grant of a feature while none fills them", () => {
    const { slotOf } = featureSlots();
    assert.equal(slotOf(Slot.SQL_DOCUMENT).document(), null);
    assert.equal(slotOf(Slot.PROFILES).known(["olga"], () => {}), null);
    assert.equal(slotOf(Slot.PROFILES).color("olga"), null);
    assert.equal(slotOf(Slot.PROFILES).presence("olga"), "");
    assert.equal(slotOf(Slot.PROFILES).circle("olga", undefined, null, "cosm"), "");
    assert.deepEqual(slotOf(Slot.COMMENTS).here(["select"]), []);
    assert.equal(slotOf(Slot.COMMENTS).open({ doc: "d1", line: 1 }), false);
    assert.equal(slotOf(Slot.COMMENTS).mentions({ where: () => "", open: () => {} }), undefined);
    assert.deepEqual(slotOf(Slot.SHARED_SQLS).grants([{ name: "crew" }]), { text: "", title: "" });
  });

  it("answer every member of every slot without a feature", async () => {
    const { slotOf } = featureSlots();
    for (const name of SLOTS) {
      for (const [member, fn] of Object.entries(slotOf(name))) {
        assert.equal(typeof fn, "function", name + "." + member);
        await fn();
      }
    }
  });

  it("refuse a name that is not a slot", () => {
    assert.throws(() => featureSlots().slotOf("side-panel-2"), /not a slot: side-panel-2/);
    assert.throws(() => featureSlots().slotFilled("side-panel-2"), /not a slot: side-panel-2/);
  });
});

describe("features", () => {
  it("start in the order they were registered, given what the page lends them, and fill their slots", () => {
    const { registerFeature, startFeatures, slotOf } = featureSlots();
    const seen = [], calls = [];
    const filling = adminPages(calls);
    registerFeature({ feature: Feature.GROUPS, init: (context) => { seen.push(["groups", context.who]); return { [Slot.ADMIN_PAGES]: filling }; } });
    registerFeature({ feature: Feature.HISTORY, init: (context) => { seen.push(["history", context.who]); } });
    assert.equal(slotOf(Slot.ADMIN_PAGES).signedIn(), false, "registered is not started");
    assert.deepEqual(startFeatures({ who: "page" }), [Feature.GROUPS, Feature.HISTORY]);
    assert.deepEqual(seen, [["groups", "page"], ["history", "page"]]);
    assert.equal(slotOf(Slot.ADMIN_PAGES), filling);
    slotOf(Slot.ADMIN_PAGES).show("audit");
    assert.deepEqual(calls, [["show", "audit"]]);
  });

  it("start only those the deployment is entitled to; the others leave their slots empty", () => {
    const { registerFeature, startFeatures, slotOf, slotFilled } = featureSlots();
    let started = false;
    registerFeature({ feature: Feature.GROUPS, init: () => { started = true; return { [Slot.ADMIN_PAGES]: adminPages() }; } });
    registerFeature({ feature: Feature.DATA_QUALITY, init: () => ({ [Slot.DATA_QUALITY]: { available: () => true, icon: (status) => "<svg>" + status + "</svg>" } }) });
    assert.deepEqual(startFeatures({}, (feature) => feature !== Feature.GROUPS), [Feature.DATA_QUALITY]);
    assert.equal(started, false);
    assert.equal(slotOf(Slot.ADMIN_PAGES).signedIn(), false);
    assert.equal(slotFilled(Slot.ADMIN_PAGES), false);
    assert.equal(slotFilled(Slot.DATA_QUALITY), true);
    assert.equal(slotOf(Slot.DATA_QUALITY).icon("failed"), "<svg>failed</svg>");
  });

  it("start once, and take no registration after", () => {
    const { registerFeature, startFeatures } = featureSlots();
    startFeatures({});
    assert.throws(() => startFeatures({}), /started already/);
    assert.throws(() => registerFeature({ feature: Feature.GROUPS, init: () => {} }), /registered after the features started/);
  });

  it("are registered with a Feature id and an init function, once each", () => {
    const { registerFeature } = featureSlots();
    assert.throws(() => registerFeature({ feature: "groupz", init: () => {} }), /not a feature: groupz/);
    assert.throws(() => registerFeature({ feature: Feature.GROUPS }), /feature groups has no init function/);
    registerFeature({ feature: Feature.GROUPS, init: () => {} });
    assert.throws(() => registerFeature({ feature: Feature.GROUPS, init: () => {} }), /feature groups is registered twice/);
  });

  it("fill only the page's slots, each with every member, and one feature to a slot", () => {
    const unknown = featureSlots();
    unknown.registerFeature({ feature: Feature.MONITOR, init: () => ({ "side-panel-2": {} }) });
    assert.throws(() => unknown.startFeatures({}), /feature monitor fills no slot of the page: side-panel-2/);

    const partial = featureSlots();
    partial.registerFeature({ feature: Feature.GROUPS, init: () => ({ [Slot.ADMIN_PAGES]: { show() {} } }) });
    assert.throws(() => partial.startFeatures({}), /feature groups fills slot admin-pages without hide, signedIn/);

    const twice = featureSlots();
    twice.registerFeature({ feature: Feature.GROUPS, init: () => ({ [Slot.ADMIN_PAGES]: adminPages() }) });
    twice.registerFeature({ feature: Feature.AUDIT, init: () => ({ [Slot.ADMIN_PAGES]: adminPages() }) });
    assert.throws(() => twice.startFeatures({}), /slot admin-pages is filled by groups and again by audit/);
  });
});
