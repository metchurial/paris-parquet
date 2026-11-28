// A store's listing, a level of / at a time, with the next page on demand: what a file picker over a bucket needs.

import { useCallback, useEffect, useState } from "react";
import { useEngine } from "./context.js";

/**
 * @param {any} store
 * @param {string} [prefix]
 * @param {{ deep?: boolean, limit?: number, enabled?: boolean }} [opts]
 * @returns {{ status: "idle" | "loading" | "ready" | "error", entries: any[], prefixes: string[], hasMore: boolean, more: () => void, error: Error | null }}
 */
export function useStoreList(store, prefix = "", opts = {}) {
  const engine = useEngine();
  const [state, setState] = useState({ status: "idle", entries: [], prefixes: [], cursor: null, error: null });
  const on = !!store && opts.enabled !== false;
  useEffect(() => {
    if (!on) return undefined;
    let live = true;
    setState({ status: "loading", entries: [], prefixes: [], cursor: null, error: null });
    engine.list(store, prefix, { deep: opts.deep, limit: opts.limit }).then(
      (page) => live && setState({ status: "ready", entries: page.entries, prefixes: page.prefixes, cursor: page.cursor, error: null }),
      (error) => live && setState({ status: "error", entries: [], prefixes: [], cursor: null, error }),
    );
    return () => {
      live = false;
    };
  }, [engine, on, store, prefix, opts.deep, opts.limit]);
  const more = useCallback(() => {
    setState((s) => {
      if (!s.cursor || s.status === "loading") return s;
      engine.list(store, prefix, { cursor: s.cursor, deep: opts.deep, limit: opts.limit }).then(
        (page) => setState((t) => ({ status: "ready", entries: [...t.entries, ...page.entries], prefixes: [...new Set([...t.prefixes, ...page.prefixes])], cursor: page.cursor, error: null })),
        (error) => setState((t) => ({ ...t, status: "error", error })),
      );
      return { ...s, status: "loading" };
    });
  }, [engine, store, prefix, opts.deep, opts.limit]);
  return { status: state.status, entries: state.entries, prefixes: state.prefixes, hasMore: !!state.cursor, more, error: state.error };
}
