// Web Worker pool for decoding column chunks off the main thread: sizing and dispatch on the main-thread side
// (`poolStart`, `workerColumn`, the worth-it heuristics). What a worker runs is worker-main.js, in a script of its own.

import { traceFor, traceMask, traceOnChange, traceText } from "../../application/ports/index.js";
import { batchFromPlain } from "../../domain/values/index.js";
import { KERNELS, kernelCountsAdd, pageKernelReady } from "../kernels/index.js";
import { batchPlan } from "../parquet/index.js";
import { dictionaryChunk, rowsFromBatch } from "../sources/index.js";
import { poolKernelText, poolMB, poolReplyRows, selectionJob } from "./worker-main.js";

/**
 * The id of the page's first script, which holds what a worker runs and nothing else (compose.mjs's WORKER): the
 * pool starts its workers from its text, so each carries the decoders and the kernels, not the whole page.
 */
export const WORKER_SCRIPT = "paris-worker";
export const pool = { workers: [], free: [], waiting: [], jobs: new Map(), id: 0, url: null,
  off: false, force: false, started: false, used: 0, workMs: 0,
  /* each worker's kernel memory as its last answer reported it */
  arenaBytes: new Map(),
  /* each worker's name, pool/1 to pool/4: DevTools lists it beside `top`, and its trace lines carry it */
  names: new Map(),
  /* the pool stopped and said why, once */
  stopped: false };

/* The pool's lines: one per job on each side, at the job's ends, never inside the decode loops. */
const poolTraceOf = (w) => traceFor(pool.names.get(w) || "pool");

/** Bytes the workers' kernels hold, as they last reported them. */
export function poolArenaBytes() {
  let bytes = 0;
  for (const w of pool.workers) bytes += pool.arenaBytes.get(w) || 0;
  return bytes;
}

/** How many workers the pool runs, or will run once a file is open: one per core beside the page's, at most four. */
export function poolSize() {
  if (pool.started) return pool.workers.length;
  const cores = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 1;
  return Math.max(0, Math.min(4, cores - 1));
}

export function poolStart() {
  if (pool.started) return;
  const n = poolSize();
  pool.started = true;
  const own = typeof document !== "undefined" && typeof document.getElementById === "function" ? document.getElementById(WORKER_SCRIPT) : null;
  if (!n || typeof Worker === "undefined" || typeof Blob === "undefined" ||
      typeof URL === "undefined" || !URL.createObjectURL || !own || !own.textContent) {
    pool.off = true;
    return;
  }
  try {
    pool.url = URL.createObjectURL(new Blob([own.textContent], { type: "text/javascript" }));
    /* a worker never reads storage: it takes the switch from here, now and at each change, before any job */
    const mask = traceMask();
    for (let i = 0; i < n; i++) {
      const name = "pool/" + (i + 1);
      const w = new Worker(pool.url, { name });
      pool.names.set(w, name);
      w.onmessage = (e) => poolDone(w, e.data);
      w.onerror = (e) => poolStop(e);
      if (mask) w.postMessage({ paris: "trace", mask });
      pool.workers.push(w);
      pool.free.push(w);
    }
    traceOnChange((m) => { for (const w of pool.workers) w.postMessage({ paris: "trace", mask: m }); });
  } catch (e) { poolStop(e); }
}
/**
 * Anything unexpected and the main thread takes the work back. The first stop says why, once, whatever the switch:
 * a pool that stops silently is the hardest thing in the page to notice.
 * @param {ErrorEvent | Error} [e] the worker's error event, or what starting the pool threw
 */
