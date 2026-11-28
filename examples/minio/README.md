# Query a MinIO bucket

A React app that reads a MinIO bucket from the browser by HTTP range and runs PostgreSQL's SQL over it, in two ways
that keep MinIO's own keys on the app's server:

| mode | the page asks the app's server for | the page signs | the page holds |
|---|---|---|---|
| temporary keys | keys from MinIO's STS (`AssumeRole`), 15 minutes (`GET /api/credentials`) | each range read, with SigV4 (`sts()`) | keys that expire |
| broker | one signed request at a time (`POST /api/sign`) | nothing (`broker()`) | nothing |

```
cd examples/minio
npm install
npm run minio          # MinIO in Docker at 127.0.0.1:9000 (compose.yaml), CORS open to this app
npm run seed           # the repository's data/ into the bucket "lake"
npm run server         # the app's server at 127.0.0.1:8795: /api/credentials, /api/sign, /api/config
npm run dev            # http://localhost:5175
```

The page lists the bucket, opens `events/` (four Hive-partitioned files, one table), `orders` and `customers`, and runs
SQL over them; switch the mode and the same tables open again through the other kind of signing.

| file | what it shows |
|---|---|
| `src/App.jsx` | `s3({ endpoint, bucket, auth })` with `sts(...)` or `broker(...)`; `useStoreList`, `useParquet` for a folder and a file, `useQuery` |
| `server.mjs` | the app's server: temporary keys from MinIO's STS, or a presigned URL per request (`presignV4`) |
| `sts.mjs` | `AssumeRole` as MinIO wants it: a form POST signed with SigV4 in its header |
| `seed.mjs` | the bucket and the sample files, by presigned PUTs |
| `check.mjs` | everything above in Chromium and WebKit, with MinIO on a port of its own: `npm run build && npm run check` |

A real server checks who is asking, and what they may read, before it hands out keys or signs a request. On AWS the
same page works with `s3({ bucket, region, auth })` and keys from AWS STS or Cognito; nothing else changes.
