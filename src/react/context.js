// The engine a tree of components shares, given once by ParisProvider at its root. Written with createElement, not
// JSX, so the package needs no build step.

import { createContext, createElement, useContext } from "react";

const EngineContext = createContext(null);

/**
 * @param {{ engine: ReturnType<typeof import("../client/engine.js").createEngine>, children?: any }} props
 */
export function ParisProvider({ engine, children }) {
  return createElement(EngineContext.Provider, { value: engine }, children);
}

/** The engine the nearest ParisProvider gives. */
export function useEngine() {
  const engine = useContext(EngineContext);
  if (!engine) throw new Error("useEngine: no engine here; put the tree under <ParisProvider engine={createEngine()}>");
  return engine;
}
