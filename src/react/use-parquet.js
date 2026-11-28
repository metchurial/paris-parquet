// A table from a store, open while the component that asks for it is mounted, and shared with every other component
// that asks for the same one (the same store, path and name): its footers are read once, in parallel, and the table
// closes when the last of them unmounts. Under StrictMode the mount, unmount and mount again open it once.
//
// Given SQL as well, it is the table and its query in one: the query runs once the table is open, and again when the
// text changes, as useQuery runs it, and the state is the query's, with the table beside it.

import { useEffect, useSyncExternalStore } from "react";
import { useEngine } from "./context.js";
import { useQuery } from "./use-query.js";

const OFF = Object.freeze({ status: "idle", table: null, error: null });
const nothing = () => () => {};
const off = () => OFF;

/**
 * @param {any} store a store (s3, azureBlob, gcs, https, files), or null while there is none yet
 * @param {string} path one object's key, or a folder's prefix ending in / (every readable object under it). SQL reads
 *   it by its last name without the extension (orders/ and orders.parquet are both orders), or by `as`
 * @param {string | null | { as?: string, enabled?: boolean }} [sql] PostgreSQL to run over it; or, without SQL, the options
 * @param {{ as?: string, enabled?: boolean, limit?: number, keepPrevious?: boolean, budget?: number }} [opts]
 * @returns {{ status: "idle" | "loading" | "ready" | "error", table: null | { name: string, files: number, rows: number | null, rowGroups: number | null, size: number, columns: { name: string, type: string }[] }, error: Error | null }
 *   & Partial<ReturnType<typeof useQuery>>} without SQL, the table; with it, the query's state (status "success" once
 *   answered) and `table`
 */
export function useParquet(store, path, sql, opts) {
  if (sql !== null && typeof sql === "object") [sql, opts] = [undefined, sql];
  const o = opts ?? {};
  const engine = useEngine();
  const on = !!store && o.enabled !== false;
  const entry = on ? engine.table(store, path, { as: o.as }) : null;
  const table = useSyncExternalStore(entry ? entry.subscribe : nothing, entry ? entry.getSnapshot : off, entry ? entry.getSnapshot : off);
  useEffect(() => (entry ? entry.acquire() : undefined), [entry]);
  const query = useQuery(sql ?? null, { ...o, enabled: table.status === "ready" });
  if (sql == null) return table;
  /* the table's state until it is open; then the query's, which is loading until its first run starts */
  const status = table.status !== "ready" ? table.status : query.status === "idle" ? "loading" : query.status;
  return { ...query, status, table: table.table, error: table.error ?? query.error };
}
