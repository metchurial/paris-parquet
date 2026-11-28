// How the page's side reaches the engine: in a worker (the browser's default), or on the same thread (Node, a test,
// a page that asks for it). Both answer the same calls and both sign each store request on this thread, with the
// store's own signer, so the app's credentials stay here.

import { createCore } from "../core.js";
import { errorIn, errorOut } from "../errors.js";
import { loadFrontend } from "../frontend.js";

/** A store as the engine needs it: what it is and what it holds, never its signer. @param {any} store */
const storeOut = (store) => ({ id: store.id, kind: store.kind, name: store.name, keys: store.keys, blobs: store.blobs });

/** Signs one request with the store's signer, or says why it cannot. */
async function signWith(stores, storeId, request) {
  const store = stores.get(storeId);
  if (!store?.sign) throw Object.assign(new Error(`store ${storeId} cannot sign`), { name: "StoreError", code: "refused" });
  return store.sign(request);
}

/**
 * @param {{ budget?: number, worker?: Worker }} o `worker`, one the app made itself (a bundler that needs its own
 *   worker URL); else the package's own engine.worker.js
 */
export function workerTransport(o = {}) {
  const worker = o.worker ?? new Worker(new URL("./engine.worker.js", import.meta.url), { type: "module" });
  const stores = new Map(), calls = new Map();
  let id = 0;
  worker.onmessage = async (event) => {
    const m = event.data;
    if (m.t === "result") {
      const c = calls.get(m.id);
      calls.delete(m.id);
      if (c) m.ok ? c.resolve(m.value) : c.reject(errorIn(m.error));
    } else if (m.t === "sign") {
      try {
        worker.postMessage({ t: "signed", id: m.id, ok: true, value: await signWith(stores, m.storeId, m.request) });
      } catch (e) {
        worker.postMessage({ t: "signed", id: m.id, ok: false, error: errorOut(e) });
      }
    }
  };
  worker.onerror = (e) => {
    for (const c of calls.values()) c.reject(new Error("the engine's worker failed: " + (e.message || "error")));
    calls.clear();
  };
  worker.postMessage({ t: "init", budget: o.budget });
  return {
    call: (method, args) => new Promise((resolve, reject) => {
      const n = ++id;
      calls.set(n, { resolve, reject });
      worker.postMessage({ t: "call", id: n, method, args });
    }),
    register: (store) => (stores.set(store.id, store), storeOut(store)),
    terminate: () => worker.terminate(),
  };
}

/** @param {{ budget?: number, lib?: any }} o `lib`, the front end already loaded; else it loads on first use */
export function localTransport(o = {}) {
  const stores = new Map();
  const core = createCore({ lib: o.lib ?? loadFrontend, sign: (storeId, request) => signWith(stores, storeId, request), budget: o.budget });
  return {
    /* errors leave the core as they would leave a worker, so a caller sees the same kinds either way */
    call: async (method, args) => {
      try {
        return await core[method](args);
      } catch (e) {
        throw errorIn(errorOut(e));
      }
    },
    register: (store) => (stores.set(store.id, store), storeOut(store)),
    terminate: () => {},
  };
}
