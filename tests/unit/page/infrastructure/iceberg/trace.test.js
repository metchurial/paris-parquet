// The lake's trace against the in-memory table store and file store: a table made at version 0, then each
// commit one line with the version before and after (inline or files), the flush, a retry after a lost race as a warn
// naming the snapshot that won, a commit sent again after its answer was lost found in the log and not applied twice,
// a scan with its snapshot and version, and nothing at all while the trace is off.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { LakeCatalogError, traceInstall, traceSet } from "../../../../../src/page/application/ports/index.js";
import { lakeCreateTableAs, lakeFlush, lakeInsert, lakeMaintain, openIcebergTable } from "../../../../../src/page/infrastructure/iceberg/index.js";
import { fakeCatalog, LAKE_TEST_CODECS, LAKE_TEST_PARQUET, memoryFiles, relation } from "../../../../support/fake-lake.mjs";

/** @type {{ name: string, level: string, text: string }[]} */
const lines = [];
traceInstall((name, level, args) => {
  for (const a of args) assert.ok(["string", "number", "boolean"].includes(typeof a), "primitives only");
  lines.push({ name, level, text: args.join(" ") });
});

const noSleep = async () => {};
const LIMIT = { rows: 50, bytes: 1 << 20 };
const orders = (ids) => relation([{ name: "id", type: { t: "int" }, rows: ids }]);
const range = (n, from = 1) => Array.from({ length: n }, (_x, i) => i + from);

async function lake() {
  const catalog = fakeCatalog();
  const io = memoryFiles();
  await catalog.createNamespace("sales", { location: "mem://lake/warehouse/sales" });
  return { catalog, io, base: { catalog, namespace: "sales", table: "orders", storage: () => io, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS, sleep: noSleep, inline: LIMIT } };
}

/** The table's lines in order: what each did and the version it took. */
const steps = () => lines.filter((l) => l.name === "lake").map((l) => {
  const made = /^create sales\.orders in catalog lake: version (\d+)/.exec(l.text);
  if (made) return "create v" + made[1];
  const c = /^commit \S{8} sales\.orders: version (\d+) → (\d+), (inline|files)/.exec(l.text);
  return c ? c[3] + " v" + c[1] + "→v" + c[2] : null;
}).filter(Boolean);

describe("the lake's trace", () => {
  beforeEach(() => {
    lines.length = 0;
    traceSet("lake");
  });

  it("says each commit with the version stepping by one: create, inline, files, flush", async () => {
    const { base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(3)) });
    await lakeInsert({ ...base, source: orders([10]) });
    await lakeInsert({ ...base, source: orders(range(60, 100)) });
    const flushed = await lakeFlush(base);
    assert.deepEqual(steps(), ["create v0", "inline v0→v1", "files v1→v2", "files v2→v3"]);
    const flush = lines.find((l) => l.text.startsWith("flush sales.orders: "));
    assert.match(flush.text, new RegExp("^flush sales\\.orders: 1 inline rows into 1 data files, 0 inline deletes into 0 delete files, snapshot " + flushed.snapshotId + ", version 3, \\d+ ms"));
    const files = lines.find((l) => /version 1 → 2, files \(append of snapshot \d+\), pointer swapped, [\d,]+ bytes written/.test(l.text));
    assert.ok(files, "a files commit says its operation and the bytes it wrote");
    assert.ok(lines.every((l) => l.level === "info"), "nothing but info lines when nothing went wrong");
  });

  it("says a scan: its snapshot, the version, what was planned and the inline part", async () => {
    const { catalog, io, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(3)) });
    await lakeInsert({ ...base, source: orders([10, 11]) });
    const read = await catalog.read("sales", "orders");
    lines.length = 0;
    await openIcebergTable({ io, metadataLocation: read.pointer.metadataLocation, inline: read.inline, parquet: LAKE_TEST_PARQUET, codecs: LAKE_TEST_CODECS, name: "lake.sales.orders", version: read.version });
    assert.equal(lines.length, 1);
    assert.match(lines[0].text, /^scan lake\.sales\.orders at snapshot \d+, version 1: 1 of 1 manifests read, 1 data files planned, 0 of 1 pruned \(0 by partition, 0 by column bounds\), 0 of 0 delete files read, 0 deletion vectors, 0 rows deleted, 3 rows planned from files, inline part 2 rows and 0 deletes, \d+ ms$/);
  });

  it("warns of a retry after a lost race, naming the snapshot that won", async () => {
    const { catalog, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(3)) });
    let winner = null;
    catalog.beforeSwap = async () => {
      winner = await lakeInsert({ ...base, inline: null, source: orders([500]) });
    };
    await lakeInsert({ ...base, inline: null, source: orders([600]) });
    const warn = lines.filter((l) => l.level === "warn");
    assert.equal(warn.length, 1);
    assert.match(warn[0].text, new RegExp("^commit \\S{8} sales\\.orders: lost the swap to snapshot " + winner.snapshotId + " \\(append\\), metadata 1; retry 1 of 4 on top of it$"));
    assert.deepEqual(steps(), ["create v0", "files v0→v1", "files v1→v2"]);
    assert.ok(lines.some((l) => /: refused \(moved\), the table changed under it/.test(l.text)), "the lost compare-and-swap says so");
  });

  it("says a commit sent again after its answer was lost is found in the log, not applied again", async () => {
    const { catalog, base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(3)) });
    const commit = catalog.commit;
    let once = true;
    catalog.commit = async (ns, t, change) => {
      const out = await commit(ns, t, change);
      if (once) {
        once = false;
        throw new LakeCatalogError("failed", "the connection broke", { lost: true });
      }
      return out;
    };
    await lakeInsert({ ...base, source: orders([7]) });
    assert.ok(lines.some((l) => l.level === "warn" && /^commit \S{8} sales\.orders: its answer was lost with the catalog's connection; sending it again under the same id$/.test(l.text)));
    assert.ok(lines.some((l) => /^commit \S{8} sales\.orders: found in the commit log at version 1, not applied again \(its first answer was lost with the connection\)$/.test(l.text)));
    assert.equal((await catalog.read("sales", "orders")).version, 1, "applied once");
  });

  it("says a maintenance operation in one line", async () => {
    const { base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(3)) });
    await lakeInsert({ ...base, inline: null, source: orders([4]) });
    lines.length = 0;
    await lakeMaintain({ ...base, action: "compact", minFiles: 2 });
    assert.ok(lines.some((l) => /^compact sales\.orders: 2 files \([\d,]+ bytes\) rewritten into 1 \([\d,]+ bytes\), 4 rows, snapshot \d+, version 2, \d+ ms$/.test(l.text)), JSON.stringify(lines));
  });

  it("says nothing while off", async () => {
    traceSet("");
    const { base } = await lake();
    await lakeCreateTableAs({ ...base, source: orders(range(3)) });
    await lakeInsert({ ...base, source: orders([10]) });
    await lakeInsert({ ...base, source: orders(range(60, 100)) });
    await lakeFlush(base);
    assert.deepEqual(lines, []);
  });
});
