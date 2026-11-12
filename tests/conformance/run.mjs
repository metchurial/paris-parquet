#!/usr/bin/env node
/**
 * The conformance runner: every statement of the corpus goes through the page's `runScript` and ends in
 * exactly one outcome against its recorded oracle answer:
 *
 *   match     the result equals the golden under the comparison rules in lib.mjs (or the oracle raised and so did we)
 *   refused   the engine named a construct and ran nothing, or skipped a statement kind by name (coverage, not accuracy)
 *   not-run   an earlier statement of the script stopped the run, or left a table this one reads other than PostgreSQL did
 *   mismatch  ran, and the answer differs (a silent wrong answer: a P0 bug)
 *   crash     ran and threw, or the runner could not pair the statement with the engine's split
 *
 *   node tests/conformance/run.mjs [--set core-pg|tpcds-pg|examples-tpcds-pg|regress-pg|all] [--filter <substring of file name>]
 *                                  [--scoreboard] [--strict] [--verbose]
 *
 * --scoreboard rewrites docs/sql-scoreboard.md; --strict exits 1 on any mismatch or crash not listed with its reason (LISTED; the CI gate).
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newSession, runScript } from "../../src/page/application/engine/scripts/script.js";
import { expandExampleLines } from "../../src/page/application/examples/commands.js";
import { readDataset } from "../../src/page/infrastructure/sources/dataset.js";
import { compareResult, loadMetchurial, normalizeSql, orderDependentLimit, orderDependentRows, orderMode, parseGolden, pct, selectAliases, splitSqlRanges, statementFeatures, wilson } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..", "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const wantSet = opt("--set", "all"), filter = opt("--filter", ""), scoreboard = args.includes("--scoreboard"), strict = args.includes("--strict"), verbose = args.includes("--verbose");

const TPCDS_DIR = process.env.TPCDS_DIR || "/tmp/fx/tpcds/sf1";
/* the page's 512 MB budget refuses most of sf=1 up front (the dry run adds up every intermediate); these sets measure
   the answers, so they run with 6 GB (and need `node --max-old-space-size=12288`); the budget's own refusals are measured by tests/stress/tpcds.mjs */
const TPCDS_BUDGET = 6 * 1024 * 1024 * 1024;

/* Every set is PostgreSQL text with answers recorded from PostgreSQL 18.6 (tools/oracles/record-oracle.mjs --postgres; README.md),
   in a database whose text order is by code point (COLLATE "C"), session time zone UTC. */
const SETS = [
  { name: "core-pg", dialect: "postgres", inputs: path.join(here, "core-pg"), results: path.join(here, "core-pg", "results"), timeZone: "UTC", source: "our portable statements in PostgreSQL text, recorded from PostgreSQL 18.6" },
  /* TPC-DS sf=1 (the 24 tables as parquet files, opened with the page's own reader). The data is not committed:
     `python3 tests/support/tpcds.py /tmp/fx/tpcds --sf 1` writes it (TPCDS_DIR to point elsewhere); without it the set
     is skipped and says so. */
  { name: "tpcds-pg", dialect: "postgres", inputs: path.join(here, "tpcds-pg"), results: path.join(here, "tpcds-pg", "results"), timeZone: "UTC", tables: TPCDS_DIR, budget: TPCDS_BUDGET, source: "TPC-DS sf=1, recorded from PostgreSQL 18.6 over the same data" },
  { name: "examples-tpcds-pg", dialect: "postgres", inputs: path.join(here, "examples-tpcds-pg"), results: path.join(here, "examples-tpcds-pg", "results"), timeZone: "UTC", source: "the page's TPC-DS example in PostgreSQL text, recorded from PostgreSQL 18.6" },
  { name: "regress-pg", dialect: "postgres", inputs: path.join(here, "regress-pg"), results: path.join(here, "regress-pg", "results"), timeZone: "UTC", source: "cases ported from PostgreSQL 18.6's regression suite, recorded from PostgreSQL 18.6" },
];
const lib = loadMetchurial();
const FROZEN_NOW = "2026-01-02T03:04:05.678Z";
const OUTCOMES = ["match", "refused", "not-run", "mismatch", "crash"];


/* where a statement's own text starts in its range, past the blank lines and comments before it (a short statement
   after a longer comment has the comment at its middle) */
