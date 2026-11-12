// The replay harness of the SQL box's suggestions (docs/corpus-intelligence.md §6.7, §6.8): every slot a person
// filled, in time order, the ranking computed from earlier events only, and hit@1 / hit@3 per kind of slot, adding
// one tier or level at a time. The ranking is the page's own (src/page/domain/assist: roles, value index, slotRank),
// so what it measures is what the page does.
//
// The events are the log's shape (who, team, when, and per query the slots it filled: its table, the columns it
// filtered with their operators and values, its GROUP BY, its JOIN): a synthetic corpus for CI (`syntheticCorpus`,
// deterministic), or an export of the real log in the same shape.

import { columnRole, operatorOrder, rankByRole, SLOT_FACTORS, SLOT_LEVELS, slotRank } from "../../src/page/domain/assist/index.js";

/** A small deterministic generator (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, weights) => {
  const total = weights.reduce((n, [, w]) => n + w, 0);
  let x = r() * total;
  for (const [k, w] of weights) { x -= w; if (x <= 0) return k; }
  return weights[weights.length - 1][0];
};

/** The world the corpus queries: three tables, their columns' types and their values' shares (the data's level). */
export const WORLD = {
  ORDERS: {
    rows: 600000,
    columns: [
      { name: "ORDER_ID", type: "bigint", unique: true }, { name: "CUSTOMER_ID", type: "bigint" }, { name: "PRODUCT_ID", type: "bigint" },
      { name: "STATUS", type: "string", values: [["paid", 71], ["pending", 12], ["refunded", 9], ["cancelled", 5], ["on_hold", 3]] },
      { name: "REGION", type: "string", values: [["EU", 40], ["US", 35], ["APAC", 25]] },
      { name: "CHANNEL", type: "string", values: [["web", 60], ["store", 30], ["phone", 10]] },
      { name: "AMOUNT", type: "double", distinct: 50000 }, { name: "ORDERED_AT", type: "timestamp" },
    ],
  },
  CUSTOMERS: {
    rows: 40000,
    columns: [
      { name: "ID", type: "bigint", unique: true },
      { name: "COUNTRY", type: "string", values: [["FR", 30], ["PT", 20], ["DE", 20], ["ES", 15], ["CZ", 15]] },
      { name: "CITY", type: "string", values: [["Paris", 22], ["Lyon", 8], ["Porto", 12], ["Lisbon", 8], ["Berlin", 14], ["Munich", 6], ["Madrid", 10], ["Pamplona", 5], ["Prague", 15]] },
      { name: "TIER", type: "string", values: [["bronze", 60], ["silver", 30], ["gold", 10]] }, { name: "SIGNUP_DATE", type: "date" },
    ],
  },
  PRODUCTS: {
    rows: 5000,
    columns: [{ name: "PRODUCT_ID", type: "bigint", unique: true }, { name: "CATEGORY", type: "string", values: [["books", 40], ["toys", 30], ["garden", 30]] }, { name: "PRICE", type: "double", distinct: 3000 }],
  },
};
/** A city's country: what a scope (country = 'PT') narrows the cities to. */
const CITY_OF = { FR: ["Paris", "Lyon"], PT: ["Porto", "Lisbon"], DE: ["Berlin", "Munich"], ES: ["Madrid", "Pamplona"], CZ: ["Prague"] };
const JOINS = ["CUSTOMER_ID=ID", "PRODUCT_ID=PRODUCT_ID", "ID=ORDER_ID", "CUSTOMER_ID=PRODUCT_ID"];

/**
 * A synthetic corpus: `people` people in teams of `team`, each running about `queries` queries over 90 days. Teams
 * have habits (a table, a column filtered, a value, a grouping); people have their own on top, half of them a value
 * of their own. Deterministic for a seed.
 */
