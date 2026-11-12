#!/usr/bin/env python3
"""The other side of the Iceberg interop tests (tests/unit/page/infrastructure/iceberg/interop.test.js, tests/live/blob/iceberg.test.js,
tests/browser/lake/iceberg.mjs).

    python3 -I tests/support/iceberg-interop.py generate <dir> [<warehouse>]
    python3 -I tests/support/iceberg-interop.py fixtures tests/unit/page/infrastructure/iceberg/fixtures

Builds tables with PyIceberg (SqlCatalog over sqlite in <dir>, data in <warehouse>, by default the folder
<dir>/warehouse; an s3://bucket/prefix warehouse writes to MinIO through pyarrow's S3, configured by PARIS_S3_URL and
the development credentials of tests/live/blob/README.md), and writes <dir>/expected.json: for every table and every
snapshot, its rows as PyIceberg's scan().to_arrow() reads them (flattened the way our reader names columns, values in
one canonical form), the answers DuckDB gives for a small set of SQL queries over those rows, and, for a few filters,
the rows PyIceberg's scan(row_filter=...) keeps and how many files its own planning kept.

What PyIceberg 0.12 cannot write is built here from its own classes, and said so in expected.json (`built`):
- position-delete files (PyIceberg deletes copy-on-write only), in a delete manifest it writes;
- equality-delete files, likewise. PyIceberg cannot read them back, so those snapshots' expected rows are worked out
  from the specification (the previous snapshot's rows, less the deleted keys, plus what was appended after), and
  DuckDB's iceberg_scan is asked as well when its extension is at hand;
- format version 3 (PyIceberg refuses to write it): a v2 table's metadata is rewritten as v3, and deletion vectors
  are Puffin files whose bitmaps pyroaring serializes (the portable format CRoaring and Java write), framed per the
  Puffin and deletion-vector-v1 specifications. PyIceberg reads deletion vectors, so it stays the oracle there.
Needs pyiceberg[pyiceberg-core,sql-sqlite] 0.12, pyarrow, pyroaring (a PyIceberg dependency), and duckdb (optional:
answers come from DuckDB over the oracle's rows when it is importable, else the queries are skipped).
"""
import datetime
import decimal
import io
import json
import os
import random
import struct
import sys
import uuid
import zlib

import pyarrow as pa
import pyarrow.parquet as pq

QUERIES = {
    "orders": [
        "SELECT COUNT(*) AS n FROM t",
        "SELECT SUM(id) AS s, MIN(id) AS lo, MAX(id) AS hi, SUM(price) AS p FROM t",
        "SELECT cat, COUNT(*) AS n, SUM(amount) AS a FROM t GROUP BY cat ORDER BY cat",
        "SELECT COUNT(*) AS n, SUM(price) AS p FROM t WHERE id >= 150 AND cat <> 'b'",
        "SELECT day, COUNT(*) AS n FROM t WHERE flag GROUP BY day ORDER BY day",
    ],
    "legacy_v1": [
        "SELECT COUNT(*) AS n, SUM(id) AS s FROM t",
        "SELECT region, COUNT(*) AS n, SUM(units) AS u FROM t GROUP BY region ORDER BY region",
        "SELECT COUNT(*) AS n FROM t WHERE ts >= TIMESTAMP '2023-03-01 00:00:00'",
    ],
    "dv_v3": [
        "SELECT COUNT(*) AS n, SUM(id) AS s FROM t",
        "SELECT grp, COUNT(*) AS n, MIN(id) AS lo, MAX(id) AS hi FROM t GROUP BY grp ORDER BY grp",
        "SELECT COUNT(*) AS n FROM t WHERE id BETWEEN 4000 AND 6500",
    ],
    "spec_evolution": [
        "SELECT COUNT(*) AS n, SUM(id) AS s FROM t",
        "SELECT cat, COUNT(*) AS n, SUM(ratio) AS r FROM t GROUP BY cat ORDER BY cat",
        "SELECT COUNT(*) AS n FROM t WHERE name >= 'm' AND ts < TIMESTAMP '2024-03-02 06:00:00'",
    ],
}


def warehouse_io_props(warehouse):
    if not warehouse.startswith("s3://"):
        return {}
    endpoint = os.environ.get("PARIS_S3_URL", "http://127.0.0.1:9000")
    return {
        "s3.endpoint": endpoint,
        "s3.access-key-id": os.environ.get("PARIS_S3_ACCESS_KEY", "parisdev"),
        "s3.secret-access-key": os.environ.get("PARIS_S3_SECRET_KEY", "parisdev-secret-not-real"),
        "s3.region": os.environ.get("PARIS_S3_REGION", "us-east-1"),
        "s3.force-virtual-addressing": "false",
        "py-io-impl": "pyiceberg.io.pyarrow.PyArrowFileIO",
    }


def open_catalog(warehouse):
    from pyiceberg.catalog.sql import SqlCatalog

    return SqlCatalog("interop", uri="sqlite:///catalog.db", warehouse=warehouse, **warehouse_io_props(warehouse))


def write_bytes(table, path, data):
    with table.io.new_output(path).create(overwrite=True) as out:
        out.write(data)
    return len(data)


def parquet_bytes(arrow_table):
    buf = io.BytesIO()
    pq.write_table(arrow_table, buf)
    return buf.getvalue()


