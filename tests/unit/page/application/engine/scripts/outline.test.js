// One plan outline for the workbench's Derive tree and the repository page's Plan (domain/sql/lineage.js sqlPlanOf):
// every TPC-DS query run by the page's engine over the TPC-DS example's tables (the `@paris::examples::tpc-ds::generate`
// command's 24 tables, made once), and for each:
// - every part the plan executor made (a CTE, a derived table, a subquery) is an outline node made from the same model
//   node, of the same kind and name, and the Derive tree's parts (scPartTree) are exactly the parts the run made;
// - the Derive tree is the repository page's Plan tree (sqlPlanTree over the same outline) restricted to its parts:
//   the same kinds, names, nesting and reads;
// - each part's text in the script (scPartText) is its outline body, which reads back as the part's own query.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { newSession, runScript, scPartText, scPartTree } from "../../../../../../src/page/application/engine/scripts/script.js";
import { expandExampleLines } from "../../../../../../src/page/application/examples/commands.js";
import { TPCDS_QUERIES } from "../../../../../../src/page/application/examples/tpcds-queries.js";
import { sqlPlanOf, sqlPlanTree } from "../../../../../../src/page/domain/sql/index.js";
import { loadMetchurial } from "../../../../../conformance/lib.mjs";

const lib = loadMetchurial();
const print = (m) => lib.printModel(m, "postgres", { pretty: false }).text;

describe("the plan outline, the workbench's Derive tree and the repository page's Plan, over every TPC-DS query", () => {
  const session = newSession({ dialect: "postgres", sources: [] });
  before(async () => {
    await runScript(expandExampleLines("-- @paris::examples::tpc-ds::generate\n"), { dialect: "postgres", session, lib, seed: 1 });
  });
  it("matches every part the engine made to the outline, and draws the Derive tree as the Plan's tree", { timeout: 120000 }, async () => {
    let parts = 0;
    for (const [i, q] of TPCDS_QUERIES.entries()) {
      const label = "query " + (i + 1);
      const run = await runScript(q, { dialect: "postgres", session, lib, seed: 1 });
      const st = run.statements.filter((s) => s.report).at(-1);
      assert.equal(st.status, "done", label);
      const madeAll = [];
      const walk = (ns) => { for (const m of ns) { if (m.rows !== null && m.rows !== undefined) madeAll.push(m); walk(m.children || []); } };
      walk(st.report.intermediates);
      const plan = sqlPlanOf([st], q);
      for (const m of madeAll) {
        const o = m.origin || {};
        const node = plan.nodes.find((n) => n.origin && n.origin === (o.def || o.from || o.holder));
        assert.ok(node, label + ": the engine's " + m.kind + " " + m.name + " is in the outline");
        assert.equal(node.kind, m.kind, label);
        if (m.name) assert.equal(node.name, m.name, label);
        const where = scPartText(q, st, m);
        assert.deepEqual([where.at, where.at + where.text.length], node.body, label + ": " + m.kind + " " + m.name + "'s text is its outline body");
        assert.equal(print(lib.buildModels(where.text, { dialect: "postgres", diagnostics: false }).statements[0].model), print((o.def || o.from || o.holder).query), label + ": its text reads as its query");
      }
      const tree = scPartTree(q, st);
      assert.deepEqual(tree.map((p) => p.made).sort((a, b) => a.path.localeCompare(b.path)), [...madeAll].sort((a, b) => a.path.localeCompare(b.path)), label + ": the Derive tree lists the parts the run made");
      /* the Plan's tree, its parts only (a table, a result, a row that says "above" are the Plan's alone) */
      const byId = new Map(plan.nodes.map((n) => [n.id, n]));
      const planRows = sqlPlanTree(plan).filter((r) => !r.dup && !["table", "result"].includes(byId.get(r.id).kind));
      const shape = (rows) => rows.map((r) => "  ".repeat(r.depth) + r.kind + " " + r.name + " ← " + r.reads.join(", "));
      const parentPart = (r) => { let p = r.parent; while (p && ["table", "result"].includes(byId.get(p).kind)) p = null; return p; };
      const planShape = shape(planRows.map((r) => ({ depth: r.depth, kind: byId.get(r.id).kind, name: byId.get(r.id).name,
        reads: byId.get(r.id).reads.map((x) => byId.get(x.id)).filter((x) => !["table", "result"].includes(x.kind) && !planRows.some((c) => c.id === x.id && parentPart(c) === r.id)).map((x) => x.name) })));
      const treeShape = shape(tree.map((p) => ({ depth: p.depth, kind: p.node.kind, name: p.node.name, reads: p.reads.map((k) => tree[k].node.name) })));
      assert.deepEqual(treeShape, planShape, label + ": the Derive tree is the Plan's tree");
      parts += tree.length;
    }
    assert.ok(parts > 150, "the queries' parts: " + parts);
  });
});
