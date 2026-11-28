/**
 * The ports: what the engine needs from outside, as shapes the adapters fill (docs/architecture.md).
 */

export { BLOB_OPS, BLOB_STORE_KINDS, BlobStoreError, BlobStoreKind, blobStoreOf, blobStores, registerBlobStore } from "./blob-store.js";
export { LakeCatalogError } from "./lake-catalog.js";
export { installOrderRanker, openOrderRanker } from "./order-kernel.js";
export { progressInstall, progressStopAsked } from "./progress.js";
export { databaseOf, sourceReaderOf } from "./source-reader.js";
export { TRACE_PRODUCERS, traceFor, traceGroup, traceHead, traceInstall, traceMask, traceOnChange, traceSet, traceText } from "./trace.js";
