// An S3 bucket, or an S3-compatible one (MinIO, Cloudflare R2, …) at its own endpoint: read by range with URLs the
// app presigns, temporary keys signed here (SigV4), the app's broker, or nothing for a public bucket. AWS is addressed
// virtual-hosted (bucket.s3.<region>.amazonaws.com); another endpoint path style, unless `pathStyle: false`.

import { s3BucketBase } from "../../infrastructure/sources/store-source.js";
import { presignV4 } from "../auth/sigv4.js";
import { checkRead, keyPath, makeStore, signed, unsupported } from "./store.js";

/* how long a URL made from temporary keys lasts: a range read is quick, and a later one asks again */
const PRESIGN_SECONDS = 900;

/**
 * @param {{ bucket: string, region?: string, endpoint?: string, pathStyle?: boolean, auth: any, name?: string }} o
 */
export function s3(o) {
  const region = o.region ?? "us-east-1";
  const endpoint = o.endpoint ?? `https://s3.${region}.amazonaws.com`;
  const base = o.pathStyle === false && !/amazonaws\.com/i.test(endpoint)
    ? endpoint.replace(/:\/\//, `://${o.bucket}.`).replace(/\/+$/, "")
    : s3BucketBase({ endpoint, bucket: o.bucket });
  const name = o.name ?? o.bucket;
  const urlOf = (r) => {
    if (r.op !== "list") return base + "/" + keyPath(r.key);
    const q = new URLSearchParams({ "list-type": "2", prefix: r.prefix ?? "" });
    if (r.delimiter) q.set("delimiter", r.delimiter);
    if (r.limit) q.set("max-keys", String(r.limit));
    if (r.cursor) q.set("continuation-token", r.cursor);
    return base + "/?" + q;
  };
  const method = (r) => (r.op === "head" ? "HEAD" : "GET");
  const auth = o.auth;
  const sign = async (r) => {
    checkRead(r);
    switch (auth?.kind) {
      case "anonymous": return signed({ url: urlOf(r) }, method(r));
      case "sts": {
        const c = await auth.current();
        const left = Math.floor(((c.expiresAt ?? Infinity) - Date.now()) / 1000) - 30;
        const expiresIn = Math.max(30, Math.min(PRESIGN_SECONDS, left));
        const url = await presignV4({ url: urlOf(r), method: method(r), region, credentials: c, expiresIn });
        return signed({ url, expiresAt: Date.now() + expiresIn * 1000 }, method(r));
      }
      case "presigned": return signed(await auth.sign(r, { kind: "s3", name }), method(r));
      case "broker": return signed(await auth.ask({ store: name, ...r }), method(r));
      default: throw unsupported("an S3 bucket", auth);
    }
  };
  return makeStore({ kind: "s3", name, sign, where: base });
}