function bodyStart(text, [a, b]) {
  let i = a;
  for (;;) {
    while (i < b && /\s/.test(text[i])) i++;
    if (text.startsWith("--", i)) { while (i < b && text[i] !== "\n") i++; continue; }
    if (text.startsWith("/*", i)) { const e = text.indexOf("*/", i + 2); i = e < 0 || e + 2 > b ? b : e + 2; continue; }
    return i;
  }
}

/**
 * Pairs the golden cases with the engine's statements. A golden is first matched to the input's own statement
 * (by normalized text, then by position), which gives it a text range; the engine statement whose range covers
 * that position is its partner. So an engine that answers one statement for the whole script (a refusal of the
 * lot) is paired with every golden, and an engine that splits as the corpus does is paired one to one.
 */
function pairStatements(cases, statements, inputText) {
  const inputs = splitSqlRanges(inputText, "postgres");
  const byText = new Map();
  inputs.forEach((s, i) => { const k = normalizeSql(s.text); if (!byText.has(k)) byText.set(k, []); byText.get(k).push(i); });
  const used = new Uint8Array(inputs.length), at = new Array(cases.length).fill(-1);
  cases.forEach((c, ci) => {
    const list = byText.get(normalizeSql(c.sql));
    if (list) for (const i of list) if (!used[i]) { used[i] = 1; at[ci] = i; break; }
  });
  let cursor = 0;
  cases.forEach((_c, ci) => {
    if (at[ci] >= 0) return;
    while (cursor < inputs.length && used[cursor]) cursor++;
    if (cursor < inputs.length) { used[cursor] = 1; at[ci] = cursor++; }
  });
  return at.map((i) => {
    if (i < 0) return -1;
    const pos = bodyStart(inputText, inputs[i].range);
    let best = -1;
    statements.forEach((s, k) => { const r = s.range || [0, 0]; if (pos >= r[0] && pos < r[1]) best = k; });
    if (best < 0) statements.forEach((s, k) => { if (normalizeSql(s.text || "") === normalizeSql(inputs[i].text)) best = k; });
    return best;
  });
}

/** An `--IMPORT other.sql.inc` line inlines that file: regress-pg's shared tables (setup/tables.sql.inc). */
function withImports(text, dir) {
  return text.replace(/^--IMPORT (\S+)\s*$/gm, (_m, name) => {
    const p = path.join(dir, name);
    return existsSync(p) ? withImports(readFileSync(p, "utf-8"), dir) : "";
  });
}

function classify(golden, stmt) {
  if (!stmt) return { outcome: "crash", why: "the engine's split has no statement for this golden" };
  const status = stmt.status;
  if (status === "not-run") return { outcome: "not-run", why: "an earlier statement stopped the script" };
  if (status === "refused") return { outcome: "refused", why: (stmt.unsupported || []).map((u) => u.construct + (u.why ? " (" + u.why + ")" : "")).join("; ") || "refused without a reason" };
  /* a statement the engine deliberately does not run (SET, DESCRIBE, CACHE, ...) is a refusal by name, not a crash */
  if (status === "skipped") return { outcome: "refused", why: (stmt.unsupported || []).map((u) => u.construct).join("; ") || (stmt.note || "skipped by the engine") };
  if (golden.error) {
    if (status === "failed") return { outcome: "match", why: "the oracle raised too: " + golden.error };
    return { outcome: "mismatch", why: "ran and gave " + (stmt.rows ?? "?") + " rows, but the oracle raised: " + golden.error };
  }
  if (status === "failed") return { outcome: "crash", why: (stmt.error && stmt.error.message) || "failed without a message" };
  if (status !== "done") return { outcome: "crash", why: "unknown status " + JSON.stringify(status) };
  if (!golden.columns.length && !golden.rows.length) return stmt.result && stmt.result.cols && stmt.result.cols.length ? { outcome: "mismatch", why: "a result where the oracle had none" } : { outcome: "match", why: "" };
  if (!stmt.result) return { outcome: "mismatch", why: "no result where the oracle had " + golden.rows.length + " rows" };
  let aliases = null, model = null;
  try { model = lib.buildModel(golden.sql, { dialect: "postgres" }).model; aliases = selectAliases(model); } catch (_e) { aliases = null; }
  const cmp = compareResult(stmt.result, golden, orderMode(golden.sql, model, golden), aliases);
  if (!cmp.ok && model && orderDependentLimit(model)) return { outcome: "refused", why: "indeterminate: a LIMIT/OFFSET without ORDER BY inside the statement keeps rows by an order the SQL does not fix", indeterminate: true };
  if (!cmp.ok && model && orderDependentRows(model)) return { outcome: "refused", why: "indeterminate: the answer depends on the order of rows the statement leaves unordered (a LIMIT without ORDER BY, or ROW_NUMBER, NTILE, LAG, LEAD or a value function over peers): " + cmp.reasons.join(" | "), indeterminate: true };
  return cmp.ok ? { outcome: "match", why: "" } : { outcome: "mismatch", why: cmp.reasons.join(" | ") };
}

