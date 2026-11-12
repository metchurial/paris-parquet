// Interop with the Avro other engines write and read: PyIceberg's manifests and manifest lists (format v1 and v2,
// every codec it writes, a delete manifest), and fastavro's own files over the types manifests leave out. fastavro is
// the oracle for reading; PyIceberg, scanning tables whose manifests and lists we rewrote, is the oracle for writing.
//
// Needs a Python with pyiceberg[pyiceberg-core,sql-sqlite], python-snappy, zstandard, fastavro and pyarrow: set
// AVRO_PYTHON to it (default python3). Without one the suite is skipped with that message.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readAvroBlocks, readAvroContainer, readAvroHeader, writeAvroContainer } from "../../../../../src/page/infrastructure/avro/index.js";
import { differenceFromFastavro, TEST_CODECS } from "./fastavro-oracle.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const script = path.join(root, "tests", "support", "avro-interop.py");
const python = process.env.AVRO_PYTHON || "python3";

function unavailable() {
  const probe = spawnSync(python, ["-c", "import pyiceberg, pyiceberg_core, fastavro, pyarrow, snappy, zstandard, sqlalchemy"], { encoding: "utf8" });
  if (probe.status === 0) return false;
  return `no Python with pyiceberg, fastavro and pyarrow at "${python}": python3 -m venv <dir> && <dir>/bin/pip install "pyiceberg[pyiceberg-core,sql-sqlite]" python-snappy zstandard fastavro pyarrow, then AVRO_PYTHON=<dir>/bin/python`;
}

/**
 * @param {string} command
 * @param {string} dir
 */
function runPython(command, dir) {
  const res = spawnSync(python, ["-I", script, command, dir], { encoding: "utf8", maxBuffer: 1 << 26 });
  if (res.status !== 0) throw new Error(`avro-interop.py ${command} failed:\n${res.stderr}`);
  return JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "null");
}

const skip = unavailable();

