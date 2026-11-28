# paris-parquet

An engine that reads Parquet, CSV, Iceberg tables and PostgreSQL, and answers PostgreSQL's SQL over them, in the
browser and in Node. Parquet pages, codecs, predicates, aggregates, joins and rankings run in the
[paris-kernels](https://github.com/metchurial/paris-kernels) WebAssembly module; the SQL is read by metchurial's
PostgreSQL front end. A file over HTTP is read by range requests: its footer first, then only the row groups and
pages a query's conditions can match.

It is the engine [paris-parquet-ui](https://github.com/metchurial/paris-parquet-ui), the single-HTML page, shows.
`paris-parquet/react` puts it in a React app as a few hooks, over tables in Azure Blob, S3 (and MinIO, R2), Google
Cloud Storage, any HTTPS server that answers range requests, or files picked from disk.

## In React

```jsx
import { createEngine, s3, sts } from "paris-parquet";
import { ParisProvider, useParquet, useQuery } from "paris-parquet/react";

const engine = createEngine();   // the engine in its own Worker

function Orders({ store }) {
  const orders = useParquet(store, "orders/", { as: "orders" });
  const q = useQuery("SELECT status, count(*) AS n FROM orders GROUP BY status", { enabled: orders.status === "ready" });
  return q.data ? <Table columns={q.data.columns} rows={q.data.rows} /> : <p>{q.status}</p>;
}

<ParisProvider engine={engine}><Orders store={s3({ bucket: "sales", region: "eu-west-1", auth: sts(getCredentials) })} /></ParisProvider>
```

Three apps show it whole: [examples/react-vite](examples/react-vite) (every store in one app, with a listing,
diagnostics and results), [examples/local-files](examples/local-files) (files and folders from disk, nothing uploaded)
and [examples/minio](examples/minio) (a MinIO bucket with temporary keys from its STS, or through a broker).
The hooks, what a result holds and how long a table lives are in [docs/hooks.md](docs/hooks.md); each store, each way
of signing it (presigned URLs and SAS, OAuth tokens, temporary keys signed with SigV4 in the browser, a broker) and the
CORS each needs are in [docs/stores-and-auth.md](docs/stores-and-auth.md). Credentials stay on the page's thread: the
engine's worker asks for one signed request at a time.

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
| `src/client` | the engine as an app reaches it: `createEngine`, the stores and their auth, the worker, the dialects |
| `src/react` | the hooks over the client |
| `vendor/paris-kernels` | the WebAssembly kernels, a tagged release checked by its sha256 (`npm run check:kernels`) |
| `vendor/metchurial` | metchurial's PostgreSQL front end, distributed files only, unmodified |
| `data` | a small sample corpus the tests read |
| `examples/` | React apps over the hooks: `react-vite` (every store), `local-files`, `minio` |
| `tests` | `unit` mirrors `src`; `conformance` holds answers recorded from PostgreSQL 18.6; `architecture` the layer rules |

The dependency rule is in [docs/architecture.md](docs/architecture.md) and `tests/architecture/layers.test.js`.

## Checks

```
npm ci
npm run lint
npm test                # unit, client, hooks, architecture and conformance (core-pg, examples-tpcds-pg, regress-pg)
npm run test:browser    # the client in Chromium and WebKit, the engine in its Worker
npm run test:live       # every store and auth against MinIO, Azurite and fake-gcs-server (Docker)
npm run check:kernels   # the inlined kernels are the vendored release
```

## Licence

Apache-2.0 (`LICENSE`). The kernels' tables are RFC 7932 and RFC 8878 data (`vendor/paris-kernels`); metchurial's
front end carries its own notices (`vendor/metchurial/LICENSE-BUNDLE.md`, `THIRD_PARTY_NOTICES.txt`).
