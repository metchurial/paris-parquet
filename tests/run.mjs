#!/usr/bin/env node
/**
 * `npm test`: the unit tests (every *.test.js under tests/unit, which mirrors src/), the client's and the hooks' tests
 * (tests/client, tests/react: the engine on this thread over a local range server, React under happy-dom), the architecture tests
 * (tests/architecture), and the conformance runner's own tests (tests/conformance/*.test.js); then the conformance
 * sets themselves, every statement against the answers recorded from PostgreSQL 18.6 (tests/conformance/run.mjs).
 */
import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(label, args) {
  console.log(`\n→ ${label}`);
  const res = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (res.status !== 0) console.error(`✗ ${label} failed`);
  return res.status === 0;
}

const unitFiles = ["tests/unit/**/*.test.js", "tests/client/*.test.js", "tests/react/*.test.js", "tests/architecture/*.test.js", "tests/conformance/*.test.js"].flatMap((glob) => globSync(glob, { cwd: root }).sort());
let ok = run("unit, architecture and conformance-runner tests", ["--test", ...unitFiles]);
ok = run("conformance against PostgreSQL 18.6's recorded answers", ["--max-old-space-size=8192", "tests/conformance/run.mjs", "--set", "all", "--strict"]) && ok;

console.log(ok ? "\nAll tests passed." : "\nSome tests failed.");
process.exit(ok ? 0 : 1);
