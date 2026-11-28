#!/usr/bin/env node
/**
 * Surveys a folder of `.sql` files (the user's own PostgreSQL scripts, which never leave the machine) and
 * ranks what stops the page from running them: parse failures, constructs the front-end cannot model
 * (`unrepresentable`), and the engine's refusal reasons, each by how many statements it blocks. The ranking
 * answers "which constructs to build first" from real files rather than guesses.
 *
 *   node tools/generators/sql-survey.mjs <folder-or-file> [--top 25]
 *
 * Nothing is printed but counts and construct names: no statement text, no table or column names.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { bindStatement, engineCapabilities } from "../../src/application/engine/executor/plan.js";
import { PROFILE_POSTGRES } from "../../src/domain/sql/profile.js";
import { loadMetchurial, splitSqlRanges, statementFeatures } from "../../tests/conformance/lib.mjs";

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith("-"));
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const dialect = "postgres", top = +opt("--top", 25);
if (!target) { console.error("usage: node tools/generators/sql-survey.mjs <folder-or-file> [--top n]"); process.exit(2); }

function sqlFiles(p) {
  const st = statSync(p);
  if (st.isFile()) return /\.sql$/i.test(p) ? [p] : [];
  return readdirSync(p).flatMap((f) => (f.startsWith(".") ? [] : sqlFiles(path.join(p, f))));
}

const lib = loadMetchurial();
const files = sqlFiles(target);
const count = (m, k) => m.set(k, (m.get(k) || 0) + 1);
const parseFailures = new Map(), unrepresentable = new Map(), refusals = new Map(), features = new Map(), kinds = new Map();
let statements = 0, parsed = 0, modelled = 0, runnable = 0;
for (const f of files) {
  const text = readFileSync(f, "utf-8");
  for (const s of splitSqlRanges(text)) {
    statements++;
    let built;
    try { built = lib.buildModel(s.text, { dialect }); } catch (e) { count(parseFailures, "exception: " + (e.message || e).toString().split("\n")[0].slice(0, 80)); continue; }
    const model = built.model;
    if (!model) { count(parseFailures, "no model"); continue; }
    const p = lib.parse(s.text, { dialect });
    if (p.errors && p.errors.length) { count(parseFailures, p.errors[0].code || p.errors[0].message.split("'")[0].trim()); continue; }
    parsed++;
    count(kinds, model.kind === "query" && model.body && model.body.kind === "unrepresentable" ? "statement:" + s.text.split(/\s+/).slice(0, 2).join(" ").toUpperCase() : model.kind);
    const feats = statementFeatures(model);
    for (const feat of feats) count(features, feat);
    const unrep = feats.filter((x) => x.startsWith("unrepresentable:"));
    if (unrep.length) { for (const u of unrep) count(unrepresentable, u.slice("unrepresentable:".length)); continue; }
    modelled++;
    let bound;
    try { bound = bindStatement(model, { tables: {} }, PROFILE_POSTGRES); } catch (e) { count(refusals, "bind threw: " + (e.message || e).toString().slice(0, 80)); continue; }
    if (bound && bound.plan && !(bound.unsupported && bound.unsupported.length)) runnable++;
    else for (const u of (bound && bound.unsupported) || [{ construct: "unknown" }]) count(refusals, u.construct);
  }
}

const show = (title, m) => {
  const rows = [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top);
  console.log("\n" + title + (rows.length ? "" : ": none"));
  for (const [k, n] of rows) console.log("  " + String(n).padStart(6) + "  " + k);
};
console.log(`${files.length} file(s), ${statements} statement(s), dialect ${dialect}`);
console.log(`  parsed by the front-end: ${parsed}   modelled completely: ${modelled}   the engine can run: ${runnable}`);
show("Statement kinds", kinds);
show("Parse failures", parseFailures);
show("Constructs the front-end cannot model yet", unrepresentable);
show("Engine refusals by construct (the capability manifest)", refusals);
show("Constructs and functions used, most common first (fn: = a function call)", features);
const caps = engineCapabilities(PROFILE_POSTGRES);
const implemented = Object.entries(caps.constructs || {}).filter(([, v]) => v === true || v === "implemented" || v === "verified").map(([k]) => k);
console.log(`\nEngine capabilities for ${dialect}: ${implemented.length ? implemented.join(", ") : "none declared yet"}`);