def commit_delete_files(table, delete_files, version=2):
    """Commits a snapshot that adds `delete_files` in a delete manifest of their own, written by PyIceberg's manifest
    writer (with the v3 data_file schema when `version` is 3, so a deletion vector's referenced_data_file,
    content_offset and content_size_in_bytes are kept)."""
    from pyiceberg.manifest import ManifestContent, ManifestEntry, ManifestEntryStatus, ManifestWriterV2
    from pyiceberg.table.snapshots import Operation
    from pyiceberg.table.update.snapshot import _FastAppendFiles

    class DeleteManifestWriter(ManifestWriterV2):
        def content(self):
            return ManifestContent.DELETES

        @property
        def _meta(self):
            return {**super()._meta, "content": "deletes"}

        def new_writer(self):
            from pyiceberg.avro.file import AvroOutputFile

            schema = self._with_partition(version)
            return AvroOutputFile[ManifestEntry](
                output_file=self._output_file, file_schema=schema, record_schema=schema,
                schema_name="manifest_entry", metadata=self._meta,
            )

    location = table.metadata.location

    class AddDeletes(_FastAppendFiles):
        def _manifests(self):
            path = f"{location}/metadata/{uuid.uuid4()}-deletes-m0.avro"
            writer = DeleteManifestWriter(table.spec(), table.schema(), table.io.new_output(path), self._snapshot_id, "deflate")
            with writer:
                for f in delete_files:
                    writer.add(ManifestEntry.from_args(status=ManifestEntryStatus.ADDED, snapshot_id=self._snapshot_id, data_file=f))
            return super()._manifests() + [writer.to_manifest_file()]

    with table.transaction() as tx:
        AddDeletes(Operation.APPEND, tx, table.io).commit()


def add_position_deletes(table, target, positions):
    from pyiceberg.manifest import DataFile, DataFileContent, FileFormat

    rows = pa.table({"file_path": pa.array([target.file_path] * len(positions), pa.string()), "pos": pa.array(positions, pa.int64())})
    ids = {"file_path": 2147483546, "pos": 2147483545}
    rows = rows.cast(pa.schema([pa.field(n, rows.schema.field(n).type, nullable=False, metadata={b"PARQUET:field_id": str(ids[n]).encode()}) for n in rows.column_names]))
    path = f"{table.metadata.location}/data/pos-deletes-{uuid.uuid4()}.parquet"
    size = write_bytes(table, path, parquet_bytes(rows))
    f = DataFile.from_args(content=DataFileContent.POSITION_DELETES, file_path=path, file_format=FileFormat.PARQUET,
                           partition=target.partition, record_count=len(positions), file_size_in_bytes=size)
    f.spec_id = target.spec_id
    commit_delete_files(table, [f])


def add_equality_deletes(table, keys):
    """An unpartitioned-scope equality delete is not allowed in a partitioned spec, so one file per partition the
    keys were in: each holds the keys, and applies to that partition's older data files."""
    from pyiceberg.manifest import DataFile, DataFileContent, FileFormat

    field = table.schema().find_field("id")
    by_partition = {}
    for task in table.scan().plan_files():
        ids = set(pq.read_table(table.io.new_input(task.file.file_path).open(), columns=["id"])["id"].to_pylist())
        hit = sorted(ids & set(keys))
        if hit:
            key = (task.file.spec_id, tuple(task.file.partition))
            entry = by_partition.setdefault(key, {"partition": task.file.partition, "spec": task.file.spec_id, "ids": set()})
            entry["ids"].update(hit)
    files = []
    for entry in by_partition.values():
        rows = pa.table({"id": pa.array(sorted(entry["ids"]), pa.int64())})
        rows = rows.cast(pa.schema([pa.field("id", pa.int64(), nullable=False, metadata={b"PARQUET:field_id": str(field.field_id).encode()})]))
        path = f"{table.metadata.location}/data/eq-deletes-{uuid.uuid4()}.parquet"
        size = write_bytes(table, path, parquet_bytes(rows))
        f = DataFile.from_args(content=DataFileContent.EQUALITY_DELETES, file_path=path, file_format=FileFormat.PARQUET,
                               partition=entry["partition"], record_count=len(entry["ids"]), file_size_in_bytes=size,
                               equality_ids=[field.field_id])
        f.spec_id = entry["spec"]
        files.append(f)
    commit_delete_files(table, files)


def deletion_vector_blob(positions):
    """A deletion-vector-v1 blob: length, magic, the 64-bit portable bitmap (pyroaring serializes each 32-bit one),
    CRC-32 of magic and bitmap."""
    from pyroaring import BitMap

    by_key = {}
    for p in positions:
        by_key.setdefault(p >> 32, []).append(p & 0xFFFFFFFF)
    body = struct.pack("<Q", len(by_key))
    for key in sorted(by_key):
        bm = BitMap(by_key[key])
        bm.run_optimize()
        body += struct.pack("<I", key) + bm.serialize()
    vector = bytes([0xD1, 0xD3, 0x39, 0x64]) + body
    return struct.pack(">I", len(vector)) + vector + struct.pack(">I", zlib.crc32(vector) & 0xFFFFFFFF)


def add_deletion_vectors(table, vectors, snapshot_id, sequence_number):
    """One Puffin file holding a deletion vector per data file, committed in a delete manifest with the v3 fields."""
    from pyiceberg.manifest import DataFile, DataFileContent, FileFormat

    blobs, body = [], b"PFA1"
    for target, positions in vectors:
        blob = deletion_vector_blob(positions)
        blobs.append({"type": "deletion-vector-v1", "fields": [2147483645], "snapshot-id": snapshot_id, "sequence-number": sequence_number,
                      "offset": len(body), "length": len(blob),
                      "properties": {"referenced-data-file": target.file_path, "cardinality": str(len(set(positions)))}})
        body += blob
    footer = json.dumps({"blobs": blobs, "properties": {"created-by": "paris-parquet iceberg interop test"}}).encode()
    data = body + b"PFA1" + footer + struct.pack("<i", len(footer)) + bytes(4) + b"PFA1"
    path = f"{table.metadata.location}/data/dv-{uuid.uuid4()}.puffin"
    size = write_bytes(table, path, data)
    files = []
    for (target, positions), blob in zip(vectors, blobs):
        f = DataFile.from_args(_table_format_version=3, content=DataFileContent.POSITION_DELETES, file_path=path, file_format=FileFormat.PUFFIN,
                               partition=target.partition, record_count=len(set(positions)), file_size_in_bytes=size,
                               referenced_data_file=target.file_path, content_offset=blob["offset"], content_size_in_bytes=blob["length"])
        f.spec_id = target.spec_id
        files.append(f)
    commit_delete_files(table, files, version=3)


