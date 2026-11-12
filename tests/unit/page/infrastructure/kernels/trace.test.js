// The kernels' trace: the wrappers speak for the kernels, at each decision, never per value. The warm line once
// per realm; with the kernels switched off, the fallback line once per chunk and the answer unchanged; noMemory under a
// tiny arena a warning with the kernel's name and the bytes asked, printed with the trace off too; an arena that grew;
// the counters as one table; and, off, chatter writes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { filterProgram } from "../../../../../src/page/application/engine/builder/query.js";
import { traceInstall, traceSet } from "../../../../../src/page/application/ports/index.js";
import { AggFull, AggInstance, KERNELS, kernelArena, kernelCountsSay, kernelRleHybrid, kernelsDrop, predicateBits } from "../../../../../src/page/infrastructure/kernels/index.js";
import { assemble, batchPlan, readColumnChunk, readColumnChunkBatch } from "../../../../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../../../../src/page/infrastructure/parquet/thrift.js";
import { typeSpec } from "../../../../../src/page/infrastructure/parquet/types.js";
import { pwEncode } from "../../../../../src/page/infrastructure/parquet/write.js";
import { rowsFromBatch } from "../../../../../src/page/infrastructure/sources/columns.js";

/* every line the trace writes, as the sink is handed it (primitives only, as the console sink insists) */
const lines = [];
traceInstall((name, level, args) => {
  for (const a of args) assert.ok(a === null || ["string", "number", "boolean"].includes(typeof a), "only primitives reach the trace: " + typeof a);
  lines.push({ name, level, text: args.join(" ") });
});
const said = (re) => lines.filter((l) => l.name === "kernels" && re.test(l.text));

const MB = 1048576;
const source = (bytes) => ({ size: bytes.length, async read(a, b) { return bytes.subarray(a, b); } });

/** An in-memory file of `groups` row groups: a number column and a text column, each page well over the codec's floor. */
async function file(groups) {
  const n = 3000 * groups;
  const bytes = (await pwEncode({ n, cols: [
    { name: "x", type: { t: "int" }, rows: Array.from({ length: n }, (_, i) => (i * 7919) % 100003) },
    { name: "s", type: { t: "string" }, rows: Array.from({ length: n }, (_, i) => "v" + (i % 977)) },
  ] }, { codec: "SNAPPY", rowGroupRows: 3000 }));
  const src = source(bytes), meta = await readFooter(src);
  const chunks = [];
  for (const rg of meta.rowGroups) for (const leaf of meta.schema.leaves) chunks.push({ leaf, chunk: rg.columns.find((c) => c.meta.path.join("\u0001") === leaf.path.join("\u0001")) });
  return { src, chunks };
}

test("the warm line, once per realm: compiled size, ms, ABI, SIMD128, the arena's sizes", () => {
  traceSet("kernels");
  assert.ok(kernelArena(), "the kernels start: " + KERNELS.reason);
  const warm = said(/^compiled \d+ KB in \d+ ms, ABI \d+, SIMD128 (yes|no), arena [\d.,]+ MB initial, ceiling [\d.,]+ MB$/);
  assert.equal(warm.length, 1, JSON.stringify(lines));
  assert.equal(warm[0].level, "info");
  kernelArena();
  assert.equal(said(/^compiled /).length, 1, "a second use says nothing");
  /* an instance dropped and made again says so, as chatter */
  kernelsDrop();
  kernelArena();
  assert.equal(said(/^compiled /).length, 1);
  assert.equal(said(/^instance dropped: its [\d.,]+ MB of linear memory goes back with it/).length, 1);
  assert.equal(said(/^a fresh instance after the last was dropped/).length, 1);
});

test("the kernels switched off: the fallback line once per chunk, and the answer the kernels give", async () => {
  traceSet("kernels");
  const { src, chunks } = await file(3);
  for (const { leaf, chunk } of chunks) {
    const want = rowsFromBatch(await readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, {})), typeSpec(leaf));
    KERNELS.off = true;
    lines.length = 0;
    try {
      await assert.rejects(readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, {})), /no kernels in this realm/);
      const spec = typeSpec(leaf), raw = await readColumnChunk(src, chunk, leaf, spec.convert);
      const got = assemble(leaf, raw.values, raw.defs, raw.reps, null);
      assert.deepEqual(Array.from(got, (v) => (v instanceof Uint8Array ? Buffer.from(v).toString() : v)),
        Array.from(want, (v) => (v instanceof Uint8Array ? Buffer.from(v).toString() : v)));
    } finally {
      KERNELS.off = false;
    }
    const decline = said(/^pages decline \(no kernels in this realm\), JavaScript decodes this chunk$/);
    assert.equal(decline.length, 1, "one line for the chunk, not one per page: " + JSON.stringify(lines));
    assert.equal(decline[0].level, "debug");
  }
});

