// Copies the repository's data/ into the bucket "lake".
import { readdirSync, readFileSync } from "node:fs";
import { presignV4 } from "paris-parquet";
import { MINIO } from "./minio.mjs";

const put = async (key, body) => {
  const url = await presignV4({ url: `${MINIO.endpoint}/${MINIO.bucket}/${key}`, method: "PUT", region: MINIO.region, credentials: MINIO, expiresIn: 60 });
  await fetch(url, { method: "PUT", body });
};

await put("", undefined); // the bucket
for (const file of readdirSync("../../data", { recursive: true }).filter((f) => f.endsWith(".parquet"))) {
  await put(file, readFileSync(`../../data/${file}`));
  console.log("uploaded", file);
}
