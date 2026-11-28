# paris-parquet

An engine that reads Parquet, CSV, Iceberg tables and PostgreSQL, and answers PostgreSQL's SQL over them, in the
browser and in Node. Parquet pages, codecs, predicates, aggregates, joins and rankings run in the
[paris-kernels](https://github.com/metchurial/paris-kernels) WebAssembly module; the SQL is read by metchurial's
PostgreSQL front end. A file over HTTP is read by range requests: its footer first, then only the row groups and
pages a query's conditions can match.

`paris-parquet/react` puts it in a React app as a few hooks, over tables in Azure Blob, S3 (and MinIO, R2), Google
Cloud Storage, any HTTPS server that answers range requests, or files picked from disk.

## In React

```jsx
import { s3, sts } from "paris-parquet";
import { useParquet } from "paris-parquet/react";

const sales = s3({ bucket: "sales", region: "eu-west-1", auth: sts(getCredentials) });

function Orders() {
  const { data, error } = useParquet(sales, "orders/", "SELECT status, count(*) AS n FROM orders GROUP BY status");
  if (error) return <p>{error.message}</p>;
  return data ? <Table columns={data.columns} rows={data.rows} /> : <p>Reading…</p>;
}
```

`orders/` is every Parquet file under that prefix, read as one table, `orders`. The engine runs in its own Worker; one
engine serves the page unless a `<ParisProvider engine={createEngine({ budget })}>` gives another. For SQL over
several tables, open each with `useParquet` and ask `useQuery`.

Two small apps show it whole: [examples/local](examples/local) (files picked on the computer) and
[examples/minio](examples/minio) (a MinIO bucket, each request signed by the app's server).
The hooks, what a result holds and how long a table lives are in [docs/hooks.md](docs/hooks.md); each store, each way
of signing it (presigned URLs and SAS, OAuth tokens, temporary keys signed with SigV4 in the browser, a broker) and the
CORS each needs are in [docs/stores-and-auth.md](docs/stores-and-auth.md). Credentials stay on the page's thread: the
engine's worker asks for one signed request at a time.
How it holds up as a table grows to 100 M rows or 200 columns, joins included, and where it stops, is in
[docs/performance.md](docs/performance.md).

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
| `examples/` | two React apps over the hooks: `local` (files on the computer) and `minio` (a bucket) |
| `tests` | `unit` mirrors `src`; `conformance` holds answers recorded from PostgreSQL 18.6; `architecture` the layer rules |

The dependency rule is in [docs/architecture.md](docs/architecture.md) and `tests/architecture/layers.test.js`.

## Checks

```
npm ci
npm run lint
npm test                # unit, client, hooks, architecture and conformance (core-pg, examples-tpcds-pg, regress-pg)
npm run test:browser    # the client in Chromium and WebKit, the engine in its Worker
npm run test:live       # every store and auth against MinIO, Azurite and fake-gcs-server (Docker)
node tests/examples/local.mjs   # an example, built, in Chromium and WebKit (and tests/examples/minio.mjs)
npm run check:kernels   # the inlined kernels are the vendored release
```

## Licence

Apache-2.0 (`LICENSE`). The kernels' tables are RFC 7932 and RFC 8878 data (`vendor/paris-kernels`); metchurial's
front end carries its own notices (`vendor/metchurial/LICENSE-BUNDLE.md`, `THIRD_PARTY_NOTICES.txt`).
