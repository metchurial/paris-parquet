// Files at plain HTTPS URLs that answer range requests (a CDN, a static server, a public bucket's website): a base
// URL with keys under it, and the headers to send. A plain server has no listing, so the keys it holds are named here.

import { checkRead, keyPath, makeStore, signed } from "./store.js";

/**
 * @param {{ base: string, keys?: string[], headers?: Record<string, string>, name?: string }} o
 */
export function https(o) {
  const base = o.base.replace(/\/+$/, "");
  const sign = async (r) => {
    checkRead(r);
    if (r.op === "list") return { url: "", method: "GET", headers: {}, expiresAt: Infinity };
    return signed({ url: base + "/" + keyPath(r.key), headers: o.headers ?? {} }, r.op === "head" ? "HEAD" : "GET");
  };
  return makeStore({ kind: "https", name: o.name ?? new URL(base).host, sign, keys: o.keys ?? [], where: base });
}
