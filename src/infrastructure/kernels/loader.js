// Compiles the kernels' WebAssembly module once per realm (the page's main thread, each worker, a Node test) and
// makes that realm's one instance. Workers run the page's own script, so they carry the binary too and compile it
// themselves: a WebAssembly.Module could be posted to them, but not to a worker started from a blob on file:// in
// every browser, and compiling 30 KB again costs about a millisecond.

import { traceFor, traceOnChange } from "../../application/ports/index.js";
import { KernelArena } from "./arena.js";
import { KERNEL_WASM_BASE64 } from "./binary.js";

/** What a kernel returns, as paris-kernels src/status/status.h defines it. */
export const KERNEL_STATUS = Object.freeze({ ok: 0, noMemory: 1, corrupt: 2, badArgument: 3, decline: 4 });
/** The ABI this loader speaks; an instance reporting another is not used. */
export const KERNEL_ABI = 4;

/* Chromium refuses a synchronous compile of more than 8 MB on the main thread (measured: Chromium 153); below half
   of that the loader compiles synchronously, so the first page decoded after start already has its kernels */
const KERNEL_SYNC_COMPILE_LIMIT = 4 * 1048576;
/* the smallest module using a v128 instruction (i8x16.popcnt of a splat): validating it tells SIMD128 apart */
const KERNEL_SIMD_PROBE = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11];
const KERNEL_MB = 1048576;

/**
 * This realm's kernels: whether they can run, why not, and the counters tests and the page read. `simd` is null until
 * checked; `reason` says in words why the page decodes in JavaScript when `ready` stays false.
 */
export const KERNELS = {
  ready: false, simd: null, reason: null, abi: 0, bytes: 0, budget: 0,
  /* the instance's linear memory (WebAssembly.Memory), for a measurement of what the arena holds */
  memory: null,
  /* set to decode everything in JavaScript, as tests do to compare the two paths on one page */
  off: false,
  /* set to evaluate WHERE clauses row by row instead of as predicate programs: the oracle tests compare against */
  predOff: false,
  /* set to fold aggregates in JS instead of the aggregation kernels: string keys in a Map, the oracle */
  aggOff: false,
  /* set to join in JS instead of the join kernels: string keys in a Map, row arrays per key, the oracle */
  joinOff: false,
  /* set to rank ORDER BY rows in JS instead of the order kernels: every row through the comparator, the oracle */
  orderOff: false,
  arena: { initial: 4 * KERNEL_MB, ceiling: 64 * KERNEL_MB },
  /* calls that ran in a kernel, calls routed to JS by size or availability, and kernel calls that handed back to JS:
     rle* for the RLE / bit-packed decoder, codec* for page decompression, enc* for the writer's compression, page* for
     pages decoded into column batches, batch* for column chunks (decoded into a batch, read by the JS decoder by
     choice, or handed back to it by the kernel), pred* for predicate leaves evaluated over a stretch of rows (in a
     kernel, in JS, and values the kernel left undecided for JS), pageSkipped for pages no selected row needed, agg* for
     grouped aggregates (folded in the kernels, folded in JS by their shape, and handed back to JS by the kernels), join*
     the same for joins, bloom* rows tested against a join's Bloom filter and those that passed, order* row groups ranked
     in the kernels, in JS, and handed back to JS by the kernels, orderSkipped row groups a ranking ruled out unread */
  counts: { rleKernel: 0, rleJs: 0, rleFallback: 0, codecKernel: 0, codecJs: 0, codecFallback: 0, encKernel: 0, encJs: 0,
    pageKernel: 0, batchKernel: 0, batchJs: 0, batchFallback: 0, predKernel: 0, predJs: 0, predUndecided: 0, pageSkipped: 0,
    aggKernel: 0, aggJs: 0, aggDecline: 0, joinKernel: 0, joinJs: 0, joinDecline: 0, bloomRows: 0, bloomPassed: 0,
    orderKernel: 0, orderJs: 0, orderDecline: 0, orderSkipped: 0 },
  /* the same counters as the workers reported them back (main thread only) */
  workers: { rleKernel: 0, rleJs: 0, rleFallback: 0, codecKernel: 0, codecJs: 0, codecFallback: 0, encKernel: 0, encJs: 0,
    pageKernel: 0, batchKernel: 0, batchJs: 0, batchFallback: 0, predKernel: 0, predJs: 0, predUndecided: 0, pageSkipped: 0,
    aggKernel: 0, aggJs: 0, aggDecline: 0, joinKernel: 0, joinJs: 0, joinDecline: 0, bloomRows: 0, bloomPassed: 0,
    orderKernel: 0, orderJs: 0, orderDecline: 0, orderSkipped: 0 },
};