/* a table name of the model as one lower-cased word: its last part */
const lastName = (parts) => {
  const list = Array.isArray(parts) ? parts : parts && parts.name ? (Array.isArray(parts.name) ? parts.name : [parts]) : [];
  const last = list[list.length - 1];
  return last === undefined ? null : String(typeof last === "string" ? last : last.name).toLowerCase();
};
/**
 * The tables a statement reads and the ones it writes (or makes, or drops), from its model. A statement of a script that
 * reads a table an earlier statement left other than PostgreSQL did (that statement was refused, or failed where
 * PostgreSQL did not) is not an answer to its own question: the runner counts it "not-run", naming the table, rather than
 * a mismatch that is only the earlier statement's.
 */
function tablesOf(sql) {
  const reads = new Set(), writes = new Set();
  let kind = null;
  try {
    const m = lib.buildModel(sql, { dialect: "postgres" }).model;
    kind = m && m.kind;
    const walk = (n) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      if (n.kind === "table" && n.name) { const t = lastName(n.name); if (t) reads.add(t); }
      for (const k of Object.keys(n)) if (k !== "range" && k !== "origin") walk(n[k]);
    };
    walk(m);
    if (m && (m.kind === "insert" || m.kind === "update" || m.kind === "delete" || m.kind === "truncate")) { const t = lastName(m.table && m.table.name ? m.table.name : m.table); if (t) writes.add(t); }
    if (m && (m.kind === "createTable" || m.kind === "createView" || m.kind === "drop")) { const t = lastName(m.name); if (t) writes.add(t); }
  } catch (_e) { /* a statement the front-end cannot model reads nothing it can name */ }
  return { reads, writes, kind };
}

function featuresOf(sql, dialect) {
  try {
    const b = lib.buildModel(sql, { dialect });
    const f = statementFeatures(b.model);
    if (b.model && b.model.body && b.model.body.kind === "unrepresentable") {
      const head = normalizeSql(sql).split(/\s+/).slice(0, 2).join(" ").toUpperCase();
      return ["statement:" + head];
    }
    return f;
  } catch (_e) { return ["parse-error"]; }
}

/** Every <dir>/<name>.parquet as a source named <name>, read through the page's reader (ranges, not whole files). */
async function openTables(dir) {
  const tables = {};
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".parquet")).sort()) {
    const file = path.join(dir, f), size = statSync(file).size;
    const src = {
      size, name: f,
      async read(start, end) {
        const fd = openSync(file, "r");
        try { const buf = Buffer.alloc(end - start); readSync(fd, buf, 0, end - start, start); return new Uint8Array(buf.buffer, buf.byteOffset, buf.length); } finally { closeSync(fd); }
      },
    };
    tables[f] = await readDataset([{ src, path: f }]);
  }
  return tables;
}

