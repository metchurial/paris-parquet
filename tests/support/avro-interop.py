#!/usr/bin/env python3
"""The other side of the Avro interop test (tests/unit/page/infrastructure/avro/interop.test.js).

    python3 tests/support/avro-interop.py generate <dir>   Iceberg tables written by PyIceberg, PyIceberg's reading of
                                                           their manifests, and files fastavro writes
    python3 tests/support/avro-interop.py check <dir>      fastavro reads every file our writer wrote
    python3 tests/support/avro-interop.py scan <dir>       PyIceberg scans the tables again, over our files

Needs pyiceberg (with sqlite, snappy and zstandard support), fastavro and pyarrow. fastavro is the oracle: its reading
of every .avro file is saved beside it as <file>.fastavro.json, with each value tagged by its Python type so the
JavaScript side can compare exactly (ints as decimal text, floats as their IEEE bits, bytes as hex). Logical types are
switched off in fastavro, so decimals, uuids and dates compare as the bytes and ints the file holds.
"""
import datetime
import decimal
import glob
import json
import os
import random
import struct
import sys
import uuid

import fastavro
import fastavro.read
import pyarrow as pa
import pyarrow.parquet as pq

fastavro.read.LOGICAL_READERS.clear()


def tag(v):
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return {"i": str(v)}
    if isinstance(v, float):
        return {"f": struct.pack(">d", v).hex()}
    if isinstance(v, (bytes, bytearray)):
        return {"b": bytes(v).hex()}
    if isinstance(v, list):
        return [tag(x) for x in v]
    if isinstance(v, dict):
        return {"o": {k: tag(x) for k, x in v.items()}}
    raise TypeError(f"untagged {type(v)}")


def dump(path):
    with open(path, "rb") as f:
        reader = fastavro.reader(f)
        records = [tag(r) for r in reader]
        meta = {k: (v.decode("utf-8", "replace") if isinstance(v, bytes) else v) for k, v in reader.metadata.items()}
        codec = reader.codec
    with open(path + ".fastavro.json", "w") as out:
        json.dump({"codec": codec, "metadata": meta, "records": records}, out)


