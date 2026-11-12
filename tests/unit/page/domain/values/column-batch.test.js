// rowsGather (src/page/domain/values/column-batch.js): rows picked by an index keep the representation they had.

import assert from "node:assert/strict";
import { test } from "node:test";
import { batchRows, ColumnBatch, columnRowsOf, rowsGather, rowsReader } from "../../../../../src/page/domain/values/index.js";

const valuesOf = (rows) => { const read = rowsReader(rows); return Array.from({ length: rows.length }, (_x, i) => read(i)); };

test("rowsGather: a plain array stays plain, a typed array typed, and rows read from a batch an index over the batch", () => {
  const idx = [3, 0, 3, 1];
  assert.deepEqual(rowsGather([10, undefined, null, "d"], idx), ["d", 10, "d", null]);
  const typed = rowsGather(new Int32Array([5, 6, 7, 8]), idx);
  assert.ok(typed instanceof Int32Array);
  assert.deepEqual(Array.from(typed), [8, 5, 8, 6]);
  /* doubles with a null: an adapter over the batch, read through the index */
  const validity = new Uint8Array([0b1101]);
  const rows = batchRows(new ColumnBatch({ kind: "f64", length: 4, values: new Float64Array([1.5, 2.5, 3.5, 4.5]), validity }), null, { identity: true });
  const picked = rowsGather(rows, idx);
  assert.ok(columnRowsOf(picked), "rows read from a batch are not copied out");
  assert.deepEqual(valuesOf(picked), [4.5, 1.5, 4.5, null]);
  /* an index over an index */
  assert.deepEqual(valuesOf(rowsGather(picked, [2, 3])), [4.5, null]);
  assert.deepEqual(picked[0], 4.5);
});
