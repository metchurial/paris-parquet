/**
 * A parquet source that reads a signed URL by HTTP `Range` (P10, decision 5): the same `{ size, name, read(start, end) }`
 * shape as a local file's source (`fileSource` in src/page/infrastructure/sources/dataset.js), so the footer reader, the page index, the
 * pushdown planner and the column decoders read object storage without knowing it.
 *
 * Three things make it cheap:
 * - **Read-ahead for the footer.** Opening fetches the first `tailBytes` (which gives the size, from `Content-Range`,
 *   and the leading magic) and then the last `tailBytes`: the footer length, the footer itself and, when they sit
 *   just before it as writers put them, the page indexes. A file no larger than that is one request. Suffix ranges
 *   (`bytes=-N`) would save nothing, since the footer reader asks for the leading magic too, and Azurite answers them
 *   with a 500.
 * - **Coalescing.** Reads asked for in the same turn of the event loop (the decoders ask for every column chunk of a
 *   row group at once) are sorted and merged when the gap between them is at most `gapBytes`, so adjacent column
 *   chunks are one request and a column nobody asked for is not fetched once the gap is larger than that.
 * - **One version.** The first response's ETag pins the object: every later range is sent `If-Match`, so an object
 *   replaced mid-read fails with `changed` instead of mixing two versions' bytes.
 *
 * A URL is signed again shortly before it expires, and once more after a 403.
 */
import { BlobStoreError } from "../../application/ports/index.js";
import { blobError, blobFetch } from "../blob-store/index.js";

/**
 * @typedef {{ url: string, headers?: Record<string, string>, expiresAt?: number }} UrlSourceSigned
 */

/**
 * @typedef {{
 *   requests: number,
 *   bytesFetched: number,
 *   bytesAsked: number,
 *   reads: number,
 *   cacheHits: number,
 *   signs: number,
 * }} UrlSourceStats
 */

/**
 * @typedef {{
 *   name: string,
 *   size: number,
 *   etag: string | null,
 *   read: (start: number, end: number) => Promise<Uint8Array>,
 *   stats: UrlSourceStats,
 * }} UrlSource
 */

const URL_TAIL_BYTES = 64 * 1024;
const URL_GAP_BYTES = 64 * 1024;
const URL_MAX_REQUEST = 8 * 1024 * 1024;

/**
 * `bytes 0-99/1234` as numbers; `total` is null for `*`.
 *
 * @param {string | null} header
 * @returns {{ start: number, end: number, total: number | null } | null}
 */
export function urlContentRange(header) {
  const m = header && /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  return m ? { start: Number(m[1]), end: Number(m[2]) + 1, total: m[3] === "*" ? null : Number(m[3]) } : null;
}

/**
 * Opens a URL source: one request for a small file, two for a larger one, after which `size` is known and the
 * footer is in hand.
 *
 * @param {{
 *   name: string,
 *   sign: () => Promise<UrlSourceSigned>,
 *   size?: number,
 *   tailBytes?: number,
 *   gapBytes?: number,
 *   maxRequestBytes?: number,
 *   concurrency?: number,
 *   marginMs?: number,
 *   http?: import("../blob-store/http.js").BlobHttpOptions,
 *   now?: () => number,
 * }} options `sign` returns a GET URL for the object (the broker's `read`); `size`, when already known from a
 *   listing, is used if the store's CORS rules hide `Content-Range`
 * @returns {Promise<UrlSource>}
 */