export function poolStop(e) {
  if (!pool.stopped) {
    pool.stopped = true;
    const where = e && e.filename ? " at " + e.filename + ":" + (e.lineno || 0) : "";
    const what = e ? (e.message || "no message") + where : "no reason given";
    poolTraceOf(e && e.target).warn("the decoding workers stopped (" + what + "): decoding falls back to the main thread");
  }
  pool.off = true;
  for (const job of pool.jobs.values()) job.reject(new Error("the decoding worker stopped"));
  pool.jobs.clear();
  for (const job of pool.waiting.splice(0)) job.reject(new Error("the decoding worker stopped"));
  for (const w of pool.workers.splice(0)) { try { w.terminate(); } catch (_e) { /* going anyway */ } }
  pool.free.length = 0;
}
export function poolDone(w, msg) {
  const job = pool.jobs.get(msg.id);
  pool.jobs.delete(msg.id);
  pool.free.push(w);
  kernelCountsAdd(msg.kernel);
  if (msg.kernel) pool.arenaBytes.set(w, msg.kernel.arenaBytes || 0);
  const next = pool.waiting.shift();
  if (next) poolSend(next);
  /* the worker's stack, sent while its trace is on, reads like an error on this thread, under the worker's name */
  if (msg.error && msg.stack) poolTraceOf(w).error(traceText({ message: msg.error, stack: msg.stack }));
  if (!job) return;
  const t = poolTraceOf(w);
  if (!msg.error && t.on) {
    t.info("job " + msg.id + (job.what ? " " + job.what : "") + " ← " + poolMB(job.bytes || 0) + " in, " + poolReplyRows(msg).toLocaleString("en-US") +
      " rows, " + (msg.ms || 0) + " ms, " + poolKernelText(msg.kernel));
  }
  if (msg.error) job.reject(new Error(msg.error)); else job.resolve(msg);
}
export function poolSend(job) {
  const w = pool.free.pop();
  if (!w) { pool.waiting.push(job); return; }
  pool.jobs.set(job.msg.id, job);
  w.postMessage(job.msg, job.transfer || []);
}
/**
 * Sends a job to the next free worker; resolves to its answer.
 * @param {object} msg the job
 * @param {Transferable[]} [transfer] buffers handed over with it
 * @param {string} [what] the job in words, for the trace's line (built by the caller only while the pool's trace is on)
 */
export function poolRun(msg, transfer, what) {
  /* the bytes are counted now: handing the buffer over empties it */
  const bytes = msg.bytes ? msg.bytes.byteLength : 0;
  return new Promise((resolve, reject) => poolSend({ msg, transfer, resolve, reject, what, bytes }));
}

/**
 * Which columns are worth sending away. Decoding in parallel only pays if
 * the answer can come back without being copied value by value, and what
 * crosses that way is a run of numbers or a run of bytes: both leave as one
 * buffer, handed over rather than cloned. Text, booleans, decimals and
 * anything nested would cost more to clone than they cost to decode, so they
 * are decoded here — which is no loss, because that happens while the
 * workers are busy with the rest.
 */
/* A round trip costs this thread about as much as a small chunk costs to
   decode, so a row group is only worth sending away when there is enough in
   it to more than pay that back. */
export const WORKER_MIN_BYTES = 384 * 1024;
/** The column chunk of one column in one row group. */
export function chunkFor(rg, key) {
  for (const c of rg.columns) if (c.meta && c.meta.path.join("\u0001") === key) return c;
  return null;
}
/** Is there enough work in this row group to be worth the round trips? */
export function poolWorthIt(part, rg, cols, indexes, sel) {
  if ((sel && !selectionJob(sel)) || pool.off || !pool.workers.length) return false;
  if (pool.force) return true;          /* for checking that both paths agree */
  let bytes = 0;
  for (const ci of indexes) {
    const col = cols[ci];
    if (col.partKey !== undefined) continue;
    const chunk = chunkFor(rg, col.key);
    if (!chunk || !workerCan(part, col, sel, chunk)) continue;
    bytes += chunk.meta.totalCompressedSize;
    if (bytes >= WORKER_MIN_BYTES) return true;
  }
  return false;
}

