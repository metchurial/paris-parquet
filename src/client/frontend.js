// metchurial's PostgreSQL front end, loaded once where the engine runs: in Node from the package's own copy, in a
// worker or a page by fetching that copy and evaluating it as the page does its inert text. It is not modified.

/* Node, by its own version string: a DOM emulated in Node (happy-dom, jsdom) defines self and window, and a page that
   shims process has no versions.node */
const inNode = () => typeof process !== "undefined" && typeof process.versions?.node === "string";

/** @returns {Promise<any>} the front end's Metchurial API */
export async function loadFrontend() {
  if (inNode()) {
    /* a computed specifier, so a browser bundler leaves the Node entry (node:fs, node:vm) out */
    const entry = "../node/" + "index.mjs";
    return (await import(/* @vite-ignore */ entry)).loadSqlFrontend();
  }
  const url = new URL("../../vendor/metchurial/metchurial-postgres.js", import.meta.url);
  const text = await (await fetch(url)).text();
  const g = /** @type {any} */ (globalThis);
  /* the build reads its global as self, window or globalThis: in a worker only the first and last exist */
  const hadWindow = "window" in g;
  if (!hadWindow) g.window = g;
  /* in a worker the build makes itself a worker server (it sets onmessage, to answer metchurial-js's own client):
     here the worker is the engine's, so whatever handler was there is put back */
  const handler = g.onmessage;
  try {
    // biome-ignore lint/security/noGlobalEval: the front end is a vendored script, evaluated whole as the page evaluates its inert text
    (0, eval)(text);
  } finally {
    if (!hadWindow) delete g.window;
    if ("onmessage" in g) g.onmessage = handler ?? null;
  }
  if (!g.Metchurial) throw new Error("the SQL front end did not load");
  return g.Metchurial;
}
