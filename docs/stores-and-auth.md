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

`tests/client/stores.test.js` holds each store's addresses and each auth's signing to what the vendors document, and
`tests/client/sigv4.test.js` the SigV4 signature to AWS's own worked example. `npm run test:live` runs every store and
auth against its emulator (MinIO, Azurite, fake-gcs-server; needs Docker), and `npm run test:browser` the client in
Chromium and WebKit with the engine in its Worker.
