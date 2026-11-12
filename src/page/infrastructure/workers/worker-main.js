// A pool worker's side: `workerMain` decodes the column chunk it is handed and sends the values back as
// transferable buffers wherever it can. It is all a worker runs, with what it imports: the build puts these modules in
// a script of their own (compose.mjs's WORKER), the page's first, which the pool starts its workers from, so a worker
// carries the decoders and the kernels and not the rest of the page.

import { traceFor, traceSet } from "../../application/ports/index.js";
import { KERNELS, kernelCountsTake, kernelsBudget, pageKernelTakes } from "../kernels/index.js";
import { assemble, becomesText, readColumnChunk, readColumnChunkBatch, readColumnSelectedBatch, readRowsRanges, typeSpec } from "../parquet/index.js";

/* The pool's lines: one per job on each side, at the job's ends, never inside the decode loops. */
export const poolMB = (bytes) => (bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + " MB" : bytes >= 1024 ? Math.round(bytes / 1024) + " KB" : bytes + " B");
/** The rows a job's answer holds, whichever shape it came back in. */
export function poolReplyRows(msg) {
  if (msg.batch) return msg.batch.length;
  if (msg.nums) return msg.nums.length;
  if (msg.packed) return msg.offsets.length - 1;
  return msg.rows ? msg.rows.length : 0;
}
/** The kernel counters a job moved, as `rleKernel 12, codecKernel 3` (its counters are deltas: the worker zeroes them per job). */
export function poolKernelText(k) {
  if (!k) return "no kernel counters";
  const moved = Object.keys(k).filter((key) => key !== "arenaBytes" && k[key]).map((key) => key + " " + k[key]);
  return moved.length ? moved.join(", ") : "no kernel calls";
}

/* a selection of rows (selection pushdown) goes to a worker as its bitmap; row ranges do not */
export const selectionJob = (sel) => !!sel && !Array.isArray(sel) && sel.bits instanceof Uint8Array;

/** A worker's chunk through the page kernels, or null where its JS decoder should read it. */
async function workerBatch(src, m) {
  if (!pageKernelTakes()) { KERNELS.counts.batchJs++; return null; }
  let plan = m.plan;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const batch = selectionJob(m.sel) ? await readColumnSelectedBatch(src, m.chunk, m.leaf, plan, m.sel.bits, m.numRows)
        : await readColumnChunkBatch(src, m.chunk, m.leaf, plan);
      KERNELS.counts.batchKernel++;
      return batch;
    } catch (e) {
      if (e && e.restart && attempt === 0) { plan = { ...plan, output: "view" }; continue; }
      KERNELS.counts.batchFallback++;
      return null;
    }
  }
  return null;
}

