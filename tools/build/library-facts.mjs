/**
 * The vendored SQL front-end in node: its text (`frontendText`, which tools/build/compose.mjs inlines into the page), the
 * artifact evaluated in a context of its own (`evaluateFrontend`), and what it reports about itself (`factsOf`: its
 * dialects and each one's date and time pattern tables), which tests check against the page's assumptions.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { gunzipSync } from "node:zlib";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const VENDORED_FRONTEND = path.join(root, "vendor", "metchurial", "metchurial-postgres.js");

/** The text of an artifact (a .gz one is unpacked). */
export function frontendText(file = VENDORED_FRONTEND) {
  const buf = readFileSync(file);
  return (file.endsWith(".gz") ? gunzipSync(buf) : buf).toString("utf-8");
}

/** The artifact evaluated in a context of its own: its `Metchurial` API. */
export function evaluateFrontend(text) {
  const ctx = { console, TextEncoder, TextDecoder, setTimeout, clearTimeout, performance, AbortController };
  ctx.self = ctx; ctx.globalThis = ctx; ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(text, ctx);
  return ctx.Metchurial;
}

/** `{ dialects, patterns }` as the API reports them. Plain JSON: what the page carries is exactly this. */
export function factsOf(api) {
  const dialects = api.dialects().map((id) => api.describeDialect(id));
  const patterns = {};
  for (const d of dialects) patterns[d.id] = typeof api.patterns === "function" ? api.patterns(d.id) : null;
  return JSON.parse(JSON.stringify({ dialects, patterns }));
}

let cached = null;
/** The vendored artifact's facts, evaluated once per process. */
export function vendoredFacts() {
  if (!cached) cached = factsOf(evaluateFrontend(frontendText()));
  return cached;
}