async function runSet(set) {
  if (!existsSync(set.inputs)) return null;
  let tables = {};
  if (set.tables) {
    if (!existsSync(set.tables)) { console.log(`\n${set.name}: skipped, no tables at ${set.tables} (python3 tests/support/tpcds.py ${path.dirname(set.tables)} --sf 1)`); return null; }
    tables = await openTables(set.tables);
  }
  /* files in sub-folders too (Spark keeps subquery/in-subquery/...), named by their path under the set's folder */
  const walk = (dir, rel) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? (d.name === "results" ? [] : walk(path.join(dir, d.name), rel + d.name + "/")) : d.name.endsWith(".sql") ? [rel + d.name] : []));
  const files = walk(set.inputs, "").filter((f) => !filter || f.includes(filter)).sort();
  const out = { set, files: [], totals: Object.fromEntries(OUTCOMES.map((o) => [o, 0])), features: new Map(), refusals: new Map(), mismatches: [] };
  for (const f of files) {
    const goldenPath = path.join(set.results, f + ".out");
    if (!existsSync(goldenPath)) { out.files.push({ file: f, skipped: "no golden at " + path.relative(root, goldenPath) }); continue; }
    /* a page command on a line of its own (-- @paris::examples::tpc-ds::generate) is what the SQL box writes for it on Enter */
    const text = expandExampleLines(withImports(readFileSync(path.join(set.inputs, f), "utf-8"), path.dirname(path.join(set.inputs, f))));
    const golden = parseGolden(readFileSync(goldenPath, "utf-8"));
    let statements = [];
    let fatal = null;
    try {
      const r = await runScript(text, { dialect: set.dialect, session: newSession({ dialect: set.dialect, sources: Object.entries(tables).map(([name, dataset]) => ({ name, dataset })) }), lib, now: FROZEN_NOW, timeZone: set.timeZone, ...(set.budget ? { budget: () => set.budget } : {}), seed: 1, continueOnError: true });
      statements = (r && r.statements) || [];
      for (const s of statements) s.dialect = set.dialect;
    } catch (e) { fatal = e; if (verbose) console.log(e.stack); }
    const paired = fatal ? [] : pairStatements(golden.cases, statements, text);
    const row = { file: f, counts: Object.fromEntries(OUTCOMES.map((o) => [o, 0])), cases: golden.cases.length };
    /* tables an earlier statement left other than PostgreSQL did, each with the statement's number */
    const broken = new Map();
    golden.cases.forEach((c, ci) => {
      const stmt = fatal || paired[ci] < 0 ? null : statements[paired[ci]];
      let { outcome, why } = fatal ? { outcome: "crash", why: "runScript threw: " + fatal.message } : classify(c, stmt);
      const t = tablesOf(c.sql);
      /* a CREATE starts its table afresh; anything else that names a table the run left wrong is not its own answer */
      const creates = t.kind === "createTable" || t.kind === "createView";
      const dep = [...t.reads, ...(creates ? [] : t.writes)].find((n) => broken.has(n) && !(creates && t.writes.has(n)));
      if (dep && outcome !== "match") { outcome = "not-run"; why = "reads " + dep + ", which statement " + broken.get(dep) + " left other than PostgreSQL did"; }
      for (const n of t.writes) {
        if (t.kind === "drop" || (creates && outcome === "match")) broken.delete(n);
        else if (outcome !== "match") broken.set(n, ci + 1);
      }
      row.counts[outcome]++; out.totals[outcome]++;
      for (const feat of featuresOf(c.sql, set.dialect)) {
        if (!out.features.has(feat)) out.features.set(feat, Object.fromEntries(OUTCOMES.map((o) => [o, 0])));
        out.features.get(feat)[outcome]++;
      }
      if (outcome === "refused") {
        const reasons = why.startsWith("indeterminate: a LIMIT/OFFSET") ? [{ construct: "indeterminate: LIMIT/OFFSET without ORDER BY in a subquery" }] : why.startsWith("indeterminate:") ? [{ construct: "indeterminate: rows or values in an order the statement leaves open" }] : (stmt && stmt.status === "refused" && stmt.unsupported && stmt.unsupported.length ? stmt.unsupported : [{ construct: why }]);
        for (const u of reasons) out.refusals.set(u.construct, (out.refusals.get(u.construct) || 0) + 1);
      }
      if (outcome === "mismatch" || outcome === "crash") out.mismatches.push({ file: f, index: ci + 1, sql: normalizeSql(c.sql).slice(0, 120), outcome, why });
      if (verbose) console.log(`  ${outcome.padEnd(8)} ${f}#${ci + 1} ${normalizeSql(c.sql).slice(0, 90)}${why ? "  -- " + why.slice(0, 160) : ""}`);
    });
    out.files.push(row);
  }
  return out;
}

const fmtCounts = (c) => OUTCOMES.map((o) => String(c[o]).padStart(9)).join("");
function summarize(out) {
  const t = out.totals;
  const ran = t.match + t.mismatch + t.crash, all = OUTCOMES.reduce((s, o) => s + t[o], 0);
  const acc = ran ? t.match / ran : 0, cov = all ? t.match / all : 0;
  const [alo, ahi] = wilson(t.match, ran);
  return { ran, all, acc, cov, alo, ahi };
}

/* a set's outcome as JSON (Maps as entry lists), so a set can run in its own process */
const toJson = (out) => JSON.stringify({ ...out, features: [...out.features], refusals: [...out.refusals] });
const fromJson = (text) => { const o = JSON.parse(text); return { ...o, features: new Map(o.features), refusals: new Map(o.refusals) }; };
const jsonOut = opt("--json", "");

/* The TPC-DS sets hold sf=1 in memory: with --set all each runs in a child process of its own, so the others' memory is
   not added to theirs */
