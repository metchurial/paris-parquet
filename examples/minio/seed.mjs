// Puts the repository's sample data (data/) in MinIO: the bucket, then each file, by presigned PUTs made with the
// server's keys (paris-parquet's own presignV4). Run once after `npm run minio`.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { presignV4 } from "paris-parquet";
import { MINIO } from "./env.mjs";

const data = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(path.join(dir, n)).isDirectory() ? walk(path.join(dir, n)) : [path.join(dir, n)]));
const put = async (key, body) => {
  const url = await presignV4({ url: `${MINIO.endpoint}/${MINIO.bucket}${key ? "/" + key : ""}`, method: "PUT", region: MINIO.region, credentials: MINIO, expiresIn: 300 });
  const r = await fetch(url, { method: "PUT", body });
  if (!r.ok && !(key === "" && r.status === 409)) throw new Error(`PUT ${key || "the bucket"}: ${r.status} ${await r.text()}`);
};

for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${MINIO.endpoint}/minio/health/live`)).ok) break;
  } catch {}
  if (i > 60) throw new Error(`MinIO does not answer at ${MINIO.endpoint}: npm run minio`);
  await new Promise((r) => setTimeout(r, 500));
}
await put("", undefined);
const keys = walk(data).filter((f) => /\.parquet$/.test(f)).map((f) => path.relative(data, f).split(path.sep).join("/"));
for (const key of keys) await put(key, readFileSync(path.join(data, key)));
console.log(`seeded ${MINIO.endpoint}/${MINIO.bucket}: ${keys.join(", ")}`);
