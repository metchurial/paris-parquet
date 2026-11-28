# Architecture

The engine is plain ES modules in layers. A layer is a folder of `src/`; a module is a folder inside a layer, and
another module imports it through its `index.js` only.

## Dependency rule

- `domain` imports nothing outside `domain`: no DOM, network, timer or Node built-in.
- `application` imports `domain` and `application`.
- `infrastructure` imports `domain`, `infrastructure` and `application/ports`.
- `bootstrap` wires a lake and a decoding worker, and may import any layer but `node`.
- `node` is the engine in Node and may import anything.
- `client` is the engine as an app reaches it (stores, auth, the worker, the tables and queries a page holds): it may
  import any engine layer, and `node` only by a computed import, so a browser bundle leaves Node's modules out.
- `react` is the hooks: it imports `client` and React, nothing else.
- `src/` imports nothing outside itself. The kernels are a vendored WebAssembly module and import nothing.
- Nothing the engine imports starts a page: it runs in a worker, in Node, or under a page that asks it through
  parameters and ports (progress through `onProgress`, a stop through an `AbortSignal` or the progress port).

`tests/architecture/layers.test.js` checks these rules on every import in `src/`. The imports that still break them,
carried over from the code written before the layers, are listed in `tests/architecture/legacy-imports.json`: a new
one fails the test, and so does a listed one that no longer breaks a rule, so the list only shrinks.

## The trace

Only `infrastructure/trace` calls `console`. The per-row, per-value and per-page files (the parquet reader and
writer, the PostgreSQL wire, Avro, the executor) never write the trace; their callers write one line per job.

## Where the engine came from

It was the engine half of the single-HTML page, now `metchurial/paris-parquet-ui`, which depends on a tagged release
of this repository. The history of every file here is kept from there.
