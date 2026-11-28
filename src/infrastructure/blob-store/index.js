/**
 * Object storage (P10, decision 5): the BlobStore port's adapter for S3 (which the backend's directory store speaks), the
 * broker signer it is built on, the HTTP, XML, body and operation pieces a store's adapter is made of (the parquet URL
 * source shares the first two); and the browser shapes' store in IndexedDB (P11). Azure Blob's adapter is a
 * module of its own (infrastructure/azure-blob).
 */

export { bodyChunks, bodyHead, concatBytes, fixedParts, mapLimited } from "./body.js";
export { brokerSigner } from "./broker-signer.js";
export { blobBackoff, blobError, blobFetch, blobSend, signedUrls } from "./http.js";
export { indexedDbBlobStore } from "./indexeddb.js";
export { deleteIfOrphan, prepend, readRange } from "./operations.js";
export { S3_MIN_PART, S3_SINGLE_PUT_MAX, s3BlobStore } from "./s3.js";
export { parseXml, xmlChild, xmlChildren, xmlDecode, xmlEscape, xmlText } from "./xml.js";
