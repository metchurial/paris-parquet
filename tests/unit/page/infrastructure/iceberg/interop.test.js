// Interop with PyIceberg: tables it writes (format v1, v2 and v3; appends, an overwrite, schema and partition-spec
// evolution, copy-on-write deletes, position and equality delete files, deletion vectors) read by our reader through
// the engine's own loadMore, snapshot by snapshot, must hold exactly the rows PyIceberg's scan().to_arrow() holds
// (DuckDB's iceberg_scan and the specification stand in where PyIceberg cannot read: equality deletes). With a filter,
// the files our planner keeps must hold every row PyIceberg's filtered scan returns; how many it skipped is reported.
//
// Needs a Python with pyiceberg[pyiceberg-core,sql-sqlite] 0.12, pyarrow and duckdb: set ICEBERG_PYTHON to it
// (default python3). Without one the suite is skipped with that message. ICEBERG_KEEP=1 keeps the tables.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openIcebergTable } from "../../../../../src/page/infrastructure/iceberg/index.js";
import { ICE_TEST_CODECS, ICE_TEST_PARQUET, localFileIO, readAllRows } from "../../../../support/iceberg-local.mjs";
import { canonicalRows, rowsDiffer, rowsMissing } from "../../../../support/iceberg-oracle.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const script = path.join(root, "tests", "support", "iceberg-interop.py");
const python = process.env.ICEBERG_PYTHON || "python3";

function unavailable() {
  const probe = spawnSync(python, ["-I", "-c", "import pyiceberg, pyiceberg_core, pyroaring, pyarrow, duckdb, sqlalchemy"], { encoding: "utf8" });
  if (probe.status === 0) return false;
  return `no Python with pyiceberg, pyarrow and duckdb at "${python}": python3 -m venv <dir> && <dir>/bin/pip install "pyiceberg[pyiceberg-core,sql-sqlite]==0.12.0" pyarrow duckdb, then ICEBERG_PYTHON=<dir>/bin/python`;
}

const skip = unavailable();

describe("iceberg interop with PyIceberg", { skip }, () => {
  /** @type {string} */
  let dir;
  /** @type {any} */
  let expected;

  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "iceberg-interop-"));
    const res = spawnSync(python, ["-I", script, "generate", dir], { encoding: "utf8", maxBuffer: 1 << 26 });
    if (res.status !== 0) throw new Error(`iceberg-interop.py failed:\n${res.stderr}`);
    expected = JSON.parse(readFileSync(path.join(dir, "expected.json"), "utf8"));
  });

  after(() => {
    if (dir && !process.env.ICEBERG_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  /** @param {any} table @param {any} snap @param {any} [filter] */
  async function read(table, snap, filter) {
    const io = localFileIO({ base: dir });
    const opened = await openIcebergTable({
      io, metadataLocation: table.metadata, snapshotId: snap.id, filter, parquet: ICE_TEST_PARQUET, codecs: ICE_TEST_CODECS,
    });
    const got = await readAllRows(opened.dataset);
    return { ...opened, names: got.names, rows: canonicalRows(opened.dataset, opened.plan.schema, got), io };
  }

  it("reads every snapshot of every table with PyIceberg's rows", async (t) => {
    const tally = { tables: 0, snapshots: 0, rows: 0, deletedRows: 0, versions: new Set(), oracles: new Map() };
    for (const table of expected.tables) {
      tally.tables++;
      tally.versions.add(table.formatVersion);
      for (const snap of table.snapshots) {
        const got = await read(table, snap);
        assert.deepEqual(got.names, snap.names, `${table.name} @ ${snap.label}: column names`);
        const diff = rowsDiffer(got.rows, snap.rows);
        assert.equal(diff, null, `${table.name} @ ${snap.label}: ${diff}`);
        assert.equal(got.dataset.numRows, snap.rows.length, `${table.name} @ ${snap.label}: numRows`);
        tally.snapshots++;
        tally.rows += got.rows.length;
        tally.deletedRows += got.plan.stats.rowsDeleted;
        tally.oracles.set(snap.oracle, (tally.oracles.get(snap.oracle) || 0) + 1);
        if (snap.duckdb) assert.equal(snap.duckdb, "agrees", `${table.name} @ ${snap.label}: DuckDB's iceberg_scan and the specification disagree`);
      }
    }
    t.diagnostic(`${tally.tables} tables (format v${[...tally.versions].sort().join(", v")}), ${tally.snapshots} snapshots, ${tally.rows} rows equal; ` +
      `${tally.deletedRows} rows removed by position, equality and vector deletes; oracles: ${[...tally.oracles].map(([k, v]) => `${k} ${v}`).join(", ")}`);
  });

  it("keeps, under a filter, every row PyIceberg's filtered scan returns, and counts the files it skipped", async (t) => {
    let filters = 0, total = 0, kept = 0, byPartition = 0, byMetrics = 0, manifests = 0, theirs = 0;
    for (const table of expected.tables) {
      for (const snap of table.snapshots) {
        for (const f of snap.filters) {
          const got = await read(table, snap, f.filter);
          const missing = rowsMissing(f.rows, got.rows);
          assert.deepEqual(missing.slice(0, 3), [], `${table.name} @ ${snap.label} where ${f.text}: pruning lost rows`);
          assert.deepEqual(rowsMissing(got.rows, snap.rows).slice(0, 3), [], `${table.name} @ ${snap.label} where ${f.text}: rows from nowhere`);
          const s = got.plan.stats;
          filters++;
          total += s.dataFiles;
          kept += s.filesPlanned;
          byPartition += s.filesSkippedByPartition;
          byMetrics += s.filesSkippedByMetrics;
          manifests += s.manifestsSkipped;
          theirs += f.pyicebergFiles;
        }
      }
    }
    assert.ok(byPartition > 0 && byMetrics > 0, "some files are skipped by partition and some by column bounds");
    t.diagnostic(`${filters} filtered scans: ${kept} of ${total} data files read (PyIceberg read ${theirs}); skipped ${byPartition} by partition, ` +
      `${byMetrics} by column bounds, and ${manifests} whole manifests`);
  });

  it("reads only the files a filter keeps", async () => {
    const table = expected.tables.find((x) => x.name === "orders");
    const snap = table.snapshots[1];
    const all = await read(table, snap);
    const some = await read(table, snap, { op: "=", ref: "cat", value: "a" });
    const files = (io) => [...io.stats.files].filter((p) => p.endsWith(".parquet")).length;
    assert.ok(files(some.io) < files(all.io), `${files(some.io)} parquet files opened with the filter, ${files(all.io)} without`);
  });
});
