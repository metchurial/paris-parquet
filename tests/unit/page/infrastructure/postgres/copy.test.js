import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PgBatchBuilder, PgCopyBinaryReader, PgCopyBinaryWriter, pgNumericBinary } from "../../../../../src/page/infrastructure/postgres/index.js";
import { pgRowsOf } from "../../../../support/postgres-text.mjs";

/* captured from PostgreSQL 18.6:
   COPY (SELECT g::int4 AS i, CASE WHEN g = 2 THEN NULL ELSE 'v' || g END AS t, (g * -1.25)::numeric AS n,
   '2024-01-01'::date + g AS d FROM generate_series(1, 3) g) TO STDOUT (FORMAT binary) */
const CAPTURED = Buffer.from(
  "UEdDT1BZCv8NCgAAAAAAAAAAAAAEAAAABAAAAAEAAAACdjEAAAAMAAIAAEAAAAIAAQnEAAAABAAAIj8ABAAAAAQAAAAC/////wAAAAwAAgAAQAAAAgACE4gAAAAEAAAiQAAEAAAABAAAAAMAAAACdjMAAAAMAAIAAEAAAAIAAx1MAAAABAAAIkH//w==",
  "base64",
);
const FIELDS = [["i", 23], ["t", 25], ["n", 1700], ["d", 1082]].map(([name, oid]) => ({ name, oid, tableOid: 0, column: 0, size: 0, typmod: -1 }));
const WANT = [["1", "v1", "-1.25", "2024-01-02"], ["2", null, "-2.50", "2024-01-03"], ["3", "v3", "-3.75", "2024-01-04"]];

function decode(chunks, batchRows) {
  const batches = [];
  const reader = new PgCopyBinaryReader(new PgBatchBuilder(FIELDS, [1, 1, 1, 1], { batchRows }), (b) => batches.push(b));
  for (const c of chunks) reader.push(new Uint8Array(c));
  reader.end();
  return batches;
}

describe("postgres COPY binary", () => {
  it("decodes a captured COPY into the rows psql prints", () => {
    const batches = decode([CAPTURED]);
    assert.equal(batches.length, 1);
    assert.deepEqual(pgRowsOf(batches), WANT);
    assert.equal(batches[0].columns[1].nulls, 1);
    assert.deepEqual(Array.from(batches[0].columns[1].validity), [0b101]);
  });

  it("decodes the same rows wherever the CopyData messages cut the stream", () => {
    for (let cut = 1; cut < CAPTURED.length; cut++) {
      assert.deepEqual(pgRowsOf(decode([CAPTURED.subarray(0, cut), CAPTURED.subarray(cut)])), WANT, "cut at " + cut);
    }
  });

  it("hands out full batches as they fill", () => {
    assert.deepEqual(decode([CAPTURED], 2).map((b) => b.rowCount), [2, 1]);
  });

  it("refuses data without the signature, and data that ends before its trailer", () => {
    assert.throws(() => decode([Buffer.from("not a copy stream at all")]), /signature/);
    assert.throws(() => decode([CAPTURED.subarray(0, CAPTURED.length - 2)]), /without its trailer/);
  });
});

