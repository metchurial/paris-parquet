// The app's server, the only place MinIO's own keys are. It gives the page two ways to read the bucket:
//   GET  /api/credentials  temporary keys from MinIO's STS (AssumeRole, 15 minutes), for the page's sts() auth
//   POST /api/sign         one request signed here and nothing else, for the page's broker() auth
//   GET  /api/config       where MinIO is and the bucket, so the built app is not tied to a port
// A real server checks who is asking (the app's session) and what they may read before it hands out either.
import { createServer } from "node:http";
import { presignV4 } from "paris-parquet";
import { MINIO } from "./env.mjs";
import { assumeRole } from "./sts.mjs";

const PORT = Number(process.env.PORT || 8795);
const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
let handedOut = 0, signed = 0;

/** One read request (list a level, read or head an object) of the bucket, as a presigned URL. */
async function signOne(r) {
  if (!["list", "read", "head"].includes(r.op)) return null;
  const u = new URL(r.op === "list" ? `${MINIO.endpoint}/${MINIO.bucket}/` : `${MINIO.endpoint}/${MINIO.bucket}/${String(r.key).split("/").map(encodeURIComponent).join("/")}`);
  if (r.op === "list") {
    u.searchParams.set("list-type", "2");
    u.searchParams.set("prefix", r.prefix ?? "");
    if (r.delimiter) u.searchParams.set("delimiter", r.delimiter);
    if (r.cursor) u.searchParams.set("continuation-token", r.cursor);
    if (r.limit) u.searchParams.set("max-keys", String(r.limit));
  }
  return { url: await presignV4({ url: u.toString(), method: r.op === "head" ? "HEAD" : "GET", region: MINIO.region, credentials: MINIO, expiresIn: 300 }), expiresAt: Date.now() + 300_000 };
}

createServer((req, res) => {
  if (req.url === "/api/config") return json(res, 200, { endpoint: MINIO.endpoint, bucket: MINIO.bucket, region: MINIO.region, handedOut, signed });
  if (req.url === "/api/credentials" && req.method === "GET") {
    return assumeRole({ ...MINIO, seconds: 900 }).then((c) => (handedOut++, json(res, 200, c)), (e) => json(res, 502, { error: e.message }));
  }
  if (req.url === "/api/sign" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const s = await signOne(JSON.parse(body || "{}"));
      if (!s) return json(res, 403, { error: "only list, read and head are signed" });
      signed++;
      return json(res, 200, s);
    });
    return undefined;
  }
  return json(res, 404, { error: "not here" });
}).listen(PORT, "127.0.0.1", () => console.log(`the app's server at http://127.0.0.1:${PORT}, for ${MINIO.endpoint}/${MINIO.bucket}`));