def as_v3(table, catalog, name):
    """Rewrites the table's current metadata as format version 3 (row lineage counted from zero, as an upgrade
    does), writes it next to the old one and registers it as `name`. PyIceberg reads it; it does not write v3."""
    meta = json.loads(table.io.new_input(table.metadata_location).open().read())
    meta["format-version"] = 3
    next_row = 0
    for s in meta.get("snapshots", []):
        added = int(s.get("summary", {}).get("added-records", 0))
        s["first-row-id"] = next_row
        s["added-rows"] = added
        next_row += added
    meta["next-row-id"] = next_row
    path = f"{table.metadata.location}/metadata/{len(meta.get('metadata-log', [])) + 1:05d}-{uuid.uuid4()}.metadata.json"
    write_bytes(table, path, json.dumps(meta).encode())
    return catalog.register_table(name, path)


def append_v3(catalog, name, table, commit):
    """Commits to a v3 table the only way PyIceberg can: on a v2 copy of its metadata, rewritten as v3 again after."""
    meta = json.loads(table.io.new_input(table.metadata_location).open().read())
    meta["format-version"] = 2
    meta.pop("next-row-id", None)
    for s in meta.get("snapshots", []):
        s.pop("first-row-id", None)
        s.pop("added-rows", None)
    path = f"{table.metadata.location}/metadata/{uuid.uuid4()}-as-v2.metadata.json"
    write_bytes(table, path, json.dumps(meta).encode())
    staging = name + "_v2_staging"
    if catalog.table_exists(staging):
        catalog.drop_table(staging)
    work = catalog.register_table(staging, path)
    commit(work)
    work = catalog.load_table(staging)
    upgraded = as_v3(work, catalog, staging + "_v3")
    catalog.drop_table(name)
    out = catalog.register_table(name, upgraded.metadata_location)
    catalog.drop_table(staging)
    catalog.drop_table(staging + "_v3")
    return out


