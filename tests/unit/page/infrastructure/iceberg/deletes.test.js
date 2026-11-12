// Deletes as survivor bitmaps: the bit operations, which delete files apply to which data file (sequence numbers,
// partitions, deletion vectors replacing position files), equality keys that match across physical forms, and the
// engine reading only survivors through every path that reads row groups.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { groupsAhead } from "../../../../../src/page/application/engine/budget/budget.js";
import { runStatement } from "../../../../../src/page/application/engine/executor/exec.js";
import { PROFILE_POSTGRES } from "../../../../../src/page/domain/sql/profile.js";
import {
  iceAllSurvive, iceClearRows, iceCountSurvivors, iceDeleteIndex, iceDeletesFor, iceEqualityKey, iceParseType, iceSurvivorRanges,
} from "../../../../../src/page/infrastructure/iceberg/index.js";
import { KERNELS } from "../../../../../src/page/infrastructure/kernels/index.js";
import { groupSelection, loadMore } from "../../../../../src/page/infrastructure/sources/columns.js";
import { newTable, readDataset } from "../../../../../src/page/infrastructure/sources/dataset.js";
import { loadMetchurial } from "../../../../conformance/lib.mjs";

describe("survivor bitmaps", () => {
  it("start with every row live and nothing past the last row set", () => {
    assert.deepEqual([...iceAllSurvive(10)], [0xff, 0x03]);
    assert.deepEqual([...iceAllSurvive(16)], [0xff, 0xff]);
    assert.equal(iceCountSurvivors(iceAllSurvive(13)), 13);
  });

  it("clear ranges across byte boundaries, ignoring positions past the end", () => {
    const bits = iceAllSurvive(40);
    iceClearRows(bits, 3, 21, 40);
    iceClearRows(bits, 38, 100, 40);
    assert.equal(iceCountSurvivors(bits), 40 - 18 - 2);
    assert.deepEqual(iceSurvivorRanges(bits, 0, 40), [[0, 3], [21, 38]]);
    assert.deepEqual(iceSurvivorRanges(bits, 16, 32), [[5, 16]], "ranges are relative to the row group's first row");
    assert.equal(iceSurvivorRanges(bits, 24, 32), null, "a group with every row live says so");
    assert.deepEqual(iceSurvivorRanges(bits, 8, 16), [], "a group with no row live is empty");
  });

  it("agree with a plain array over random clears", () => {
    let seed = 3;
    const rnd = (n) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let round = 0; round < 200; round++) {
      const n = 1 + rnd(300);
      const bits = iceAllSurvive(n), live = new Array(n).fill(true);
      for (let k = rnd(6); k > 0; k--) {
        const lo = rnd(n + 5), hi = lo + rnd(40);
        iceClearRows(bits, lo, hi, n);
        for (let i = lo; i < Math.min(hi, n); i++) live[i] = false;
      }
      const from = rnd(n), to = from + rnd(n - from + 1);
      const want = [];
      for (let i = from; i < to; i++) {
        if (!live[i]) continue;
        const last = want[want.length - 1];
        if (last && last[1] === i - from) last[1]++;
        else want.push([i - from, i - from + 1]);
      }
      const got = iceSurvivorRanges(bits, from, to);
      assert.deepEqual(got ?? [[0, to - from]].filter((r) => r[1] > 0), want, `round ${round}`);
      assert.equal(iceCountSurvivors(bits), live.filter(Boolean).length);
    }
  });
});

/** A data or delete file as the manifest reader gives it, with only what matching reads. */
function file(over) {
  return {
    status: 1, snapshotId: 1n, dataSequenceNumber: 1n, fileSequenceNumber: 1n, content: 0, path: "d/a.parquet", format: "PARQUET", specId: 0,
    partition: new Map([[1000, "x"]]), recordCount: 10, fileSize: 100, columnSizes: new Map(), valueCounts: new Map(), nullCounts: new Map(),
    nanCounts: new Map(), lowerBounds: new Map(), upperBounds: new Map(), splitOffsets: null, equalityIds: null, sortOrderId: null,
    referencedDataFile: null, contentOffset: null, contentSize: null, firstRowId: null, ...over,
  };
}

