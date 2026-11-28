# paris-parquet

An engine that reads Parquet, CSV, Iceberg tables and PostgreSQL, and answers PostgreSQL's SQL over them, in the
browser and in Node. Parquet pages, codecs, predicates, aggregates, joins and rankings run in the
[paris-kernels](https://github.com/metchurial/paris-kernels) WebAssembly module; the SQL is read by metchurial's
PostgreSQL front end. A file over HTTP is read by range requests: its footer first, then only the row groups and
pages a query's conditions can match.

It is the engine [paris-parquet-ui](https://github.com/metchurial/paris-parquet-ui), the single-HTML page, shows.
React hooks over it are under way (`paris-parquet/react`).

## In Node

```js
import { readFileSync } from "node:fs";
import { loadSqlFrontend, newSession, runScript } from "paris-parquet/node";
import { fileSource, readDataset } from "paris-parquet/infrastructure/sources/index.js";

const file = new Blob([readFileSync("data/orders.parquet")]);
const dataset = await readDataset([{ path: "orders.parquet", src: fileSource(file) }]);
const session = newSession({ sources: [{ name: "orders", dataset }], databases: [] });
const run = await runScript("SELECT status, count(*) FROM orders GROUP BY status ORDER BY 2 DESC", { lib: loadSqlFrontend(), session });
const last = run.statements.at(-1);   // { status: "done" | "refused" | "failed", result: { cols, n }, report, … }
```

A query the engine cannot answer as PostgreSQL would is refused before any row is read (`status: "refused"`, with
the construct and why), never answered differently.

## Layout

| folder | what it holds |
|---|---|
| `src/domain` | pure: values, SQL semantics (the PostgreSQL profile), join and lake rules, statistics |
| `src/application` | the ports, the use cases, and the SQL engine (bind, plan, execute under a memory budget) |
| `src/infrastructure` | the adapters: Parquet, Avro, Iceberg, the PostgreSQL wire client, the sources, the kernels' glue |
| `src/bootstrap` | the wiring of a lake (`lake.js`) and of a decoding worker (`worker.js`) |
| `src/node` | the engine in Node: the SQL front end, the script runner, the lake's parquet and codecs |
| `vendor/paris-kernels` | the WebAssembly kernels, a tagged release checked by its sha256 (`npm run check:kernels`) |
| `vendor/metchurial` | metchurial's PostgreSQL front end, distributed files only, unmodified |
| `data` | a small sample corpus the tests read |
| `tests` | `unit` mirrors `src`; `conformance` holds answers recorded from PostgreSQL 18.6; `architecture` the layer rules |

The dependency rule is in [docs/architecture.md](docs/architecture.md) and `tests/architecture/layers.test.js`.

## Checks

```
npm ci
npm run lint
npm test                # unit, architecture and conformance (core-pg, examples-tpcds-pg, regress-pg)
npm run check:kernels   # the inlined kernels are the vendored release
```

## Licence

Apache-2.0 (`LICENSE`). The kernels' tables are RFC 7932 and RFC 8878 data (`vendor/paris-kernels`); metchurial's
front end carries its own notices (`vendor/metchurial/LICENSE-BUNDLE.md`, `THIRD_PARTY_NOTICES.txt`).
