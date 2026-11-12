/**
 * The BlobStore port over S3 (P10, decision 5), any S3-compatible endpoint. Every request goes to a presigned URL the
 * broker signed: this module holds no key and computes no signature.
 *
 * Large files are multipart uploads: start, parts in parallel, complete with `If-None-Match: *` (signed into the
 * URL), and abort when anything fails, so a failed upload leaves no object and, once aborted, no parts.
 */
import { BlobStoreError } from "../../application/ports/index.js";
import { bodyChunks, bodyHead, fixedParts, mapLimited } from "./body.js";
import { blobError, blobSend, signedUrls } from "./http.js";
import { deleteIfOrphan, prepend, readRange } from "./operations.js";
import { parseXml, xmlChildren, xmlEscape, xmlText } from "./xml.js";

/** S3's smallest part (all but the last) and the size above which `put` switches to multipart. */
export const S3_MIN_PART = 5 * 1024 * 1024;
export const S3_SINGLE_PUT_MAX = 16 * 1024 * 1024;

const etagOf = (response) => response.headers.get("etag");
const s3TimeOf = (text) => (text ? Date.parse(text) : NaN);

/**
 * @param {{
 *   sign: import("../../application/ports/blob-store.js").BlobSigner,
 *   http?: import("./http.js").BlobHttpOptions,
 *   singlePutMax?: number,
 *   partSize?: number,
 *   concurrency?: number,
 *   now?: () => number,
 * }} options
 * @returns {import("../../application/ports/blob-store.js").BlobStore & { signs: () => number }}
 */
export function s3BlobStore(options) {
  const urls = signedUrls(options.sign, { now: options.now });
  const http = options.http || {};
  const now = options.now ?? (() => Date.now());
  const send = (request, extra = {}) => blobSend(urls, request, extra, http);
  const singleMax = options.singlePutMax ?? S3_SINGLE_PUT_MAX;

  async function xmlOf(response, what, key) {
    const text = await response.text();
    const doc = parseXml(text);
    if (doc.name === "Error") {
      throw new BlobStoreError("failed", what + " " + JSON.stringify(key) + ": " + (xmlText(doc, "Code") || "error") + ": " + (xmlText(doc, "Message") || ""));
    }
    return doc;
  }

  async function putOnce(key, bytes, contentType) {
    const headers = contentType ? { "content-type": contentType } : {};
    const response = await send({ op: "put", key }, { headers, body: bytes });
    if (!response.ok) throw await blobError(response, "put", { key, conditional: "create" });
    await response.body?.cancel().catch(() => {});
    return { key, size: bytes.length, etag: etagOf(response), lastModified: null, contentType: contentType || null };
  }

  async function multipart(key, parts, opts) {
    let response = await send({ op: "multipart-start", key }, { headers: opts.contentType ? { "content-type": opts.contentType } : {} });
    if (!response.ok) throw await blobError(response, "start a multipart upload of", { key });
    const uploadId = xmlText(await xmlOf(response, "start a multipart upload of", key), "UploadId");
    if (!uploadId) throw new BlobStoreError("failed", "the store returned no UploadId for " + JSON.stringify(key));
    let size = 0;
    try {
      const done = await mapLimited(parts, opts.concurrency ?? options.concurrency ?? 4, async (bytes, i) => {
        const r = await send({ op: "multipart-part", key, uploadId, partNumber: i + 1 }, { body: bytes });
        if (!r.ok) throw await blobError(r, "upload part " + (i + 1) + " of", { key });
        await r.body?.cancel().catch(() => {});
        const etag = etagOf(r);
        if (!etag) throw new BlobStoreError("failed", "part " + (i + 1) + " has no ETag (does the store's CORS expose ETag?)");
        size += bytes.length;
        return etag;
      });
      const body = "<CompleteMultipartUpload>" + done.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xmlEscape(etag)}</ETag></Part>`).join("") + "</CompleteMultipartUpload>";
      response = await send({ op: "multipart-complete", key, uploadId }, { headers: { "content-type": "application/xml" }, body });
      if (!response.ok) throw await blobError(response, "complete the upload of", { key, conditional: "create" });
      /* S3 may answer 200 and still put an Error in the body, once the connection has been held open */
      const result = await xmlOf(response, "complete the upload of", key);
      return { key, size, etag: xmlText(result, "ETag") || etagOf(response), lastModified: null, contentType: opts.contentType || null, parts: done.length };
    } catch (e) {
      const abort = await send({ op: "multipart-abort", key, uploadId }).catch(() => null);
      await abort?.body?.cancel().catch(() => {});
      throw e;
    }
  }

  const api = {
    kind: "s3",
    signs: urls.signs,

    async list(prefix, opts = {}) {
      const response = await send({ op: "list", prefix, cursor: opts.cursor ?? null, ...(opts.delimiter ? { delimiter: opts.delimiter } : {}), ...(opts.limit ? { limit: opts.limit } : {}) });
      if (!response.ok) throw await blobError(response, "list", { key: prefix });
      const doc = await xmlOf(response, "list", prefix);
      const entries = xmlChildren(doc, "Contents").map((c) => ({
        key: xmlText(c, "Key"),
        size: Number(xmlText(c, "Size") || 0),
        etag: xmlText(c, "ETag"),
        lastModified: s3TimeOf(xmlText(c, "LastModified")),
      }));
      const prefixes = xmlChildren(doc, "CommonPrefixes").map((p) => xmlText(p, "Prefix"));
      const truncated = xmlText(doc, "IsTruncated") === "true";
      return { entries, prefixes, cursor: truncated ? xmlText(doc, "NextContinuationToken") : null };
    },

    async head(key) {
      const response = await send({ op: "head", key }, { reuse: true });
      if (response.status === 404) return null;
      if (!response.ok) throw await blobError(response, "head", { key });
      return {
        key, size: Number(response.headers.get("content-length") || 0), etag: etagOf(response),
        lastModified: s3TimeOf(response.headers.get("last-modified")), contentType: response.headers.get("content-type"),
      };
    },

    async read(key, range = {}) {
      return readRange(send, key, range);
    },

    async put(key, body, opts = {}) {
      if (opts.ifNoneMatch != null && opts.ifNoneMatch !== "*") throw new BlobStoreError("refused", "puts are create-only: ifNoneMatch can only be *");
      const { head, rest, fits } = await bodyHead(body, singleMax);
      if (fits) return putOnce(key, head, opts.contentType);
      return multipart(key, fixedParts(prepend(head, rest), Math.max(S3_MIN_PART, options.partSize ?? 8 * 1024 * 1024)), opts);
    },

    async putLarge(key, body, opts = {}) {
      const size = Math.max(S3_MIN_PART, opts.partSize ?? options.partSize ?? 8 * 1024 * 1024);
      return multipart(key, fixedParts(bodyChunks(body), size), opts);
    },

    async deleteIfOrphan(key, opts) {
      return deleteIfOrphan(api, send, key, opts, now);
    },
  };
  return api;
}
