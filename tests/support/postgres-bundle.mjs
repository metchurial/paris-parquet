/**
 * Test support: the PostgreSQL client's modules as the page would carry them, stripped of import and export and
 * concatenated in dependency order the way tools/build/compose.mjs does it, for a page opened from file:// (where module
 * imports are refused) and for the check that the modules stay compose-compatible.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const POSTGRES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "page", "infrastructure", "postgres");

/* the same patterns as tools/build/compose.mjs, plus the index's re-export lines */
const IMPORT_RE = /^import\s*\{[^}]*\}\s*from\s*"(?:\.\.?\/)+(?:[\w-]+\/)*[\w-]+\.js";\n?/gm;
const EXPORT_RE = /^export\s+(?=(?:async\s+function|function|class|const|let)\b)/gm;
const REEXPORT_RE = /^export\s*\{[^}]*\}\s*from\s*"[^"]+";\n?/gm;

/** The module's files other than index.js, each with its text and the sibling files it imports. */
export function postgresModules() {
  return readdirSync(POSTGRES_DIR)
    .filter((f) => f.endsWith(".js") && f !== "index.js")
    .sort()
    .map((file) => {
      const text = readFileSync(path.join(POSTGRES_DIR, file), "utf8");
      const deps = [...text.matchAll(/^import\s*\{[^}]*\}\s*from\s*"\.\/([\w-]+\.js)";/gm)].map((m) => m[1]);
      return { file, text, deps };
    });
}

/** The modules' bodies in an order where each comes after what it imports, as one script. */
export function postgresBundle() {
  const modules = postgresModules();
  const byFile = new Map(modules.map((m) => [m.file, m]));
  const done = new Set(), order = [];
  const visit = (m) => {
    if (done.has(m.file)) return;
    done.add(m.file);
    for (const d of m.deps) visit(byFile.get(d));
    order.push(m);
  };
  for (const m of modules) visit(m);
  return order.map((m) => m.text.replace(IMPORT_RE, "").replace(REEXPORT_RE, "").replace(EXPORT_RE, "")).join("\n\n");
}
