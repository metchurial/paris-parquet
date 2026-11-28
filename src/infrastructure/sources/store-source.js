/**
 * A bucket or a container read in place, in every edition: its keys listed a level of `/` at a time, and an
 * object opened as a URL source (url-source.js) that the readers read by range. It only lists and reads, and asks its
 * signer for nothing else; the store's writes are blob-store's, which only index_acid.html carries.
 *
 * The caller decides what signs a request: the broker for a store /paris.json names (`brokerSigner`), or one of the
 * signers here for a store the person added in Settings, Sources:
 * - `publicS3Signer`: a public S3-compatible bucket, read anonymously (the page computes no signature, P10, decision 4);
 * - `sasSigner`: an Azure Blob container by its SAS URL, the SAS's query put beside each request.
 *
 * A signer puts its credential only in the request it signs. The trace prints a request's path, never its query
 * (blob-store/http.js), and `storeWhere` says where a store is without its query.
 */
import { BlobStoreError } from "../../application/ports/index.js";
import { blobError, blobFetch, parseXml, xmlChild, xmlChildren, xmlText } from "../blob-store/index.js";
import { openBlobSource } from "./url-source.js";

/** A key's path in a URL: each segment encoded, the slashes kept. */
const storeKeyPath = (key) => String(key).split("/").map(encodeURIComponent).join("/");
const storeTime = (text) => (text ? Date.parse(text) : NaN);

/**
 * Where a URL points, without its query or fragment (where a SAS or a presigned URL keeps its signature).
 * @param {string} url
 */
