// This repository holds the engine, and nothing a page alone uses. Every file of src/ is reached from one of the
// engine's own entry points (the client and its worker, the hooks, the engine in Node, the wiring of a lake and of a
// decoding worker), following each imported name through index.js to the file that declares it; or it is engine
// API that an app calls and the entry points do not, listed here with why. A file that is neither belongs to the app
// that uses it: a page's views, its editor, its settings, its demo.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
const ENTRIES = ["client/index.js", "client/worker/engine.worker.js", "client/worker/local.js", "react/index.js", "node/index.mjs", "bootstrap/lake.js", "bootstrap/worker.js"];

/** Engine API an app calls that the entry points above do not, each with why it is the engine's. */
const API = {
  "application/engine/joins/index.js": "the key-first join of two tables, which a page's joined tables run",
  "application/engine/joins/join.js": "the key-first join itself",
  "domain/join/factorized.js": "the key-first join's factorized output",
  "domain/join/key-rows.js": "the key-first join's rows by key",
  "domain/join/slices.js": "the key-first join's slices of key buckets",
  "infrastructure/blob-store/operations.js": "the S3 and Azure adapters' ranged reads and orphan check, for a lake's files",
  "infrastructure/blob-store/s3.js": "the S3 adapter a lake writes its files with",
  "infrastructure/kernels/batch.js": "the column batch the kernels exchange",
  "infrastructure/kernels/order.js": "the order kernels, which rank rows for ORDER BY",
  "infrastructure/lake-catalog/memory.js": "a lake catalog in memory, for a session of its own and for tests",
  "infrastructure/postgres/websocket-transport.js": "the browser's transport to PostgreSQL through a relay",
};

const read = (f) => readFileSync(path.join(src, f), "utf8");
const rel = (from, spec) => path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
const barrel = (f) => f.endsWith("/index.js") && !/^(client|react|node)\//.test(f);

/** Where a name a file exports is declared, through barrels. */
function declOf(file, name, seen = new Set()) {
  if (!existsSync(path.join(src, file)) || seen.has(file + "#" + name)) return null;
  seen.add(file + "#" + name);
  if (!barrel(file)) return file;
  for (const m of read(file).matchAll(/export\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g)) {
    const hit = m[1].split(",").map((x) => x.trim()).find((x) => x.split(/\s+as\s+/).pop() === name);
    if (hit) return declOf(rel(file, m[2]), hit.split(/\s+as\s+/)[0], seen);
  }
  return null;
}

/** Every file the entry points reach. */
function reached() {
  const out = new Set(), todo = [...ENTRIES];
  while (todo.length) {
    const f = todo.pop();
    if (out.has(f) || !existsSync(path.join(src, f))) continue;
    out.add(f);
    const text = read(f);
    for (const m of text.matchAll(/(?:import|export)\s*\{([^}]*)\}\s*from\s*"(\.[^"]+)"/g)) {
      const target = rel(f, m[2]);
      if (barrel(target)) out.add(target);
      for (const n of m[1].split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        const d = declOf(target, n);
        if (d) todo.push(d);
      }
    }
    for (const m of text.matchAll(/(?:import\(\s*|new URL\(\s*)"(\.[^"]+)"/g)) todo.push(rel(f, m[1]));
  }
  return out;
}

describe("the engine, and only the engine", () => {
  const files = globSync("**/*.{js,mjs}", { cwd: src }).map((f) => f.split(path.sep).join("/")).sort();
  const seen = reached();

  it("reaches every file of src/ from an entry point, or lists it as engine API an app calls", () => {
    assert.ok(seen.size > 150, `the walk reached ${seen.size} files`);
    const strays = files.filter((f) => !seen.has(f) && !API[f]);
    assert.deepEqual(strays, [], "reached by no entry point: if only an app uses it, it belongs to that app; if it is engine API, list it in API with why");
  });

  it("lists as API only files that exist and that no entry point reaches", () => {
    assert.deepEqual(Object.keys(API).filter((f) => !files.includes(f) || seen.has(f)), []);
  });
});
