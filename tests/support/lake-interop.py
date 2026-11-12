#!/usr/bin/env python3
"""PyIceberg on the same lake as the page (tests/live/lake/live.test.js, tests/browser/lake/lake.mjs): a SqlCatalog
pointed at the same PostgreSQL catalog tables, data in MinIO through pyarrow's S3.

    python3 -I tests/support/lake-interop.py read  '<config json>' <namespace.table> [<snapshot-id>]
    python3 -I tests/support/lake-interop.py write '<config json>' <namespace.table>
    python3 -I tests/support/lake-interop.py lineage '<config json>' <namespace.table> <column>
    python3 -I tests/support/lake-interop.py query '<sql>'

config: {"uri": "postgresql+psycopg2://…", "catalog": "lake", "schema": "iceberg", "s3": "http://127.0.0.1:9000",
         "key": "…", "secret": "…"}

`read` prints the table's rows at its current snapshot (or the one named), in one canonical form (tests/support/iceberg-oracle.mjs's): integers as
integers, decimals as text, dates as days, timestamps as microseconds, NaN as "NaN". `write` creates a table with
PyIceberg (partitioned by day), appends twice and deletes some rows (PyIceberg deletes copy-on-write), and prints the
rows it ends with, the same way. `lineage` prints, for each live row of a format version 3 table, the value of
`column` (unique per row) and the row's id (row lineage): a data file's `_row_id` column where it has one (pyarrow,
by field id), else the file's first_row_id (read with PyIceberg's Avro reader and version 3 manifest schemas) plus the
row's position; which rows are live is PyIceberg's scan. `query` prints DuckDB's answer to a query in that form (the oracle for what the page
wrote from a parquet file). Needs pyiceberg[pyiceberg-core,sql-postgres] 0.12 and pyarrow (and duckdb for `query`).
"""
import datetime
import decimal
import json
import math
import sys

import pyarrow as pa


def catalog(config):
    from pyiceberg.catalog.sql import SqlCatalog

    return SqlCatalog(
        config["catalog"],
        **{
            "uri": config["uri"],
            "init_catalog_tables": "false",
            "s3.endpoint": config["s3"],
            "s3.access-key-id": config["key"],
            "s3.secret-access-key": config["secret"],
            "s3.region": "us-east-1",
        },
    )


def canonical(v):
    if v is None:
        return None
    if isinstance(v, bool):
        return v
    if isinstance(v, float):
        return "NaN" if math.isnan(v) else v
    if isinstance(v, decimal.Decimal):
        return str(v)
    if isinstance(v, datetime.datetime):
        if v.tzinfo is not None:
            v = v.astimezone(datetime.timezone.utc).replace(tzinfo=None)
        delta = v - datetime.datetime(1970, 1, 1)
        return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds
    if isinstance(v, datetime.date):
        return (v - datetime.date(1970, 1, 1)).days
    if isinstance(v, bytes):
        return v.hex()
    return v


def rows_of(arrow):
    names = arrow.column_names
    out = [[canonical(x) for x in row.values()] for row in arrow.to_pylist()]
    out.sort(key=lambda r: json.dumps(r, default=str))
    return names, out


