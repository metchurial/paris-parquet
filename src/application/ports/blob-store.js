/**
 * The object-storage port (P10, decision 5): what the engine needs from S3 or Azure Blob, and nothing about either.
 *
 * Every request an adapter makes is authorized by a URL the credential broker signed (P10, decision 4). The page never
 * holds a storage key; it asks a {@link BlobSigner} for one short-lived URL per operation and calls plain `fetch`.
 * A put never overwrites: Iceberg's atomicity rests on data and metadata files being written once and then only read,
 * so an existing key makes a put fail with code `exists` rather than replace what a committed snapshot points to.
 */

/**
 * One object, as a listing or a head request reports it.
 *
 * @typedef {{
 *   key: string,
 *   size: number,
 *   etag: string | null,
 *   lastModified: number | null,
 *   contentType?: string | null,
 * }} BlobEntry
 */

/**
 * One page of a listing. `cursor` is null on the last page; pass it back to get the next one.
 *
 * @typedef {{ entries: BlobEntry[], prefixes: string[], cursor: string | null }} BlobListPage
 */

/**
 * What a put accepts: bytes in hand, a Blob, or a stream of byte chunks (read once, front to back).
 *
 * @typedef {Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} BlobBody
 */

/**
 * The operations a signed URL can be asked for. `multipart-*` are S3's large uploads; `block` is Azure's, one URL
 * for every Put Block and the Put Block List of one blob (`comp` and `blockid` ride beside its SAS, unsigned).
 *
 * @typedef {"read" | "head" | "list" | "put" | "block" | "multipart-start" | "multipart-part" | "multipart-complete"
 *   | "multipart-abort" | "delete"} BlobOp
 */

/**
 * What an adapter asks the broker to sign. The adapter never names the store, namespace or table: the signer it was
 * built with adds those, so one adapter cannot reach outside the location it was opened on.
 *
 * @typedef {{
 *   op: BlobOp,
 *   key?: string,
 *   prefix?: string,
 *   cursor?: string | null,
 *   delimiter?: string,
 *   limit?: number,
 *   uploadId?: string,
 *   partNumber?: number,
 *   etag?: string,
 * }} BlobSignRequest
 */

/**
 * A signed request: the URL, the method, the headers that must be sent exactly as given (some are part of the
 * signature, such as S3's `if-none-match`), and when the URL stops working (epoch ms).
 *
 * @typedef {{ url: string, method: string, headers: Record<string, string>, expiresAt: number }} BlobSignedRequest
 */

/**
 * @callback BlobSigner
 * @param {BlobSignRequest} request
 * @returns {Promise<BlobSignedRequest>}
 */

/**
 * What `deleteIfOrphan` decided. `reason` is set when nothing was deleted: `missing`, `young` (written after the
 * cut-off, so an in-flight commit may still be about to reference it), `referenced`, or `changed` (the object was
 * replaced between the check and the delete).
 *
 * @typedef {{ deleted: boolean, reason: null | "missing" | "young" | "referenced" | "changed" }} BlobDeleteOutcome
 */

/**
 * The port. Keys are relative to the store's bucket or container; ranges are `[start, end)` byte offsets.
 *
 * @typedef {{
 *   kind: string,
 *   list(prefix: string, options?: { cursor?: string | null, delimiter?: string, limit?: number }): Promise<BlobListPage>,
 *   head(key: string): Promise<BlobEntry | null>,
 *   read(key: string, range?: { start?: number, end?: number, etag?: string | null }): Promise<Uint8Array>,
 *   put(key: string, body: BlobBody, options?: { ifNoneMatch?: "*", contentType?: string }): Promise<BlobEntry>,
 *   putLarge(key: string, body: BlobBody, options?: { partSize?: number, concurrency?: number, contentType?: string }): Promise<BlobEntry>,
 *   deleteIfOrphan(key: string, options: { isReferenced: (key: string) => Promise<boolean> | boolean, olderThan?: number }): Promise<BlobDeleteOutcome>,
 * }} BlobStore
 */