describe("which deletes apply", () => {
  const partitioned = () => false;
  it("applies a position delete at or after the data file's sequence number, an equality delete only after it", () => {
    const data = file({ dataSequenceNumber: 5n });
    const deletes = [
      file({ content: 1, path: "p-old", dataSequenceNumber: 4n }), file({ content: 1, path: "p-same", dataSequenceNumber: 5n }),
      file({ content: 2, path: "e-same", dataSequenceNumber: 5n, equalityIds: [1] }), file({ content: 2, path: "e-new", dataSequenceNumber: 6n, equalityIds: [1] }),
    ];
    const got = iceDeletesFor(data, iceDeleteIndex(deletes), partitioned);
    assert.deepEqual(got.positions.map((d) => d.path), ["p-same"]);
    assert.deepEqual(got.equalities.map((d) => d.path), ["e-new"]);
  });

  it("applies an equality delete only in its own partition, unless its spec is unpartitioned", () => {
    const data = file({});
    const other = file({ content: 2, path: "e-y", dataSequenceNumber: 2n, partition: new Map([[1000, "y"]]), equalityIds: [1] });
    const global = file({ content: 2, path: "e-global", dataSequenceNumber: 2n, specId: 9, partition: new Map(), equalityIds: [1] });
    const same = file({ content: 2, path: "e-x", dataSequenceNumber: 2n, equalityIds: [1] });
    const got = iceDeletesFor(data, iceDeleteIndex([other, global, same]), (spec) => spec === 9);
    assert.deepEqual(got.equalities.map((d) => d.path).sort(), ["e-global", "e-x"]);
  });

  it("skips a position-delete file whose file_path bounds leave the data file out, and one naming another file", () => {
    const enc = (s) => new TextEncoder().encode(s);
    const outside = file({ content: 1, path: "p-out", lowerBounds: new Map([[2147483546, enc("d/b")]]), upperBounds: new Map([[2147483546, enc("d/c")]]) });
    const inside = file({ content: 1, path: "p-in", lowerBounds: new Map([[2147483546, enc("d/a")]]), upperBounds: new Map([[2147483546, enc("d/b")]]) });
    const elsewhere = file({ content: 1, path: "p-else", referencedDataFile: "d/z.parquet" });
    const got = iceDeletesFor(file({}), iceDeleteIndex([outside, inside, elsewhere]), partitioned);
    assert.deepEqual(got.positions.map((d) => d.path), ["p-in"]);
  });

  it("lets a deletion vector replace every position-delete file of its data file, the newest vector winning", () => {
    const deletes = [
      file({ content: 1, path: "p", dataSequenceNumber: 2n }),
      file({ content: 1, format: "PUFFIN", path: "dv-1", referencedDataFile: "d/a.parquet", dataSequenceNumber: 2n }),
      file({ content: 1, format: "PUFFIN", path: "dv-2", referencedDataFile: "d/a.parquet", dataSequenceNumber: 3n }),
      file({ content: 1, format: "PUFFIN", path: "dv-old", referencedDataFile: "d/a.parquet", dataSequenceNumber: 0n }),
    ];
    const got = iceDeletesFor(file({}), iceDeleteIndex(deletes), partitioned);
    assert.equal(got.vector?.path, "dv-2");
    assert.deepEqual(got.positions, []);
    assert.throws(() => iceDeleteIndex([file({ content: 1, format: "PUFFIN", path: "dv-x" })]), /names no data file/);
  });
});

describe("equality keys", () => {
  const T = (s) => iceParseType(s);
  it("match a value whatever physical form each file wrote it in", () => {
    assert.equal(iceEqualityKey(T("long"), 5), iceEqualityKey(T("long"), 5n));
    assert.equal(iceEqualityKey(T("decimal(9, 2)"), 1420), iceEqualityKey(T("decimal(9, 2)"), Uint8Array.of(0x05, 0x8c)));
    assert.equal(iceEqualityKey(T("string"), new TextEncoder().encode("a")), iceEqualityKey(T("binary"), Uint8Array.of(0x61)));
    assert.notEqual(iceEqualityKey(T("double"), 0), iceEqualityKey(T("double"), -0), "Java's Double.equals tells -0.0 from 0.0");
    assert.equal(iceEqualityKey(T("int"), null), iceEqualityKey(T("int"), undefined), "null equals null");
    assert.notEqual(iceEqualityKey(T("int"), null), iceEqualityKey(T("int"), 0));
  });
});