describe("avro interop with PyIceberg and fastavro", { skip }, () => {
  /** @type {string} */
  let dir;
  /** @type {string[]} */
  let files;

  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "avro-interop-"));
    files = runPython("generate", dir).files;
  });

  after(() => {
    if (dir && !process.env.AVRO_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  it("reads every file equal to fastavro's reading", async (t) => {
    const counts = { files: 0, records: 0, manifests: 0, lists: 0, deletes: 0 };
    const codecs = new Set();
    for (const file of files) {
      const bytes = readFileSync(path.join(dir, file));
      const want = JSON.parse(readFileSync(path.join(dir, `${file}.fastavro.json`), "utf8"));
      const got = await readAvroContainer(bytes, { codecs: TEST_CODECS, logicalTypes: false });
      assert.equal(got.codec, want.codec, file);
      assert.deepEqual(got.metadata, want.metadata, file);
      assert.equal(got.records.length, want.records.length, file);
      const diff = differenceFromFastavro(got.records, want.records);
      assert.equal(diff, null, `${file}: ${diff}`);
      counts.files++;
      counts.records += got.records.length;
      codecs.add(got.codec);
      if (path.basename(file).startsWith("snap-")) counts.lists++;
      else if (file.startsWith("warehouse")) counts.manifests++;
      if (got.metadata.content === "deletes") counts.deletes++;
    }
    t.diagnostic(`read ${counts.files} files (${counts.lists} manifest lists, ${counts.manifests} manifests of which ${counts.deletes} delete manifests, ${counts.files - counts.lists - counts.manifests} fastavro files), ${counts.records} records, codecs ${[...codecs].sort().join(", ")}: all equal to fastavro`);
    assert.ok(counts.lists >= 10 && counts.manifests >= 10 && counts.deletes >= 1);
  });

  it("reads every manifest list and manifest as PyIceberg's own reader does", async (t) => {
    const want = JSON.parse(readFileSync(path.join(dir, "pyiceberg.json"), "utf8"));
    const read = async (/** @type {string} */ file) => (await readAvroContainer(readFileSync(path.join(dir, file)), { codecs: TEST_CODECS })).records.map((r) => /** @type {any} */ (r));
    for (const [file, manifests] of Object.entries(want.lists)) {
      const got = (await read(file)).map((m) => ({
        manifest_path: m.manifest_path,
        manifest_length: Number(m.manifest_length),
        partition_spec_id: m.partition_spec_id,
        content: m.content ?? 0,
        added_snapshot_id: String(m.added_snapshot_id),
      }));
      assert.deepEqual(got, manifests, file);
    }
    for (const [file, entries] of Object.entries(want.manifests)) {
      const got = (await read(file)).map((e) => ({
        status: e.status,
        content: e.data_file.content ?? 0,
        file_path: e.data_file.file_path,
        file_format: e.data_file.file_format,
        record_count: Number(e.data_file.record_count),
        file_size_in_bytes: Number(e.data_file.file_size_in_bytes),
      }));
      assert.deepEqual(got, entries, file);
    }
    t.diagnostic(`${Object.keys(want.lists).length} manifest lists and ${Object.keys(want.manifests).length} manifests read as PyIceberg reads them`);
  });

  it("projects manifest lists through a reader schema matched by field id", async () => {
    const reader = {
      type: "record",
      name: "projected",
      fields: [
        { name: "path", type: "string", "field-id": 500 },
        { name: "added", type: ["null", "long"], "field-id": 504 },
        { name: "snapshot", type: ["null", "long"], "field-id": 503 },
        { name: "absent", type: ["null", "string"], "field-id": 9999 },
      ],
    };
    let n = 0;
    for (const file of files.filter((f) => path.basename(f).startsWith("snap-"))) {
      const want = JSON.parse(readFileSync(path.join(dir, `${file}.fastavro.json`), "utf8")).records;
      const got = await readAvroContainer(readFileSync(path.join(dir, file)), { codecs: TEST_CODECS, readerSchema: reader });
      for (const [i, record] of got.records.entries()) {
        const w = want[i].o;
        assert.deepEqual(Object.keys(record), ["path", "added", "snapshot", "absent"]);
        assert.equal(record.path, w.manifest_path);
        const added = w.added_files_count ?? w.added_data_files_count;
        assert.equal(record.added, added === null ? null : BigInt(added.i), file);
        assert.equal(record.snapshot, w.added_snapshot_id === null ? null : BigInt(w.added_snapshot_id.i));
        assert.equal(record.absent, null);
        n++;
      }
    }
    assert.ok(n > 10);
  });

  it("writes every file back so that fastavro reads it equal, and PyIceberg scans the tables over our files", async (t) => {
    let identical = 0;
    for (const file of files) {
      const bytes = readFileSync(path.join(dir, file));
      // Raw values, so the bytes of a decimal stay as wide as their writer made them: fastavro writes them wider
      // than the shortest form ours would choose, and the check below compares bytes.
      const read = await readAvroContainer(bytes, { codecs: TEST_CODECS, logicalTypes: false });
      /** @type {Record<string, string>} */
      const metadata = {};
      for (const [k, v] of Object.entries(read.metadata)) if (!k.startsWith("avro.")) metadata[k] = v;
      // There is no zstandard encoder here yet; those files are written back with deflate.
      const codec = read.codec === "zstandard" ? "deflate" : read.codec;
      // PyIceberg writes one record per block; matching that shows whether our bytes are the same as its own.
      let oneEach = true;
      for await (const block of readAvroBlocks(bytes, { codecs: TEST_CODECS })) oneEach &&= block.count === 1;
      const blockRecords = oneEach ? 1 : undefined;
      const ours = await writeAvroContainer(read.schema, read.records, { codec, codecs: TEST_CODECS, metadata, syncMarker: read.syncMarker, blockRecords });
      // The header differs in metadata order (ours puts avro.schema and avro.codec first); the blocks can match.
      const oursBlocks = Buffer.from(ours.subarray(readAvroHeader(ours).dataOffset));
      if (Buffer.compare(oursBlocks, bytes.subarray(read.dataOffset)) === 0) identical++;
      const logical = await readAvroContainer(bytes, { codecs: TEST_CODECS });
      const again = await writeAvroContainer(read.schema, logical.records, { codec, codecs: TEST_CODECS, metadata, syncMarker: read.syncMarker });
      assert.deepEqual((await readAvroContainer(again, { codecs: TEST_CODECS })).records, logical.records, `${file}: logical values round-trip`);
      writeFileSync(path.join(dir, file.replace(/\.avro$/, ".ours.avro")), ours);
    }
    const checked = runPython("check", dir);
    assert.equal(checked.length, files.length);
    const unequal = checked.filter((/** @type {{ equal: boolean }} */ r) => !r.equal);
    assert.deepEqual(unequal, []);
    const records = checked.reduce((/** @type {number} */ s, /** @type {{ count: number }} */ r) => s + r.count, 0);
    t.diagnostic(`wrote ${files.length} files (${records} records); fastavro reads all ${checked.length} equal to the originals; the blocks of ${identical} are byte-identical to the original's`);

    let replaced = 0;
    for (const file of files.filter((f) => f.startsWith("warehouse"))) {
      copyFileSync(path.join(dir, file.replace(/\.avro$/, ".ours.avro")), path.join(dir, file));
      replaced++;
    }
    const scanned = runPython("scan", dir);
    assert.deepEqual(
      scanned.filter((/** @type {{ equal: boolean }} */ r) => !r.equal),
      [],
    );
    t.diagnostic(`PyIceberg scanned ${scanned.length} tables over our ${replaced} manifests and manifest lists: ${scanned.map((/** @type {{ table: string, rows: number, manifests: number, entries: number }} */ r) => `${r.table} ${r.rows} rows from ${r.manifests} manifests, ${r.entries} entries`).join("; ")}, all equal to the scans before`);
  });
});
