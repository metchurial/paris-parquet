# Stores and how they are signed

A store is where a table's files are: `s3`, `azureBlob`, `gcs`, `https` or `files`. Each one turns a request (list a
level, read or head an object) into a URL and its headers, with the auth it was made with. The signing runs on the
page's own thread, where the app's credentials are; the engine, in its worker, asks for one signed request at a time
and never holds a key. A read is by HTTP range: a table's footer first (one or two requests), then only the row groups
and pages its conditions can match, with `If-Match` on the object's ETag so a file replaced mid-read fails rather than
mixes two versions.

## Stores

| store | addresses | listing |
|---|---|---|
| `s3({ bucket, region, endpoint?, pathStyle?, auth })` | AWS virtual-hosted (`bucket.s3.<region>.amazonaws.com`); another `endpoint` (MinIO, Cloudflare R2, …) path style | ListObjectsV2 |
| `azureBlob({ account, container, endpoint?, auth })` | `https://<account>.blob.core.windows.net/<container>`; Azurite's `endpoint` (`http://127.0.0.1:10000/devstoreaccount1`) | List Blobs |
| `gcs({ bucket, endpoint?, auth })` | the JSON API (`/download/storage/v1/b/<bucket>/o/<object>?alt=media`); fake-gcs-server's `endpoint` | `objects.list` |
| `https({ base, keys, headers? })` | `base/<key>`, any server that answers range requests | the `keys` it is given |
| `files(fileList)` | files the person picked or dropped, read in place by slice | their names (a folder's relative paths) |

## Auth

| auth | stores | what the app gives | what goes in each request |
|---|---|---|---|
| `presigned(fn)` | all | `fn(request, store)` returns `{ url, headers?, expiresAt? }`: a pre-signed S3 or GCS URL, a blob's SAS | that URL |
| `sas(url \| fn)` | Azure | a container's SAS URL, or a function that fetches a fresh one | the SAS in the query, fetched again a minute before its `se` |
| `token(getToken)` | Azure, GCS | an OAuth token: Microsoft Entra ID (MSAL), Google | `Authorization: Bearer …` (and `x-ms-version` for Azure), fetched again before it expires |
| `sts(getCredentials)` | S3 | temporary keys `{ accessKeyId, secretAccessKey, sessionToken, expiresAt }` (STS, Cognito) | a SigV4 presigned URL made in the browser, valid 15 minutes or until the keys expire |
| `broker(url \| fn)` | S3, Azure, GCS | the app's own endpoint: `POST { store, op, key, prefix, delimiter, cursor }` → `{ url, headers?, expiresAt? }` | what the server signed: the browser holds no storage credential |
| `anonymous()` | S3, Azure, GCS | nothing: a public bucket or container | nothing |

An account key never belongs in a browser: whatever the app hands it, a person can read. Use one of these.

## Examples

Each store is made once (in React, inside `useMemo`, so a new render does not make a new store) and handed to
`useParquet`, `useStoreList` or `engine.table`. A path ending in `/` is a folder: every readable file under it is one
table, and a Hive-partitioned folder's `year=2024/` parts become columns.

### Files on the person's computer

```jsx
import { files } from "paris-parquet";

function Picker() {
  const [picked, setPicked] = useState([]);
  const store = useMemo(() => (picked.length ? files(picked) : null), [picked]);
  const orders = useParquet(store, "orders.parquet");             // a picked file, by its name
  const events = useParquet(store, "events/", { as: "events" });  // a picked folder (webkitdirectory), by its path
  return <input type="file" multiple webkitdirectory="" onChange={(e) => setPicked([...e.target.files])} />;
}
```

Nothing is uploaded: a file is read in place, by slice. [examples/local-files](../examples/local-files) is a whole app.

### Amazon S3 with temporary keys (Cognito)

```js
import { fromCognitoIdentityPool } from "@aws-sdk/credential-providers";
import { s3, sts } from "paris-parquet";

const credentials = fromCognitoIdentityPool({ clientConfig: { region: "eu-west-1" }, identityPoolId: "eu-west-1:…" });
const sales = s3({
  bucket: "sales",
  region: "eu-west-1",
  auth: sts(async () => {
    const c = await credentials();                         // the SDK refreshes them; paris-parquet asks again before expiry
    return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken, expiresAt: c.expiration };
  }),
});
```

The page signs each range read with SigV4 itself, valid 15 minutes or until the keys expire. The keys come from
anywhere that hands out short-lived ones: Cognito, `AssumeRoleWithWebIdentity`, or the app's own server:

```js
const sales = s3({ bucket: "sales", region: "eu-west-1", auth: sts(() => fetch("/api/credentials").then((r) => r.json())) });
```

### MinIO, Cloudflare R2 and other S3-compatible stores

```js
const lake = s3({ bucket: "lake", endpoint: "http://127.0.0.1:9000", auth: sts(getCredentials) });          // MinIO, path style
const r2 = s3({ bucket: "lake", region: "auto", endpoint: "https://<account>.r2.cloudflarestorage.com", auth: presigned(signOnServer) });
```

MinIO's own STS (`AssumeRole`) hands out temporary keys from the server's: [examples/minio](../examples/minio) does it,
and reads the same bucket through a broker too.

### S3 with URLs the app's server presigns

```js
import { presigned, s3 } from "paris-parquet";

const sales = s3({
  bucket: "sales",
  region: "eu-west-1",
  /* request: { op: "list" | "read" | "head", key, prefix, delimiter, cursor, limit } */
  auth: presigned(async (request) => {
    const r = await fetch("/api/presign", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    return r.json();                                       // { url, expiresAt }
  }),
});
```

`presigned` and `broker` differ only in who shapes the request: `presigned` hands the app's function the request and
the store, `broker` posts `{ store, ...request }` to a URL.

### Azure Blob Storage with a SAS

```js
import { azureBlob, sas } from "paris-parquet";

/* a container SAS the app's server makes (read and list, an hour), fetched again a minute before its se */
const lake = azureBlob({
  account: "contoso",
  container: "lake",
  auth: sas(() => fetch("/api/sas?container=lake").then((r) => r.text())),
});

/* or a SAS URL the app already has */
const fixed = azureBlob({ account: "contoso", container: "lake", auth: sas("https://contoso.blob.core.windows.net/lake?sv=…&sp=rl&sig=…") });

/* Azurite, the local emulator */
const local = azureBlob({ container: "lake", endpoint: "http://127.0.0.1:10000/devstoreaccount1", auth: sas(azuriteSasUrl) });
```

### Azure Blob Storage with Microsoft Entra ID (MSAL)

```js
import { PublicClientApplication } from "@azure/msal-browser";
import { azureBlob, token } from "paris-parquet";

const msal = new PublicClientApplication({ auth: { clientId: "…", authority: "https://login.microsoftonline.com/<tenant>" } });
await msal.initialize();
const lake = azureBlob({
  account: "contoso",
  container: "lake",
  auth: token(async () => {
    const r = await msal.acquireTokenSilent({ scopes: ["https://storage.azure.com/user_impersonation"], account: msal.getAllAccounts()[0] });
    return { token: r.accessToken, expiresAt: r.expiresOn.getTime() };
  }),
});
```

The person needs a data role on the container (Storage Blob Data Reader); the requests carry `Authorization: Bearer`
and `x-ms-version`.

### Google Cloud Storage with an OAuth token

```js
import { gcs, token } from "paris-parquet";

/* Google Identity Services' token client, read-only scope */
const client = google.accounts.oauth2.initTokenClient({ client_id: "…", scope: "https://www.googleapis.com/auth/devstorage.read_only", callback: () => {} });
const nextToken = () => new Promise((resolve) => {
  client.callback = (r) => resolve({ token: r.access_token, expiresAt: Date.now() + r.expires_in * 1000 });
  client.requestAccessToken({ prompt: "" });
});
const lake = gcs({ bucket: "lake", auth: token(nextToken) });

/* a public bucket, or fake-gcs-server for local tests */
const open = gcs({ bucket: "public-data", auth: anonymous() });   // import { anonymous } from "paris-parquet"
const local = gcs({ bucket: "lake", endpoint: "http://127.0.0.1:4443", auth: anonymous() });
```

### A plain HTTPS server or a CDN

```js
import { https } from "paris-parquet";

/* a server has no listing, so the keys under base are named; headers go with every request */
const cdn = https({ base: "https://data.example.com/exports", keys: ["orders.parquet", "events/year=2024/month=01/part-0.parquet"], headers: { "x-api-key": "…" } });
```

### A broker: the browser holds no credential

On the page:

```js
import { broker, s3 } from "paris-parquet";

const sales = s3({ bucket: "sales", region: "eu-west-1", auth: broker("/api/sign", { credentials: "include" }) });
```

On the app's server, which holds the keys and checks the person first (Node, with paris-parquet's own presigner):

