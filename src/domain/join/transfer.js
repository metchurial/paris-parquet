// Predicate transfer between join inputs (the key-first memo, phase K item 4): which input sends its key filter
// to which, and when to stop. Robust Predicate Transfer (SIGMOD 2025) roots a spanning tree of the join graph at the
// largest input (LargestRoot), sends filters from the leaves up to the root (forward), then from the root back down
// (backward): on an acyclic join that leaves every input holding only rows that take part in the result. Look-ahead
// Information Passing (PVLDB 2017) measures the first morsels a filter is tested on and drops a filter that keeps more
// than 90% of them, which costs a test per row and saves nothing.

/** A filter that keeps more than this share of the first rows it was tested on is abandoned. */
export const LIP_PASS_LIMIT = 0.9;
/** Rows a filter is tested on before it may be abandoned. */
export const LIP_FIRST_ROWS = 65536;

/**
 * The transfer plan of a join graph.
 * @param {{id: string, rows: number}[]} inputs
 * @param {{a: string, b: string, preserves?: string[]}[]} edges each join between two inputs; `preserves` names the
 *   inputs an outer join keeps whole (LEFT keeps a, RIGHT b, FULL both): no filter may reduce those
 * @returns {{root: string, tree: {a: string, b: string}[], forward: {from: string, to: string}[], backward: {from: string, to: string}[]}}
 *   the steps in order; a step sends `from`'s surviving keys as a filter that `to`'s rows are tested against
 */
export function transferPlan(inputs, edges) {
  if (!inputs.length) return { root: null, tree: [], forward: [], backward: [] };
  const root = inputs.reduce((m, x) => (x.rows > m.rows ? x : m), inputs[0]).id;
  const rowsOf = new Map(inputs.map((x) => [x.id, x.rows]));
  const adj = new Map(inputs.map((x) => [x.id, []]));
  for (const e of edges) {
    if (!adj.has(e.a) || !adj.has(e.b)) continue;
    adj.get(e.a).push({ to: e.b, edge: e });
    adj.get(e.b).push({ to: e.a, edge: e });
  }
  /* breadth-first from the root, the larger neighbour first: a cycle's extra edge is left out of the tree, and the
     tree's edges go to inputs whose filters cut the most */
  const parent = new Map([[root, null]]), order = [root], tree = [];
  for (let at = 0; at < order.length; at++) {
    const x = order[at];
    const next = adj.get(x).slice().sort((p, q) => rowsOf.get(q.to) - rowsOf.get(p.to));
    for (const n of next) {
      if (parent.has(n.to)) continue;
      parent.set(n.to, { id: x, edge: n.edge });
      order.push(n.to);
      tree.push({ a: x, b: n.to });
    }
  }
  const reducible = (to, edge) => !(edge.preserves || []).includes(to);
  const forward = [], backward = [];
  /* forward: deepest first, each input to its parent once it has heard from its own children */
  for (let at = order.length - 1; at > 0; at--) {
    const x = order[at], p = parent.get(x);
    if (reducible(p.id, p.edge)) forward.push({ from: x, to: p.id });
  }
  /* backward: from the root down, each input to its children */
  for (let at = 1; at < order.length; at++) {
    const x = order[at], p = parent.get(x);
    if (reducible(x, p.edge)) backward.push({ from: p.id, to: x });
  }
  return { root, tree, forward, backward };
}

/**
 * Whether a filter is still worth testing, from what it did to the rows tested so far.
 * @param {number} tested
 * @param {number} passed
 * @returns {boolean} false once at least LIP_FIRST_ROWS were tested and more than LIP_PASS_LIMIT of them passed
 */
export function transferPays(tested, passed) {
  return tested < LIP_FIRST_ROWS || passed <= tested * LIP_PASS_LIMIT;
}