const kernelRealm = { bytes: null, module: null, arena: null, pending: null, failed: false, instances: new Set(),
  /* the trace: when this realm's compile started, whether its warm line was written, the last reason said */
  started: 0, warmed: false, said: null };

/* The kernels' producer in the trace, one per realm (the page and each worker). The kernels themselves never write
   (P7: no host import); their wrappers speak for them, at each decision, never per value. */
const KERNEL_TRACE = traceFor("kernels");
const KERNEL_STATUS_NAMES = ["ok", "noMemory", "corrupt", "badArgument", "decline"];
const kernelMB = (bytes) => (bytes / KERNEL_MB).toLocaleString("en-US", { maximumFractionDigits: 1 }) + " MB";

/**
 * One line for a kernel status that is not ok, written by the wrapper where it turns the status into a decision (slice,
 * fall back, refuse): once per chunk or kernel call, never inside a loop over pages, rows or values. noMemory, corrupt
 * and badArgument are warnings, printed whatever the switch; a decline is chatter, written only while `kernels` is on.
 * @param {string} kernel the wrapper's name: rle, codec, pages, predicates, aggregate, join, order
 * @param {number} status a KERNEL_STATUS
 * @param {string} what why, with the call's sizes (never values: only primitives reach the trace)
 * @param {string} then what happens instead ("JavaScript decodes this chunk")
 * @param {boolean} [quiet] chatter whatever the status: an aggregate's full arena, which is how it learns to slice
 */
export function kernelSays(kernel, status, what, then, quiet = false) {
  const name = KERNEL_STATUS_NAMES[status] || "status " + status;
  if (quiet || status === KERNEL_STATUS.decline) KERNEL_TRACE.on && KERNEL_TRACE.debug(kernel + " " + name + " (" + what + "), " + then);
  else KERNEL_TRACE.warn(kernel + " " + name + " (" + what + "), " + then);
}

function kernelWasmBytes() {
  if (!kernelRealm.bytes) {
    const text = atob(KERNEL_WASM_BASE64);
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
    kernelRealm.bytes = out;
    KERNELS.bytes = out.length;
  }
  return kernelRealm.bytes;
}

/** Can this engine run the kernels at all? Sets KERNELS.simd and, when not, KERNELS.reason. */
function kernelSupported() {
  if (typeof WebAssembly !== "object" || typeof WebAssembly.validate !== "function") {
    KERNELS.simd = false;
    KERNELS.reason = "this browser has no WebAssembly";
    return false;
  }
  KERNELS.simd = WebAssembly.validate(new Uint8Array(KERNEL_SIMD_PROBE));
  if (!KERNELS.simd) { KERNELS.reason = "this browser's WebAssembly has no SIMD128"; return false; }
  if (!WebAssembly.validate(kernelWasmBytes())) { KERNELS.reason = "this browser cannot validate the kernels' module"; return false; }
  return true;
}

function kernelFail(reason) {
  kernelRealm.failed = true;
  KERNELS.ready = false;
  KERNELS.reason = reason;
  /* why this realm decodes in JavaScript, in KERNELS.reason's own words, once */
  if (reason !== kernelRealm.said) {
    kernelRealm.said = reason;
    KERNEL_TRACE.warn(reason + ": this realm decodes in JavaScript");
  }
  return null;
}

