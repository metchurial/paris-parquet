// Files the person picked or dropped (File, Blob, a FileList, or a folder's files with their relative paths): read in
// place, by slice, with no request at all. A folder of a partitioned table keeps its paths (year=2024/...).

import { makeStore } from "./store.js";

/**
 * @param {Iterable<File | Blob> | Record<string, Blob>} input
 * @param {{ name?: string }} [o]
 */
export function files(input, o = {}) {
  const blobs = new Map();
  if (input && typeof input === "object" && !(Symbol.iterator in input)) for (const [k, b] of Object.entries(input)) blobs.set(k, b);
  else for (const f of input) blobs.set(f.webkitRelativePath || f.name || `file-${blobs.size + 1}`, f);
  return makeStore({ kind: "files", name: o.name ?? "files", blobs, where: "this browser" });
}
