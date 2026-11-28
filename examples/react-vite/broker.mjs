// A broker for the example: the app's server, which holds the storage keys and signs each request the page asks for,
// so the browser holds no credential (paris-parquet's broker auth). It signs S3 GETs with SigV4 for 5 minutes.
//
//   AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… S3_BUCKET=… S3_REGION=eu-west-1 [S3_ENDPOINT=http://127.0.0.1:9000] npm run broker
//   then in the app: S3, the bucket, auth "broker", brokerUrl http://127.0.0.1:8787/sign
//
// A real broker checks who is asking (the app's session) and what they may read before it signs anything.
import { createServer } from "node:http";
import { presignV4 } from "paris-parquet";

const env = process.env;
const region = env.S3_REGION || "us-east-1";
const endpoint = env.S3_ENDPOINT || `https://s3.${region}.amazonaws.com`;
const base = env.S3_ENDPOINT ? `${endpoint.replace(/\/+$/, "")}/${env.S3_BUCKET}` : `https://${env.S3_BUCKET}.s3.${region}.amazonaws.com`;
const credentials = { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN };
const ORIGIN = env.APP_ORIGIN || "http://localhost:5173";

createServer((req, res) => {
  res.setHeader("access-control-allow-origin", ORIGIN);
  res.setHeader("access-control-allow-headers", "content-type");
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  if (req.method !== "POST" || req.url !== "/sign") return res.writeHead(404).end();
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const r = JSON.parse(body || "{}");
    if (!["list", "read", "head"].includes(r.op)) return res.writeHead(403).end();
    const u = new URL(r.op === "list" ? `${base}/` : `${base}/${String(r.key).split("/").map(encodeURIComponent).join("/")}`);
    if (r.op === "list") {
      u.searchParams.set("list-type", "2");
      u.searchParams.set("prefix", r.prefix ?? "");
      if (r.delimiter) u.searchParams.set("delimiter", r.delimiter);
      if (r.cursor) u.searchParams.set("continuation-token", r.cursor);
    }
    const url = await presignV4({ url: u.toString(), method: r.op === "head" ? "HEAD" : "GET", region, credentials, expiresIn: 300 });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url, expiresAt: Date.now() + 300_000 }));
  });
}).listen(8787, "127.0.0.1", () => console.log(`broker for ${base} at http://127.0.0.1:8787/sign`));
