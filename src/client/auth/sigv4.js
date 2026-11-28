// AWS Signature Version 4 in its query form, made in the browser with WebCrypto: a presigned GET (or HEAD) of one URL,
// valid for a few minutes, from temporary keys (STS, Cognito). Only the host is signed, so the range a read adds and
// the If-Match it pins the version with ride along unsigned, as S3 allows.

const encoder = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
async function hmac(key, text) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? encoder.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, encoder.encode(text));
}

/** RFC 3986's unreserved characters stay; everything else is percent-encoded, as SigV4 wants. @param {string} s */
export const awsEncode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/**
 * A presigned URL.
 * @param {{
 *   url: string, method?: "GET" | "HEAD", region: string, service?: string,
 *   credentials: { accessKeyId: string, secretAccessKey: string, sessionToken?: string },
 *   expiresIn: number, at?: Date,
 * }} o `expiresIn` in seconds (at most 604,800); `at`, the signing time (now unless a test names one)
 * @returns {Promise<string>}
 */
export async function presignV4(o) {
  const u = new URL(o.url);
  const at = o.at ?? new Date();
  const amzDate = at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const service = o.service ?? "s3";
  const scope = `${day}/${o.region}/${service}/aws4_request`;
  const params = [...u.searchParams.entries()];
  params.push(["X-Amz-Algorithm", "AWS4-HMAC-SHA256"], ["X-Amz-Credential", `${o.credentials.accessKeyId}/${scope}`], ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(Math.max(1, Math.min(604_800, Math.floor(o.expiresIn))))], ["X-Amz-SignedHeaders", "host"]);
  if (o.credentials.sessionToken) params.push(["X-Amz-Security-Token", o.credentials.sessionToken]);
  const query = params.map(([k, v]) => [awsEncode(k), awsEncode(v)]).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => k + "=" + v).join("&");
  /* the path as S3 has it: each segment encoded once (URL already encoded it, so decode first) */
  const path = u.pathname.split("/").map((seg) => awsEncode(decodeURIComponent(seg))).join("/") || "/";
  const canonical = [o.method ?? "GET", path, query, `host:${u.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256(canonical)].join("\n");
  let key = await hmac("AWS4" + o.credentials.secretAccessKey, day);
  key = await hmac(key, o.region);
  key = await hmac(key, service);
  key = await hmac(key, "aws4_request");
  return `${u.origin}${path}?${query}&X-Amz-Signature=${hex(await hmac(key, toSign))}`;
}
