import assert from "node:assert/strict";
import { test } from "node:test";
import { columnGroupBytes, groupsAhead } from "../../../../../src/page/application/engine/budget/budget.js";
import { chunkBounds, clauseCanMatch } from "../../../../../src/page/application/engine/scan/pushdown.js";
import { fillColumns, loadMore } from "../../../../../src/page/infrastructure/sources/columns.js";
import { newTable, readDataset } from "../../../../../src/page/infrastructure/sources/dataset.js";
import {
  BLOCK_RECORDS, forEachRecord, indexDelimited, isDelimitedPath, overrideDelimitedType, parseAs, sniffDialect,
  sniffTypes, splitBlock, splitRecord, widenCandidate,
} from "../../../../../src/page/infrastructure/sources/delimited.js";
import { chunkFor } from "../../../../../src/page/infrastructure/workers/workers.js";

const enc = new TextEncoder();
/** A fileSource-shaped in-memory source, the same shape infrastructure/sources/dataset.js's fileSource() gives a real File. */
function memSrc(text, name = "t.csv") {
  const bytes = enc.encode(text);
  return { size: bytes.length, name, async read(a, b) { return bytes.subarray(a, b); } };
}
async function openCsv(text, name = "t.csv") {
  const dataset = await readDataset([{ src: memSrc(text, name), path: name }]);
  const table = newTable(dataset);
  await loadMore(dataset, table, Infinity);
  return { dataset, table };
}
const col = (table, name) => table.cols.find((c) => c.name === name);

test("isDelimitedPath: .csv/.tsv/.psv and their .gz, not a hidden or dotfile", () => {
  assert.equal(isDelimitedPath("orders.csv"), true);
  assert.equal(isDelimitedPath("orders.tsv"), true);
  assert.equal(isDelimitedPath("orders.psv.gz"), true);
  assert.equal(isDelimitedPath("orders.parquet"), false);
  assert.equal(isDelimitedPath(".orders.csv"), false);
  assert.equal(isDelimitedPath("_SUCCESS"), false);
});

test("sniffDialect: comma vs tab, and a header row detected from typed data below it", () => {
  const comma = sniffDialect(enc.encode("a,b,c\n1,2,3\n4,5,6\n"));
  assert.equal(comma.delimiter, 0x2c);
  assert.equal(comma.hasHeader, true);
  const tab = sniffDialect(enc.encode("a\tb\tc\n1\t2\t3\n"));
  assert.equal(tab.delimiter, 0x09);
  const noHeader = sniffDialect(enc.encode("1,2,3\n4,5,6\n7,8,9\n"));
  assert.equal(noHeader.hasHeader, false);
});

test("forEachRecord/splitRecord: quotes, an embedded comma, an embedded newline, a doubled (escaped) quote, CRLF, no trailing newline", () => {
  const bytes = enc.encode('a,"b, with a comma",c\r\n"line one\nline two",x,y\n"she said ""hi""",1,2\nlast,row,here');
  const recs = [];
  forEachRecord(bytes, 0, bytes.length, (s, e) => recs.push(splitRecord(bytes, s, e, 0x2c, 0x22)));
  assert.deepEqual(recs, [
    ["a", "b, with a comma", "c"],
    ["line one\nline two", "x", "y"],
    ['she said "hi"', "1", "2"],
    ["last", "row", "here"],
  ]);
});

test("a quote inside a field is text: rows between two of them in the same column are not swallowed", async () => {
  const text = "id\tpart\tqty\n" + ['1\tpipe 5" wide\t3', "2\tbolt\t4", "3\tnut\t5", '4\tpipe 6" wide\t6', "5\twasher\t7"].join("\n") + "\n";
  const { dataset, table } = await openCsv(text, "t.tsv");
  assert.equal(dataset.numRows, 5);
  assert.deepEqual(col(table, "id").rows, [1, 2, 3, 4, 5]);
  assert.deepEqual(col(table, "part").rows, ['pipe 5" wide', "bolt", "nut", 'pipe 6" wide', "washer"]);
});

test("a file written without quoting keeps every line as a row, its quotes as text; a field wrapped in a pair still loses them", async () => {
  const text = "id\tnote\tqty\n" + ['1\t"never closed\t3', "2\tplain\t4", '3\t"Best" of them\t5', '4\t"wrapped"\t6', '5\t"\t7'].join("\n") + "\n";
  const { dataset, table } = await openCsv(text, "t.tsv");
  assert.equal(dataset.numRows, 5);
  assert.deepEqual(col(table, "note").rows, ['"never closed', "plain", '"Best" of them', "wrapped", '"']);
  assert.deepEqual(col(table, "qty").rows, [3, 4, 5, 6, 7]);
  assert.match(dataset.reference.createdBy, /quotes read as text/);
});