async function runSetIsolated(set) {
  const { spawnSync } = await import("node:child_process");
  const tmp = path.join((await import("node:os")).tmpdir(), "paris-conf-" + set.name + "-" + process.pid + ".json");
  const res = spawnSync(process.execPath, ["--max-old-space-size=12288", fileURLToPath(import.meta.url), "--set", set.name, "--json", tmp, ...(filter ? ["--filter", filter] : [])], { encoding: "utf-8", maxBuffer: 1 << 26 });
  if (res.status !== 0 || !existsSync(tmp)) { console.log(`\n${set.name}: its process failed (${res.status}): ${(res.stderr || "").trim().split("\n").slice(-3).join(" | ")}`); return null; }
  const out = fromJson(readFileSync(tmp, "utf-8"));
  out.set = set;
  return out;
}

const results = [];
for (const set of SETS) {
  if (wantSet !== "all" && set.name !== wantSet) continue;
  const out = wantSet === "all" && set.tables ? (existsSync(set.tables) ? await runSetIsolated(set) : await runSet(set)) : await runSet(set);
  if (!out) continue;
  if (jsonOut) writeFileSync(jsonOut, toJson({ ...out, set: { name: out.set.name } }));
  results.push(out);
  console.log(`\n${set.name} (${set.dialect}, ${set.source})`);
  console.log("  " + "file".padEnd(40) + "  cases" + OUTCOMES.map((o) => o.padStart(9)).join(""));
  for (const row of out.files) {
    if (row.skipped) { console.log("  " + row.file.padEnd(40) + "  skipped: " + row.skipped); continue; }
    console.log("  " + row.file.padEnd(40) + String(row.cases).padStart(7) + fmtCounts(row.counts));
  }
  const s = summarize(out);
  console.log("  " + "total".padEnd(40) + String(s.all).padStart(7) + fmtCounts(out.totals));
  console.log(s.ran ? `  accuracy ${pct(s.acc)} of ${s.ran} accepted statements (95% Wilson ${pct(s.alo)} to ${pct(s.ahi)}), coverage ${pct(s.cov)} of ${s.all}`
    : `  accuracy n/a (no statement accepted), coverage ${pct(s.cov)} of ${s.all}`);
}

/*
 * The mismatches and crashes that are known and explained, by set, file and statement number: each is a place where the
 * page cannot give PostgreSQL's answer for a reason named here, not a wrong answer it gives silently. --strict fails on
 * any other.
 */
const LISTED = {
  "regress-pg/with.sql#117": "a CTE whose VALUES reads a column of the query outside it (a correlated CTE): the engine evaluates a CTE on its own and reports the column as unknown",
  "regress-pg/with.sql#149": "PostgreSQL's planner drops the unused output t_sub, so its subquery (which would return more than one row) never runs; the engine runs it and raises",
  "regress-pg/with.sql#150": "as statement 149, with the CTE MATERIALIZED",
};
const listedWhy = (setName, m) => LISTED[setName + "/" + m.file + "#" + m.index] || null;

