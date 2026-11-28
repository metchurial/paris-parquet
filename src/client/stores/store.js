// What every store is: a name, a kind (how its listing reads), and a signer, which turns one request (list a level,
// read or head an object) into a URL and the headers to send with it. The signer runs on the page's own thread, where
// the app's credentials are; the engine, wherever it runs, asks it for one signed request at a time.

import { StoreError } from "../errors.js";

let next = 0;

/**
 * A key's path in a URL: each segment encoded, the slashes kept, and the characters a path segment may hold as they
 * are (= : @ ,), so a Hive partition's year=2024/ reaches a server that does not decode %3D as itself.
 * @param {string} key
 */
export const keyPath = (key) => String(key).split("/").map((seg) => encodeURIComponent(seg).replace(/%3D/g, "=").replace(/%3A/g, ":").replace(/%40/g, "@").replace(/%2C/g, ",")).join("/");

/**
 * @param {{ kind: string, name: string, sign?: (request: any) => Promise<any>, blobs?: Map<string, Blob>, keys?: string[], where: string }} o
 */
export function makeStore(o) {
  return Object.freeze({ id: `store-${++next}`, ...o });
}

/** A signed request as the engine's sources take it. @param {any} s */
export function signed(s, method = "GET") {
  if (!s || typeof s.url !== "string") throw new StoreError("failed", "a signer returned no URL");
  return { url: s.url, method: s.method ?? method, headers: s.headers ?? {}, expiresAt: s.expiresAt ?? Infinity };
}

/** The operations a store is asked for: it reads, never writes. */
const READS = new Set(["list", "read", "head"]);
export function checkRead(request) {
  if (!READS.has(request.op)) throw new StoreError("refused", `${request.op} is not asked of a store here: it is read only`);
}

/** An auth that a store cannot use. @param {string} store @param {{ kind: string }} auth */
export const unsupported = (store, auth) => new StoreError("refused", `${store} cannot sign with ${auth?.kind ?? "no auth"}`);
