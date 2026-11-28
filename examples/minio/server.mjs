// The app's server: it holds MinIO's keys and signs each request the page asks for. The browser never sees a key.
import { createServer } from "node:http";
import { presignV4 } from "paris-parquet";
import { MINIO } from "./minio.mjs";

createServer(async (req, res) => {
  const body = JSON.parse(await new Promise((done) => { let b = ""; req.on("data", (c) => (b += c)).on("end", () => done(b)); }));
  // a real server checks here who is asking and what they may read
  const url = new URL(`${MINIO.endpoint}/${MINIO.bucket}/${body.op === "list" ? "" : body.key}`);
  if (body.op === "list") url.search = new URLSearchParams({ "list-type": "2", prefix: body.prefix ?? "", ...(body.delimiter && { delimiter: body.delimiter }) });
  const signed = await presignV4({ url: url.href, method: body.op === "head" ? "HEAD" : "GET", region: MINIO.region, credentials: MINIO, expiresIn: 300 });
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: signed, expiresAt: Date.now() + 300_000 }));
}).listen(Number(process.env.PORT || 8795), () => console.log("signing at http://127.0.0.1:" + (process.env.PORT || 8795)));