function kernelAdopt(instance) {
  const arena = new KernelArena(instance.exports);
  const abi = instance.exports.kernel_abi();
  KERNELS.abi = abi;
  if (abi !== KERNEL_ABI) return kernelFail("the kernels' module speaks ABI " + abi + ", this page " + KERNEL_ABI);
  if (!arena.init(KERNELS.arena.initial, KERNELS.arena.ceiling)) return kernelFail("the kernels' arena could not be set up");
  kernelRealm.arena = arena;
  KERNELS.memory = instance.exports.memory;
  KERNELS.ready = true;
  KERNELS.reason = null;
  kernelRealm.said = null;
  if (KERNEL_TRACE.on) {
    const sizes = "ABI " + abi + ", SIMD128 " + (KERNELS.simd ? "yes" : "no") + ", arena " + kernelMB(KERNELS.arena.initial) + " initial, ceiling " + kernelMB(KERNELS.arena.ceiling);
    /* a realm compiles once; a later instance is one made after kernelsDrop gave the last one's memory back */
    if (!kernelRealm.warmed) KERNEL_TRACE.info("compiled " + Math.round(kernelWasmBytes().length / 1024) + " KB in " + Math.round(performance.now() - kernelRealm.started) + " ms, " + sizes);
    else KERNEL_TRACE.debug("a fresh instance after the last was dropped, " + sizes);
  }
  kernelRealm.warmed = true;
  return arena;
}

const kernelMainThread = () => typeof document !== "undefined";

/**
 * Sets how much memory this realm's arena starts with and may ever reach, from the memory budget. It takes effect when
 * the instance is made, so it is called before the first decode; an instance made already keeps its sizes.
 * @param {number} budgetBytes the page's memory budget in bytes
 */
export function kernelsBudget(budgetBytes) {
  if (!(budgetBytes > 0)) return;
  KERNELS.budget = budgetBytes;
  /* a sixteenth of the budget, within 16 MB and 256 MB: one page's input and output at a time is what the arena
     holds for now, and a page larger than that decodes in JavaScript */
  const ceiling = Math.max(16 * KERNEL_MB, Math.min(256 * KERNEL_MB, Math.floor(budgetBytes / 16 / KERNEL_MB) * KERNEL_MB));
  KERNELS.arena = { initial: Math.min(4 * KERNEL_MB, ceiling), ceiling };
}

/**
 * This realm's kernel arena, compiling and instantiating on first use where that may be done synchronously; null while
 * an asynchronous compile is still running, and null for good where the kernels cannot run (KERNELS.reason says why).
 * @returns {KernelArena | null}
 */
export function kernelArena() {
  if (kernelRealm.arena || kernelRealm.failed) return kernelRealm.arena;
  if (!kernelRealm.started) kernelRealm.started = performance.now();
  const syncAllowed = !kernelMainThread() || kernelWasmBytes().length <= KERNEL_SYNC_COMPILE_LIMIT;
  /* a module small enough to compile synchronously is not waited for: the page's first pages may come before the
     warm-up compile started at load has finished, and they would otherwise all decode in JavaScript */
  if (kernelRealm.pending && !syncAllowed) return null;
  if (!kernelSupported()) return kernelFail(KERNELS.reason);
  if (!syncAllowed) { kernelsWarm(); return null; }
  try {
    kernelRealm.module = kernelRealm.module || new WebAssembly.Module(kernelWasmBytes());
    return kernelAdopt(new WebAssembly.Instance(kernelRealm.module, {}));
  } catch (e) {
    return kernelFail("the kernels did not start: " + ((e && e.message) || e));
  }
}

/**
 * Starts compiling the kernels without blocking, for a page about to need them; resolves to the arena, or null where the
 * kernels cannot run.
 * @returns {Promise<KernelArena | null>}
 */
export function kernelsWarm() {
  if (kernelRealm.arena || kernelRealm.failed) return Promise.resolve(kernelRealm.arena);
  if (kernelRealm.pending) return kernelRealm.pending;
  if (!kernelRealm.started) kernelRealm.started = performance.now();
  if (!kernelSupported()) return Promise.resolve(kernelFail(KERNELS.reason));
  kernelRealm.pending = WebAssembly.compile(kernelWasmBytes())
    .then((module) => { kernelRealm.module = module; return WebAssembly.instantiate(module, {}); })
    .then((instance) => (kernelRealm.arena || kernelRealm.failed ? kernelRealm.arena : kernelAdopt(instance)),
      (e) => kernelRealm.arena || kernelFail("the kernels did not start: " + ((e && e.message) || e)))
    .finally(() => { kernelRealm.pending = null; });
  return kernelRealm.pending;
}