export async function openUrlSource(options) {
  const now = options.now ?? (() => Date.now());
  const margin = options.marginMs ?? 30000;
  const gap = options.gapBytes ?? URL_GAP_BYTES;
  const maxRequest = options.maxRequestBytes ?? URL_MAX_REQUEST;
  const limit = Math.max(1, options.concurrency ?? 6);
  const http = options.http || {};
  /** @type {UrlSourceStats} */
  const stats = { requests: 0, bytesFetched: 0, bytesAsked: 0, reads: 0, cacheHits: 0, signs: 0 };
  let signed = null, etag = null, size = options.size ?? null;
  /** @type {Array<{ start: number, bytes: Uint8Array }>} */
  const cache = [];

  async function current(fresh) {
    if (fresh || !signed || (signed.expiresAt ?? Infinity) - margin <= now()) {
      signed = await options.sign();
      stats.signs++;
      if (!signed || typeof signed.url !== "string") throw new BlobStoreError("refused", "no signed URL for " + options.name);
    }
    return signed;
  }

  /** One ranged GET of `[lo, hi)`; `hi` may run past the end, and the answer says where the object ends. */
  async function fetchRange(lo, hi) {
    for (let attempt = 0; ; attempt++) {
      const s = await current(attempt > 0);
      const headers = { ...(s.headers || {}), range: "bytes=" + lo + "-" + (hi - 1) };
      if (etag) headers["if-match"] = etag;
      const response = await blobFetch(s.url, { method: "GET", headers }, http);
      if (response.status === 403 && attempt === 0) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      stats.requests++;
      if (response.status === 416 && lo === 0) {
        await response.body?.cancel().catch(() => {});
        return { bytes: new Uint8Array(0), start: 0, total: 0 };
      }
      if (response.status === 412) {
        await response.body?.cancel().catch(() => {});
        throw new BlobStoreError("changed", options.name + " changed while it was being read", { status: 412, key: options.name });
      }
      if (!response.ok) throw await blobError(response, "read", { key: options.name });
      const bytes = new Uint8Array(await response.arrayBuffer());
      stats.bytesFetched += bytes.length;
      if (!etag) etag = response.headers.get("etag");
      if (response.status === 200) return { bytes, start: 0, total: bytes.length };
      const range = urlContentRange(response.headers.get("content-range"));
      if (range) return { bytes, start: range.start, total: range.total ?? size };
      return { bytes, start: lo, total: size };
    }
  }

  const ahead = options.tailBytes ?? URL_TAIL_BYTES;
  const known = size;
  const [first, last] = await Promise.all([
    fetchRange(0, ahead),
    known != null && known > ahead ? fetchRange(Math.max(ahead, known - ahead), known) : null,
  ]);
  if (first.total == null) {
    throw new BlobStoreError("failed", "cannot tell the size of " + options.name + ": the store's CORS rules must expose Content-Range (or give the size)");
  }
  size = first.total;
  if (first.bytes.length) cache.push({ start: first.start, bytes: first.bytes });
  const tail = last ?? (size > ahead ? await fetchRange(Math.max(ahead, size - ahead), size) : null);
  if (tail && tail.bytes.length) cache.push({ start: tail.start, bytes: tail.bytes });

  let pending = [], timer = null, active = 0;
  const waiting = [];
  const acquire = () => (active < limit ? (active++, Promise.resolve()) : new Promise((r) => waiting.push(r)));
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  async function runGroup(g) {
    await acquire();
    try {
      const got = await fetchRange(g.start, g.end);
      if (got.start == null || got.start > g.start || got.start + got.bytes.length < g.end) {
        throw new BlobStoreError("failed", "the store answered a different range than asked for " + options.name);
      }
      for (const r of g.reads) {
        const a = r.start - got.start, b = r.end - got.start;
        /* a buffer of exactly this read is handed over as is (a worker may take ownership of it); a window into a
           shared one is copied, so taking ownership never detaches bytes another read still needs */
        const own = g.reads.length === 1 && a === 0 && b === got.bytes.length && got.bytes.byteOffset === 0 && got.bytes.byteLength === got.bytes.buffer.byteLength;
        r.resolve(own ? got.bytes : got.bytes.slice(a, b));
      }
    } catch (e) {
      for (const r of g.reads) r.reject(e);
    } finally {
      release();
    }
  }

  function flush() {
    timer = null;
    const batch = pending.sort((x, y) => x.start - y.start || x.end - y.end);
    pending = [];
    const groups = [];
    for (const r of batch) {
      const g = groups[groups.length - 1];
      if (g && r.start <= g.end + gap && Math.max(g.end, r.end) - g.start <= maxRequest) {
        g.end = Math.max(g.end, r.end);
        g.reads.push(r);
      } else {
        groups.push({ start: r.start, end: r.end, reads: [r] });
      }
    }
    for (const g of groups) runGroup(g);
  }

  /**
   * Bytes `[start, end)` of the object.
   *
   * @param {number} start
   * @param {number} end
   * @returns {Promise<Uint8Array>}
   */
  function read(start, end) {
    const lo = Math.max(0, Math.floor(start)), hi = Math.min(size, Math.floor(end));
    stats.reads++;
    if (!(hi > lo)) return Promise.resolve(new Uint8Array(0));
    stats.bytesAsked += hi - lo;
    for (const c of cache) {
      if (lo >= c.start && hi <= c.start + c.bytes.length) {
        stats.cacheHits++;
        return Promise.resolve(c.bytes.slice(lo - c.start, hi - c.start));
      }
    }
    return new Promise((resolve, reject) => {
      pending.push({ start: lo, end: hi, resolve, reject });
      if (!timer) timer = setTimeout(flush, 0);
    });
  }

  return {
    name: options.name,
    size,
    get etag() {
      return etag;
    },
    read,
    stats,
  };
}

/**
 * A URL source for one key of a blob store, signed through the broker's `read` operation.
 *
 * @param {import("../../application/ports/blob-store.js").BlobSigner} signer
 * @param {string} key
 * @param {Omit<Parameters<typeof openUrlSource>[0], "sign" | "name"> & { name?: string }} [options]
 * @returns {Promise<UrlSource>}
 */
export function openBlobSource(signer, key, options = {}) {
  return openUrlSource({ ...options, name: options.name ?? key.split("/").pop(), sign: () => signer({ op: "read", key }) });
}