/* The other end: a pool worker, started from the page's first script (the WORKER modules). */
export function workerMain(scope) {
  /* this worker's own name (pool/2), which DevTools shows too; its lines are the job's two ends, never its loops */
  const t = traceFor(scope.name || "pool");
  /* every answer goes out through here: the job's one line out, then the answer, whose shape is today's */
  const reply = (msg, transfer) => {
    if (t.on) t.debug("job " + msg.id + " → " + (msg.error ? "error: " + msg.error : poolReplyRows(msg).toLocaleString("en-US") + " rows as " +
      (msg.batch ? "a " + msg.batch.kind + " batch" : msg.nums ? "numbers" : msg.packed ? "packed bytes" : "values") + ", " + msg.ms + " ms, " + poolKernelText(msg.kernel)));
    scope.postMessage(msg, transfer || []);
  };
  scope.onmessage = async (e) => {
    const m = e.data;
    /* the switch, from the pool: sent after the worker starts and at each change; a worker never reads storage */
    if (m && m.paris === "trace") { traceSet(m.mask); return; }
    if (!m || m.paris !== "col") return;
    const t0 = Date.now();
    kernelsBudget(m.kernelBudget);
    if (t.on) t.debug("job " + m.id + " ← " + poolMB(m.bytes ? m.bytes.byteLength : 0) + ", " + (m.plan ? "the page kernels' plan " + m.plan.output : "no kernel plan") + (m.sel ? ", a selection" : ""));
    try {
      const chunkBytes = new Uint8Array(m.bytes);
      const src = {
        size: m.srcSize,
        async read(a, b) { return chunkBytes.subarray(a - m.bufStart, b - m.bufStart); },
      };
      const spec = typeSpec(m.leaf);
      if (m.utf8) becomesText({ spec });
      /* the page kernels' batch goes back as its buffers; a chunk they decline is decoded below in JS */
      const batch = m.plan && (!m.sel || selectionJob(m.sel)) ? await workerBatch(src, m) : null;
      if (batch) {
        reply({ id: m.id, batch: batch.toPlain(), ms: Date.now() - t0, kernel: kernelCountsTake() }, batch.buffers());
        return;
      }
      let rows;
      if (selectionJob(m.sel)) {
        /* the kernels declined the selection: the whole chunk in JS, and its selected rows */
        const raw = await readColumnChunk(src, m.chunk, m.leaf, spec.convert);
        const all = assemble(m.leaf, raw.values, raw.defs, raw.reps, null), bits = m.sel.bits;
        rows = [];
        for (let r = 0; r < all.length; r++) if ((bits[r >> 3] >> (r & 7)) & 1) rows.push(all[r]);
      } else if (m.sel) {
        rows = await readRowsRanges(src, m.chunk, m.leaf, m.sel, m.numRows, spec.convert);
      } else {
        const raw = await readColumnChunk(src, m.chunk, m.leaf, spec.convert);
        rows = assemble(m.leaf, raw.values, raw.defs, raw.reps, null);
      }
      /* a column of numbers with no nulls goes over as one buffer, handed
         across rather than copied: cloning three million values one at a time
         costs more than decoding them did */
      let numeric = rows.length > 0;
      for (let i = 0; i < rows.length; i++) {
        if (typeof rows[i] !== "number") { numeric = false; break; }
      }
      if (numeric) {
        const nums = new Float64Array(rows.length);
        for (let i = 0; i < rows.length; i++) nums[i] = rows[i];
        reply({ id: m.id, nums, ms: Date.now() - t0, kernel: kernelCountsTake() }, [nums.buffer]);
        return;
      }
      /* every value a window onto the page buffer: send the bytes once */
      let packable = rows.length > 0;
      for (let i = 0; i < rows.length; i++) {
        const v = rows[i];
        if (v === null || v === undefined) continue;
        if (!(v instanceof Uint8Array)) { packable = false; break; }
      }
      if (packable) {
        let total = 0;
        for (let i = 0; i < rows.length; i++) if (rows[i]) total += rows[i].length;
        const bytes = new Uint8Array(total);
        const offsets = new Int32Array(rows.length + 1);
        const nulls = new Uint8Array(rows.length);
        let at = 0;
        for (let i = 0; i < rows.length; i++) {
          offsets[i] = at;
          const v = rows[i];
          if (v === null || v === undefined) { nulls[i] = 1; continue; }
          bytes.set(v, at);
          at += v.length;
        }
        offsets[rows.length] = at;
        reply({ id: m.id, packed: true, bytes, offsets, nulls, ms: Date.now() - t0, kernel: kernelCountsTake() },
          [bytes.buffer, offsets.buffer, nulls.buffer]);
        return;
      }
      reply({ id: m.id, rows, ms: Date.now() - t0, kernel: kernelCountsTake() });
    } catch (err) {
      const error = (err && err.message) || String(err);
      /* while on, the stack goes across too, for the page to print as this worker's error; off, the reply is as it was */
      reply(t.on && err && typeof err.stack === "string" ? { id: m.id, error, stack: err.stack, kernel: kernelCountsTake() }
        : { id: m.id, error, kernel: kernelCountsTake() });
    }
  };
}
