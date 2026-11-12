// The PostgreSQL client stays fit for the single page: compose.mjs concatenates modules into one script scope, so
// every top-level name must be unique across src/, imports must be the forms it strips, and nothing may need Node.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { POSTGRES_DIR, postgresBundle, postgresModules } from "../../../../support/postgres-bundle.mjs";

const SRC = path.join(POSTGRES_DIR, "..", "..");
/* the pattern compose.mjs's checkUniqueNames uses */
const TOP_NAME = /^(?:async\s+function\*?|function\*?|const|let|var|class)\s+([\w$]+)/gm;

describe("postgres client in the page", () => {
  it("declares no top-level name another module under src/ declares", () => {
    const owner = new Map(), clashes = [];
    for (const file of globSync("**/*.js", { cwd: SRC }).sort()) {
      if (file.endsWith("index.js")) continue;
      for (const m of readFileSync(path.join(SRC, file), "utf8").matchAll(TOP_NAME)) {
        if (owner.has(m[1]) && owner.get(m[1]) !== file) clashes.push(`${m[1]} (${owner.get(m[1])}, ${file})`);
        else owner.set(m[1], file);
      }
    }
    assert.deepEqual(clashes.filter((c) => c.includes("infrastructure/postgres")), []);
  });

  it("imports only its own files, by the named form compose.mjs strips, and nothing of Node's", () => {
    for (const { file, text } of postgresModules()) {
      for (const line of text.split("\n").filter((l) => /^\s*import\b/.test(l))) {
        assert.match(line, /^import \{[^}]+\} from "\.\/[\w-]+\.js";$/, file + ": " + line);
      }
      assert.doesNotMatch(text, /from\s*"node:|require\(/, file);
    }
  });

  it("runs as one concatenated script and offers the client's entry points", () => {
    const names = ["pgConnect", "pgWebSocketTransport", "pgBeginReadOnly", "PgBatchBuilder", "PgError"];
    const api = new Function(`"use strict";\n${postgresBundle()}\nreturn { ${names.join(", ")} };`)();
    for (const n of names) assert.equal(typeof api[n], "function", n);
  });
});