```js
import { createServer } from "node:http";
import { presignV4 } from "paris-parquet";

const base = "https://sales.s3.eu-west-1.amazonaws.com";
const credentials = { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN };

createServer(async (req, res) => {
  const r = JSON.parse(await new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c)).on("end", () => ok(b)); }));
  if (!["list", "read", "head"].includes(r.op) || !mayRead(req, r)) return res.writeHead(403).end();   // who is asking, and for what
  const u = new URL(r.op === "list" ? base + "/" : base + "/" + r.key.split("/").map(encodeURIComponent).join("/"));
  if (r.op === "list") for (const [k, v] of Object.entries({ "list-type": "2", prefix: r.prefix ?? "", ...(r.delimiter && { delimiter: r.delimiter }), ...(r.cursor && { "continuation-token": r.cursor }) })) u.searchParams.set(k, v);
  const url = await presignV4({ url: u.toString(), method: r.op === "head" ? "HEAD" : "GET", region: "eu-west-1", credentials, expiresIn: 300 });
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url, expiresAt: Date.now() + 300_000 }));
}).listen(8787);
```

The same server can answer for Azure (a SAS per blob) or GCS (a V4 signed URL); the page's store only changes its kind.

### In Node

```js
import { createEngine, s3, sts } from "paris-parquet";

const engine = createEngine({ worker: false });           // the engine on this thread
const release = engine.table(s3({ bucket: "sales", region: "eu-west-1", auth: sts(fromEnv) }), "orders/", { as: "orders" }).acquire();
const { data } = await engine.query("SELECT count(*) FROM orders");
release();
```

