// A SQL's plan as the left panel draws it under the SQL: which of its texts the plan is of (the one last run on this
// page, or its latest committed version), the plan's parts as the Derive tree lists a derived table's, and where the
// part picked, its upstream and its downstream are in that text.

import { sqlLineageOf, sqlPlanTree } from "./lineage.js";

/**
 * Where the text a SQL's plan is drawn from comes from.
 * @enum {string}
 */
export const SqlPlanFrom = Object.freeze({ RUN: "run", COMMIT: "commit" });

/**
 * Returns the text a SQL's plan is drawn from, or null when the SQL has none to draw (never run here, never
 * committed). The text equal to the SQL's text now wins; otherwise the text last run on this page, else the latest
 * committed version, marked `stale` since the SQL was edited after it. A committed version whose text is still being
 * read has `text` null and is not stale yet.
 * @param {{ now: string | null, ran?: string | null, committed?: { version: number, text: string | null } | null }} sql
 *   `now` the SQL's text now (null when this page does not have it), `ran` the text last run on this page, `committed`
 *   its latest version
 * @returns {{ text: string | null, from: string, version: number, stale: boolean } | null}
 */
export function sqlPlanSource({ now, ran = null, committed = null }) {
  const run = typeof ran === "string" ? ran : null;
  const commit = committed && committed.version > 0 ? committed : null;
  if (run === null && !commit) return null;
  const of = (from) => (from === SqlPlanFrom.RUN
    ? { text: run, from, version: 0 }
    : { text: commit.text, from, version: commit.version });
  const known = typeof now === "string";
  if (known && run === now) return { ...of(SqlPlanFrom.RUN), stale: false };
  if (known && commit && commit.text === now) return { ...of(SqlPlanFrom.COMMIT), stale: false };
  const pick = of(run !== null ? SqlPlanFrom.RUN : SqlPlanFrom.COMMIT);
  return { ...pick, stale: known && pick.text !== null && pick.text !== now };
}

/**
 * Returns a plan's parts as the Derive tree lists a derived table's: each statement's result at the top, under each
 * part the parts it reads; a part read twice is whole under its first reader only, and no table has a row. `kids` is
 * how many rows are directly under the row.
 * @param {{ nodes: any[] }} plan a plan outline (sqlPlanOf)
 * @returns {{ id: string, kind: string, name: string, depth: number, parent: string | null, kids: number }[]}
 */
export function sqlPlanParts(plan) {
  const byId = new Map(plan.nodes.map((n) => [n.id, n]));
  const rows = [];
  for (const r of sqlPlanTree(plan)) {
    const n = byId.get(r.id);
    if (r.dup || n.kind === "table") continue;
    rows.push({ id: n.id, kind: n.kind, name: n.name, depth: r.depth, parent: r.parent, kids: 0 });
  }
  const at = new Map(rows.map((r) => [r.id, r]));
  for (const r of rows) if (r.parent !== null && at.has(r.parent)) at.get(r.parent).kids++;
  return rows;
}

/**
 * Returns the lineage of a plan's part among its parts (no table): the parts it reads, all the way (`up`), and the
 * parts that read it, up to the result (`down`). Null for a result, a table or a part the plan does not have: a result
 * reads every part, so marking them would say nothing.
 * @param {{ nodes: any[] }} plan a plan outline (sqlPlanOf)
 * @param {string | null} id the part picked
 * @returns {{ up: Set<string>, down: Set<string> } | null}
 */
export function sqlPlanPartLineage(plan, id) {
  const n = id === null ? null : plan.nodes.find((x) => x.id === id);
  if (!n || n.kind === "result" || n.kind === "table") return null;
  const parts = plan.nodes.filter((x) => x.kind !== "table"), ids = new Set(parts.map((x) => x.id));
  return sqlLineageOf(new Map(parts.map((x) => [x.id, x.reads.map((r) => r.id).filter((r) => ids.has(r))])), id);
}

/**
 * Returns where a plan's part picked is in the text the plan is of, and where its upstream and downstream parts are:
 * [from, to) offsets, as the plan outline has them (a CTE its body, a derived table or a subquery its parentheses, a
 * result its statement's own query after its CTEs). All empty when nothing is picked.
 * @param {{ nodes: any[] }} plan a plan outline (sqlPlanOf)
 * @param {string | null} id the part picked
 * @returns {{ focus: [number, number][], up: [number, number][], down: [number, number][] }}
 */
export function sqlPlanSpans(plan, id) {
  const byId = new Map(plan.nodes.map((n) => [n.id, n]));
  const n = id === null ? null : byId.get(id);
  if (!n) return { focus: [], up: [], down: [] };
  const lin = sqlPlanPartLineage(plan, id);
  const spans = (ids) => [...ids].flatMap((x) => byId.get(x)?.spans || []);
  return { focus: n.spans || [], up: lin ? spans(lin.up) : [], down: lin ? spans(lin.down) : [] };
}
