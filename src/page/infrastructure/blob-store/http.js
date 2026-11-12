/**
 * Plain `fetch` with the two things object storage needs: retries with backoff when the service is busy or failing
 * (429, 5xx, a dropped connection), and signed URLs that are fetched again from the broker when they expire.
 */
import { BlobStoreError, traceFor } from "../../application/ports/index.js";

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

/*
 * The trace: one debug line per request to object storage (each attempt, so a retry or a fresh signature shows),
 * with the path and never the query string, where a signed URL keeps its signature; a 4xx that is not the answer to a
 * question (a missing file, a precondition) is a warn with the store's own error code.
 */
const blobTrace = traceFor("lake");

/** A URL as the trace may print it: origin and path, no query or fragment. @param {string} url */
const blobPathOf = (url) => String(url).split(/[?#]/)[0];

/**
 * @typedef {{
 *   fetch?: typeof fetch,
 *   retries?: number,
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   random?: () => number,
 * }} BlobHttpOptions
 */

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * How long to wait before attempt `attempt` (0-based retry count): exponential with full jitter on the upper half,
 * capped, and never shorter than a `Retry-After` the service sent.
 *
 * @param {number} attempt
 * @param {Response | null} response
 * @param {BlobHttpOptions} options
 * @returns {number} milliseconds
 */
export function blobBackoff(attempt, response, options = {}) {
  const base = options.baseDelayMs ?? 200, cap = options.maxDelayMs ?? 5000;
  const random = options.random ?? Math.random;
  const exp = Math.min(cap, base * 2 ** attempt);
  let wait = exp / 2 + random() * (exp / 2);
  const after = response && response.headers.get("retry-after");
  if (after && /^\d+$/.test(after)) wait = Math.max(wait, Math.min(cap * 4, Number(after) * 1000));
  return Math.round(wait);
}

/**
 * Sends one request, retrying on 429, 500, 502, 503, 504 and on network failures. Any other answer, success or not,
 * is returned for the caller to read.
 *
 * @param {string} url
 * @param {RequestInit} init the body, if any, must be re-sendable (bytes, not a stream)
 * @param {BlobHttpOptions} [options]
 * @returns {Promise<Response>}
 */
export async function blobFetch(url, init, options = {}) {
  const doFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? defaultSleep;
  const retries = options.retries ?? 4;
  for (let attempt = 0; ; attempt++) {
    let response = null;
    const began = blobTrace.on ? performance.now() : 0;
    try {
      response = await doFetch(url, init);
      blobTrace.on && blobTrace.debug(blobRequestText(url, init, response, began, attempt));
    } catch (e) {
      blobTrace.on && blobTrace.debug((init.method || "GET") + " " + blobPathOf(url) + ": no answer (" + (e && e.message ? e.message : String(e)) + ")" + (attempt ? ", attempt " + (attempt + 1) : ""));
      if (attempt >= retries || (e && e.name === "AbortError")) {
        throw new BlobStoreError("failed", "could not reach the object store: " + (e && e.message ? e.message : String(e)));
      }
      await sleep(blobBackoff(attempt, null, options));
      continue;
    }
    if (!RETRY_STATUS.has(response.status) || attempt >= retries) return response;
    await response.body?.cancel().catch(() => {});
    await sleep(blobBackoff(attempt, response, options));
  }
}

/**
 * One request as the trace says it: method, path (no query), the range asked for, status, bytes and ms.
 * @param {string} url
 * @param {RequestInit} init
 * @param {Response} response
 * @param {number} began
 * @param {number} attempt
 */
function blobRequestText(url, init, response, began, attempt) {
  const headers = /** @type {Record<string, string>} */ (init.headers || {});
  const range = headers.range || headers.Range || "";
  const body = init.body;
  const sent = body && typeof body === "object" && "byteLength" in body ? /** @type {any} */ (body).byteLength : 0;
  /* Content-Length is safelisted for CORS, so a cross-origin store's answer still says it */
  const got = response.headers && response.headers.get("content-length");
  return (init.method || "GET") + " " + blobPathOf(url) + (range ? " " + range : "") + ": " + response.status +
    (sent ? ", " + sent + " bytes sent" : "") + (got ? ", " + got + " bytes" : "") + ", " + Math.round(performance.now() - began) + " ms" + (attempt ? ", attempt " + (attempt + 1) : "");
}

/**
 * The service's own error code and message from an XML error body, as far as they can be found without parsing.
 *
 * @param {string} body
 * @returns {string}
 */
function serviceError(body) {
  const code = /<Code>([^<]*)<\/Code>/.exec(body);
  const message = /<Message>([^<]*)<\/Message>/.exec(body);
  return [code && code[1], message && message[1].split("\n")[0]].filter(Boolean).join(": ");
}

/**
 * A failed response as a {@link BlobStoreError} with the code the port promises.
 *
 * @param {Response} response
 * @param {string} what what was being done, for the message
 * @param {{ key?: string, conditional?: "create" | "match" }} [detail] which precondition a 409 or 412 means
 * @returns {Promise<BlobStoreError>}
 */
export async function blobError(response, what, detail = {}) {
  const body = await response.text().catch(() => "");
  const said = serviceError(body);
  const s = response.status;
  const at = detail.key != null ? " " + JSON.stringify(detail.key) : "";
  /* a missing object or a precondition is the answer to a question the caller asked; anything else of 4xx is the store
     refusing, said whatever the switch, with its own error code (only the code: the message may quote the request) */
  const asked = s === 404 || s === 416 || ((s === 409 || s === 412) && detail.conditional);
  if (s >= 400 && s < 500 && !asked) {
    const code = /<Code>([^<]*)<\/Code>/.exec(body);
    blobTrace.warn("the object store answered " + s + (code ? " " + code[1] : "") + " to " + what + at);
  }
  const msg = (text) => what + at + ": " + text + (said ? " (" + said + ")" : "");
  if (s === 404) return new BlobStoreError("not-found", msg("not found"), { status: s, key: detail.key });
  if ((s === 412 || s === 409) && detail.conditional === "create") return new BlobStoreError("exists", msg("an object is already there, and puts never overwrite"), { status: s, key: detail.key });
  if (s === 412) return new BlobStoreError("changed", msg("the object is not the version expected"), { status: s, key: detail.key });
  if (s === 401 || s === 403) return new BlobStoreError("refused", msg("refused by the store (expired or out-of-scope URL?)"), { status: s, key: detail.key });
  return new BlobStoreError("failed", msg("HTTP " + s), { status: s, key: detail.key });
}

/**
 * Wraps a signer so that URLs for reads are reused until shortly before they expire, and any URL can be signed afresh
 * after the store refused it.
 *
 * @param {import("../../application/ports/blob-store.js").BlobSigner} sign
 * @param {{ marginMs?: number, now?: () => number }} [options]
 * @returns {{ get: (request: import("../../application/ports/blob-store.js").BlobSignRequest, reuse?: boolean, fresh?: boolean) => Promise<import("../../application/ports/blob-store.js").BlobSignedRequest>, signs: () => number }}
 */
export function signedUrls(sign, options = {}) {
  const margin = options.marginMs ?? 30000;
  const now = options.now ?? (() => Date.now());
  const cache = new Map();
  let count = 0;
  const keyOf = (r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]));
  return {
    async get(request, reuse = false, fresh = false) {
      const k = keyOf(request);
      const hit = reuse && !fresh && cache.get(k);
      if (hit && hit.expiresAt - margin > now()) return hit;
      count++;
      const signed = await sign(request);
      if (!signed || typeof signed.url !== "string") throw new BlobStoreError("refused", "the broker returned no URL for " + request.op);
      const out = { url: signed.url, method: signed.method || "GET", headers: signed.headers || {}, expiresAt: signed.expiresAt ?? now() + 60000 };
      if (reuse) cache.set(k, out);
      return out;
    },
    signs: () => count,
  };
}