/** The operations a signer may be asked for, in the order the broker documents them. */
export const BLOB_OPS = Object.freeze([
  "read", "head", "list", "put", "block", "multipart-start", "multipart-part", "multipart-complete", "multipart-abort", "delete",
]);

/**
 * Why a blob operation failed, in words the engine can act on:
 * - `not-found`: no object at that key;
 * - `exists`: a create-only put found an object already there;
 * - `changed`: the object is not the version the request was pinned to (an ETag mismatch);
 * - `refused`: the store or the broker said no (out of scope, expired, wrong signature);
 * - `failed`: anything else, after retries.
 */
export class BlobStoreError extends Error {
  /**
   * @param {"not-found" | "exists" | "changed" | "refused" | "failed"} code
   * @param {string} message
   * @param {{ status?: number, key?: string }} [detail]
   */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "BlobStoreError";
    this.code = code;
    this.status = detail.status ?? null;
    this.key = detail.key ?? null;
  }
}

/**
 * The kinds of object store a lake catalog keeps its files in, as `/paris.json`'s catalogs name them (`storeKind`):
 * S3, which the Compose directory store speaks too, and Azure Blob.
 * @readonly
 * @enum {string}
 */
export const BlobStoreKind = Object.freeze({
  /** S3's protocol: a bucket on S3 or another store that speaks it, the backend's directory store among them. */
  S3: "s3",
  /** Azure Blob Storage: a container. */
  AZURE: "azure",
});

/** Every store kind, in declaration order. */
export const BLOB_STORE_KINDS = Object.freeze(Object.values(BlobStoreKind));

/**
 * What makes a store of one kind: given the signer of one table's location (and how to retry), its adapter.
 * @callback BlobStoreMaker
 * @param {{ sign: BlobSigner, http?: object }} options
 * @returns {BlobStore}
 */

/**
 * Makes a registry of object stores, by kind: the Community page registers S3's, and object storage (an Enterprise
 * feature) registers Azure Blob's when it starts. The page keeps one (`registerBlobStore`, `blobStoreOf`); a test
 * makes its own.
 *
 * @returns {{ register: (kind: string, make: BlobStoreMaker) => void, of: (kind: string) => BlobStoreMaker | null }}
 */
export function blobStores() {
  /** @type {Map<string, BlobStoreMaker>} */
  const makers = new Map();
  return {
    register(kind, make) {
      if (!BLOB_STORE_KINDS.includes(kind)) throw new TypeError("not an object store's kind: " + String(kind));
      if (typeof make !== "function") throw new TypeError("the " + kind + " store's maker is not a function");
      if (makers.has(kind) && makers.get(kind) !== make) throw new Error("the " + kind + " store is registered twice");
      makers.set(kind, make);
    },
    of(kind) {
      if (!BLOB_STORE_KINDS.includes(kind)) throw new TypeError("not an object store's kind: " + String(kind));
      return makers.get(kind) || null;
    },
  };
}

/** The page's one registry. */
const pageBlobStores = blobStores();

/**
 * Registers what makes the page's stores of one kind; registering the same maker again does nothing.
 *
 * @param {BlobStoreKind} kind
 * @param {BlobStoreMaker} make
 * @returns {void}
 * @throws {TypeError} if `kind` is not a store's kind, or `make` is not a function
 * @throws {Error} if another maker has the kind already
 */
export function registerBlobStore(kind, make) {
  pageBlobStores.register(kind, make);
}

/**
 * Returns what makes the page's stores of `kind`, or null when nothing registered one (Azure Blob without object
 * storage).
 *
 * @param {BlobStoreKind} kind
 * @returns {BlobStoreMaker | null}
 * @throws {TypeError} if `kind` is not a store's kind
 */
export function blobStoreOf(kind) {
  return pageBlobStores.of(kind);
}