def orders_rows(lo, hi, seed, evolved=False):
    rng = random.Random(seed)
    n = hi - lo
    cols = {
        "id": pa.array(range(lo, hi), pa.int64()),
        "cat": pa.array(["abc"[(i * 7) % 3] for i in range(lo, hi)]),
        "qty" if not evolved else "quantity": pa.array([None if i % 11 == 0 else i % 13 for i in range(lo, hi)], pa.int32() if not evolved else pa.int64()),
        "price": pa.array([round(rng.uniform(1, 500), 2) for _ in range(n)], pa.float64()),
        "amount": pa.array([decimal.Decimal(rng.randint(-5000, 90000)) / 100 for _ in range(n)], pa.decimal128(10, 2)),
        "flag": pa.array([i % 3 == 0 for i in range(lo, hi)]),
        "day": pa.array([datetime.date(2024, 1, 1) + datetime.timedelta(days=i % 9) for i in range(lo, hi)], pa.date32()),
        "ts": pa.array([datetime.datetime(2024, 2, 1, 0, 0) + datetime.timedelta(minutes=37 * i, microseconds=i) for i in range(lo, hi)], pa.timestamp("us")),
        "tstz": pa.array([datetime.datetime(2024, 3, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(hours=5 * i) for i in range(lo, hi)], pa.timestamp("us", tz="UTC")),
        "name": pa.array([None if i % 17 == 0 else "name-" + "xyz"[i % 3] + str(i) for i in range(lo, hi)], pa.string()),
        "point": pa.array([None if i % 19 == 0 else {"x": i * 0.5, "y": -i * 0.25} for i in range(lo, hi)], pa.struct([("x", pa.float64()), ("y", pa.float64())])),
        "tags": pa.array([None if i % 23 == 0 else ["t" + str(j) for j in range(i % 4)] for i in range(lo, hi)], pa.list_(pa.string())),
        "attrs": pa.array([[("k" + str(j), i * 10 + j) for j in range(i % 3)] for i in range(lo, hi)], pa.map_(pa.string(), pa.int64())),
        "payload": pa.array([bytes([0xFF, i % 256, (i * 7) % 256]) for i in range(lo, hi)], pa.binary()),
    }
    if not evolved:
        cols["ratio"] = pa.array([None if i % 5 == 0 else (i % 100) / 8 for i in range(lo, hi)], pa.float32())
    else:
        cols["note"] = pa.array(["note " + str(i) if i % 2 else None for i in range(lo, hi)], pa.string())
    return pa.table(cols)


def orders_schema():
    from pyiceberg.schema import Schema
    from pyiceberg.types import (
        BinaryType, BooleanType, DateType, DecimalType, DoubleType, FloatType, IntegerType, ListType, LongType, MapType, NestedField,
        StringType, StructType, TimestampType, TimestamptzType,
    )

    return Schema(
        NestedField(1, "id", LongType()), NestedField(2, "cat", StringType()), NestedField(3, "qty", IntegerType()),
        NestedField(4, "price", DoubleType()), NestedField(5, "amount", DecimalType(10, 2)), NestedField(6, "flag", BooleanType()),
        NestedField(7, "day", DateType()), NestedField(8, "ts", TimestampType()), NestedField(9, "tstz", TimestamptzType()),
        NestedField(10, "name", StringType()),
        NestedField(11, "point", StructType(NestedField(12, "x", DoubleType()), NestedField(13, "y", DoubleType()))),
        NestedField(14, "tags", ListType(15, StringType(), element_required=False)),
        NestedField(16, "attrs", MapType(17, StringType(), 18, LongType(), value_required=False)),
        NestedField(19, "payload", BinaryType()), NestedField(20, "ratio", FloatType()),
    )


def build_orders(catalog, log):
    """Format v2: two appends, an overwrite, schema evolution (rename, widen int to long, add, drop), an append in the
    new schema, a copy-on-write delete, position deletes, equality deletes, and an append after them."""
    from pyiceberg.expressions import EqualTo
    from pyiceberg.partitioning import PartitionField, PartitionSpec
    from pyiceberg.transforms import BucketTransform, IdentityTransform
    from pyiceberg.types import LongType, StringType

    spec = PartitionSpec(PartitionField(2, 1000, IdentityTransform(), "cat"), PartitionField(1, 1001, BucketTransform(2), "id_bucket"))
    t = catalog.create_table("lake.orders", schema=orders_schema(), partition_spec=spec, properties={"format-version": "2", "write.avro.compression-codec": "zstd"})
    t.append(orders_rows(0, 200, 1))
    log("append 200")
    t.append(orders_rows(200, 300, 2))
    log("append 100")
    t.overwrite(orders_rows(1000, 1050, 3).filter(pa.compute.equal(orders_rows(1000, 1050, 3)["cat"], "b")), overwrite_filter=EqualTo("cat", "b"))
    log("overwrite cat = 'b'")
    with t.update_schema() as u:
        u.update_column("qty", LongType())
        u.rename_column("qty", "quantity")
        u.add_column("note", StringType())
        u.delete_column("ratio")
    t = catalog.load_table("lake.orders")
    t.append(orders_rows(300, 360, 4, evolved=True))
    log("evolve (rename qty to quantity and widen it, add note, drop ratio), append 60")
    t.delete("id < 20")
    log("delete id < 20 (copy-on-write)")
    t = catalog.load_table("lake.orders")
    target = sorted((task.file for task in t.scan().plan_files()), key=lambda f: (-f.record_count, f.file_path))[0]
    add_position_deletes(t, target, [0, 1, 2, 5])
    log("position deletes: rows 0, 1, 2, 5 of one file", built="position-delete file and delete manifest")
    t = catalog.load_table("lake.orders")
    add_equality_deletes(t, [205, 206, 1001, 330])
    log("equality deletes: id in (205, 206, 1001, 330)", built="equality-delete files and delete manifest", equality={"ids": [205, 206, 1001, 330]})
    t = catalog.load_table("lake.orders")
    again = orders_rows(205, 207, 5, evolved=True)
    t.append(again)
    log("append ids 205 and 206 again: newer than the equality delete, so they stay", equality={"ids": [205, 206, 1001, 330], "appended": again})


def build_legacy_v1(catalog, log):
    """Format v1: identity and month partitions, appends, schema evolution, an overwrite and a delete."""
    from pyiceberg.expressions import EqualTo
    from pyiceberg.partitioning import PartitionField, PartitionSpec
    from pyiceberg.schema import Schema
    from pyiceberg.transforms import IdentityTransform, MonthTransform
    from pyiceberg.types import DoubleType, IntegerType, LongType, NestedField, StringType, TimestampType

    schema = Schema(NestedField(1, "id", LongType()), NestedField(2, "region", StringType()), NestedField(3, "units", IntegerType()),
                    NestedField(4, "ts", TimestampType()), NestedField(5, "score", DoubleType()))
    spec = PartitionSpec(PartitionField(2, 1000, IdentityTransform(), "region"), PartitionField(4, 1001, MonthTransform(), "ts_month"))
    t = catalog.create_table("lake.legacy_v1", schema=schema, partition_spec=spec, properties={"format-version": "1"})

    def rows(lo, hi, extra=False):
        cols = {
            "id": pa.array(range(lo, hi), pa.int64()), "region": pa.array(["eu", "us", "apac"][i % 3] for i in range(lo, hi)),
            "units": pa.array([i % 50 for i in range(lo, hi)], pa.int32()),
            "ts": pa.array([datetime.datetime(2023, 1, 15) + datetime.timedelta(days=3 * i) for i in range(lo, hi)], pa.timestamp("us")),
            "score": pa.array([i / 3 for i in range(lo, hi)], pa.float64()),
        }
        if extra:
            cols["channel"] = pa.array(["web" if i % 2 else "store" for i in range(lo, hi)])
        return pa.table(cols)

    t.append(rows(0, 120))
    log("append 120")
    t.append(rows(120, 180))
    log("append 60")
    with t.update_schema() as u:
        u.add_column("channel", StringType())
        u.rename_column("score", "rating")
    t = catalog.load_table("lake.legacy_v1")
    t.append(rows(180, 240, extra=True).rename_columns(["id", "region", "units", "ts", "rating", "channel"]))
    log("evolve (add channel, rename score to rating), append 60")
    t.overwrite(rows(500, 530, extra=True).rename_columns(["id", "region", "units", "ts", "rating", "channel"]).filter(pa.compute.equal(rows(500, 530)["region"], "us")), overwrite_filter=EqualTo("region", "us"))
    log("overwrite region = 'us'")
    t.delete("id >= 200 and id < 230")
    log("delete 200 <= id < 230 (copy-on-write)")


def build_dv_v3(catalog, log):
    """Format v3 (rewritten from v2): appends, then deletion vectors in Puffin files, a second vector replacing the
    first for one file, and an append after."""
    from pyiceberg.schema import Schema
    from pyiceberg.types import IntegerType, LongType, NestedField, StringType

    schema = Schema(NestedField(1, "id", LongType()), NestedField(2, "grp", StringType()), NestedField(3, "v", IntegerType()))
    t = catalog.create_table("lake.dv_v3", schema=schema, properties={"format-version": "2"})

    def rows(lo, hi):
        return pa.table({"id": pa.array(range(lo, hi), pa.int64()), "grp": pa.array(["g" + str(i % 4) for i in range(lo, hi)]), "v": pa.array([i % 97 for i in range(lo, hi)], pa.int32())})

    t.append(rows(0, 8000))
    log("append 8000 (one file)")
    t.append(rows(8000, 11000))
    log("append 3000 (one file)")
    t = as_v3(t, catalog, "lake.dv_v3_up")
    catalog.drop_table("lake.dv_v3")
    t = catalog.register_table("lake.dv_v3", t.metadata_location)
    catalog.drop_table("lake.dv_v3_up")
    log("upgrade to format v3", built="metadata rewritten as v3")
    files = sorted((task.file for task in t.scan().plan_files()), key=lambda f: -f.record_count)
    big, small = files[0], files[1]
    # a bitmap container (more than 4096 positions under one 2^16 key), a run, and an array container
    first_big = [i for i in range(8000) if i % 3 != 0]
    first_small = list(range(100, 400)) + [7, 9, 2999]

    def commit_first(work):
        snap = work.metadata.current_snapshot_id
        add_deletion_vectors(work, [(big, first_big), (small, first_small)], snap, work.metadata.last_sequence_number + 1)

    t = append_v3(catalog, "lake.dv_v3", t, commit_first)
    log("deletion vectors on both files", built="Puffin deletion vectors (pyroaring bitmaps) and delete manifest")
    second_small = first_small + list(range(1000, 1100))

    def commit_second(work):
        snap = work.metadata.current_snapshot_id
        add_deletion_vectors(work, [(small, second_small)], snap, work.metadata.last_sequence_number + 1)

    t = append_v3(catalog, "lake.dv_v3", t, commit_second)
    log("a second deletion vector for one file, replacing its first", built="Puffin deletion vector and delete manifest")
    t = append_v3(catalog, "lake.dv_v3", t, lambda work: work.append(rows(20000, 20500)))
    log("append 500")


def build_spec_evolution(catalog, log):
    """Format v2 with its partition spec evolved twice (identity, then truncate and hour, then year), and a float
    widened to double."""
    from pyiceberg.partitioning import PartitionField, PartitionSpec
    from pyiceberg.schema import Schema
    from pyiceberg.transforms import HourTransform, IdentityTransform, TruncateTransform, YearTransform
    from pyiceberg.types import DateType, DoubleType, FloatType, LongType, NestedField, StringType, TimestampType

    schema = Schema(NestedField(1, "id", LongType()), NestedField(2, "cat", StringType()), NestedField(3, "name", StringType()),
                    NestedField(4, "ts", TimestampType()), NestedField(5, "day", DateType()), NestedField(6, "ratio", FloatType()))
    spec = PartitionSpec(PartitionField(2, 1000, IdentityTransform(), "cat"))
    t = catalog.create_table("lake.spec_evolution", schema=schema, partition_spec=spec, properties={"format-version": "2"})

    def rows(lo, hi, double=False):
        return pa.table({
            "id": pa.array(range(lo, hi), pa.int64()), "cat": pa.array(["p", "q"][i % 2] for i in range(lo, hi)),
            "name": pa.array([["alpha", "bravo", "mike", "november", "zulu", "oscar"][i % 6] + str(i) for i in range(lo, hi)]),
            "ts": pa.array([datetime.datetime(2024, 3, 1, 22) + datetime.timedelta(minutes=50 * i) for i in range(lo, hi)], pa.timestamp("us")),
            "day": pa.array([datetime.date(2021, 6, 1) + datetime.timedelta(days=97 * i) for i in range(lo, hi)], pa.date32()),
            "ratio": pa.array([i / 7 for i in range(lo, hi)], pa.float64() if double else pa.float32()),
        })

    t.append(rows(0, 80))
    log("append 80 (spec 0: identity cat)")
    with t.update_spec() as u:
        u.add_field("name", TruncateTransform(3), "name_trunc")
        u.add_field("ts", HourTransform(), "ts_hour")
    t = catalog.load_table("lake.spec_evolution")
    t.append(rows(80, 140))
    log("append 60 (spec 1: + truncate[3](name), hour(ts))")
    with t.update_spec() as u:
        u.remove_field("ts_hour")
        u.add_field("day", YearTransform(), "day_year")
    with t.update_schema() as u:
        u.update_column("ratio", DoubleType())
    t = catalog.load_table("lake.spec_evolution")
    t.append(rows(140, 200, double=True))
    log("widen ratio float to double; append 60 (spec 2: - hour(ts), + year(day))")


FILTERS = {
    "orders": [
        ({"op": ">=", "ref": "id", "value": 250}, "id >= 250"),
        ({"op": "=", "ref": "cat", "value": "a"}, "cat == 'a'"),
        ({"op": "and", "args": [{"op": "in", "ref": "cat", "values": ["a", "c"]}, {"op": "<", "ref": "id", "value": 100}]}, "cat in ('a', 'c') and id < 100"),
        ({"op": "<", "ref": "day", "value": "2024-01-03"}, "day < '2024-01-03'"),
    ],
    "legacy_v1": [
        ({"op": "=", "ref": "region", "value": "eu"}, "region == 'eu'"),
        ({"op": ">=", "ref": "ts", "value": "2023-09-01T00:00:00"}, "ts >= '2023-09-01T00:00:00'"),
    ],
    "dv_v3": [
        ({"op": ">=", "ref": "id", "value": 9000}, "id >= 9000"),
        ({"op": "not", "arg": {"op": "<", "ref": "id", "value": 20000}}, "not id < 20000"),
    ],
    "spec_evolution": [
        ({"op": ">=", "ref": "name", "value": "n"}, "name >= 'n'"),
        ({"op": "<", "ref": "ts", "value": "2024-03-02T06:00:00"}, "ts < '2024-03-02T06:00:00'"),
        ({"op": "or", "args": [{"op": "=", "ref": "cat", "value": "p"}, {"op": ">", "ref": "day", "value": "2060-01-01"}]}, "cat == 'p' or day > '2060-01-01'"),
    ],
}


def columns_of(schema):
    """The schema's primitive fields in the order our reader lists them: (name, path of keys into a row, type)."""
    from pyiceberg.types import ListType, MapType, StructType

    out = []

    def walk(t, names, getter, repeated):
        if isinstance(t, StructType):
            for f in t.fields:
                walk_field(f.field_type, names + [f.name], getter + [f.name], repeated)
        elif isinstance(t, ListType):
            walk_field(t.element_type, names, getter + ["*"], True)
        elif isinstance(t, MapType):
            walk_field(t.key_type, names + ["key"], getter + ["*key"], True)
            walk_field(t.value_type, names + ["value"], getter + ["*value"], True)

    def walk_field(t, names, getter, repeated):
        if isinstance(t, (StructType, ListType, MapType)):
            walk(t, names, getter, repeated)
        else:
            out.append((".".join(names), getter, t))

    walk(schema.as_struct(), [], [], False)
    return out


def canonical(t, v):
    from pyiceberg.types import BinaryType, DateType, DecimalType, FixedType, TimestampType, TimestamptzType

    if v is None:
        return None
    if isinstance(t, DecimalType):
        return str(v)
    if isinstance(t, DateType):
        return (v - datetime.date(1970, 1, 1)).days
    if isinstance(t, (TimestampType, TimestamptzType)):
        if v.tzinfo is None:
            v = v.replace(tzinfo=datetime.timezone.utc)
        delta = v - datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
        return (delta.days * 86400 + delta.seconds) * 1000000 + delta.microseconds
    if isinstance(t, (BinaryType, FixedType)):
        return bytes(v).hex()
    if isinstance(v, float) and v != v:
        return "NaN"
    return v


def pick(row, getter, t):
    v = row
    for i, k in enumerate(getter):
        if v is None:
            return None
        if k == "*":
            return [canonical(t, x) if not isinstance(x, (list, dict)) else x for x in v] if not getter[i + 1:] else None
        if k == "*key":
            return [canonical(t, kv[0]) for kv in v]
        if k == "*value":
            return [canonical(t, kv[1]) for kv in v]
        v = v.get(k)
    return canonical(t, v)


def flatten(arrow_table, schema):
    cols = columns_of(schema)
    rows = [[pick(r, g, t) for (_n, g, t) in cols] for r in arrow_table.to_pylist()]
    return [n for (n, _g, _t) in cols], rows


def duck_answers(arrow_table, queries):
    try:
        import duckdb
    except ImportError:
        return None
    con = duckdb.connect()
    con.register("t", arrow_table)
    out = []
    for q in queries:
        rows = con.execute(q).fetchall()
        out.append({"sql": q, "rows": [[str(x) if isinstance(x, decimal.Decimal) else x.isoformat() if isinstance(x, (datetime.date, datetime.datetime)) else x for x in r] for r in rows]})
    return out


def duck_iceberg(metadata_location, snapshot_id):
    """DuckDB's own Iceberg reader, as a second opinion where PyIceberg cannot read (equality deletes)."""
    try:
        import duckdb

        con = duckdb.connect()
        con.execute("LOAD iceberg")
        if metadata_location.startswith("s3://"):
            return None
        path = metadata_location.replace("file://", "")
        return con.sql(f"SELECT * FROM iceberg_scan('{path}', snapshot_from_id={snapshot_id})").to_arrow_table()
    except Exception as e:  # noqa: BLE001 - any failure means DuckDB has no opinion here
        return {"error": f"{type(e).__name__}: {e}"}


def describe(catalog, name, steps, warehouse):
    """Every snapshot a build logged: its rows as the oracle reads them, DuckDB's answers to the table's queries, and
    the rows and file count of PyIceberg's filtered scans."""
    from pyiceberg.expressions import parser
    from pyiceberg.table import StaticTable

    table = catalog.load_table(f"lake.{name}")
    final = table.metadata_location
    static = StaticTable.from_metadata(final, properties=warehouse_io_props(warehouse))
    snaps = []
    seen = set()
    reference = None
    for step in steps:
        sid = step["snapshot"]
        if sid in seen or sid is None:
            continue
        seen.add(sid)
        snapshot = static.metadata.snapshot_by_id(sid)
        schema = next((s for s in static.metadata.schemas if s.schema_id == snapshot.schema_id), static.schema())
        entry = {"id": str(sid), "label": step["label"], "built": step["built"], "schemaId": schema.schema_id, "sequence": snapshot.sequence_number}
        if step["equality"]:
            # PyIceberg cannot read equality deletes: the rows follow from the specification instead
            deleted = set(step["equality"]["ids"])
            names = reference["names"]
            id_at = names.index("id")
            rows = [r for r in reference["rows"] if r[id_at] not in deleted]
            if step["equality"].get("appended") is not None:
                # the rows appended after the delete are newer than it: it does not apply to them
                _n, more = flatten(step["equality"]["appended"], schema)
                rows = rows + more
            entry.update({"oracle": "specification", "names": names, "rows": rows})
            duck = duck_iceberg(final, sid)
            if isinstance(duck, pa.Table):
                _dn, drows = flatten(duck, schema)
                entry["duckdb"] = "agrees" if sorted(map(json.dumps, drows)) == sorted(map(json.dumps, rows)) else "differs"
            elif isinstance(duck, dict):
                entry["duckdb"] = duck["error"][:300]
            arrow = rows_to_arrow(names, rows, schema)
        else:
            arrow = static.scan(snapshot_id=sid).to_arrow()
            names, rows = flatten(arrow, schema)
            entry.update({"oracle": "pyiceberg", "names": names, "rows": rows})
            reference = {"names": names, "rows": rows}
        entry["queries"] = duck_answers(arrow, [q for q in QUERIES.get(name, []) if all(c in names or c.split(".")[0] in names for c in query_columns(q))])
        filters = []
        if not step["equality"]:
            for ast, text in FILTERS.get(name, []):
                if not all(r in names for r in filter_refs(ast)):
                    continue
                scan = static.scan(snapshot_id=sid, row_filter=parser.parse(text))
                kept_files = len(list(scan.plan_files()))
                _fn, frows = flatten(scan.to_arrow(), schema)
                filters.append({"filter": ast, "text": text, "rows": frows, "pyicebergFiles": kept_files})
        entry["filters"] = filters
        snaps.append(entry)
    return {"name": name, "formatVersion": static.metadata.format_version, "metadata": final, "location": static.metadata.location, "snapshots": snaps}


def build_all(catalog, builders, warehouse):
    tables = []
    for name, build in builders:
        steps = []

        def log(label, built=None, equality=None, _name=name, _steps=steps):
            t = catalog.load_table(f"lake.{_name}")
            _steps.append({"label": label, "snapshot": t.metadata.current_snapshot_id, "built": built, "equality": equality})

        build(catalog, log)
        tables.append(describe(catalog, name, steps, warehouse))
    return tables


def generate(root, warehouse):
    os.makedirs(root, exist_ok=True)
    os.chdir(root)
    if not warehouse.startswith("s3://"):
        os.makedirs(warehouse, exist_ok=True)
    catalog = open_catalog(warehouse)
    catalog.create_namespace("lake")
    tables = build_all(catalog, [("orders", build_orders), ("legacy_v1", build_legacy_v1), ("dv_v3", build_dv_v3), ("spec_evolution", build_spec_evolution)], warehouse)
    with open(os.path.join(root, "expected.json"), "w") as out:
        json.dump({"warehouse": warehouse, "tables": tables}, out, default=str)
    print(json.dumps({"tables": [{"name": t["name"], "metadata": t["metadata"], "snapshots": len(t["snapshots"])} for t in tables]}))


def build_tiny(catalog, log, name, version):
    """A table of a few rows for the committed fixtures: identity-partitioned, a rename and an add, then position
    and equality deletes (version 2) or deletion vectors (version 3)."""
    from pyiceberg.partitioning import PartitionField, PartitionSpec
    from pyiceberg.schema import Schema
    from pyiceberg.transforms import IdentityTransform
    from pyiceberg.types import IntegerType, LongType, NestedField, StringType

    schema = Schema(NestedField(1, "id", LongType()), NestedField(2, "cat", StringType()), NestedField(3, "n", IntegerType()))
    spec = PartitionSpec(PartitionField(2, 1000, IdentityTransform(), "cat"))
    t = catalog.create_table(f"lake.{name}", schema=schema, partition_spec=spec, properties={"format-version": "2", "write.avro.compression-codec": "null"})

    def rows(lo, hi, note=False):
        cols = {"id": pa.array(range(lo, hi), pa.int64()), "cat": pa.array(["x", "y"][i % 2] for i in range(lo, hi)), "n": pa.array([i * 3 for i in range(lo, hi)], pa.int32())}
        if note:
            cols = {"id": cols["id"], "cat": cols["cat"], "count": cols["n"], "note": pa.array(["v" + str(i) for i in range(lo, hi)])}
        return pa.table(cols)

    t.append(rows(0, 10))
    log("append 10")
    with t.update_schema() as u:
        u.rename_column("n", "count")
        u.add_column("note", StringType())
    t = catalog.load_table(f"lake.{name}")
    t.append(rows(10, 16, note=True))
    log("rename n to count, add note, append 6")
    t = catalog.load_table(f"lake.{name}")
    files = sorted((task.file for task in t.scan().plan_files()), key=lambda f: f.file_path)
    first = next(f for f in files if f.record_count == 5)
    if version == 2:
        add_position_deletes(t, first, [1, 3])
        log("position deletes: rows 1 and 3 of one file", built="position-delete file")
        t = catalog.load_table(f"lake.{name}")
        add_equality_deletes(t, [4, 12])
        log("equality deletes: id in (4, 12)", built="equality-delete files", equality={"ids": [4, 12]})
        t = catalog.load_table(f"lake.{name}")
        again = rows(4, 5, note=True)
        t.append(again)
        log("append id 4 again, after the equality delete", equality={"ids": [4, 12], "appended": again})
    else:
        t = as_v3(t, catalog, f"lake.{name}_up")
        catalog.drop_table(f"lake.{name}")
        t = catalog.register_table(f"lake.{name}", t.metadata_location)
        catalog.drop_table(f"lake.{name}_up")

        def dv(work):
            add_deletion_vectors(work, [(first, [0, 2, 4])], work.metadata.current_snapshot_id, work.metadata.last_sequence_number + 1)

        t = append_v3(catalog, f"lake.{name}", t, dv)
        log("deletion vector: rows 0, 2 and 4 of one file", built="Puffin deletion vector")


def roaring_cases():
    """Bitmaps pyroaring serializes, with the values they hold: one per container kind and the header variants."""
    from pyroaring import BitMap

    cases = {
        "array": [3, 5, 6, 7, 1000, 65535, 65536, 70000],
        "bitmap": [i for i in range(10000) if i % 2 == 0],
        "run": list(range(100, 5100)),
        "runs-and-arrays": list(range(0, 300)) + [70000, 70002] + list(range(140000, 141000)) + [262143, 262145, 400000],
        "empty": [],
    }
    out = []
    for name, values in cases.items():
        bm = BitMap(values)
        bm.run_optimize()
        out.append({"name": name, "hex": bm.serialize().hex(), "values": position_summary(values)})
    return out


def position_summary(values):
    """What the fixtures keep of a set of positions instead of every one: how many, their sum and sum of squares (as
    text, they pass 2^53), and the first and last few."""
    v = sorted(set(values))
    return {"count": len(v), "sum": str(sum(v)), "squares": str(sum(x * x for x in v)), "first": v[:6], "last": v[-6:]}


def fixtures(out):
    """The small files the unit tests read with no Python at hand: pyroaring's bitmaps, a Puffin file of deletion
    vectors with PyIceberg's reading of it, and two tiny tables with the rows the oracle reads at each snapshot."""
    import shutil
    import tempfile

    from pyiceberg.table.deletion_vector import deletion_vectors_from_puffin_file
    from pyiceberg.table.puffin import PuffinFile

    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "pyroaring.json"), "w") as f:
        json.dump(roaring_cases(), f)
    vectors = {"warehouse/data/a.parquet": [0, 1, 2, 9, 4096, 70000, (1 << 32) + 7], "warehouse/data/b.parquet": list(range(50, 5000, 2))}
    blobs, body = [], b"PFA1"
    for path, positions in vectors.items():
        blob = deletion_vector_blob(positions)
        blobs.append({"type": "deletion-vector-v1", "fields": [2147483645], "snapshot-id": 1, "sequence-number": 1, "offset": len(body), "length": len(blob),
                      "properties": {"referenced-data-file": path, "cardinality": str(len(positions))}})
        body += blob
    footer = json.dumps({"blobs": blobs, "properties": {"created-by": "tests/support/iceberg-interop.py"}}).encode()
    puffin = body + b"PFA1" + footer + struct.pack("<i", len(footer)) + bytes(4) + b"PFA1"
    with open(os.path.join(out, "deletion-vectors.puffin"), "wb") as f:
        f.write(puffin)
    read = {dv.referenced_data_file: position_summary(dv.to_vector().to_pylist()) for dv in deletion_vectors_from_puffin_file(PuffinFile(puffin))}
    with open(os.path.join(out, "deletion-vectors.puffin.json"), "w") as f:
        json.dump({"pyiceberg": read, "blobs": blobs}, f)

    work = tempfile.mkdtemp()
    here = os.getcwd()
    os.chdir(work)
    try:
        catalog = open_catalog("warehouse")
        catalog.create_namespace("lake")
        tables = build_all(catalog, [("tiny_v2", lambda c, log: build_tiny(c, log, "tiny_v2", 2)), ("tiny_v3", lambda c, log: build_tiny(c, log, "tiny_v3", 3))], "warehouse")
        for t in tables:
            for s in t["snapshots"]:
                s.pop("queries", None)
                s.pop("filters", None)
            keep = t["metadata"]
            meta_dir = os.path.dirname(keep)
            for f in os.listdir(meta_dir):
                if f.endswith(".metadata.json") and os.path.join(meta_dir, f) != keep:
                    os.remove(os.path.join(meta_dir, f))
        target = os.path.join(out, "tables")
        shutil.rmtree(target, ignore_errors=True)
        shutil.copytree("warehouse", os.path.join(target, "warehouse"))
        with open(os.path.join(target, "expected.json"), "w") as f:
            json.dump({"tables": tables}, f, default=str)
    finally:
        os.chdir(here)
        shutil.rmtree(work, ignore_errors=True)