/**
 * A kernel instance of its own, beside the realm's, with an arena that starts small and may grow to `ceiling` bytes
 * (at most the module's 1 GiB): what one aggregate's groups live in, so they never meet the pages the realm's
 * arena decodes, and are given back whole when it is dropped. Null where the kernels cannot run here or the engine
 * would not make it.
 * @param {number} ceiling
 * @returns {KernelArena | null}
 */
export function kernelInstance(ceiling) {
  if (!kernelArena()) return null;
  try {
    kernelRealm.module = kernelRealm.module || new WebAssembly.Module(kernelWasmBytes());
    const instance = new WebAssembly.Instance(kernelRealm.module, {});
    if (instance.exports.kernel_abi() !== KERNEL_ABI) return null;
    const arena = new KernelArena(instance.exports);
    const cap = Math.max(KERNEL_MB, Math.min(1024 * KERNEL_MB - 4 * KERNEL_MB, Math.floor(ceiling)));
    if (!arena.init(Math.min(4 * KERNEL_MB, cap), cap)) {
      kernelSays("instance", KERNEL_STATUS.noMemory, kernelMB(Math.min(4 * KERNEL_MB, cap)) + " asked, at most " + kernelMB(cap), "JavaScript does this work");
      return null;
    }
    /* counted while it lives (kernelArenaBytes); dropping the last reference to it gives its memory back */
    kernelRealm.instances.add(new WeakRef(arena.memory));
    return arena;
  } catch (e) {
    KERNEL_TRACE.warn("an instance of its own (at most " + kernelMB(ceiling) + ") was not made: " + ((e && e.message) || e) + "; JavaScript does this work");
    return null;
  }
}

/* grows a probe block toward the bytes it is sent, 256 MB at a time, and answers how far it got */
function kernelProbeGrow(upTo) {
  const page = 65536, step = 4096, max = Math.min(65536, Math.floor(upTo / page));
  if (typeof WebAssembly !== "object" || !(max > 0)) return 0;
  let memory;
  try { memory = new WebAssembly.Memory({ initial: 0, maximum: max }); } catch (_e) { return 0; }
  let pages = 0;
  while (pages < max) {
    const n = Math.min(step, max - pages);
    try { memory.grow(n); } catch (_e) { break; }
    pages += n;
  }
  return pages * page;
}

/* the probe's answer: a warning where the browser granted less than asked (iOS Safari), since the page's budget is then
   held to it; a line while on where it granted all, which is every desktop browser and says nothing new */
function kernelProbeSays(upTo, granted) {
  if (granted == null) return void (KERNEL_TRACE.on && KERNEL_TRACE.debug("memory probe: no worker to probe in, nothing is capped"));
  const asked = Math.floor(Math.min(65536 * 65536, upTo) / 65536) * 65536;
  if (granted < asked) KERNEL_TRACE.warn("memory probe: this browser grants one block " + kernelMB(granted) + " of the " + kernelMB(asked) + " asked, so the memory budget is held to " + kernelMB(granted));
  else KERNEL_TRACE.on && KERNEL_TRACE.info("memory probe: this browser grants the " + kernelMB(asked) + " asked");
}

/**
 * How much linear memory this browser grants one block, found by growing a probe toward `upTo` bytes (the budget) 256 MB
 * at a time: desktop Chrome and Safari grant up to the 4 GB a 32-bit block can address, iOS Safari far less. The probe runs in a
 * worker of its own that is ended as soon as it answers, so the address space it took goes back with it: a probe block
 * left to the page's collector kept WebKit from giving back the memory the page used after it (measured: a whole-file
 * filter went from 1.1 GB to past 3.5 GB). Where no worker can be made it answers null, and nothing is capped.
 * @param {number} upTo bytes, at most 4 GB
 * @returns {Promise<number | null>} the bytes it reached
 */
export function kernelMemoryCeiling(upTo) {
  if (typeof Worker === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) return Promise.resolve(null);
  return new Promise((resolve) => {
    let url = null, worker = null;
    const done = (v) => {
      if (worker) worker.terminate();
      if (url) URL.revokeObjectURL(url);
      kernelProbeSays(upTo, v);
      resolve(v);
    };
    try {
      url = URL.createObjectURL(new Blob(["onmessage = (e) => postMessage((" + kernelProbeGrow.toString() + ")(e.data));"], { type: "text/javascript" }));
      worker = new Worker(url);
      worker.onmessage = (e) => done(typeof e.data === "number" ? e.data : null);
      worker.onerror = () => done(null);
      worker.postMessage(upTo);
    } catch (_e) { done(null); }
  });
}

