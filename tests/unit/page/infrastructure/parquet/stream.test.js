// The streaming parquet writer: a file written as its rows arrive, as a database Materialize writes one page at a
// time, without the whole result ever held.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readColumnChunk } from "../../../../../src/page/infrastructure/parquet/encoding.js";
import { readFooter } from "../../../../../src/page/infrastructure/parquet/thrift.js";
import { pwStream } from "../../../../../src/page/infrastructure/parquet/write.js";

describe("the streaming parquet writer", () => {
  const spec = { kind: "number", label: "int64", physical: "INT64", convert: (v) => v };
  const text = { kind: "string", label: "string", physical: "BYTE_ARRAY", convert: (v) => v };
  const sinkOf = () => {
    const chunks = [];
    return { chunks, write: (b) => { chunks.push(b); }, bytes: () => { const all = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0)); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; } return all; } };
  };
  it("writes batches as they arrive, one row group each, into a file that reads back whole", async () => {
    const sink = sinkOf();
    const w = pwStream({ codec: "UNCOMPRESSED" }, sink);
    await w.write({ cols: [{ name: "id", spec, rows: [1, 2, 3] }, { name: "s", spec: text, rows: ["a", null, "c"] }], n: 3 });
    await w.write({ cols: [{ name: "id", spec, rows: [4, 5] }, { name: "s", spec: text, rows: ["d", "e"] }], n: 2 });
    const out = await w.close();
    assert.equal(out.rows, 5);
    assert.equal(out.rowGroups, 2);
    const bytes = sink.bytes();
    const src = { size: bytes.length, read: async (a, b) => bytes.subarray(a, b) };
    const meta = await readFooter(src);
    assert.equal(meta.numRows, 5);
    const ids = [];
    for (const rg of meta.rowGroups) {
      const chunk = rg.columns[0];
      ids.push(...(await readColumnChunk(src, chunk, meta.schema.leaves[0])).values.map(Number));
    }
    assert.deepEqual(ids, [1, 2, 3, 4, 5]);
  });

  it("refuses a later value a decimal planned from the first rows cannot hold, rather than round it", async () => {
    const dec = { kind: "number", label: "numeric", decimal: true, free: true, convert: (v) => v };
    const w = pwStream({ codec: "UNCOMPRESSED" }, sinkOf());
    await w.write({ cols: [{ name: "d", spec: dec, rows: ["1.5", "22.25"] }], n: 2 });
    await assert.rejects(w.write({ cols: [{ name: "d", spec: dec, rows: ["1.125"] }], n: 1 }), /needing numeric\(5,3\) after its first rows chose numeric\(4,2\)/);
  });
});