test("a predicate with the kernels switched off: one line per call, the same rows", async () => {
  traceSet("kernels");
  const { src, chunks } = await file(1);
  const { leaf, chunk } = chunks[0];
  const spec = typeSpec(leaf);
  const batch = await readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, {}));
  const cols = [{ name: "x", spec, rows: rowsFromBatch(batch, spec), leaf }];
  const program = filterProgram([{ id: "f0", ci: 0, pred: "gt", value: "50000", linker: "AND" }], cols);
  const want = predicateBits(program, cols, batch.length);
  lines.length = 0;
  KERNELS.off = true;
  let got;
  try { got = predicateBits(program, cols, batch.length); } finally { KERNELS.off = false; }
  assert.deepEqual(Array.from(got.bits), Array.from(want.bits));
  assert.equal(got.count, want.count);
  assert.equal(said(/^predicates decline \(the kernels are switched off, 3000 rows\), JavaScript evaluates them$/).length, 1, JSON.stringify(lines));
});

test("noMemory under a tiny arena: an aggregate's full arena is how it slices (chatter, silent while off); RLE's is a warning", () => {
  traceSet("");
  lines.length = 0;
  const inst = AggInstance.open(MB);
  assert.ok(inst);
  assert.throws(() => inst.block(4 * MB), AggFull);
  const full = /^aggregate noMemory \(the arena cannot hold a call's inputs, 4194304 bytes asked of \d+\), the work is sliced, or refused with the numbers$/;
  assert.equal(said(full).length, 0, "nothing while the trace is off: " + JSON.stringify(lines));
  traceSet("kernels");
  assert.throws(() => inst.block(4 * MB), AggFull);
  const chatter = said(full);
  assert.equal(chatter.length, 1, JSON.stringify(lines));
  assert.equal(chatter[0].level, "debug");
  traceSet("");

  /* the realm's own arena held to 1 MB: an RLE call wanting 4 MB out falls back, and says so */
  const sizes = KERNELS.arena;
  KERNELS.arena = { initial: MB, ceiling: MB };
  kernelsDrop();
  try {
    const count = 1 << 20;
    /* one RLE run of `count` sevens, width 3: a header varint (count << 1), then the value's byte */
    const header = [];
    let v = count << 1;
    while (v >= 0x80) { header.push((v & 0x7f) | 0x80); v >>>= 7; }
    header.push(v);
    const page = Uint8Array.from([...header, 7]);
    lines.length = 0;
    assert.equal(kernelRleHybrid(page, 0, page.length, 3, count), null, "the JS decoder takes it");
    const rle = said(/^rle noMemory \(\d+ bytes for 1048576 values of 3 bits\), JavaScript decodes these values$/);
    assert.equal(rle.length, 1, JSON.stringify(lines));
    assert.equal(rle[0].level, "warn");
  } finally {
    KERNELS.arena = sizes;
    kernelsDrop();
  }
});

test("an arena that grows says from and to, as chatter", () => {
  traceSet("kernels");
  lines.length = 0;
  const inst = AggInstance.open(64 * MB);
  inst.arena.u8();
  inst.block(16 * MB);
  inst.arena.u8();
  const grew = said(/^arena grew from [\d.]+ MB to [\d.]+ MB \(of at most [\d.,]+ MB\)$/);
  assert.equal(grew.length, 1, JSON.stringify(lines));
  assert.equal(grew[0].level, "debug");
  inst.unstage();
});

test("the counters as one table, this realm's beside the workers'; off, chatter writes nothing", async () => {
  traceSet("kernels");
  lines.length = 0;
  const rows = kernelCountsSay();
  assert.ok(rows.length > 0 && rows.every((r) => typeof r.counter === "string" && r.here >= 0 && r.workers >= 0));
  const table = said(/^counts\ncounter\s+this realm\s+workers\n/);
  assert.equal(table.length, 1, JSON.stringify(lines));
  assert.equal(table[0].text.split("\n").length, rows.length + 2);
  /* off: the same work writes nothing but warnings */
  traceSet("");
  lines.length = 0;
  const { src, chunks } = await file(2);
  KERNELS.off = true;
  try {
    for (const { leaf, chunk } of chunks) await assert.rejects(readColumnChunkBatch(src, chunk, leaf, batchPlan(leaf, {})));
  } finally {
    KERNELS.off = false;
  }
  kernelCountsSay();
  assert.deepEqual(lines, []);
  assert.equal(typeof KERNELS.printCounts, "function");
  assert.ok(!Object.keys(KERNELS).includes("printCounts"), "KERNELS stays plain data");
});