/**
 * Bytes of linear memory this realm's kernels hold now: its own instance's and every instance of its own still alive
 * (an aggregate's, a join's, a ranking's). Linear memory never shrinks, so this is what each has grown to.
 * @returns {number}
 */
export function kernelArenaBytes() {
  let bytes = KERNELS.memory ? KERNELS.memory.buffer.byteLength : 0;
  for (const ref of kernelRealm.instances) {
    const memory = ref.deref();
    if (memory) bytes += memory.buffer.byteLength; else kernelRealm.instances.delete(ref);
  }
  return bytes;
}

/**
 * Drops this realm's instance so its memory goes back to the engine (linear memory never shrinks); the next use makes
 * a fresh one. Also how a test starts from a clean arena.
 */
export function kernelsDrop() {
  if (KERNEL_TRACE.on && kernelRealm.arena && KERNELS.memory) {
    KERNEL_TRACE.debug("instance dropped: its " + kernelMB(KERNELS.memory.buffer.byteLength) + " of linear memory goes back with it (linear memory never shrinks while an instance lives)");
  }
  kernelRealm.arena = null;
  kernelRealm.failed = false;
  KERNELS.ready = false;
}

/**
 * Stops this realm using the kernels, saying why; what they would have done is done in JavaScript from now on.
 * @param {string} reason
 */
export function kernelsDisable(reason) {
  kernelRealm.arena = null;
  kernelFail(reason);
}

/**
 * Takes this realm's counters and zeroes them, for a worker to report what it did with the job it answers, with the bytes
 * its kernels hold (`arenaBytes`).
 * @returns {Record<string, number>} the counters of KERNELS.counts, and arenaBytes
 */
export function kernelCountsTake() {
  const c = KERNELS.counts;
  const out = { ...c, arenaBytes: kernelArenaBytes() };
  for (const k of Object.keys(c)) c[k] = 0;
  return out;
}

/**
 * Adds a worker's reported counters to KERNELS.workers.
 * @param {Record<string, number> | undefined} counts
 */
export function kernelCountsAdd(counts) {
  if (!counts) return;
  for (const k of Object.keys(KERNELS.workers)) KERNELS.workers[k] += counts[k] || 0;
}

/**
 * The counters as one table-shaped line through the trace (only primitives reach the Console, so the table is text):
 * a row per counter either side has counted, this realm's then the workers'. Written while `kernels` is on, and
 * returned either way, for PARIS.kernels.printCounts() in DevTools.
 * @returns {{ counter: string, here: number, workers: number }[]}
 */
export function kernelCountsSay() {
  const rows = Object.keys(KERNELS.counts).map((k) => ({ counter: k, here: KERNELS.counts[k], workers: KERNELS.workers[k] || 0 }))
    .filter((r) => r.here || r.workers);
  if (KERNEL_TRACE.on) {
    const pad = Math.max(7, ...rows.map((r) => r.counter.length));
    const line = (a, b, c) => a.padEnd(pad) + "  " + String(b).padStart(12) + "  " + String(c).padStart(12);
    const n = (v) => v.toLocaleString("en-US");
    KERNEL_TRACE.info("counts" + (rows.length ? "\n" + [line("counter", "this realm", "workers"), ...rows.map((r) => line(r.counter, n(r.here), n(r.workers)))].join("\n")
      : ": no kernel call yet, here or in a worker"));
  }
  return rows;
}

/* PARIS.kernels.printCounts(): not enumerable, so KERNELS stays plain data wherever it is copied or compared */
Object.defineProperty(KERNELS, "printCounts", { value: kernelCountsSay });
/* the page prints the counters when the switch is set to name kernels (-- @paris::system::trace::kernels, or
   PARIS.trace.on("kernels")): the workers' counters arrive here with each job, so the page's line holds them all */
if (kernelMainThread()) {
  traceOnChange((mask) => {
    if (mask.split(",").includes("kernels")) kernelCountsSay();
  });
}
