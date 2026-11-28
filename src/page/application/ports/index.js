/**
 * The ports: what the engine needs from outside, as shapes the adapters fill, the SQL editor's document, and the slots
 * where the page takes in an Enterprise feature (docs/architecture.md).
 */

export { BLOB_OPS, BLOB_STORE_KINDS, BlobStoreError, BlobStoreKind, blobStoreOf, blobStores, registerBlobStore } from "./blob-store.js";
export { LakeCatalogError } from "./lake-catalog.js";
export { installOrderRanker, openOrderRanker } from "./order-kernel.js";
export { progressInstall, progressStopAsked } from "./progress.js";
export { featureSlots, registerFeature, SLOTS, Slot, slotFilled, slotOf, startFeatures } from "./slots.js";
export { databaseOf, sourceReaderOf } from "./source-reader.js";
export { DocumentOrigin, documentListeners, localSqlDocument, SQL_DOCUMENT_MEMBERS } from "./sql-document.js";
export { TRACE_PRODUCERS, traceFor, traceGroup, traceHead, traceInstall, traceMask, traceOnChange, traceSet, traceText } from "./trace.js";