/**
 * Signs and sends one operation; when the store answers 403 (a URL that expired between signing and use, or a
 * clock that drifted), signs once more and tries again.
 *
 * @param {ReturnType<typeof signedUrls>} urls
 * @param {import("../../application/ports/blob-store.js").BlobSignRequest} request
 * @param {{ query?: string, headers?: Record<string, string | null>, body?: BodyInit | null, reuse?: boolean }} extra
 *   `query` is appended to the signed URL (Azure's comp=block, which its SAS does not sign); a header set to null
 *   removes one the broker asked for
 * @param {BlobHttpOptions} options
 * @returns {Promise<Response>}
 */
export async function blobSend(urls, request, extra, options) {
  for (let attempt = 0; ; attempt++) {
    const signed = await urls.get(request, !!extra.reuse, attempt > 0);
    const url = extra.query ? signed.url + (signed.url.includes("?") ? "&" : "?") + extra.query : signed.url;
    const headers = { ...signed.headers, ...(extra.headers || {}) };
    for (const k of Object.keys(headers)) if (headers[k] == null) delete headers[k];
    const response = await blobFetch(url, { method: signed.method, headers, body: extra.body ?? null }, options);
    if (response.status !== 403 || attempt > 0) return response;
    await response.body?.cancel().catch(() => {});
  }
}
