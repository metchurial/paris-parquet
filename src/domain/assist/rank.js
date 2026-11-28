// Every slot ranked by the person, their team, everyone, then the data (docs/corpus-intelligence.md §6.7):
//
//   P_ent(v)  = ( n_ent(v)  + α_e · P_data(v) ) / ( n_ent  + α_e )
//   P_team(v) = ( n_team(v) + α_t · P_ent(v)  ) / ( n_team + α_t )
//   P_user(v) = ( n_user(v) + α_u · P_team(v) ) / ( n_user + α_u )
//
// hierarchical Dirichlet smoothing over decayed counts, each α the Witten–Bell one (the distinct candidates the level
// has seen in the slot): a level with little evidence leans on the one below, and with no history anywhere the ranking
// is the data's. Context multiplies on top (`factors`, each 1 when it has nothing to say). Which levels a kind of slot
// uses is what the replay harness (tools/assist/replay.mjs) measured to help it: SLOT_LEVELS.

/** The levels each kind of slot keeps, as measured by the replay (docs/sql-input-assistance.md, "Measured"). */
export const SLOT_LEVELS = {
  from: ["enterprise", "team", "user"],
  "next-clause": ["enterprise"],
  "where-column": ["enterprise", "team"],
  operator: [],
  value: ["enterprise", "team"],
  "group-by": ["enterprise", "team"],
  join: [],
};
/** The context factors each kind of slot keeps, as measured by the replay: co-occurrence with the query's table adds
 *  nothing once the counts are kept per table, so no slot keeps it. */
export const SLOT_FACTORS = { value: ["scope"] };

/**
 * The candidates of one slot ranked: each `{ key, pData }` (the data's share or score, any scale), the levels' counts
 * `{ enterprise, team, user }` (Maps of key -> decayed count, for this slot only), the levels to use, bottom up, and
 * the context `factors` (key -> multiplier). Best first, each with `p` (P_user), `score` (p times the factors), `n`
 * (the person's own count and the slot's total, for the line) and `led` (the level that moved it most).
 * @param {{ key: string, pData: number }[]} cands
 * @param {{ enterprise?: Map<string, number>, team?: Map<string, number>, user?: Map<string, number> }} counts
 * @param {{ levels?: string[], factors?: Map<string, number>[] }} [options]
 */
export function slotRank(cands, counts, options = {}) {
  const levels = options.levels || ["enterprise", "team", "user"];
  const sum = cands.reduce((n, c) => n + Math.max(0, c.pData || 0), 0);
  let p = new Map(cands.map((c) => [c.key, sum > 0 ? Math.max(0, c.pData || 0) / sum : 1 / Math.max(1, cands.length)]));
  const data = new Map(p);
  const moved = new Map();
  for (const level of levels) {
    const m = counts[level];
    if (!m || !m.size) continue;
    let n = 0, seen = 0;
    for (const c of cands) { const x = m.get(c.key) || 0; n += x; if (x > 0) seen++; }
    if (n <= 0) continue;
    const alpha = Math.max(1, seen);
    const next = new Map();
    for (const c of cands) {
      const v = ((m.get(c.key) || 0) + alpha * p.get(c.key)) / (n + alpha);
      next.set(c.key, v);
      const gain = v - p.get(c.key);
      if (!moved.has(c.key) || gain > moved.get(c.key).gain) moved.set(c.key, { level, gain });
    }
    p = next;
  }
  const userTotal = counts.user ? cands.reduce((n, c) => n + (counts.user.get(c.key) || 0), 0) : 0;
  const out = cands.map((c, i) => {
    let f = 1;
    for (const fm of options.factors || []) f *= fm.get(c.key) ?? 1;
    const led = moved.get(c.key);
    return { ...c, i, p: p.get(c.key), data: data.get(c.key), score: p.get(c.key) * f, n: { user: counts.user ? counts.user.get(c.key) || 0 : 0, userTotal }, led: led && led.gain > 0 ? led.level : "data" };
  });
  return out.sort((a, b) => b.score - a.score || a.i - b.i);
}

/** Clearly ahead: the first scores at least `ratio` times the second (or there is no second), quiet otherwise. */
export function clearlyAhead(ranked, ratio = 2) {
  if (!ranked.length) return false;
  return ranked.length === 1 || ranked[0].score >= ratio * ranked[1].score;
}

/** The line's words for what history says of a candidate: `you chose it 12 of your last 14 times`, or the team's. */
export function historyWords(r) {
  if (r.led === "user" && r.n.user >= 1) return "you chose it " + Math.round(r.n.user) + " of your last " + Math.max(1, Math.round(r.n.userTotal)) + " times";
  if (r.led === "team") return "your team's usual";
  if (r.led === "enterprise") return "what most people choose";
  return "";
}

/**
 * The slot counts in a person's served history, by the facts they come from (the backend's per-slot counts): what each kind of slot
 * counts, keyed as the page's candidates are (upper-case names, as the facts write them).
 * @param {[string, number][]} facts
 */
export function slotCounts(facts) {
  const out = { from: new Map(), "next-clause": new Map(), "where-column": new Map(), operator: new Map(), "group-by": new Map(), join: new Map() };
  const add = (m, k, n) => m.set(k, (m.get(k) || 0) + n);
  for (const [f, n] of facts || []) {
    const parts = String(f).split("|");
    if (parts[0] === "TBL") add(out.from, parts[2], n);
    else if (parts[0] === "PRED" && parts[1] !== "EXPR" && parts[1] !== "SUBQUERY") {
      const col = parts[1].split(".").pop();
      add(out["where-column"], col, n);
      add(out.operator, col + "|" + parts[2], n);
    } else if (parts[0] === "GROUPBY") add(out["group-by"], parts[1].split(".").pop(), n);
    else if (parts[0] === "REL") add(out.join, [parts[2].split(".").pop(), parts[3].split(".").pop()].sort().join("="), n);
    else if (parts[0] === "CLAUSE") add(out["next-clause"], parts[1], n);
  }
  return out;
}
