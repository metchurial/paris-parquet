// A Google Cloud Storage bucket, read by range: an OAuth bearer token, URLs the app signs (V4 signed URLs), the app's
// broker, or nothing for a public bucket. Objects are read and listed through the JSON API, which a token and a CORS
// rule on the bucket are enough for; fake-gcs-server works the same at its endpoint.

import { checkRead, makeStore, signed, unsupported } from "./store.js";

/**
 * @param {{ bucket: string, endpoint?: string, auth: any, name?: string }} o `endpoint`, https://storage.googleapis.com
 *   unless given
 */
export function gcs(o) {
  const endpoint = (o.endpoint ?? "https://storage.googleapis.com").replace(/\/+$/, "");
  const bucket = encodeURIComponent(o.bucket);
  const name = o.name ?? o.bucket;
  const urlOf = (r) => {
    if (r.op === "list") {
      const q = new URLSearchParams({ prefix: r.prefix ?? "" });
      if (r.delimiter) q.set("delimiter", r.delimiter);
      if (r.limit) q.set("maxResults", String(r.limit));
      if (r.cursor) q.set("pageToken", r.cursor);
      return `${endpoint}/storage/v1/b/${bucket}/o?${q}`;
    }
    return `${endpoint}/download/storage/v1/b/${bucket}/o/${encodeURIComponent(r.key)}?alt=media`;
  };
  const method = (r) => (r.op === "head" ? "HEAD" : "GET");
  const auth = o.auth;
  const sign = async (r) => {
    checkRead(r);
    switch (auth?.kind) {
      case "anonymous": return signed({ url: urlOf(r) }, method(r));
      case "token": {
        const { token, expiresAt } = await auth.current();
        return signed({ url: urlOf(r), headers: { authorization: `Bearer ${token}` }, expiresAt }, method(r));
      }
      case "presigned": return signed(await auth.sign(r, { kind: "gcs", name }), method(r));
      case "broker": return signed(await auth.ask({ store: name, ...r }), method(r));
      default: throw unsupported("a GCS bucket", auth);
    }
  };
  return makeStore({ kind: "gcs", name, sign, where: `${endpoint}/${o.bucket}` });
}