export function syntheticCorpus({ seed = 7, people = 40, team = 8, queries = 60 } = {}) {
  const r = rng(seed);
  const tables = Object.keys(WORLD);
  const cats = (t) => WORLD[t].columns.filter((c) => c.values);
  const habit = (t) => {
    const col = cats(t)[Math.floor(r() * cats(t).length)];
    return { table: t, col: col.name, value: col.values[Math.floor(r() * col.values.length)][0], group: cats(t)[Math.floor(r() * cats(t).length)].name };
  };
  const teams = Array.from({ length: Math.ceil(people / team) }, () => ({ fav: tables[Math.floor(r() * tables.length)], habits: Object.fromEntries(tables.map((t) => [t, habit(t)])) }));
  const persons = Array.from({ length: people }, (_x, i) => {
    const tm = Math.floor(i / team);
    const own = r() < 0.5 ? Object.fromEntries(tables.map((t) => [t, habit(t)])) : null;
    return { id: "p" + i, team: "t" + tm, fav: r() < 0.6 ? teams[tm].fav : tables[Math.floor(r() * tables.length)], own, tm };
  });
  const events = [];
  const t0 = Date.UTC(2026, 6, 1);
  for (const p of persons) {
    for (let k = 0; k < queries; k++) {
      const at = t0 + Math.floor(r() * 90 * 864e5);
      const T = pick(r, tables.map((t) => [t, t === p.fav ? 6 : 1]));
      const th = teams[p.tm].habits[T], oh = p.own && p.own[T];
      const filters = [];
      let scope = null;
      if (T === "CUSTOMERS" && r() < 0.4) {
        /* a city within a country: the scope narrows it */
        const country = pick(r, WORLD.CUSTOMERS.columns[1].values);
        scope = { column: "COUNTRY", value: country };
        const cities = CITY_OF[country];
        filters.push({ column: "COUNTRY", op: "=", value: country }, { column: "CITY", op: "=", value: cities[Math.floor(r() * cities.length)], scope });
      } else if (r() < (p.tm % 2 ? 0.95 : 0.55)) {
        const colName = r() < 0.75 ? (oh && r() < 0.6 ? oh.col : th.col) : pick(r, WORLD[T].columns.map((c) => [c.name, c.values ? 3 : 1]));
        const col = WORLD[T].columns.find((c) => c.name === colName);
        if (col.values) {
          const v = r() < 0.7 ? (oh && oh.col === colName && r() < 0.7 ? oh.value : th.col === colName ? th.value : pick(r, col.values)) : pick(r, col.values);
          filters.push({ column: colName, op: r() < 0.9 ? "=" : "IN", value: v });
        } else filters.push({ column: colName, op: r() < 0.7 ? ">=" : "BETWEEN", value: null });
      }
      const group = r() < 0.6 ? (r() < 0.7 ? (oh && r() < 0.5 ? oh.group : th.group) : pick(r, cats(T).map((c) => [c.name, 1]))) : null;
      const join = T === "ORDERS" && r() < 0.35 ? (r() < 0.65 ? JOINS[0] : JOINS[1]) : null;
      events.push({ who: p.id, team: p.team, at, table: T, filters, group, join });
    }
  }
  return events.sort((a, b) => a.at - b.at);
}

const HALF = 30 * 864e5;
/** A decayed count: the counts, each with the time it was last brought forward. */
function bump(m, key, at) {
  const had = m.get(key);
  if (!had) { m.set(key, { n: 1, at }); return; }
  had.n = had.n * 0.5 ** ((at - had.at) / HALF) + 1;
  had.at = at;
}
const asOf = (m, at, keys) => new Map(keys.map((k) => { const x = m.get(k); return [k, x ? x.n * 0.5 ** ((at - x.at) / HALF) : 0]; }));

/** What each kind of slot's candidates are, with the data's own score, for one query's slot. */
function candidatesOf(slot, ev, f, cfg) {
  const T = WORLD[ev.table];
  if (slot === "from") return Object.entries(WORLD).map(([k, t]) => ({ key: k, pData: cfg.data ? Math.log10(t.rows) : 1 }));
  const cols = T.columns.map((c) => ({ ...c, role: columnRole({ name: c.name, type: c.type, distinct: c.values ? c.values.length : c.distinct ?? null, rows: T.rows, unique: !!c.unique }) }));
  const byRole = (s) => (cfg.data ? rankByRole(cols, s) : cols).map((c, i, a) => ({ key: c.name, pData: a.length - i }));
  if (slot === "where-column") return byRole("where");
  if (slot === "group-by") return byRole("group-by");
  if (slot === "operator") {
    const c = cols.find((x) => x.name === f.column);
    const ops = cfg.data ? operatorOrder(c.role) : ["=", "<>", ">", ">=", "<", "<=", "BETWEEN", "IN", "IS NULL", "IS NOT NULL"];
    return ops.map((o, i, a) => ({ key: f.column + "|" + o, pData: a.length - i }));
  }
  if (slot === "value") {
    const c = cols.find((x) => x.name === f.column);
    let vals = c.values;
    if (cfg.scope && f.scope) vals = vals.filter(([v]) => (CITY_OF[f.scope.value] || []).includes(v));
    return vals.map(([v, w]) => ({ key: v, pData: cfg.data ? w : 1 }));
  }
  if (slot === "join") return JOINS.map((j, i) => ({ key: j, pData: cfg.data ? (i < 2 ? 2 : 1) : 1 }));
  /* the clause after FROM: the grammar's own order (the front-end offers WHERE first) */
  if (slot === "next-clause") return ["WHERE", "GROUP BY", "ORDER BY", "LIMIT", "END"].map((k, i) => ({ key: k, pData: 5 - i }));
  return [];
}

