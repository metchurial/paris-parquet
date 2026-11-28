# React hooks

`paris-parquet/react` is a handful of hooks over one engine. The engine runs in its own Web Worker, so reading
footers, decoding pages, folding and ranking never hold the page's thread; the hooks give a component the table and
the answer it asks for, and keep them in step with what it renders.

```jsx
import { s3, sts } from "paris-parquet";
import { useParquet } from "paris-parquet/react";

const sales = s3({ bucket: "sales", region: "eu-west-1", auth: sts(getCredentials) });   // made once, not per render

function Orders() {
  const q = useParquet(sales, "orders/", "SELECT status, count(*) AS n FROM orders GROUP BY status ORDER BY n DESC");
  if (q.status === "refused") return <p>Not answered: {q.refused.construct}. {q.refused.why}</p>;
  if (q.status === "error") return <p role="alert">{q.error.message}</p>;
  if (!q.data) return <p>Reading the footers…</p>;
  return <Table columns={q.data.columns} rows={q.data.rows} stale={q.isStale} />;
}
```

The table and its query in one hook. For SQL over several tables, open each with `useParquet(store, path)` and run
`useQuery(sql)`, which sees every open table:

```jsx
const orders = useParquet(sales, "orders/");
const customers = useParquet(sales, "customers.parquet");
const q = useQuery("SELECT c.country, count(*) FROM orders o JOIN customers c USING (customer_id) GROUP BY 1", {
  enabled: orders.status === "ready" && customers.status === "ready",
});
```

The hooks need no provider: without one they share one engine for the page (a Worker, a 512 MB budget per query).
`<ParisProvider engine={createEngine({ budget, worker })}>` gives a tree an engine of its own.

## The hooks

| hook | returns | what it does |
|---|---|---|
| `useParquet(store, path, { as, enabled })` | `{ status, table, error }` | Opens one object, or every readable object under a prefix ending in `/` (Hive partitions become columns), by its footers. SQL reads it by its last name without the extension (`orders/`, `orders.parquet`: `orders`), or by `as`. Shared by every component that asks for the same store, path and name; closed when the last unmounts. |
| `useParquet(store, path, sql, opts)` | `useQuery`'s state, with `table` | The table and a query over it: the query runs once the table is open and again when the text changes. `status` is the table's until it is open, then the query's. |
| `useQuery(sql, { enabled, limit, keepPrevious })` | `{ status, data, report, refused, error, isStale, refetch, cancel }` | Runs PostgreSQL's SQL over the open tables when the text or `enabled` changes. The run before is cancelled in the engine, not only ignored. The last answer stays, `isStale`, until the next arrives. |
| `useDiagnostics(sql, { debounceMs })` | `{ diagnostics, error }` | What the SQL front end says of the text once the typing pauses (150 ms), read against the open tables: an unknown column with the name it probably meant, a statement that ends too early. |
| `useTables()` | the open tables | Every table open or opening, with its rows, row groups, files, size and columns. |
| `useStoreList(store, prefix, { deep, limit })` | `{ status, entries, prefixes, hasMore, more }` | A store's listing a level of `/` at a time, the next page on demand. |
| `useEngine()` | the engine | The engine `ParisProvider` gives, or the page's own, for what the hooks do not cover (`engine.query`, `engine.list`). |

`status` is `idle` until there is something to do, then `loading`, then `ready` (a table), `success` (a query),
`refused` or `error`. A query is **refused** when the engine will not answer it as PostgreSQL would (`refused.construct`,
`refused.why`, `refused.range` in the text): it reads nothing first. It **fails** (`error`) when it tried and could not:
a store's 403, a file that is not parquet, the memory budget. The two are never mixed.

## What a result holds

`data.columns` names each column and its PostgreSQL type. `data.rows` is an array of one object per row, made the
first time it is read; `data.column(name)` gives one column's values without making rows. Values are what PostgreSQL
would show, in what JavaScript carries: numbers and booleans as they are, `bigint` past 2^53, `numeric` as its exact
text, `date` as `YYYY-MM-DD`, `timestamp` as ISO 8601, `bytea` as hex. `data.truncated` says the query had more rows
than `limit` (10,000 unless given).

`report` says what was read: each step (`scan`, `join`, `aggregate`, `sort`, …) with its rows and milliseconds, row
groups read and skipped, and per file the range requests and the bytes fetched.

## Lifetimes

- **StrictMode.** React mounts, unmounts and mounts a component again in development. A table's release waits a
  microtask before it closes, so the second mount takes it back and its footers are read once.
- **Shared tables.** Two components that ask for the same table share it. Two that ask for different files under one
  name get an error on the second, naming the clash, rather than one silently replacing the other.
- **Cancelling.** A query is cancelled when its text changes, when its component unmounts, or on `cancel()`; the
  engine stops at its next row group.

## Without React

The hooks sit on the client, which any code can use:

```js
import { createEngine, files } from "paris-parquet";

const engine = createEngine();
const release = engine.table(files(input.files), "orders.parquet").acquire();
const { data, report } = await engine.query("SELECT count(*) FROM orders", { signal });
release();
```

In Node, `createEngine({ worker: false })` runs the engine on the calling thread.

## The worker

`createEngine()` starts `paris-parquet`'s worker with `new Worker(new URL("./worker/engine.worker.js",
import.meta.url), { type: "module" })`, which Vite, webpack 5 and esbuild bundle as it is. A bundler that needs its own
worker entry takes `paris-parquet/worker` and passes the Worker in: `createEngine({ worker: new Worker(url, { type:
"module" }) })`. The worker fetches the SQL front end (`vendor/metchurial/metchurial-postgres.js`) and evaluates it,
so a Content Security Policy must allow `'unsafe-eval'` in the worker and `'wasm-unsafe-eval'` for the kernels.

## Dialects

The engine answers PostgreSQL. `dialect` (on `useQuery`, `useDiagnostics`, `engine.query`) takes `"postgres"`; any other
is an error that names the dialects there are. A dialect is a folder of its own under `src/client/dialects/`: its
front-end build and the profile it is evaluated with.
