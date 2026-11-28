/**
 * What the S3 and Azure adapters do the same way once a URL is signed: ranged reads and the orphan check.
 */
import { BlobStoreError } from "../../application/ports/index.js";
import { blobError } from "./http.js";

/**
 * A head already read off a body, then the rest of it.
 *
 * @param {Uint8Array} head
 * @param {AsyncIterable<Uint8Array>} rest
 * @returns {AsyncIterable<Uint8Array>}
 */
export async function* prepend(head, rest) {
  if (head.length) yield head;
  yield* rest;
}

/**
 * A ranged GET, shared by both adapters: `[start, end)`, optionally pinned to an ETag so a replaced object fails
 * rather than mixing two versions' bytes.
 *
 * @param {(request: object, extra?: object) => Promise<Response>} send
 * @param {string} key
 * @param {{ start?: number, end?: number, etag?: string | null }} range
 * @returns {Promise<Uint8Array>}
 */
export async function readRange(send, key, range) {
  const start = range.start ?? 0;
  const end = range.end ?? null;
  if (end != null && end <= start) return new Uint8Array(0);
  const headers = {};
  if (start > 0 || end != null) headers.range = "bytes=" + start + "-" + (end != null ? end - 1 : "");
  if (range.etag) headers["if-match"] = range.etag;
  const response = await send({ op: "read", key }, { headers, reuse: true });
  if (response.status === 416) return new Uint8Array(0);
  if (!response.ok) throw await blobError(response, "read", { key });
  const bytes = new Uint8Array(await response.arrayBuffer());
  /* a store that ignored the Range header sent everything: cut out what was asked */
  if (response.status === 200 && headers.range) return bytes.subarray(start, end ?? bytes.length);
  return bytes;
}

/**
 * The orphan check both adapters share: exists, older than the cut-off, not referenced, then a delete pinned to the
 * ETag that was checked.
 *
 * @param {import("../../application/ports/blob-store.js").BlobStore} store
 * @param {(request: object, extra?: object) => Promise<Response>} send
 * @param {string} key
 * @param {{ isReferenced: (key: string) => Promise<boolean> | boolean, olderThan?: number }} opts
 * @param {() => number} now
 * @returns {Promise<import("../../application/ports/blob-store.js").BlobDeleteOutcome>}
 */
export async function deleteIfOrphan(store, send, key, opts, now) {
  if (!opts || typeof opts.isReferenced !== "function") throw new TypeError("deleteIfOrphan needs isReferenced(key)");
  const entry = await store.head(key);
  if (!entry) return { deleted: false, reason: "missing" };
  const cutoff = opts.olderThan ?? now() - 24 * 3600 * 1000;
  if (!(entry.lastModified < cutoff)) return { deleted: false, reason: "young" };
  if (await opts.isReferenced(key)) return { deleted: false, reason: "referenced" };
  if (!entry.etag) throw new BlobStoreError("failed", "no ETag for " + JSON.stringify(key) + " (does the store's CORS expose ETag?)");
  const response = await send({ op: "delete", key, etag: entry.etag }, { headers: { "if-match": entry.etag } });
  await response.body?.cancel().catch(() => {});
  if (response.status === 404) return { deleted: false, reason: "missing" };
  if (response.status === 412) return { deleted: false, reason: "changed" };
  if (!response.ok) throw await blobError(response, "delete", { key });
  return { deleted: true, reason: null };
}