def table_rows(n, start, with_note):
    rng = random.Random(start)
    rows = {
        "id": pa.array(range(start, start + n), pa.int64()),
        "category": pa.array([["red", "green", "blue", None][i % 4] for i in range(n)], pa.string()),
        "amount": pa.array([decimal.Decimal(rng.randint(-99999, 99999)) / 100 for _ in range(n)], pa.decimal128(10, 2)),
        "price": pa.array([rng.uniform(-1e6, 1e6) if i % 5 else None for i in range(n)], pa.float64()),
        "qty": pa.array([rng.randint(-(2**31), 2**31 - 1) for _ in range(n)], pa.int32()),
        "ratio": pa.array([rng.random() for _ in range(n)], pa.float32()),
        "flag": pa.array([i % 3 == 0 for i in range(n)], pa.bool_()),
        "day": pa.array([datetime.date(2020, 1, 1) + datetime.timedelta(days=rng.randint(0, 2000)) for _ in range(n)], pa.date32()),
        "ts": pa.array([datetime.datetime(2026, 1, 1 + i % 3, i % 24, 0, 0, 123456) for i in range(n)], pa.timestamp("us")),
        "tstz": pa.array([datetime.datetime(2025, 6, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(seconds=rng.randint(0, 10**7)) for _ in range(n)], pa.timestamp("us", tz="UTC")),
        "payload": pa.array([bytes(rng.randrange(256) for _ in range(i % 7)) for i in range(n)], pa.binary()),
        "tags": pa.array([[f"t{j}" for j in range(i % 3)] for i in range(n)], pa.list_(pa.large_string())),
        "attrs": pa.array([[(f"k{j}", j * 10**12) for j in range(i % 3)] for i in range(n)], pa.map_(pa.string(), pa.int64())),
        "point": pa.array([{"x": float(i), "y": -float(i)} for i in range(n)], pa.struct([("x", pa.float64()), ("y", pa.float64())])),
    }
    if with_note:
        rows["note"] = pa.array([f"note {i} é中" for i in range(n)], pa.string())
    return pa.table(rows)


def open_catalog():
    """Paths relative to the working directory, which is the output folder: the files then name no machine's folders,
    so a few of them can be committed as fixtures."""
    from pyiceberg.catalog.sql import SqlCatalog

    return SqlCatalog("interop", uri="sqlite:///catalog.db", warehouse="warehouse")


def build_tables(root):
    from pyiceberg.partitioning import PartitionField, PartitionSpec
    from pyiceberg.schema import Schema
    from pyiceberg.transforms import BucketTransform, DayTransform, IdentityTransform, TruncateTransform
    from pyiceberg.types import (
        BinaryType, BooleanType, DateType, DecimalType, DoubleType, FloatType, IntegerType, ListType, LongType,
        MapType, NestedField, StringType, StructType, TimestampType, TimestamptzType,
    )

    warehouse = "warehouse"
    os.makedirs(warehouse, exist_ok=True)
    catalog = open_catalog()
    catalog.create_namespace("lake")
    schema = Schema(
        NestedField(1, "id", LongType()),
        NestedField(2, "category", StringType()),
        NestedField(3, "amount", DecimalType(10, 2)),
        NestedField(4, "price", DoubleType()),
        NestedField(5, "qty", IntegerType()),
        NestedField(6, "ratio", FloatType()),
        NestedField(7, "flag", BooleanType()),
        NestedField(8, "day", DateType()),
        NestedField(9, "ts", TimestampType()),
        NestedField(10, "tstz", TimestamptzType()),
        NestedField(11, "payload", BinaryType()),
        NestedField(12, "tags", ListType(13, StringType(), element_required=False)),
        NestedField(14, "attrs", MapType(15, StringType(), 16, LongType(), value_required=False)),
        NestedField(17, "point", StructType(NestedField(18, "x", DoubleType()), NestedField(19, "y", DoubleType()))),
    )
    spec = PartitionSpec(
        PartitionField(2, 1000, IdentityTransform(), "category"),
        PartitionField(9, 1001, DayTransform(), "ts_day"),
        PartitionField(1, 1002, BucketTransform(4), "id_bucket"),
        PartitionField(3, 1003, IdentityTransform(), "amount"),
        PartitionField(8, 1004, IdentityTransform(), "day"),
        PartitionField(11, 1005, TruncateTransform(2), "payload_trunc"),
    )
    tables = []
    for name, codec, version in [("t_gzip", "gzip", 2), ("t_null", "null", 2), ("t_snappy", "snappy", 2), ("t_zstd", "zstd", 2), ("t_v1", "gzip", 1)]:
        props = {"write.avro.compression-codec": codec, "format-version": str(version)}
        table = catalog.create_table(f"lake.{name}", schema=schema, partition_spec=spec, properties=props)
        table.append(table_rows(6, 0, False))
        table.append(table_rows(5, 100, False))
        with table.update_schema() as update:
            update.add_column("note", StringType())
        table.append(table_rows(4, 200, True))
        table.delete("id = 100 or id = 202")
        tables.append(name)
    add_position_deletes(catalog.load_table("lake.t_gzip"), warehouse)
    tables_json = {}
    for name in tables:
        table = catalog.load_table(f"lake.{name}")
        tables_json[name] = arrow_rows(table)
    with open(os.path.join(root, "scan-before.json"), "w") as out:
        json.dump(tables_json, out)


def add_position_deletes(table, warehouse):
    """PyIceberg writes deletes copy-on-write only, so a v2 delete manifest is made by hand: a position-delete file for
    two rows of one data file, in a delete manifest, committed as a new snapshot alongside the existing manifests."""
    from pyiceberg.manifest import DataFile, DataFileContent, FileFormat, ManifestContent, ManifestEntry, ManifestEntryStatus, ManifestWriterV2
    from pyiceberg.table.snapshots import Operation
    from pyiceberg.table.update.snapshot import _FastAppendFiles

    target = next(iter(table.scan().plan_files())).file
    rows = pa.table({
        "file_path": pa.array([target.file_path] * 2, pa.string()),
        "pos": pa.array([0, 1], pa.int64()),
    })
    ids = {"file_path": 2147483546, "pos": 2147483545}
    rows = rows.cast(pa.schema([pa.field(n, rows.schema.field(n).type, nullable=False, metadata={b"PARQUET:field_id": str(ids[n]).encode()}) for n in rows.column_names]))
    path = os.path.join(warehouse, "lake", "t_gzip", "data", f"pos-deletes-{uuid.uuid4()}.parquet")
    pq.write_table(rows, path)
    delete_file = DataFile.from_args(
        content=DataFileContent.POSITION_DELETES,
        file_path=path,
        file_format=FileFormat.PARQUET,
        partition=target.partition,
        record_count=2,
        file_size_in_bytes=os.path.getsize(path),
    )
    delete_file.spec_id = target.spec_id

    class DeleteManifestWriter(ManifestWriterV2):
        def content(self):
            return ManifestContent.DELETES

        @property
        def _meta(self):
            return {**super()._meta, "content": "deletes"}

    class AddDeletes(_FastAppendFiles):
        def _manifests(self):
            manifest_path = os.path.join(warehouse, "lake", "t_gzip", "metadata", f"{uuid.uuid4()}-deletes-m0.avro")
            writer = DeleteManifestWriter(
                table.spec(), table.schema(), table.io.new_output(manifest_path), self._snapshot_id, "deflate"
            )
            with writer:
                writer.add(ManifestEntry.from_args(status=ManifestEntryStatus.ADDED, snapshot_id=self._snapshot_id, data_file=delete_file))
            return super()._manifests() + [writer.to_manifest_file()]

    with table.transaction() as tx:
        AddDeletes(Operation.APPEND, tx, table.io).commit()


def arrow_rows(table):
    data = table.scan().to_arrow().sort_by("id")
    return json.loads(json.dumps(data.to_pylist(), default=str))


def write_fastavro_files(root):
    """Files fastavro writes itself, over the types Iceberg's manifests do not use: enums, nested unions, recursion,
    maps of records, fixed, every codec."""
    folder = os.path.join(root, "fastavro")
    os.makedirs(folder, exist_ok=True)
    schema = {
        "type": "record", "name": "Node", "namespace": "interop",
        "fields": [
            {"name": "id", "type": "long"},
            {"name": "small", "type": "int"},
            {"name": "f", "type": "float"},
            {"name": "d", "type": "double"},
            {"name": "ok", "type": "boolean"},
            {"name": "label", "type": "string"},
            {"name": "raw", "type": "bytes"},
            {"name": "hash", "type": {"type": "fixed", "name": "Hash", "size": 8}},
            {"name": "color", "type": {"type": "enum", "name": "Color", "symbols": ["RED", "GREEN", "BLUE"]}},
            {"name": "maybe", "type": ["null", "long", "string"]},
            {"name": "scores", "type": {"type": "array", "items": "double"}},
            {"name": "props", "type": {"type": "map", "values": ["null", "Hash"]}},
            {"name": "children", "type": {"type": "array", "items": "Node"}},
            {"name": "money", "type": {"type": "bytes", "logicalType": "decimal", "precision": 20, "scale": 4}},
            {"name": "key", "type": {"type": "fixed", "name": "Uuid", "size": 16, "logicalType": "uuid"}},
        ],
    }
    rng = random.Random(42)

    def node(i, depth):
        return {
            "id": rng.choice([0, 1, -1, 2**53 + 1, -(2**63), 2**63 - 1, rng.randint(-(2**40), 2**40)]),
            "small": rng.choice([0, -(2**31), 2**31 - 1, rng.randint(-1000, 1000)]),
            "f": rng.choice([0.0, -0.0, 1.5, float("inf"), float("-inf"), rng.random()]),
            "d": rng.choice([0.0, 5e-324, 1.7976931348623157e308, float("nan"), rng.gauss(0, 1e9)]),
            "ok": bool(i % 2),
            "label": rng.choice(["", "plain", "é中\U0001f600", "x" * 300]),
            "raw": bytes(rng.randrange(256) for _ in range(rng.randint(0, 40))),
            "hash": bytes(rng.randrange(256) for _ in range(8)),
            "color": rng.choice(["RED", "GREEN", "BLUE"]),
            "maybe": rng.choice([None, rng.randint(-(2**62), 2**62), "text"]),
            "scores": [rng.random() for _ in range(rng.randint(0, 5))],
            "props": {f"k{j}": (None if j % 2 else bytes(8)) for j in range(rng.randint(0, 4))},
            "children": [node(i * 10 + j, depth + 1) for j in range(2)] if depth < 2 and i % 3 == 0 else [],
            "money": int(rng.randint(-(10**15), 10**15)).to_bytes(8, "big", signed=True),
            "key": uuid.UUID(int=rng.getrandbits(128)).bytes,
        }

    records = [node(i, 0) for i in range(300)]
    parsed = fastavro.parse_schema(schema)
    for codec in ["null", "deflate", "snappy", "zstandard"]:
        with open(os.path.join(folder, f"nodes-{codec}.avro"), "wb") as out:
            fastavro.writer(out, parsed, records, codec=codec, sync_interval=4000, metadata={"note": "fastavro"})
    with open(os.path.join(folder, "empty.avro"), "wb") as out:
        fastavro.writer(out, parsed, [], codec="null")


def pyiceberg_reading(root):
    """PyIceberg's own reading of every manifest list and the manifests they name, in the fields it does not fill in
    by inheritance from the list (so they are the file's values): saved as pyiceberg.json."""
    from pyiceberg.io.pyarrow import PyArrowFileIO
    from pyiceberg.manifest import read_manifest_list

    io = PyArrowFileIO()
    lists, manifests = {}, {}
    for path in sorted(glob.glob(os.path.join("warehouse", "**", "snap-*.avro"), recursive=True)):
        files = list(read_manifest_list(io.new_input(path)))
        lists[path] = [
            {"manifest_path": m.manifest_path, "manifest_length": m.manifest_length, "partition_spec_id": m.partition_spec_id,
             "content": int(m.content), "added_snapshot_id": str(m.added_snapshot_id)}
            for m in files
        ]
        for m in files:
            manifests[m.manifest_path] = [
                {"status": int(e.status), "content": int(e.data_file.content), "file_path": e.data_file.file_path,
                 "file_format": str(e.data_file.file_format.value), "record_count": e.data_file.record_count,
                 "file_size_in_bytes": e.data_file.file_size_in_bytes}
                for e in m.fetch_manifest_entry(io, discard_deleted=False)
            ]
    with open(os.path.join(root, "pyiceberg.json"), "w") as out:
        json.dump({"lists": lists, "manifests": manifests}, out)


def generate(root):
    build_tables(root)
    pyiceberg_reading(root)
    write_fastavro_files(root)
    files = sorted(glob.glob(os.path.join(root, "**", "*.avro"), recursive=True))
    for path in files:
        dump(path)
    print(json.dumps({"files": [os.path.relpath(p, root) for p in files]}))


def check(root):
    """Every <file>.ours.avro must read, under fastavro, equal to the original's reading in <file>.fastavro.json."""
    results = []
    for path in sorted(glob.glob(os.path.join(root, "**", "*.ours.avro"), recursive=True)):
        original = path[: -len(".ours.avro")] + ".avro.fastavro.json"
        with open(original) as f:
            want = json.load(f)["records"]
        try:
            with open(path, "rb") as f:
                got = [tag(r) for r in fastavro.reader(f)]
            results.append({"file": os.path.relpath(path, root), "equal": got == want, "count": len(got)})
        except Exception as e:
            results.append({"file": os.path.relpath(path, root), "equal": False, "error": repr(e)})
    print(json.dumps(results))


def scan(root):
    """The tables, read by PyIceberg after their manifests and manifest lists were replaced by ours."""
    from pyiceberg.manifest import clear_manifest_cache

    clear_manifest_cache()
    catalog = open_catalog()
    with open(os.path.join(root, "scan-before.json")) as f:
        before = json.load(f)
    results = []
    for name, rows in before.items():
        table = catalog.load_table(f"lake.{name}")
        got = arrow_rows(table)
        manifests = table.current_snapshot().manifests(table.io)
        entries = sum(len(m.fetch_manifest_entry(table.io, discard_deleted=False)) for m in manifests)
        results.append({"table": name, "equal": got == rows, "rows": len(got), "manifests": len(manifests), "entries": entries})
    print(json.dumps(results))


if __name__ == "__main__":
    command, root = sys.argv[1], os.path.abspath(sys.argv[2])
    os.chdir(root)
    {"generate": generate, "check": check, "scan": scan}[command](root)
