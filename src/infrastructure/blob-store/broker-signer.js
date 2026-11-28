/**
 * The page's side of the credential broker: a signer that asks `POST /broker/sign` for each URL, with the store,
 * namespace and table fixed when it is made, so an adapter built on it cannot reach another location.
 */
import { BlobStoreError, traceFor } from "../../application/ports/index.js";

/* The trace: each signing as the backend producer's chatter, by the table it is for and the operation; never
   the URL that comes back, which carries the signature */
const brokerTrace = traceFor("backend");

/**
 * @param {{
 *   endpoint: string,
 *   store: string,
 *   namespace: string,
 *   table?: string,
 *   fetch?: typeof fetch,
 *   headers?: Record<string, string>,
 *   credentials?: RequestCredentials,
 * }} options `endpoint` is the broker's URL, e.g. `/broker/sign` on the backend; `headers` carry the session
 * @returns {import("../../application/ports/blob-store.js").BlobSigner}
 */
export function brokerSigner(options) {
  const doFetch = options.fetch ?? globalThis.fetch;
  const fixed = { store: options.store, namespace: options.namespace, ...(options.table != null ? { table: options.table } : {}) };
  return async (request) => {
    const began = brokerTrace.on ? performance.now() : 0;
    const response = await doFetch(options.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(options.headers || {}) },
      body: JSON.stringify({ ...request, ...fixed }),
      credentials: options.credentials ?? "same-origin",
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    brokerTrace.on && brokerTrace.debug("broker signs " + request.op + " in store " + options.store + ", " + options.namespace + (options.table != null ? "." + options.table : "") +
      (request.key != null ? " " + request.key : request.prefix != null ? " under " + request.prefix : "") + ": " + response.status + ", " + Math.round(performance.now() - began) + " ms");
    if (!response.ok) {
      const why = body && body.error ? body.error : "HTTP " + response.status;
      throw new BlobStoreError("refused", "the broker would not sign " + request.op + ": " + why, { status: response.status, key: request.key ?? request.prefix });
    }
    if (!body || typeof body.url !== "string") throw new BlobStoreError("failed", "the broker's answer has no URL");
    return body;
  };
}
