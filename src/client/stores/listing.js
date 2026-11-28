// One level of a store's listing, as each store answers it: S3's ListObjectsV2 and Azure's List Blobs in XML (the
// engine's parser), GCS's JSON API, and the keys a plain HTTPS store or a set of files was given.

import { storeListPage } from "../../infrastructure/sources/store-source.js";

/**
 * @param {string} kind
 * @param {string} text the response's body
 * @returns {{ entries: { key: string, size: number, etag?: string | null, lastModified?: number }[], prefixes: string[], cursor: string | null }}
 */
export function listPage(kind, text) {
  if (kind === "s3" || kind === "azure") return storeListPage(kind, text);
  if (kind === "gcs") {
    const doc = JSON.parse(text || "{}");
    return {
      entries: (doc.items || []).map((i) => ({ key: i.name, size: Number(i.size || 0), etag: i.etag ?? null, lastModified: i.updated ? Date.parse(i.updated) : undefined })),
      prefixes: doc.prefixes || [],
      cursor: doc.nextPageToken || null,
    };
  }
  throw new Error(`no listing for a ${kind} store`);
}

/**
 * Keys a store was given, a level of `/` under `prefix` (or every one under it, `deep`).
 * @param {{ key: string, size?: number }[]} all
 * @param {string} prefix
 * @param {boolean} deep
 */
export function listGiven(all, prefix, deep) {
  const entries = [], prefixes = new Set();
  for (const e of all) {
    if (!e.key.startsWith(prefix)) continue;
    const rest = e.key.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (deep || slash < 0) entries.push({ key: e.key, size: e.size ?? 0 });
    else prefixes.add(prefix + rest.slice(0, slash + 1));
  }
  return { entries, prefixes: [...prefixes], cursor: null };
}
