// The engine in its own worker, so decoding, folding and ranking never hold the page's thread. Every request to a
// store is signed by the page (a "sign" message, answered by "signed"): the worker never holds a credential.
//
//   page -> worker   { t: "init", budget }   { t: "call", id, method, args }   { t: "signed", id, ok, value | error }
//   worker -> page   { t: "result", id, ok, value | error }   { t: "sign", id, storeId, request }

import { createCore } from "../core.js";
import { errorIn, errorOut } from "../errors.js";
import { loadFrontend } from "../frontend.js";

const scope = /** @type {any} */ (self);
const waiting = new Map();
let asked = 0;
let core = null;

const sign = (storeId, request) => new Promise((resolve, reject) => {
  const id = ++asked;
  waiting.set(id, { resolve, reject });
  scope.postMessage({ t: "sign", id, storeId, request });
});

/* a listener, not onmessage: a script evaluated here (the SQL front end) may set onmessage for itself */
scope.addEventListener("message", async (event) => {
  const m = event.data;
  if (m.t === "init") {
    core = createCore({ lib: loadFrontend, sign, budget: m.budget });
    return;
  }
  if (m.t === "signed") {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (w) m.ok ? w.resolve(m.value) : w.reject(errorIn(m.error));
    return;
  }
  if (m.t === "call") {
    try {
      scope.postMessage({ t: "result", id: m.id, ok: true, value: await core[m.method](m.args) });
    } catch (e) {
      scope.postMessage({ t: "result", id: m.id, ok: false, error: errorOut(e) });
    }
  }
});