export function workerCan(part, col, sel, chunk) {
  if (part.kind === "delimited") return false;   /* a block read is decode-then-slice, not page decode -- not yet worth a worker path */
  if (part.reader) return false;                 /* a database page is read by its own reader, on this thread, over the connection */
  if (pool.off || !pool.workers.length || (sel && !(selectionJob(sel) && pageKernelReady())) || !part.src) return false;
  if (chunk && !(chunk.meta && chunk.meta.totalCompressedSize > 0)) return false;
  const spec = col.spec;
  if (spec.nested) return false;
  if (spec.maybeUtf8 && !col.sniffed) return false;
  if (spec.kind === "binary") return true;                    /* packs into one buffer */
  /* with the page kernels every flat column comes back as a batch's few buffers, handed over rather than cloned, so
     text, booleans and decimals are worth sending too (a worker whose kernel declines decodes in JS) */
  if (pageKernelReady()) return true;
  if (spec.decimal) return false;
  if (spec.kind !== "number" && spec.kind !== "temporal") return false;
  return spec.physical === "INT32" || spec.physical === "INT64" || spec.physical === "INT96" ||
    spec.physical === "FLOAT" || spec.physical === "DOUBLE";
}
/** Everything a worker needs to decode one column chunk, as plain data. */
export function workerJob(part, chunk, leaf, col, sel, numRows, bytes, bufStart) {
  const m = chunk.meta;
  return {
    paris: "col", id: ++pool.id, sel, numRows, kernelBudget: KERNELS.budget,
    bytes, bufStart, srcSize: part.src.size,
    utf8: / \(utf-8\)$/.test(col.spec.label || ""),
    plan: KERNELS.off ? null : batchPlan(leaf, { codes: col.spec.kind === "string" && dictionaryChunk(chunk.meta) }),
    chunk: {
      filePath: null,
      /* the worker holds the chunk's bytes only, not the page index past them: a selection reads its pages in order */
      offsetIndexOffset: selectionJob(sel) ? null : chunk.offsetIndexOffset, offsetIndexLength: chunk.offsetIndexLength,
      meta: { codec: m.codec, type: m.type, numValues: m.numValues, encodings: m.encodings,
        dataPageOffset: m.dataPageOffset, dictionaryPageOffset: m.dictionaryPageOffset,
        totalCompressedSize: m.totalCompressedSize },
    },
    leaf: { type: leaf.type, typeLength: leaf.typeLength, logical: leaf.logical, converted: leaf.converted,
      scale: leaf.scale, precision: leaf.precision, maxDef: leaf.maxDef, maxRep: leaf.maxRep,
      chain: (leaf.chain || []).map((c) => ({ rep: c.rep })) },
  };
}
/* A row group's column chunks lie together in the file, so when most of one
   is wanted it is a single read rather than a read apiece — and the decoders
   can then all start at once instead of waiting their turn at the disk. */
export const GROUP_READ_MAX = 32 * 1024 * 1024;
export async function readGroupBytes(src, rg, wanted) {
  let lo = Infinity, hi = 0, want = 0;
  for (const c of rg.columns) {
    if (!c.meta) continue;
    const [a, b] = chunkRange(src, c.meta);
    if (a < lo) lo = a;
    if (b > hi) hi = b;
    if (wanted.has(c.meta.path.join("\u0001"))) want += b - a;
  }
  const span = hi - lo;
  if (!(span > 0) || span > GROUP_READ_MAX) return null;
  if (want < span * 0.6) return null;        /* most of it is not wanted */
  return { lo, hi, bytes: await src.read(lo, hi) };
}
/** A source that answers out of the bytes already in hand where it can. */
export function groupSource(src, group) {
  if (!group) return src;
  return {
    size: src.size, file: src.file,
    async read(a, b) {
      if (a >= group.lo && b <= group.hi) return group.bytes.subarray(a - group.lo, b - group.lo);
      return src.read(a, b);
    },
  };
}

/** The bytes of a whole column chunk, dictionary page included. */
export function chunkRange(src, m) {
  let start = m.dataPageOffset;
  if (m.dictionaryPageOffset != null && m.dictionaryPageOffset > 0 && m.dictionaryPageOffset < start) {
    start = m.dictionaryPageOffset;
  }
  return [start, Math.min(src.size, start + m.totalCompressedSize)];
}
/**
 * Reading the file is not work the main thread minds doing — it waits on the
 * disk rather than the processor — and handing the bytes over costs nothing,
 * where letting three workers open the same file at once costs plenty.
 */
export async function workerColumn(part, chunk, leaf, col, sel, numRows, group) {
  const [start, end] = chunkRange(part.src, chunk.meta);
  const raw = await groupSource(part.src, group).read(start, end);
  /* handing a buffer over detaches it, so it has to be this job's alone: a
     window onto the row group's bytes, or onto anything else, is copied */
  const own = !group && raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength;
  const buf = own ? raw.buffer : raw.slice().buffer;
  /* the job in words only while some worker's line will be written (they share the pool family's switch) */
  const what = traceFor("pool").on ? "col " + JSON.stringify(col.name) + (sel ? " (selected rows)" : "") : undefined;
  const res = await poolRun(workerJob(part, chunk, leaf, col, sel, numRows, buf, start), [buf], what);
  pool.used++;
  pool.workMs += res.ms || 0;
  if (res.batch) return rowsFromBatch(batchFromPlain(res.batch), col.spec);
  if (res.nums) return res.nums;
  if (!res.packed) return res.rows;
  const { bytes, offsets, nulls } = res;
  const rows = new Array(offsets.length - 1);
  for (let i = 0; i < rows.length; i++) {
    rows[i] = nulls[i] ? null : bytes.subarray(offsets[i], offsets[i + 1]);
  }
  return rows;
}
