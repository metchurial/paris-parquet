// The engine a tree of components shares: the one ParisProvider gives at the tree's root, or, with no provider, one
// engine for the whole page made the first time a hook asks (a Worker, the default budget). Written with
// createElement, not JSX, so the package needs no build step.

import { createContext, createElement, useContext } from "react";
import { createEngine } from "../client/engine.js";

const EngineContext = createContext(null);
let shared = null;

/**
 * @param {{ engine: ReturnType<typeof import("../client/engine.js").createEngine>, children?: any }} props
 */
export function ParisProvider({ engine, children }) {
  return createElement(EngineContext.Provider, { value: engine }, children);
}

/** The engine the nearest ParisProvider gives, or the page's own when there is none. */
export function useEngine() {
  const engine = useContext(EngineContext);
  if (engine) return engine;
  shared ??= createEngine();
  return shared;
}
