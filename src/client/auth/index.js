// The ways a store's requests are authorized. Each keeps its credential where the app made it, on the page's own
// thread: the engine, in its worker, asks for one signed request at a time and never holds a key. An account key is
// none of these: whatever the app hands the browser, a person can read.
//
// - presigned(fn): the app's own function signs each request: a pre-signed S3 or GCS URL, an Azure SAS for the blob.
// - sas(urlOrFn): an Azure container's SAS URL, or a function that fetches a fresh one before the last expires.
// - token(getToken): an OAuth bearer token (Microsoft Entra ID for Azure, Google for GCS), fetched again before it
//   expires; each request carries it in Authorization.
// - sts(getCredentials): temporary AWS keys (STS, Cognito); each request is a SigV4 presigned URL made here.
// - broker(urlOrFn): the app's server signs each request (POST { store, op, key, prefix, ... }); the browser holds no
//   storage credential at all.
// - anonymous(): a public bucket or container, no credential.

import { cachedCredential } from "./cache.js";

export { presignV4 } from "./sigv4.js";

/**
 * @param {(request: { op: "list" | "read" | "head", key?: string, prefix?: string, delimiter?: string, cursor?: string | null, limit?: number },
 *   store: { kind: string, name: string }) => Promise<{ url: string, headers?: Record<string, string>, method?: string, expiresAt?: number }>} fn
 */
export const presigned = (fn) => Object.freeze({ kind: "presigned", sign: fn });

/** @param {string | (() => Promise<string | { url: string, expiresAt?: number }>)} urlOrFn */
export function sas(urlOrFn) {
  const fetchOne = typeof urlOrFn === "function" ? async () => {
    const got = await urlOrFn();
    return typeof got === "string" ? { url: got, expiresAt: sasExpiry(got) } : { expiresAt: sasExpiry(got.url), ...got };
  } : async () => ({ url: urlOrFn, expiresAt: sasExpiry(urlOrFn) });
  return Object.freeze({ kind: "sas", current: cachedCredential(fetchOne) });
}

/** A SAS's own expiry (its `se`), or none. @param {string} url */
function sasExpiry(url) {
  try {
    const se = new URL(url).searchParams.get("se");
    const t = se ? Date.parse(se) : NaN;
    return Number.isFinite(t) ? t : Infinity;
  } catch {
    return Infinity;
  }
}

/** @param {() => Promise<string | { token: string, expiresAt?: number }>} getToken */
export function token(getToken) {
  return Object.freeze({ kind: "token", current: cachedCredential(async () => {
    const got = await getToken();
    return typeof got === "string" ? { token: got, expiresAt: Infinity } : got;
  }) });
}

/** @param {() => Promise<{ accessKeyId: string, secretAccessKey: string, sessionToken?: string, expiresAt?: number | Date }>} getCredentials */
export function sts(getCredentials) {
  return Object.freeze({ kind: "sts", current: cachedCredential(async () => {
    const c = await getCredentials();
    return { ...c, expiresAt: c.expiresAt instanceof Date ? c.expiresAt.getTime() : (c.expiresAt ?? Infinity) };
  }) });
}

/**
 * @param {string | ((body: object) => Promise<{ url: string, headers?: Record<string, string>, method?: string, expiresAt?: number }>)} urlOrFn
 * @param {{ headers?: Record<string, string>, credentials?: RequestCredentials }} [options] for a URL: the request's own
 *   headers (an app's session) and whether it carries cookies (default "same-origin")
 */
export function broker(urlOrFn, options = {}) {
  const ask = typeof urlOrFn === "function" ? urlOrFn : async (body) => {
    const r = await fetch(urlOrFn, { method: "POST", headers: { "content-type": "application/json", ...(options.headers || {}) }, credentials: options.credentials ?? "same-origin", body: JSON.stringify(body) });
    if (!r.ok) throw Object.assign(new Error(`the broker answered ${r.status} for ${body.op} ${body.key ?? body.prefix ?? ""}`), { name: "StoreError", code: r.status === 403 ? "denied" : "failed" });
    return r.json();
  };
  return Object.freeze({ kind: "broker", ask });
}

export const anonymous = () => Object.freeze({ kind: "anonymous" });