export function storeWhere(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * A bucket's address. Path style (`endpoint/bucket`) for an S3-compatible endpoint; virtual-hosted
 * (`bucket.s3.<region>.amazonaws.com`) on AWS, which has stopped serving path style for new buckets.
 * @param {{ endpoint: string, bucket: string }} o
 */
export function s3BucketBase(o) {
  const u = new URL(o.endpoint);
  const path = u.pathname.replace(/\/+$/, "");
  if (/(^|\.)amazonaws\.com$/i.test(u.hostname)) {
    /* a host that already names the bucket is the bucket's address as it is */
    if (u.hostname.toLowerCase().startsWith(o.bucket.toLowerCase() + ".")) return u.protocol + "//" + u.host + path;
    return u.protocol + "//" + o.bucket + "." + u.host + path;
  }
  return u.protocol + "//" + u.host + path + "/" + encodeURIComponent(o.bucket);
}

/** The only operations a store added in Settings is asked for. */
const STORE_READS = new Set(["list", "read", "head"]);
const refuseWrite = (op) => new BlobStoreError("refused", op + " is not asked of a store opened in Settings: it is read only here");

/**
 * Signs a public bucket's requests: plain URLs, no credential.
 * @param {{ endpoint: string, bucket: string }} o
 * @returns {import("../../application/ports/blob-store.js").BlobSigner}
 */
export function publicS3Signer(o) {
  const base = s3BucketBase(o);
  return async (request) => {
    if (!STORE_READS.has(request.op)) throw refuseWrite(request.op);
    if (request.op === "list") {
      const q = new URLSearchParams({ "list-type": "2", prefix: request.prefix ?? "" });
      if (request.delimiter) q.set("delimiter", request.delimiter);
      if (request.limit) q.set("max-keys", String(request.limit));
      if (request.cursor) q.set("continuation-token", request.cursor);
      return { url: base + "/?" + q, method: "GET", headers: {}, expiresAt: Infinity };
    }
    return { url: base + "/" + storeKeyPath(request.key), method: request.op === "head" ? "HEAD" : "GET", headers: {}, expiresAt: Infinity };
  };
}

/**
 * Whether a URL is a container's SAS URL: http(s), a container in its path, a signature in its query.
 * @param {string} text
 * @returns {{ base: string, container: string, sas: string } | null}
 */
export function sasParts(text) {
  let u;
  try {
    u = new URL(String(text).trim());
  } catch {
    return null;
  }
  const segs = u.pathname.split("/").filter(Boolean);
  if (!/^https?:$/.test(u.protocol) || !segs.length || !u.searchParams.get("sig")) return null;
  return { base: u.origin + u.pathname.replace(/\/+$/, ""), container: decodeURIComponent(segs[segs.length - 1]), sas: u.search.slice(1) };
}

/**
 * Signs a container's requests with its SAS: the SAS goes in the query of each, as Azure wants it.
 * @param {string} sasUrl
 * @returns {import("../../application/ports/blob-store.js").BlobSigner}
 */
export function sasSigner(sasUrl) {
  const parts = sasParts(sasUrl);
  if (!parts) throw new BlobStoreError("refused", "not a container's SAS URL");
  const { base, sas } = parts;
  return async (request) => {
    if (!STORE_READS.has(request.op)) throw refuseWrite(request.op);
    if (request.op === "list") {
      const q = new URLSearchParams({ restype: "container", comp: "list", prefix: request.prefix ?? "" });
      if (request.delimiter) q.set("delimiter", request.delimiter);
      if (request.limit) q.set("maxresults", String(request.limit));
      if (request.cursor) q.set("marker", request.cursor);
      return { url: base + "?" + q + "&" + sas, method: "GET", headers: {}, expiresAt: Infinity };
    }
    return { url: base + "/" + storeKeyPath(request.key) + "?" + sas, method: request.op === "head" ? "HEAD" : "GET", headers: {}, expiresAt: Infinity };
  };
}

/**
 * One level of a listing, from S3's ListObjectsV2 or Azure's List Blobs.
 * @param {"s3" | "azure"} kind
 * @param {string} text
 * @returns {import("../../application/ports/blob-store.js").BlobListPage}
 */
export function storeListPage(kind, text) {
  const doc = parseXml(text);
  if (doc.name === "Error") throw new BlobStoreError("failed", "list: " + (xmlText(doc, "Code") || "error"));
  if (kind === "azure") {
    const blobs = xmlChild(doc, "Blobs");
    const entries = xmlChildren(blobs, "Blob").map((b) => {
      const p = xmlChild(b, "Properties");
      return { key: xmlText(b, "Name"), size: Number(xmlText(p, "Content-Length") || 0), etag: xmlText(p, "Etag"), lastModified: storeTime(xmlText(p, "Last-Modified")) };
    });
    const next = xmlText(doc, "NextMarker");
    return { entries, prefixes: xmlChildren(blobs, "BlobPrefix").map((p) => xmlText(p, "Name")), cursor: next || null };
  }
  const entries = xmlChildren(doc, "Contents").map((c) => ({
    key: xmlText(c, "Key"), size: Number(xmlText(c, "Size") || 0), etag: xmlText(c, "ETag"), lastModified: storeTime(xmlText(c, "LastModified")),
  }));
  const truncated = xmlText(doc, "IsTruncated") === "true";
  return { entries, prefixes: xmlChildren(doc, "CommonPrefixes").map((p) => xmlText(p, "Prefix")), cursor: truncated ? xmlText(doc, "NextContinuationToken") || null : null };
}

/**
 * A store to browse and read: `list` a level under a prefix, `open` an object as a source the readers take.
 * @param {{ kind: "s3" | "azure", sign: import("../../application/ports/blob-store.js").BlobSigner, http?: import("../blob-store/http.js").BlobHttpOptions }} o
 */
export function storeReader(o) {
  const http = o.http || {};
  return {
    kind: o.kind,
    /**
     * The keys and folders right under `prefix` (a level of `/`), a page at a time; `deep`, every key under it, at any
     * depth (Datasets' flat list).
     * @param {string | undefined} prefix
     * @param {{ cursor?: string | null, limit?: number, deep?: boolean }} [opts]
     */
    async list(prefix, opts = {}) {
      const signed = await o.sign({ op: "list", prefix, ...(opts.deep ? {} : { delimiter: "/" }), cursor: opts.cursor ?? null, ...(opts.limit ? { limit: opts.limit } : {}) });
      const response = await blobFetch(signed.url, { method: signed.method || "GET", headers: signed.headers || {} }, http);
      if (!response.ok) throw await blobError(response, "list", { key: prefix });
      const page = storeListPage(o.kind, await response.text());
      /* a SAS lists the whole container: only what the asked prefix covers is kept, whatever came back (no prefix is
         the broker's: the namespace's own root, which it keeps to) */
      const at = prefix ?? "";
      return { entries: page.entries.filter((e) => e.key.startsWith(at)), prefixes: page.prefixes.filter((p) => p.startsWith(at)), cursor: page.cursor };
    },
    /**
     * An object as a source: `remote`, so the workspace leaves it where it is rather than copy it (P14).
     * @param {string} key
     * @param {{ size?: number }} [opts]
     */
    async open(key, opts = {}) {
      const src = await openBlobSource(o.sign, key, { http, ...(opts.size != null ? { size: opts.size } : {}) });
      return Object.assign(src, { remote: true });
    },
  };
}