describe("the engine reads survivors only", () => {
  /** data/orders.parquet as one part, with every third row of its first row group deleted. */
  async function withDeletes() {
    const bytes = new Uint8Array(readFileSync(new URL("../../../../../data/orders.parquet", import.meta.url)));
    const src = { size: bytes.length, name: "orders.parquet", read: async (a, b) => bytes.slice(a, b) };
    const dataset = await readDataset([{ src, path: "orders.parquet" }]);
    const part = dataset.parts[0];
    const n = part.meta.numRows;
    const bits = iceAllSurvive(n);
    for (let i = 0; i < n; i += 3) iceClearRows(bits, i, i + 1, n);
    const starts = [];
    let at = 0;
    for (const rg of part.meta.rowGroups) {
      starts.push(at);
      at += rg.numRows;
    }
    part.survivors = (gi) => iceSurvivorRanges(bits, starts[gi], starts[gi] + part.meta.rowGroups[gi].numRows);
    return { dataset, n, live: iceCountSurvivors(bits) };
  }

  it("loadMore, groupsAhead and a plan's ranges all leave deleted rows out", async () => {
    const plain = await readDataset([{ src: (await withDeletes()).dataset.parts[0].src, path: "orders.parquet" }]);
    const all = newTable(plain);
    await loadMore(plain, all, Infinity);
    const { dataset, n, live } = await withDeletes();
    const table = newTable(dataset);
    table.slice = true;
    assert.equal(groupsAhead(dataset, table, Infinity).reduce((a, g) => a + g.rows, 0), live);
    await loadMore(dataset, table, Infinity);
    assert.equal(table.rowsLoaded, live);
    for (let c = 0; c < table.cols.length; c++) {
      const want = all.cols[c].rows.filter((_v, i) => i % 3 !== 0);
      assert.deepEqual(Array.from(table.cols[c].rows), Array.from(want), table.cols[c].name);
    }
    const planned = newTable(dataset);
    planned.plan = new Map([["0:0", [[0, 7]]]]);
    assert.deepEqual(groupSelection(dataset, planned, 0, 0), [[1, 3], [4, 6]]);
    await loadMore(dataset, planned, Infinity);
    assert.equal(planned.rowsLoaded, 4, `rows 1, 2, 4 and 5 of the first ${n}`);
  });

  /* the answers over data/orders.parquet's rows less every third one (order_id is 500000 plus the row's position) */
  it("a WHERE the scan decides column by column keeps the live rows it matched, not the rows at their positions", async () => {
    const { dataset } = await withDeletes();
    const M = loadMetchurial();
    const catalog = { resolve: () => ({ kind: "source", name: "orders", dataset, columns: dataset.columns.map((c) => ({ name: c.name })) }) };
    const env = { now: { timestamp: 0, date: 0 }, parse: (sql) => M.buildModel(sql, { dialect: "postgres" }) };
    const run = async (where) => {
      const sql = "SELECT COUNT(*) AS n, SUM(quantity) AS q FROM orders WHERE " + where;
      const { result } = await runStatement(M.buildModel(sql, { dialect: "postgres" }).model, catalog, PROFILE_POSTGRES, env);
      return result.cols.map((c) => Number(c.rows[0]));
    };
    const off = KERNELS.off;
    try {
      for (const kernelsOff of [false, true]) {
        KERNELS.off = kernelsOff;
        const how = kernelsOff ? ", kernels off" : "";
        assert.deepEqual(await run("order_id >= 500010 AND status <> 'paid'"), [179, 437], "two columns, no row group skipped" + how);
        assert.deepEqual(await run("order_id BETWEEN 500105 AND 500160 AND status <> 'paid'"), [16, 39], "two columns, row groups skipped" + how);
        assert.deepEqual(await run("status <> 'paid'"), [182, 444], "one dictionary column" + how);
      }
    } finally {
      KERNELS.off = off;
    }
  });
});
