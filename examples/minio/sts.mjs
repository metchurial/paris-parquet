// Temporary keys from MinIO's STS (AssumeRole), as the app's server asks for them: a form POST signed with SigV4 in
// its Authorization header, with the server's own long-lived keys. The browser gets only what this returns: keys that
// expire in DurationSeconds.
import { createHash, createHmac } from "node:crypto";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (k, s) => createHmac("sha256", k).update(s).digest();

/**
 * @param {{ endpoint: string, accessKeyId: string, secretAccessKey: string, region?: string, seconds?: number }} o
 * @returns {Promise<{ accessKeyId: string, secretAccessKey: string, sessionToken: string, expiresAt: number }>}
 */
export async function assumeRole(o) {
  const url = new URL(o.endpoint.replace(/\/+$/, "") + "/");
  const region = o.region ?? "us-east-1";
  const body = new URLSearchParams({ Action: "AssumeRole", Version: "2011-06-15", DurationSeconds: String(o.seconds ?? 900) }).toString();
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const headers = { "content-type": "application/x-www-form-urlencoded; charset=utf-8", host: url.host, "x-amz-content-sha256": sha256(body), "x-amz-date": amzDate };
  const signed = Object.keys(headers).sort();
  const canonical = ["POST", "/", "", signed.map((h) => `${h}:${headers[h]}\n`).join(""), signed.join(";"), headers["x-amz-content-sha256"]].join("\n");
  const scope = `${day}/${region}/sts/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = ["aws4_request"].reduce((k, s) => hmac(k, s), hmac(hmac(hmac("AWS4" + o.secretAccessKey, day), region), "sts"));
  const auth = `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signed.join(";")}, Signature=${createHmac("sha256", key).update(toSign).digest("hex")}`;
  const { host, ...sent } = headers;
  const r = await fetch(url, { method: "POST", headers: { ...sent, authorization: auth }, body });
  const text = await r.text();
  if (!r.ok) throw new Error(`AssumeRole answered ${r.status}: ${text.slice(0, 200)}`);
  const tag = (name) => (text.match(new RegExp(`<${name}>([^<]*)</${name}>`)) || [])[1];
  return { accessKeyId: tag("AccessKeyId"), secretAccessKey: tag("SecretAccessKey"), sessionToken: tag("SessionToken"), expiresAt: Date.parse(tag("Expiration")) };
}
