// A query's answer, kept in step with its text: it runs when the text (or `enabled`) changes, and the run before it
// is cancelled, in the engine too, not only ignored. While a new answer is coming the last one stays, marked stale.

import { useCallback, useEffect, useReducer, useRef } from "react";
import { useEngine } from "./context.js";

const START = { status: "idle", data: null, report: null, refused: null, error: null, isStale: false };

function reduce(state, action) {
  switch (action.type) {
    case "start": return { ...state, status: "loading", isStale: state.data !== null, refused: null, error: null, data: action.keep ? state.data : null, report: action.keep ? state.report : null };
    case "done": return { status: "success", data: action.data, report: action.report, refused: null, error: null, isStale: false };
    case "refused": return { ...START, status: "refused", refused: action.refused };
    case "error": return { ...START, status: "error", error: action.error };
    case "idle": return START;
    default: return state;
  }
}

/**
 * @param {string | null | undefined} sql PostgreSQL; nothing runs while it is empty
 * @param {{ enabled?: boolean, limit?: number, keepPrevious?: boolean, budget?: number, dialect?: string }} [opts]
 *   `enabled` false holds the query (until its tables are ready, say); `limit`, the rows kept (10,000)
 * @returns {{ status: "idle" | "loading" | "success" | "refused" | "error", data: any, report: any, refused: import("../client/errors.js").QueryRefused | null, error: Error | null, isStale: boolean, refetch: (sql?: string) => void, cancel: () => void }}
 */
export function useQuery(sql, opts = {}) {
  const engine = useEngine();
  const [state, dispatch] = useReducer(reduce, START);
  const current = useRef(null);
  const latest = useRef({ sql, opts });
  latest.current = { sql, opts };
  const [asked, ask] = useReducer((n) => n + 1, 0);
  const override = useRef(null);

  const enabled = opts.enabled !== false && !!(sql && sql.trim());
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on the text, the switch, the limit and a refetch; the rest of the options are read from latest when it runs
  useEffect(() => {
    const text = override.current ?? latest.current.sql;
    override.current = null;
    /* held: nothing runs, and the last answer stays (a refetch runs it anyway) */
    if (!enabled && asked === 0) return undefined;
    if (!text || !text.trim()) return undefined;
    const controller = new AbortController();
    current.current = controller;
    const o = latest.current.opts;
    dispatch({ type: "start", keep: o.keepPrevious !== false });
    engine.query(text, { signal: controller.signal, limit: o.limit, budget: o.budget, dialect: o.dialect }).then(
      ({ data, report }) => controller.signal.aborted || dispatch({ type: "done", data, report }),
      (e) => {
        if (controller.signal.aborted || e?.name === "AbortError") return;
        dispatch(e?.name === "QueryRefused" ? { type: "refused", refused: e } : { type: "error", error: e });
      },
    );
    return () => controller.abort();
  }, [engine, enabled ? sql : null, enabled, opts.limit, opts.dialect, asked]);

  /* stable across renders, so it can sit in a dependency list or a memoized child's props */
  const refetch = useCallback((text) => {
    if (text !== undefined) override.current = text;
    ask();
  }, []);
  const cancel = useCallback(() => current.current?.abort(), []);
  return { ...state, refetch, cancel };
}
