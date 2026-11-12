// The in-memory table store (P11, decision 5) against the read rule, over generated tables (tests/support/table-store-runs.mjs):
// after every commit that applied, the read rule over the store's state gives the rows of the serial order of the
// commits that applied, and a commit that did not apply changed nothing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryTableStore } from "../../../../../src/page/infrastructure/lake-catalog/index.js";
import { generatedRun } from "../../../../support/table-store-runs.mjs";

const enc = new TextEncoder(), dec = new TextDecoder();

describe("the in-memory table store against the read rule", () => {
  it("over generated tables with interleaved writers, every applied commit is serial and every lost one changes nothing", async (t) => {
    const total = { applied: 0, lost: 0, moved: 0, gone: 0, duplicate: 0, dangling: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const { counts: c } = await generatedRun({ store: memoryTableStore(), namespace: "ns", table: "t", seed });
      for (const k of Object.keys(total)) total[k] += c[k];
    }
    /* every way to lose happens, so each check is exercised */
    for (const k of ["moved", "gone", "duplicate", "dangling"]) assert.ok(total[k] > 0, `no commit was lost as ${k}: ${JSON.stringify(total)}`);
    t.diagnostic(JSON.stringify(total));
  });

  it("reads the pointer and the inline part together, and refuses a namespace it may not write", async () => {
    const store = memoryTableStore({ readOnly: ["ro"] });
    await store.createTable("ns", "t", "m0");
    await store.createTable("ro", "t", "m0");
    const added = await store.commit("ns", "t", { addRows: [{ schemaId: 0, record: enc.encode("a") }] });
    assert.deepEqual(added, { committed: true, rowIds: ["1"], version: 1 });
    assert.equal(await store.swap("ns", "t", "m0", "m1"), true);
    assert.equal(await store.swap("ns", "t", "m0", "m2"), false);
    const read = await store.read("ns", "t");
    assert.deepEqual(read?.pointer, { namespace: "ns", table: "t", metadataLocation: "m1", previousMetadataLocation: "m0" });
    assert.deepEqual(read?.inline.rows.map((r) => [r.id, dec.decode(r.record)]), [["1", "a"]]);
    assert.equal(await store.read("ns", "nope"), null);
    await assert.rejects(store.commit("ns", "nope", { addRows: [] }), { code: "missing" });
    await assert.rejects(store.commit("ro", "t", { addRows: [] }), { code: "refused" });
    assert.deepEqual(await store.listTables("ro"), ["t"]);
  });
});
