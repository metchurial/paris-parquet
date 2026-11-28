// The engine on the page's own thread (Node, a test, a page that asks for it): the same calls as the worker's,
// loaded only when it is asked for, so a page whose engine is in a Worker does not carry the engine twice.

import { createCore } from "../core.js";
import { errorIn, errorOut } from "../errors.js";
import { loadFrontend } from "../frontend.js";
import { signWith, storeOut } from "./transport.js";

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
