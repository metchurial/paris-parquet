// The dependency rule of docs/architecture.md, checked on every import under src/.
//
// src/ is the engine, in layers: domain (pure), application (ports, use cases, the SQL engine), infrastructure (the
// adapters: parquet, Avro, Iceberg, PostgreSQL, the sources, the kernels' glue), bootstrap (the wiring of a lake and of
// a decoding worker), node (the engine in Node), client (the engine as an app reaches it: stores, auth, a worker, the
// tables and queries a page holds) and react (hooks over the client). The WebAssembly kernels are the vendored
// paris-kernels release (vendor/paris-kernels), which infrastructure/kernels/binary.js carries.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const src = path.join(root, "src");
const LAYERS = ["domain", "application", "infrastructure", "bootstrap", "node", "client", "react"];
const debt = JSON.parse(readFileSync(path.join(root, "tests", "architecture", "legacy-imports.json"), "utf8"));

/** What each layer may import, by the imported file's layer and module. */
const ALLOWED = {
  domain: (to) => to.layer === "domain",
  application: (to) => to.layer === "domain" || to.layer === "application",
  infrastructure: (to) => to.layer === "domain" || to.layer === "infrastructure" || to.module === "application/ports",
  bootstrap: (to) => to.layer !== "node" && to.layer !== "client" && to.layer !== "react",
  node: () => true,
  /* the client composes the engine for an app: any engine layer (node only by a computed import, frontend.js) */
  client: (to) => to.layer !== "node" && to.layer !== "react",
  /* the hooks know the client alone */
  react: (to) => to.layer === "client",
};

/** A file's layer and module (its folder): `infrastructure/kernels/loader.js` is module `infrastructure/kernels`. */
function placeOf(file) {
  const parts = file.split("/");
  if (!LAYERS.includes(parts[0])) return { file, layer: null, module: null };
  return { file, layer: parts[0], module: parts.slice(0, -1).join("/") };
}

const IMPORT = /^\s*(?:import|export)\s[^;]*?\bfrom\s*"([^"]+)"/gms;

/** The files a file under src/ imports, relative to src/ (a path outside it starts with ../). */
function importsOf(file) {
  const out = [];
  for (const m of readFileSync(path.join(src, file), "utf8").matchAll(IMPORT)) {
    if (!m[1].startsWith(".")) continue;
    out.push(path.relative(src, path.resolve(path.dirname(path.join(src, file)), m[1])).split(path.sep).join("/"));
  }
  return out;
}

const files = globSync("**/*.{js,mjs}", { cwd: src }).map((f) => f.split(path.sep).join("/")).sort();

/** Every import between two modules that breaks a rule, with the rules it breaks. */
function violations() {
  const out = [];
  for (const file of files) {
    const from = placeOf(file);
    for (const target of importsOf(file)) {
      const to = placeOf(target);
      if (!to.layer || to.module === from.module) continue;
      const broken = [];
      if (!ALLOWED[from.layer](to)) broken.push("layer");
      /* bootstrap and node are the composition roots: they name the files they wire */
      if (!target.endsWith("/index.js") && !["bootstrap", "node", "client", "react"].includes(from.layer)) broken.push("index");
      if (broken.length) out.push({ edge: `${file} -> ${target}`, broken });
    }
  }
  return out;
}

describe("layers", () => {
  it("every file is in a layer", () => {
    assert.deepEqual(files.filter((f) => !placeOf(f).layer), []);
  });

  it("src/ imports nothing outside itself", () => {
    const out = [];
    for (const file of files) for (const target of importsOf(file)) if (target.startsWith("../")) out.push(`${file} -> ${target}`);
    assert.deepEqual(out, []);
  });

  describe("a layered file", () => {
    it("imports only what its layer may depend on, through the module's index.js, or along a listed edge", () => {
      const listed = new Set(debt.edges);
      assert.deepEqual(violations().filter((v) => !listed.has(v.edge)).map((v) => `${v.edge} (${v.broken.join(", ")})`), []);
    });

    it("lists only edges that still break a rule: the list only shrinks", () => {
      const now = new Set(violations().map((v) => v.edge));
      assert.deepEqual(debt.edges.filter((e) => !now.has(e)), []);
    });
  });

  describe("the domain", () => {
    it("touches no DOM, network, timer or Node built-in", () => {
      const impure = /\b(document|window|fetch|WebSocket|XMLHttpRequest|setTimeout|setInterval|Date\.now|performance\.now|localStorage)\b|from\s*"node:/;
      const found = files.filter((f) => placeOf(f).layer === "domain" && impure.test(readFileSync(path.join(src, f), "utf8")));
      assert.deepEqual(found, []);
    });
  });

  it("starts nothing when imported where a document exists", async () => {
    const calls = [];
    const had = Object.getOwnPropertyDescriptor(globalThis, "document");
    globalThis.document = { readyState: "loading", addEventListener: (type) => calls.push(type), getElementById: () => null };
    try {
      for (const f of ["application/engine/scripts/index.js", "infrastructure/sources/index.js", "infrastructure/kernels/index.js", "infrastructure/iceberg/index.js", "bootstrap/lake.js"]) await import(path.join(src, f));
    } finally {
      if (had) Object.defineProperty(globalThis, "document", had);
      else delete globalThis.document;
    }
    assert.deepEqual(calls, []);
  });
});

describe("the trace, never on a hot path", () => {
  /* the hot paths: the work per row, per value or per page. A line about a chunk, a job or a statement is written by the
     caller that hands it over, once, never inside these (the kernel wrappers and the pool trace at their decisions only) */
  const HOT = [
    "infrastructure/parquet/bytes.js", "infrastructure/parquet/thrift.js", "infrastructure/parquet/codecs.js", "infrastructure/parquet/encoding.js",
    "infrastructure/parquet/codecs-encode.js", "infrastructure/parquet/write.js", "infrastructure/parquet/types.js",
    "infrastructure/postgres/wire.js", "infrastructure/postgres/batch.js", "infrastructure/postgres/types.js", "infrastructure/postgres/numeric.js",
    ...globSync("infrastructure/avro/*.js", { cwd: src }).map((f) => f.split(path.sep).join("/")),
    "infrastructure/iceberg/deletes.js", "infrastructure/iceberg/roaring.js", "infrastructure/iceberg/parquet-columns.js",
    "infrastructure/sources/columns.js", "infrastructure/sources/delimited.js", "infrastructure/kernels/batch.js", "infrastructure/kernels/binary.js",
    "application/engine/executor/exec.js",
  ];
  it("is never written from a hot path", () => {
    assert.deepEqual(HOT.filter((f) => !files.includes(f)), [], "the list names files that exist");
    const found = HOT.filter((f) => /\btrace(For|Text|Set|Install)\b|application\/ports\/trace/.test(readFileSync(path.join(src, f), "utf8")));
    assert.deepEqual(found, []);
  });
  it("is the only place the engine calls console (the lint rule says the same)", () => {
    const found = files.filter((f) => !f.startsWith("infrastructure/trace/") && !f.startsWith("node/") && /\bconsole\.[a-zA-Z]+\(/.test(readFileSync(path.join(src, f), "utf8")));
    assert.deepEqual(found, []);
  });
});
