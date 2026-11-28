// How the page's side reaches the engine in a worker (the browser's default); local.js is the same calls on this
// thread (Node, a test, a page that asks for it). Both sign each store request on this thread, with the store's own
// signer, so the app's credentials stay here.

import { errorIn, errorOut } from "../errors.js";

/** A store as the engine needs it: what it is and what it holds, never its signer. @param {any} store */
export const storeOut = (store) => ({ id: store.id, kind: store.kind, name: store.name, keys: store.keys, blobs: store.blobs });

/** Signs one request with the store's signer, or says why it cannot. */
export async function signWith(stores, storeId, request) {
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
