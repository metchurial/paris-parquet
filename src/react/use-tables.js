// The tables open or opening now, from any component: a list that changes when one of them does.

import { useSyncExternalStore } from "react";
import { useEngine } from "./context.js";

/** @returns {readonly { name: string, status: string, rows?: number | null, columns?: { name: string, type: string }[], error: Error | null }[]} */
export function useTables() {
  const engine = useEngine();
  return useSyncExternalStore(engine.subscribeTables, engine.tables, engine.tables);
}
