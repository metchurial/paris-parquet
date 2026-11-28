# paris-parquet in a React app

A Vite and React app over paris-parquet's hooks: pick a store, browse it, open objects and folders as tables, and run
PostgreSQL's SQL over them, with the diagnostics the SQL front end gives while you type and what each query read.

```
cd examples/react-vite
npm install
npm run dev            # http://localhost:5173
```

It opens on the sample data (the repository's `data/`, served by the app at its own origin): `orders` and `customers`
are open and a join is ready to run. **Store** connects to another:

| store | fields | auth |
|---|---|---|
| Files on this computer | the files you pick | none: read in place |
| Amazon S3 / MinIO / R2 | bucket, region, endpoint (for MinIO or R2) | temporary keys (SigV4 signed in the browser), the broker, or none for a public bucket |
| Azure Blob Storage | account, container, endpoint (for Azurite) | a SAS URL, an Entra ID token, the broker, or none |
| Google Cloud Storage | bucket, endpoint (for fake-gcs-server) | an OAuth token, the broker, or none |
| HTTPS server | base URL, the keys under it | none |

A store answers a browser only if its CORS rules allow this app's origin (`docs/stores-and-auth.md` has each
vendor's). Credentials typed here stay in the tab; a real app fetches short-lived ones or signs on its server.

## The broker

`broker.mjs` is the app's server side of the broker auth: it holds the S3 keys and signs each request the page asks
for, so the browser holds none.

```
AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… S3_BUCKET=… S3_REGION=eu-west-1 npm run broker
```

Then in the app: Amazon S3, the bucket, auth `broker`, brokerUrl `http://127.0.0.1:8787/sign`. A real broker checks
who is asking and what they may read before it signs.

## Where each part is

| file | what it shows |
|---|---|
| `src/main.jsx` | one engine for the app (`createEngine()`, in its own Worker), given by `ParisProvider` |
| `src/stores.js` | a store from a form: `s3`, `azureBlob`, `gcs`, `https`, `files`, each with its auth |
| `src/App.jsx` | `useStoreList` (the listing), `useParquet` (a table), `useTables`, `useDiagnostics`, `useQuery` (answer and report) |
| `vite.config.js` | the package left out of pre-bundling, so Vite follows its Worker and its front end |
| `check.mjs` | the built app in Chromium and WebKit: `npm run build && npm run check` |
