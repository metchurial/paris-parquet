// paris-parquet's client: the engine, reached from a page or a Node program, over tables in object stores and files.
//
//   const engine = createEngine();
//   const sales = s3({ bucket: "sales", region: "eu-west-1", auth: sts(getCredentials) });
//   const release = engine.table(sales, "orders/", { as: "orders" }).acquire();
//   const { data, report } = await engine.query("SELECT status, count(*) FROM orders GROUP BY status");

export { anonymous, broker, presigned, presignV4, sas, sts, token } from "./auth/index.js";
export { dialectOf, dialects } from "./dialects/index.js";
export { createEngine } from "./engine.js";
export { QueryRefused, StoreError } from "./errors.js";
export { azureBlob, files, gcs, https, s3 } from "./stores/index.js";
