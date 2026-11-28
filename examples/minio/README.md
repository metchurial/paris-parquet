# Query a MinIO bucket

Read Parquet files straight from a MinIO bucket and query them with SQL in the browser. The app's server signs each
request, so the browser never holds a storage key.

```
npm install
npm run minio     # MinIO in Docker at 127.0.0.1:9000
npm run seed      # the repository's data/ into the bucket "lake"
npm run server    # the signing server
npm run dev
```

The whole integration:

```jsx
// the bucket, each request signed by the app's server
const lake = s3({ bucket: "lake", endpoint: "http://127.0.0.1:9000", auth: broker("/sign") });

// a file and a folder as tables
const orders = useParquet(lake, "orders.parquet");
const events = useParquet(lake, "events/", { as: "events" });

// SQL over them
const result = useQuery("SELECT event, count(*) FROM events GROUP BY event");
```

`server.mjs` is the signing side, a few lines with `presignV4`. On AWS the page is the same with `s3({ bucket, region,
auth })`; for temporary keys instead of a broker, see `docs/stores-and-auth.md`.