describe("postgres COPY binary, written (P12, decision 3)", () => {
  const day = 86400000;
  it("writes the page's values as the bytes PostgreSQL 18 writes for the same rows, header and trailer included", () => {
    const w = new PgCopyBinaryWriter(["int4", "text", "numeric", "date"], ["i", "t", "n", "d"]);
    const first = Buffer.from(w.rowsOf([[1], ["v1"], ["-1.25"], [Date.UTC(2024, 0, 2)]], 1));
    const rest = Buffer.from(w.rowsOf([[2, 3], [null, "v3"], ["-2.50", "-3.75"], [Date.UTC(2024, 0, 3), Date.UTC(2024, 0, 4)]], 2));
    const end = Buffer.from(w.end());
    assert.deepEqual(Buffer.concat([first, rest, end]), CAPTURED);
    assert.equal(w.rows, 3);
    assert.deepEqual(pgRowsOf(decode([Buffer.concat([first, rest, end])])), WANT, "and they read back as psql prints them");
  });

  it("writes numeric's binary form from any decimal text, as PostgreSQL keeps it: weight, sign, display scale, base-10000 digits", () => {
    const parts = (v) => {
      const b = Buffer.from(pgNumericBinary(v));
      const n = b.readInt16BE(0);
      return { weight: b.readInt16BE(2), sign: b.readUInt16BE(4), dscale: b.readInt16BE(6), digits: Array.from({ length: n }, (_x, i) => b.readInt16BE(8 + 2 * i)) };
    };
    assert.deepEqual(parts("0"), { weight: 0, sign: 0, dscale: 0, digits: [] });
    assert.deepEqual(parts("0.000"), { weight: 0, sign: 0, dscale: 3, digits: [] });
    assert.deepEqual(parts("123.45"), { weight: 0, sign: 0, dscale: 2, digits: [123, 4500] });
    assert.deepEqual(parts("-0.0001"), { weight: -1, sign: 0x4000, dscale: 4, digits: [1] });
    assert.deepEqual(parts("10000"), { weight: 1, sign: 0, dscale: 0, digits: [1] });
    assert.deepEqual(parts("123456789.000000001"), { weight: 2, sign: 0, dscale: 9, digits: [1, 2345, 6789, 0, 0, 1000] });
    assert.deepEqual(parts("1.5e3"), parts("1500"));
    assert.deepEqual(parts(2.5e-7), parts("0.00000025"));
    assert.equal(parts("NaN").sign, 0xc000);
    assert.equal(parts("Infinity").sign, 0xd000);
    assert.equal(parts("-Infinity").sign, 0xf000);
    assert.throws(() => pgNumericBinary("12a"), /not a number/);
  });

  it("writes every type it maps, and refuses a value that does not fit, naming the row and the column", () => {
    const w = new PgCopyBinaryWriter(["bool", "int2", "int8", "float4", "float8", "bytea", "time", "timestamp", "timestamptz", "interval"]);
    const bytes = Buffer.from(w.rowsOf([[true], [-2], [2n ** 62n], [1.5], [-0.25], [new Uint8Array([0, 255])], [day / 2], [0], [Infinity], [{ months: 1, days: 2, ms: 3.5 }]], 1));
    let p = 19 + 2;
    const field = () => { const n = bytes.readInt32BE(p); const out = bytes.subarray(p + 4, p + 4 + n); p += 4 + n; return out; };
    assert.equal(field()[0], 1);
    assert.equal(field().readInt16BE(0), -2);
    assert.equal(field().readBigInt64BE(0), 2n ** 62n);
    assert.equal(field().readFloatBE(0), 1.5);
    assert.equal(field().readDoubleBE(0), -0.25);
    assert.deepEqual(Array.from(field()), [0, 255]);
    assert.equal(field().readBigInt64BE(0), 43200000000n, "noon, in microseconds");
    assert.equal(field().readBigInt64BE(0), -946684800000000n, "1970-01-01, from 2000-01-01");
    assert.equal(field().readBigInt64BE(0), 2n ** 63n - 1n, "infinity");
    const iv = field();
    assert.deepEqual([iv.readBigInt64BE(0), iv.readInt32BE(8), iv.readInt32BE(12)], [3500n, 2, 1]);
    const ints = new PgCopyBinaryWriter(["int4"], ["qty"]);
    assert.throws(() => ints.rowsOf([[1, 2 ** 31]], 2), /row 2, qty: not a whole number in the column's range: 2147483648/);
    assert.throws(() => new PgCopyBinaryWriter(["text"], ["label"]).rowsOf([["a\u0000b"]], 1), /row 1, label: text holds a NUL character/);
    assert.throws(() => new PgCopyBinaryWriter(["json"]), /no writer for the type json/);
  });
});