def main():
    if sys.argv[1] == "query":
        import duckdb

        rel = duckdb.sql(sys.argv[2])
        rows = [[canonical(x) for x in row] for row in rel.fetchall()]
        rows.sort(key=lambda r: json.dumps(r, default=str))
        print(json.dumps({"names": rel.columns, "rows": rows}))
        return
    cmd, config, name = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3]
    cat = catalog(config)
    if cmd == "read":
        table = cat.load_table(name)
        snap = int(sys.argv[4]) if len(sys.argv) > 4 else None
        names, rows = rows_of(table.scan(snapshot_id=snap).to_arrow())
        current = table.current_snapshot()
        print(json.dumps({
            "names": names, "rows": rows, "snapshots": len(table.metadata.snapshots), "formatVersion": table.metadata.format_version,
            "operation": current.summary.operation.value if current and current.summary else None,
            "spec": [[table.schema().find_column_name(f.source_id), str(f.transform)] for f in table.spec().fields],
        }))
        return
    if cmd == "lineage":
        import pyarrow.parquet as pq
        from pyiceberg.avro.file import AvroFile
        from pyiceberg.manifest import (
            MANIFEST_ENTRY_SCHEMAS, MANIFEST_LIST_FILE_SCHEMAS, DataFile, DataFileContent, FileFormat, ManifestContent, ManifestEntry,
            ManifestEntryStatus, ManifestFile, PartitionFieldSummary,
        )

        # PyIceberg 0.12 reads manifests with the version 2 schemas, so it never sees first_row_id. Its own Avro reader
        # with its own version 3 schemas does; the inheritance is the specification's: a data file without a
        # first_row_id takes its manifest's plus the record counts of the data files before it that had none either.
        def field(record, schema, name):
            return record._data[[f.name for f in schema.as_struct().fields].index(name)]

        table = cat.load_table(name)
        column = sys.argv[4]
        field_id = table.schema().find_field(column).field_id
        live = set(table.scan(selected_fields=(column,)).to_arrow().column(column).to_pylist())
        list_schema, entry_schema = MANIFEST_LIST_FILE_SCHEMAS[3], MANIFEST_ENTRY_SCHEMAS[3]
        data_schema = entry_schema.find_field("data_file").field_type
        ids = {}
        with AvroFile[ManifestFile](table.io.new_input(table.current_snapshot().manifest_list), list_schema,
                                    read_types={-1: ManifestFile, 508: PartitionFieldSummary}, read_enums={517: ManifestContent}) as manifests:
            for m in list(manifests):
                if m.content != ManifestContent.DATA:
                    continue
                next_row_id = field(m, list_schema, "first_row_id")
                with AvroFile[ManifestEntry](table.io.new_input(m.manifest_path), entry_schema,
                                             read_types={-1: ManifestEntry, 2: DataFile},
                                             read_enums={0: ManifestEntryStatus, 101: FileFormat, 134: DataFileContent}) as entries:
                    for e in list(entries):
                        f = e.data_file
                        first = f._data[[x.name for x in data_schema.fields].index("first_row_id")]
                        if first is None and next_row_id is not None:
                            first, next_row_id = next_row_id, next_row_id + f.record_count
                        if e.status == ManifestEntryStatus.DELETED:
                            continue
                        with table.io.new_input(f.file_path).open() as stream:
                            data = pq.read_table(stream)
                        by_id = {int(fl.metadata[b"PARQUET:field_id"]): k for k, fl in enumerate(data.schema) if fl.metadata and b"PARQUET:field_id" in fl.metadata}
                        values = data.column(by_id[field_id]).to_pylist()
                        kept = data.column(by_id[2147483540]).to_pylist() if 2147483540 in by_id else [None] * len(values)
                        for pos, (v, rid) in enumerate(zip(values, kept)):
                            if v in live:
                                ids[v] = rid if rid is not None else first + pos
        print(json.dumps({"rows": sorted([[v, rid] for v, rid in ids.items()])}))
        return
    if cmd == "write":
        from pyiceberg.expressions import EqualTo
        from pyiceberg.partitioning import PartitionField, PartitionSpec
        from pyiceberg.schema import Schema
        from pyiceberg.transforms import DayTransform
        from pyiceberg.types import DateType, DecimalType, LongType, NestedField, StringType

        schema = Schema(
            NestedField(1, "id", LongType(), required=False),
            NestedField(2, "cat", StringType(), required=False),
            NestedField(3, "amt", DecimalType(10, 2), required=False),
            NestedField(4, "day", DateType(), required=False),
        )
        spec = PartitionSpec(PartitionField(source_id=4, field_id=1000, transform=DayTransform(), name="day_day"))
        table = cat.create_table(name, schema=schema, partition_spec=spec)
        arrow_schema = schema.as_arrow()

        def batch(lo, hi):
            return pa.Table.from_pylist([
                {"id": i, "cat": ["a", "b", None][i % 3], "amt": decimal.Decimal(i) / 4, "day": datetime.date(2024, 1, 1 + i % 3)}
                for i in range(lo, hi)
            ], schema=arrow_schema)

        table.append(batch(0, 30))
        table.append(batch(30, 45))
        table.delete(EqualTo("cat", "b"))
        table = cat.load_table(name)
        names, rows = rows_of(table.scan().to_arrow())
        print(json.dumps({"names": names, "rows": rows, "snapshots": len(table.metadata.snapshots), "metadata": table.metadata_location}))
        return
    raise SystemExit("unknown command " + cmd)


if __name__ == "__main__":
    main()