def rows_to_arrow(names, rows, schema):
    """The specification-derived rows of an equality-delete snapshot as an arrow table DuckDB can answer queries over:
    only the flat columns the queries use are needed."""
    from pyiceberg.types import DateType, DecimalType, DoubleType, IntegerType, LongType, StringType, TimestampType, BooleanType, FloatType

    cols = {}
    for i, n in enumerate(names):
        if "." in n:
            continue
        t = schema.find_field(n).field_type
        vals = [r[i] for r in rows]
        if isinstance(t, DecimalType):
            cols[n] = pa.array([None if v is None else decimal.Decimal(v) for v in vals], pa.decimal128(t.precision, t.scale))
        elif isinstance(t, DateType):
            cols[n] = pa.array([None if v is None else datetime.date(1970, 1, 1) + datetime.timedelta(days=v) for v in vals], pa.date32())
        elif isinstance(t, TimestampType):
            cols[n] = pa.array(vals, pa.timestamp("us"))
        elif isinstance(t, (LongType, IntegerType)):
            cols[n] = pa.array(vals, pa.int64() if isinstance(t, LongType) else pa.int32())
        elif isinstance(t, (DoubleType, FloatType)):
            cols[n] = pa.array(vals, pa.float64())
        elif isinstance(t, (StringType, BooleanType)):
            cols[n] = pa.array(vals)
    return pa.table(cols)


def query_columns(q):
    import re

    words = set(re.findall(r"\b[a-z_][a-z_0-9]*\b", re.sub(r"'[^']*'", "", q))) - {"select", "count", "sum", "min", "max", "as", "from", "t", "where", "and", "or", "group", "by", "order", "between", "timestamp", "n", "s", "lo", "hi", "p", "a", "u", "r", "not"}
    return words


def filter_refs(ast):
    if "ref" in ast:
        return [ast["ref"]]
    return [r for a in ast.get("args", []) + ([ast["arg"]] if "arg" in ast else []) for r in filter_refs(a)]


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] not in ("generate", "fixtures"):
        sys.exit(__doc__)
    if sys.argv[1] == "fixtures":
        fixtures(os.path.abspath(sys.argv[2]))
    else:
        generate(os.path.abspath(sys.argv[2]), sys.argv[3] if len(sys.argv) > 3 else "warehouse")
