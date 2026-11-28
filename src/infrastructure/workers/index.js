// The worker pool: column chunks decoded off the main thread, in workers started from a script of their own.
// Other modules import from here only.

export { workerMain } from "./worker-main.js";
export { chunkFor, groupSource, pool, poolArenaBytes, poolSize, poolStart, poolWorthIt, readGroupBytes, WORKER_SCRIPT, workerCan, workerColumn } from "./workers.js";