if (scoreboard) {
  const lines = ["# SQL conformance scoreboard: PostgreSQL 18", "",
    "Generated by `node tests/conformance/run.mjs --scoreboard` on " + new Date().toISOString().slice(0, 10) + " from the runs below. Every statement's answer was recorded",
    "from PostgreSQL 18.6 (tests/conformance/README.md); the page's engine runs the same script and each statement ends in one outcome:",
    "",
    "| outcome | meaning |", "|---|---|",
    "| match | the same answer: the same columns (by class, and by name where the statement names them), the same rows, or both raised an error |",
    "| refused | the engine named a construct it does not run and ran nothing (coverage, not accuracy); also an *indeterminate* statement, whose answer depends on an order the SQL leaves open, when the engine's differs |",
    "| not run | an earlier statement stopped the script, or the statement reads a table an earlier statement left other than PostgreSQL did (it was refused, or failed where PostgreSQL did not) |",
    "| mismatch | ran, and the answer differs: a silent wrong answer, the worst outcome |",
    "| crash | ran and raised where PostgreSQL did not |",
    "",
    "Values are compared as PostgreSQL prints them: a numeric with its scale (`1.50`, `0.33333333333333333333`), a double",
    "within 1e-12 relative, a real at single precision, a timestamp to the microsecond (a timestamptz with `+00`, the session",
    "time zone UTC), an interval as `1 day 02:00:00`, an array as `{a,b,NULL}`, a bytea as `\\x41`. Rows compare as a",
    "multiset unless the statement has an ORDER BY whose keys order them totally. Text is ordered by code point (the",
    "recording database's `C.UTF-8` locale, as COLLATE \"C\"), as the engine orders it.",
    "Accuracy counts only statements the engine accepted; coverage counts every statement of the corpus.", "",
    "## Totals", "", "| set | statements | match | refused | not run | mismatch | crash | accuracy | 95% interval | coverage |", "|---|---:|---:|---:|---:|---:|---:|---:|---|---:|"];
  for (const out of results) {
    const s = summarize(out), t = out.totals;
    lines.push(`| ${out.set.name} | ${s.all} | ${t.match} | ${t.refused} | ${t["not-run"]} | ${t.mismatch} | ${t.crash} | ${s.ran ? pct(s.acc) : "n/a"} | ${s.ran ? pct(s.alo) + " to " + pct(s.ahi) : "n/a"} | ${pct(s.cov)} |`);
  }
  const allT = Object.fromEntries(OUTCOMES.map((o) => [o, results.reduce((n, r) => n + r.totals[o], 0)]));
  const allS = summarize({ totals: allT });
  lines.push(`| all | ${allS.all} | ${allT.match} | ${allT.refused} | ${allT["not-run"]} | ${allT.mismatch} | ${allT.crash} | ${allS.ran ? pct(allS.acc) : "n/a"} | ${allS.ran ? pct(allS.alo) + " to " + pct(allS.ahi) : "n/a"} | ${pct(allS.cov)} |`, "");
  const missing = SETS.filter((st) => !results.some((r) => r.set.name === st.name));
  if (missing.length) lines.push("Not in this run: " + missing.map((st) => st.name + (st.tables ? " (needs the TPC-DS tables, " + st.tables + ")" : "")).join(", ") + ".", "");
  for (const out of results) {
    if (out.mismatches.length) {
      lines.push(`## ${out.set.name}: mismatches and crashes, each with its reason`, "", "| file | # | statement | outcome | why |", "|---|---:|---|---|---|");
      for (const m of out.mismatches) {
        const why = listedWhy(out.set.name, m);
        lines.push(`| ${m.file} | ${m.index} | \`${m.sql.replace(/\|/g, "\\|")}\` | ${m.outcome} | ${(why ? "listed: " + why + ". " : "NOT LISTED: ") + m.why.replace(/\|/g, "\\|").slice(0, 300)} |`);
      }
      lines.push("");
    }
    lines.push(`## ${out.set.name}: refusals by reason`, "", "| construct | statements |", "|---|---:|");
    for (const [k, n] of [...out.refusals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) lines.push(`| ${k.replace(/\|/g, "\\|")} | ${n} |`);
    lines.push("", `## ${out.set.name}: by construct`, "", "| construct | statements | match | refused or not run | mismatch | crash |", "|---|---:|---:|---:|---:|---:|");
    const feats = [...out.features].filter(([k]) => !k.startsWith("fn:")).sort((a, b) => a[0].localeCompare(b[0]));
    for (const [k, c] of feats) lines.push(`| ${k} | ${OUTCOMES.reduce((n, o) => n + c[o], 0)} | ${c.match} | ${c.refused + c["not-run"]} | ${c.mismatch} | ${c.crash} |`);
    lines.push("", `## ${out.set.name}: by function`, "", "| function | statements | match | refused or not run | mismatch | crash |", "|---|---:|---:|---:|---:|---:|");
    const fns = [...out.features].filter(([k]) => k.startsWith("fn:")).sort((a, b) => a[0].localeCompare(b[0]));
    for (const [k, c] of fns) lines.push(`| ${k.slice(3)} | ${OUTCOMES.reduce((n, o) => n + c[o], 0)} | ${c.match} | ${c.refused + c["not-run"]} | ${c.mismatch} | ${c.crash} |`);
    lines.push("");
  }
  writeFileSync(path.join(root, "docs", "sql-scoreboard.md"), lines.join("\n"));
  console.log("\nwrote docs/sql-scoreboard.md");
}

/* the CI gate: a mismatch or crash that is not listed with its reason */
const unlisted = results.flatMap((r) => r.mismatches.filter((m) => !listedWhy(r.set.name, m)).map((m) => r.set.name + "/" + m.file + "#" + m.index + " " + m.outcome + ": " + m.why.slice(0, 200)));
if (strict && unlisted.length) { console.error(`\n${unlisted.length} statement(s) mismatched or crashed, not listed:\n  ` + unlisted.join("\n  ")); process.exit(1); }