/**
 * Replays the corpus under each configuration: `levels` (which of enterprise, team, user), `data` (the data's level:
 * roles, shares; off is the schema's order), `scope` (values in scope), `co` (co-occurrence with the query's table).
 * Shared levels count a value only once `floor` distinct people chose it. Returns per configuration and kind of
 * slot { n, hit1, hit3 }, and the ranking's time per slot.
 */
export function replay(events, configs, { floor = 5 } = {}) {
  const out = {};
  let ms = 0, calls = 0;
  for (const [name, base] of Object.entries(configs)) {
    const user = new Map(), team = new Map(), ent = new Map(), people = new Map(), co = new Map(), coAll = new Map();
    const res = {};
    const hit = (slot, ranked, truth) => {
      if (!res[slot]) res[slot] = { n: 0, hit1: 0, hit3: 0 };
      const r = res[slot];
      r.n++;
      const at = ranked.findIndex((x) => x.key === truth);
      if (at === 0) r.hit1++;
      if (at >= 0 && at < 3) r.hit3++;
    };
    for (const ev of events) {
      const slots = [["from", null, ev.table], ["next-clause", null, ev.filters.length ? "WHERE" : ev.group ? "GROUP BY" : "END"]];
      for (const f of ev.filters) {
        slots.push(["where-column", f, f.column], ["operator", f, f.column + "|" + f.op]);
        if (f.value !== null) slots.push(["value", f, f.value]);
      }
      if (ev.group) slots.push(["group-by", null, ev.group]);
      if (ev.join) slots.push(["join", null, ev.join]);
      for (const [slot, f, truth] of slots) {
        const cfg = base.perSlot ? { data: true, ...base.perSlot(slot) } : base;
        const cands = candidatesOf(slot, ev, f, cfg);
        const ns = slot === "value" ? ev.table + "." + f.column : slot === "from" ? "" : ev.table;
        const key = (k) => slot + "\u0001" + ns + "\u0001" + k;
        const keys = cands.map((c) => key(c.key));
        const shared = (m) => {
          const got = asOf(m, ev.at, keys);
          /* the floor: a value is shared only once enough distinct people chose it */
          if (slot === "value") for (const k of keys) if ((people.get(k) || new Set()).size < floor) got.set(k, 0);
          return new Map(cands.map((c) => [c.key, got.get(key(c.key))]));
        };
        const counts = {
          enterprise: cfg.levels.includes("enterprise") ? shared(ent) : undefined,
          team: cfg.levels.includes("team") ? shared(team.get(ev.team) || new Map()) : undefined,
          user: cfg.levels.includes("user") ? new Map(cands.map((c) => [c.key, asOf(user.get(ev.who) || new Map(), ev.at, [key(c.key)]).get(key(c.key))])) : undefined,
        };
        const factors = [];
        if (cfg.co && (slot === "where-column" || slot === "group-by")) {
          const mine = co.get(ev.who + "\u0001" + ev.table) || new Map(), all = coAll.get(ev.who) || new Map();
          const tot = [...mine.values()].reduce((a, b) => a + b, 0), totAll = [...all.values()].reduce((a, b) => a + b, 0);
          if (tot > 0) factors.push(new Map(cands.map((c) => [c.key, Math.min(3, Math.max(0.5, ((mine.get(slot + c.key) || 0) + 1) / (tot + cands.length) / (((all.get(slot + c.key) || 0) + 1) / (totAll + cands.length))))])));
        }
        const t = performance.now();
        const ranked = slotRank(cands, counts, { levels: ["enterprise", "team", "user"].filter((l) => cfg.levels.includes(l)), factors });
        ms += performance.now() - t;
        calls++;
        hit(slot, ranked, truth);
      }
      /* then what this query chose joins the history, for the queries after it */
      for (const [slot, f, truth] of slots) {
        const ns = slot === "value" ? ev.table + "." + f.column : slot === "from" ? "" : ev.table;
        const k = slot + "\u0001" + ns + "\u0001" + truth;
        if (!user.has(ev.who)) user.set(ev.who, new Map());
        bump(user.get(ev.who), k, ev.at);
        if (!team.has(ev.team)) team.set(ev.team, new Map());
        bump(team.get(ev.team), k, ev.at);
        bump(ent, k, ev.at);
        if (!people.has(k)) people.set(k, new Set());
        people.get(k).add(ev.who);
        if (slot === "where-column" || slot === "group-by") {
          const ck = ev.who + "\u0001" + ev.table;
          if (!co.has(ck)) co.set(ck, new Map());
          co.get(ck).set(slot + truth, (co.get(ck).get(slot + truth) || 0) + 1);
          if (!coAll.has(ev.who)) coAll.set(ev.who, new Map());
          coAll.get(ev.who).set(slot + truth, (coAll.get(ev.who).get(slot + truth) || 0) + 1);
        }
      }
    }
    out[name] = res;
  }
  return { results: out, msPerSlot: calls ? ms / calls : 0, queries: replayQueries(events) };
}

