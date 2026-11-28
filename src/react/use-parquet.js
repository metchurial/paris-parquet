// A table from a store, open while the component that asks for it is mounted, and shared with every other component
// that asks for the same one (the same store, path and name): its footers are read once, in parallel, and the table
// closes when the last of them unmounts. Under StrictMode the mount, unmount and mount again open it once.

import { useEffect, useSyncExternalStore } from "react";
import { useEngine } from "./context.js";

const OFF = Object.freeze({ status: "idle", table: null, error: null });
const nothing = () => () => {};
const off = () => OFF;

/**
 * @param {any} store a store (s3, azureBlob, gcs, https, files), or null while there is none yet
 * @param {string} path one object's key, or a folder's prefix ending in / (every readable object under it)
 * @param {{ as?: string, enabled?: boolean }} [opts] `as`, the name SQL reads it by
 * @returns {{ status: "idle" | "loading" | "ready" | "error", table: null | { name: string, files: number, rows: number | null, rowGroups: number | null, size: number, columns: { name: string, type: string }[] }, error: Error | null }}
 */
export function useParquet(store, path, opts = {}) {
  const engine = useEngine();
  const on = !!store && opts.enabled !== false;
  const entry = on ? engine.table(store, path, { as: opts.as }) : null;
  const snapshot = useSyncExternalStore(entry ? entry.subscribe : nothing, entry ? entry.getSnapshot : off, entry ? entry.getSnapshot : off);
  useEffect(() => (entry ? entry.acquire() : undefined), [entry]);
  return snapshot;
}
