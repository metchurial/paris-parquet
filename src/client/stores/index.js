// The stores a table is read from, one module each; adding a vendor is adding one here.

export { azureBlob } from "./azure-blob.js";
export { files } from "./files.js";
export { gcs } from "./gcs.js";
export { https } from "./https.js";
export { listGiven, listPage } from "./listing.js";
export { s3 } from "./s3.js";
export { keyPath, makeStore } from "./store.js";