/**
 * Whole queries: after FROM <table>, the person's earlier queries over that table (their filters, values,
 * grouping and join), most run first by decayed count, as the page offers them; hit@1 and hit@3 against the query
 * they then ran, near-duplicates (the same structure and values) collapsed into one. A query with no earlier one
 * of the person's over its table counts as a miss.
 */
export function replayQueries(events) {
  const mine = new Map();
  const res = { n: 0, hit1: 0, hit3: 0, withHistory: 0 };
  for (const ev of events) {
    const key = JSON.stringify([ev.filters.map((f) => [f.column, f.op, f.value]), ev.group, ev.join]);
    const k = ev.who + "\u0001" + ev.table;
    const m = mine.get(k) || new Map();
    const cands = [...m.keys()].map((q) => ({ key: q, pData: 1 }));
    const counts = { user: asOf(m, ev.at, [...m.keys()]) };
    const ranked = cands.length ? slotRank(cands, counts, { levels: ["user"] }) : [];
    res.n++;
    if (cands.length) res.withHistory++;
    const at = ranked.findIndex((x) => x.key === key);
    if (at === 0) res.hit1++;
    if (at >= 0 && at < 3) res.hit3++;
    bump(m, key, ev.at);
    mine.set(k, m);
  }
  return res;
}

/** The configurations, each adding one tier or level to the one before it. */
export const REPLAY_STEPS = [
  ["schema order", { levels: [], data: false }],
  ["data (roles, shares)", { levels: [], data: true }],
  ["+ scope", { levels: [], data: true, scope: true }],
  ["+ everyone", { levels: ["enterprise"], data: true, scope: true }],
  ["+ team", { levels: ["enterprise", "team"], data: true, scope: true }],
  ["+ person", { levels: ["enterprise", "team", "user"], data: true, scope: true }],
  ["+ co-occurrence", { levels: ["enterprise", "team", "user"], data: true, scope: true, co: true }],
];
/** What the page runs: per kind of slot, only the levels and factors the steps above showed to help (SLOT_LEVELS, SLOT_FACTORS). */
export const REPLAY_KEPT = ["kept per slot (the page)", {
  perSlot: (slot) => ({ levels: SLOT_LEVELS[slot] || [], scope: (SLOT_FACTORS[slot] || []).includes("scope"), co: (SLOT_FACTORS[slot] || []).includes("co") }),
}];

/**
 * What each kind of slot keeps: a level or factor is kept for a kind of slot only when adding it raised hit@1 or hit@3
 * by at least `margin` (points of a percent) over the step before it, and the levels a slot keeps are judged against
 * the step before each. Returns { levels: { slot: [...] }, factors: { slot: [...] } }.
 */
export function keptBy(results, margin = 0.5) {
  const pct = (r) => (r ? [(100 * r.hit1) / r.n, (100 * r.hit3) / r.n] : [0, 0]);
  const levels = {}, factors = {};
  const slots = Object.keys(results[REPLAY_STEPS[0][0]]);
  for (const slot of slots) {
    for (let i = 2; i < REPLAY_STEPS.length; i++) {
      const [name, cfg] = REPLAY_STEPS[i], [prev, before] = REPLAY_STEPS[i - 1];
      const [a1, a3] = pct(results[prev][slot]), [b1, b3] = pct(results[name][slot]);
      if (b1 - a1 < margin && b3 - a3 < margin) continue;
      const into = (o, v) => { if (!o[slot]) o[slot] = []; o[slot].push(v); };
      if (name === "+ scope") into(factors, "scope");
      else if (name === "+ co-occurrence") into(factors, "co");
      else into(levels, cfg.levels.find((l) => !before.levels.includes(l)));
    }
  }
  return { levels, factors };
}