test("a quoted file stays quoted: a delimiter and a newline inside quotes are data, in every row and in the header", async () => {
  const text = 'id,"name, full",note\n1,"Kim, A","two\nlines"\n2,"Lee, B","say ""hi"""\n';
  const { dataset, table } = await openCsv(text);
  assert.equal(dataset.numRows, 2);
  assert.deepEqual(col(table, "name, full").rows, ["Kim, A", "Lee, B"]);
  assert.deepEqual(col(table, "note").rows, ["two\nlines", 'say "hi"']);
  assert.doesNotMatch(dataset.reference.createdBy, /quotes read as text/);
});

test("CRLF: the last field of a block's last row carries no carriage return, so a date column stays one", async () => {
  const rows = Array.from({ length: BLOCK_RECORDS + 5 }, (_c, i) => i + ",2024-01-" + String(1 + (i % 28)).padStart(2, "0"));
  const { table } = await openCsv("id,day\r\n" + rows.join("\r\n") + "\r\n");
  assert.equal(col(table, "day").spec.sub, "date");
  assert.equal(col(table, "day").rows[BLOCK_RECORDS - 1], Date.UTC(2024, 0, 1 + ((BLOCK_RECORDS - 1) % 28)));
  assert.equal(table.rowsLoaded, BLOCK_RECORDS + 5);
});