## CORS

A browser reads a store only if the store allows the page's origin. Each needs `GET` and `HEAD`, the request headers
`Range` and `If-Match` (and `Authorization` with a token, `x-ms-version` for Azure), and must expose `ETag`,
`Content-Range` and `Content-Length`, or the reader cannot pin a version or learn a file's size.

- **S3**: the bucket's CORS configuration: `AllowedMethods GET HEAD`, `AllowedHeaders Range If-Match`, `ExposeHeaders
  ETag Content-Range Content-Length`. MinIO takes `MINIO_API_CORS_ALLOW_ORIGIN`.
- **Azure Blob**: the account's Blob service CORS rules (allowed origins, `GET HEAD`, allowed headers `range,if-match,
  authorization,x-ms-version`, exposed headers `etag,content-range,content-length`). Azurite allows every origin with
  `--loose`.
- **GCS**: the bucket's CORS (`gcloud storage buckets update gs://<bucket> --cors-file=cors.json`), with `responseHeader`
  `ETag`, `Content-Range`, `Content-Length`.
- **HTTPS**: the server's own `Access-Control-*` headers, as above.

## Checks

The examples run in CI: [examples/react-vite](../examples/react-vite) (every store in one app),
[examples/local-files](../examples/local-files) and [examples/minio](../examples/minio) (STS keys and a broker).

`tests/client/stores.test.js` holds each store's addresses and each auth's signing to what the vendors document, and
`tests/client/sigv4.test.js` the SigV4 signature to AWS's own worked example. `npm run test:live` runs every store and
auth against its emulator (MinIO, Azurite, fake-gcs-server; needs Docker), and `npm run test:browser` the client in
Chromium and WebKit with the engine in its Worker.
