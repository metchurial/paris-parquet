// What the front end says of a query as it is typed (an unknown column with the name it probably meant, a statement
// that ends too early), asked once the typing pauses and read against the open tables: asked again when a table
// opens or closes, since what a name means changes with them.

import { useEffect, useState, useSyncExternalStore } from "react";
import { useEngine } from "./context.js";

const NONE = Object.freeze([]);

/**
 * @param {string | null | undefined} sql
 * @param {{ debounceMs?: number, dialect?: string }} [opts]
 * @returns {{ diagnostics: readonly { severity: string, message: string, code: string | null, range: [number, number] | null }[], error: Error | null }}
 */
export function useDiagnostics(sql, opts = {}) {
  const engine = useEngine();
  const tables = useSyncExternalStore(engine.subscribeTables, engine.tables, engine.tables);
  const [state, setState] = useState({ diagnostics: NONE, error: null });
  const wait = opts.debounceMs ?? 150;
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again when the open tables change, though the effect does not read them
  useEffect(() => {
    if (!sql || !sql.trim()) {
      setState({ diagnostics: NONE, error: null });
      return undefined;
    }
    let live = true;
    const timer = setTimeout(() => {
      engine.diagnostics(sql, { dialect: opts.dialect }).then(
        (diagnostics) => live && setState({ diagnostics: Object.freeze(diagnostics), error: null }),
        (error) => live && setState({ diagnostics: NONE, error }),
      );
    }, wait);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [engine, sql, wait, opts.dialect, tables]);
  return state;
}