test("splitBlock: only the fields asked for are made, the same text whichever way a record is cut (few columns, most of them, a quoted record, CRLF, text that is not ASCII)", () => {
  const rows = [["1", "서울 강남구", "a", "x", "10"], ["2", "tab-free", 'say "hi"', "y", "20"], ["3", "has, comma", "c", "z", "30"], ["4", "", "d", "", "40"]];
  const quote = (v) => (/[,"]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
  for (const nl of ["\n", "\r\n"]) {
    const bytes = enc.encode(rows.map((r) => r.map(quote).join(",")).join(nl) + nl);
    const dialect = { delimiter: 0x2c, quote: 0x22, quoted: true };
    const all = splitBlock(bytes, 0, bytes.length, dialect, null, 5);
    assert.equal(all.n, 4);
    for (let c = 0; c < 5; c++) assert.deepEqual(all.fields[c], rows.map((r) => r[c]));
    const few = splitBlock(bytes, 0, bytes.length, dialect, [4, 1], 5);
    assert.deepEqual(few.fields[1], rows.map((r) => r[1]));
    assert.deepEqual(few.fields[4], rows.map((r) => r[4]));
    assert.equal(few.fields[0], undefined);                 /* never made */
    /* a block with no quote in it at all: every line is a record */
    const plain = enc.encode(rows.map((r) => r.map((v) => v.replace(/[,"]/g, " ")).join(",")).join(nl));
    const p = splitBlock(plain, 0, plain.length, dialect, [0, 3], 5);
    assert.deepEqual([p.n, p.fields[0], p.fields[3]], [4, ["1", "2", "3", "4"], ["x", "y", "z", ""]]);
  }
});

test("the columns of one row-group read share one read and one split of the block, however many ask at once", async () => {
  const text = "a,b,c,d\n" + Array.from({ length: 50 }, (_c, i) => [i, i * 2, "t" + i, i % 3].join(",")).join("\n") + "\n";
  const src = memSrc(text);
  let reads = 0;
  const counted = { ...src, async read(a, b) { reads++; return src.read(a, b); } };
  const dataset = await readDataset([{ src: counted, path: "t.csv" }]);
  const table = newTable(dataset);
  reads = 0;
  await loadMore(dataset, table, Infinity);
  assert.equal(reads, 1);
  assert.deepEqual(col(table, "c").rows.slice(0, 2), ["t0", "t1"]);
  assert.deepEqual(col(table, "d").rows.slice(0, 4), [0, 1, 2, 0]);
});

test("indexing gives the page its turns and comes to the same index: the scan stops at a record's end and picks up at the next", async (t) => {
  /* quoted fields with a delimiter and a newline in them, CRLF, and a blank line now and then: every way a record can end */
  const rows = Array.from({ length: 3 * BLOCK_RECORDS + 77 }, (_c, i) => i + ',"name, ' + i + '",' + (i % 7 === 0 ? '"two\r\nlines"' : "one") + (i % 5000 === 4999 ? "\r\n" : ""));
  const text = "id,name,note\r\n" + rows.join("\r\n") + "\r\n";
  const whole = await indexDelimited(memSrc(text), "t.csv");
  /* a clock that says a frame has passed every time it is read: a turn is given at every chance there is */
  let now = 0, turns = 0;
  t.mock.method(performance, "now", () => (now += 100));
  t.mock.method(globalThis, "setTimeout", (fn) => { turns++; queueMicrotask(fn); });
  const sliced = await indexDelimited(memSrc(text), "t.csv");
  t.mock.restoreAll();
  assert.ok(turns > 10, "turns given: " + turns);
  assert.equal(sliced.recordCount, 3 * BLOCK_RECORDS + 77);
  assert.deepEqual([sliced.header, sliced.recordCount, sliced.blocks, sliced.dialect], [whole.header, whole.recordCount, whole.blocks, whole.dialect]);
  /* and a ragged row is still named by its line when the scan reached it in turns */
  now = 0;
  t.mock.method(performance, "now", () => (now += 100));
  t.mock.method(globalThis, "setTimeout", (fn) => queueMicrotask(fn));
  const bad = "a,b\n" + Array.from({ length: 5000 }, (_c, i) => (i === 4500 ? "x" : i + "," + i)).join("\n") + "\n";
  await assert.rejects(() => indexDelimited(memSrc(bad), "bad.csv"), /line 4502 has 1 field, the rest of the file has 2/);
});

test("a ragged row (wrong field count) is refused by name, not padded with nulls", async () => {
  const text = "a,b,c\n1,2,3\n4,5\n6,7,8\n";
  await assert.rejects(() => indexDelimited(memSrc(text), "bad.csv"), /line 3 has 2 fields, the rest of the file has 3/);
});

test("a blank line (a common trailing one, or one in the middle) is not treated as a row", async () => {
  const text = "a,b\n1,2\n\n3,4\n\n";
  const idx = await indexDelimited(memSrc(text), "t.csv");
  assert.equal(idx.recordCount, 2);
});

test("type sniffing: integer, double (widened from an integer column once a fraction appears), date, timestamp, boolean, and leading-zero stays text", async () => {
  const text = "id,amount,day,seen,active,code\n" +
    "1,10,2024-01-02,2024-01-02 09:00:00,true,007\n" +
    "2,10.5,2024-01-03,2024-01-03 10:30:00,false,042\n" +
    "3,11,2024-01-04,2024-01-04 11:00,true,099\n";
  const { table } = await openCsv(text);
  assert.equal(col(table, "id").spec.label, "integer");
  assert.equal(col(table, "amount").spec.label, "double");         /* 10, 10.5, 11 -- widened from integer */
  assert.equal(col(table, "day").spec.sub, "date");
  assert.equal(col(table, "seen").spec.sub, "timestamp");
  assert.equal(col(table, "active").spec.kind, "bool");
  assert.equal(col(table, "code").spec.kind, "string");            /* 007 etc.: a leading zero is never sniffed numeric */
});

test("a sniffed column's values decode to the real end-to-end rows a query would see", async () => {
  const text = "id,amount,day,active\n1,10,2024-01-02,true\n2,10.5,2024-01-03,false\n";
  const { table } = await openCsv(text);
  assert.deepEqual(col(table, "id").rows, [1, 2]);
  assert.deepEqual(col(table, "amount").rows, [10, 10.5]);
  assert.deepEqual(col(table, "day").rows, [Date.UTC(2024, 0, 2), Date.UTC(2024, 0, 3)]);
  assert.deepEqual(col(table, "active").rows, [true, false]);
});

test("more records than one block: every row loads, in order, across block boundaries", async () => {
  const rows = Array.from({ length: BLOCK_RECORDS + 50 }, (_c, i) => i + "," + (i * 2));
  const text = "a,b\n" + rows.join("\n") + "\n";
  const { dataset, table } = await openCsv(text);
  assert.equal(dataset.parts[0].meta.rowGroups.length, 2);         /* one full block, one partial */
  assert.equal(table.rowsLoaded, BLOCK_RECORDS + 50);
  assert.equal(col(table, "a").rows[0], 0);
  assert.equal(col(table, "a").rows[BLOCK_RECORDS + 49], BLOCK_RECORDS + 49);
  assert.equal(col(table, "b").rows[BLOCK_RECORDS + 49], (BLOCK_RECORDS + 49) * 2);
});

test("Hive partition columns from the path apply to a CSV folder exactly as they do to parquet", async () => {
  const a = { src: memSrc("id,amount\n1,10\n2,20\n"), path: "year=2024/part-0.csv" };
  const b = { src: memSrc("id,amount\n3,30\n"), path: "year=2025/part-0.csv" };
  const dataset = await readDataset([a, b]);
  const table = newTable(dataset);
  await loadMore(dataset, table, Infinity);
  assert.equal(dataset.partitionCols.length, 1);
  assert.equal(dataset.partitionCols[0].name, "year");
  const years = col(table, "year").rows;
  assert.deepEqual(years, [2024, 2024, 2025]);
});

test("a column present in only some files reads as null for the files missing it, and a widened type spans all of them", async () => {
  const a = { src: memSrc("id,amount\n1,10\n2,20\n"), path: "a.csv" };
  const b = { src: memSrc("id,amount,note\n3,30.5,hi\n"), path: "b.csv" };
  const dataset = await readDataset([a, b]);
  const table = newTable(dataset);
  await loadMore(dataset, table, Infinity);
  assert.equal(col(table, "amount").spec.label, "double");         /* 10, 20 (int) widened with 30.5 (double) across files */
  assert.deepEqual(col(table, "amount").rows, [10, 20, 30.5]);
  assert.deepEqual(col(table, "note").rows, [null, null, "hi"]);
});

test("opening a mix of parquet and delimited paths is refused by name", async () => {
  await assert.rejects(
    () => readDataset([{ src: memSrc("a,b\n1,2\n"), path: "x.csv" }, { src: memSrc("x", "y.parquet"), path: "y.parquet" }]),
    /mixes parquet and CSV\/TSV/,
  );
});

test("widenCandidate: integer+double widens to double, date+timestamp widens to timestamp, anything else falls back to text rather than refusing", () => {
  const int_ = { kind: "integer", seen: 1, sample: [] }, dbl = { kind: "double", seen: 1, sample: [] };
  assert.equal(widenCandidate(int_, dbl).kind, "double");
  const date = { kind: "date", seen: 1, sample: [] }, ts = { kind: "timestamp", seen: 1, sample: [] };
  assert.equal(widenCandidate(date, ts).kind, "timestamp");
  const bool = { kind: "bool", seen: 1, sample: [] };
  assert.equal(widenCandidate(bool, int_).kind, "string");
});

test("parseAs: never throws on a bad value, returns null instead (an override target, not a crash)", () => {
  assert.equal(parseAs("integer", "not a number"), null);
  assert.equal(parseAs("date", "not a date"), null);
  assert.equal(parseAs("timestamp", ""), null);
  assert.equal(parseAs("bool", "yes"), null);            /* only true/false are recognised */
});

test("sniffTypes samples spread through the file, not just the first block", async () => {
  /* a column that is pure integers for the first BLOCK_RECORDS rows and only turns fractional after -- the
     spread sample (the block design) should still see it and widen to double, not just the first block */
  const rows = [];
  for (let i = 0; i < BLOCK_RECORDS + 10; i++) rows.push(i < BLOCK_RECORDS ? String(i) : (i + 0.5).toString());
  const text = "a\n" + rows.join("\n") + "\n";
  const idx = await indexDelimited(memSrc(text), "t.csv");
  const [cand] = await sniffTypes(idx);
  assert.equal(cand.kind, "double");
});

test("application/engine/budget/budget.js works over a delimited dataset unmodified: a real, non-zero, non-crashing estimate", async () => {
  const text = "id,amount,note\n" + Array.from({ length: 500 }, (_c, i) => i + "," + i * 2 + ",text " + i).join("\n") + "\n";
  const { dataset, table } = await openCsv(text);
  const groups = groupsAhead(dataset, table, Infinity);
  assert.equal(groups.length, 0);                 /* loadMore(Infinity) already read everything */
  const part = dataset.parts[0], rg = part.meta.rowGroups[0];
  const bytes = columnGroupBytes(part, rg, col(table, "note"), rg.numRows);
  assert.ok(bytes > 0);
});

test("application/engine/scan/pushdown.js earns real per-block statistics under STATS_LIMIT_BYTES and narrows for real; above it (or once an override clears them) it reads every block, correctly, not guessing", async () => {
  const text = "id,amount,note\n" + Array.from({ length: 500 }, (_c, i) => i + "," + i * 2 + ",text " + i).join("\n") + "\n";
  const { dataset, table } = await openCsv(text);
  const part = dataset.parts[0], rg = part.meta.rowGroups[0];
  const amountKey = col(table, "amount").key;
  const chunk = chunkFor(rg, amountKey);
  const leaf = part.leafByPath.get(amountKey);
  const spec = col(table, "amount").spec;
  assert.deepEqual(chunk.meta.statistics, { min: 0, max: 998, nullCount: 0 });     /* amount is i*2 for i in 0..499 */
  const b = chunkBounds(chunk, leaf, spec);
  assert.deepEqual(b, { lo: 0, hi: 998, nulls: 0, values: 500 });
  assert.equal(clauseCanMatch({ pred: "eq", value: "999999" }, spec, b), false);   /* out of [0, 998]: really ruled out */
  assert.equal(clauseCanMatch({ pred: "eq", value: "500" }, spec, b), true);       /* inside the range: still might match */

  const overCi = table.cols.findIndex((c) => c.key === amountKey);
  overrideDelimitedType(dataset, table, overCi, "string");
  assert.equal(chunk.meta.statistics, null);                                      /* stale under the old type -- cleared, not left wrong */
  assert.equal(chunkBounds(chunk, leaf, table.cols[overCi].spec), null);
  assert.equal(clauseCanMatch({ pred: "eq", value: "999999" }, table.cols[overCi].spec, { lo: null, hi: null, nulls: 0, values: rg.numRows }), true);
});

test(".csv.gz decompresses whole into memory and reads like any other CSV", async () => {
  const { gzipDecompress } = await import("../../../../../src/page/infrastructure/parquet/codecs.js");
  const text = "id,amount\n1,10\n2,20\n";
  const gz = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const gzBytes = new Uint8Array(gz);
  const src = { size: gzBytes.length, name: "t.csv.gz", async read(a, b) { return gzBytes.subarray(a, b); } };
  const idx = await indexDelimited(src, "t.csv.gz");
  assert.deepEqual(idx.header, ["id", "amount"]);
  assert.equal(idx.recordCount, 2);
  assert.deepEqual(await gzipDecompress(gzBytes), await gzipDecompress(gzBytes));   /* the same decoder path indexDelimited uses, exercised directly too */
});

test("loading only some columns (table.need) parses only those, and catching a skipped one up later reads it correctly", async () => {
  const text = "a,b,c\n" + Array.from({ length: 30 }, (_c, i) => i + "," + i * 2 + "," + i * 3).join("\n") + "\n";
  const dataset = await readDataset([{ src: memSrc(text), path: "t.csv" }]);
  const table = newTable(dataset);
  const ai = table.cols.findIndex((c) => c.name === "a");
  table.need = new Set([ai]);
  await loadMore(dataset, table, Infinity);
  assert.deepEqual(col(table, "a").rows.slice(0, 3), [0, 1, 2]);
  assert.deepEqual(col(table, "b").rows, []);          /* not asked for: never decoded */
  assert.deepEqual(col(table, "c").rows, []);
  const bi = table.cols.findIndex((c) => c.name === "b");
  await fillColumns(dataset, table, [bi]);
  assert.deepEqual(col(table, "b").rows.slice(0, 3), [0, 2, 4]);
  assert.deepEqual(col(table, "c").rows, []);          /* still never asked for */
});

test("overrideDelimitedType: a person's correction re-decodes what was already loaded, under the new type, everywhere the column's spec is read from", async () => {
  const text = "id,code\n1,007\n2,042\n3,099\n";       /* code sniffs as text: a leading zero never sniffs numeric */
  const { table, dataset } = await openCsv(text);
  const ci = table.cols.findIndex((c) => c.name === "code");
  assert.equal(col(table, "code").spec.label, "string");
  assert.deepEqual(col(table, "code").rows, ["007", "042", "099"]);

  const hadRows = overrideDelimitedType(dataset, table, ci, "integer");
  assert.equal(hadRows, true);
  assert.equal(col(table, "code").spec.label, "integer");            /* the same spec object every part's leaf already points at */
  assert.deepEqual(col(table, "code").rows, []);                     /* cleared -- stale under the old type */
  await fillColumns(dataset, table, [ci]);
  assert.deepEqual(col(table, "code").rows, [7, 42, 99]);            /* re-decoded under the new type */

  /* a value that doesn't fit the override reads as null, not a crash or a guess */
  const { table: t2, dataset: d2 } = await openCsv("v\nhello\n1\n2\n");
  const vi = t2.cols.findIndex((c) => c.name === "v");
  overrideDelimitedType(d2, t2, vi, "integer");
  await fillColumns(d2, t2, [vi]);
  assert.deepEqual(col(t2, "v").rows, [null, 1, 2]);

  /* overriding a column with nothing loaded yet is a no-op on the rows -- nothing to re-decode */
  const { table: t3, dataset: d3 } = await openCsv("a\n1\n2\n");
  t3.cols[0].rows = []; t3.cols[0].filled = 0; t3.reads = [];         /* as if never read */
  assert.equal(overrideDelimitedType(d3, t3, 0, "double"), false);
});
