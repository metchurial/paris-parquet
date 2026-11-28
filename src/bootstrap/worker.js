// A pool worker's entry point: the last module of the page's first script, which holds what a worker runs and
// nothing more (compose.mjs's WORKER). The pool starts each worker from that script's text; in the page the same text
// runs first and this does nothing, since there is a document.

import { traceInstall } from "../application/ports/index.js";
import { consoleSink } from "../infrastructure/trace/index.js";
import { workerMain } from "../infrastructure/workers/index.js";

if (typeof document === "undefined" && typeof self !== "undefined" && typeof importScripts === "function") {
  /* a pool worker writes as one of the pool's four (pool/1 to pool/4): its share of the family's 200 lines a second */
  traceInstall(consoleSink({ cap: 50 }));
  /* no document, and the job is to decode what is asked */
  workerMain(self);
}
