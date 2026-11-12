// CSV/TSV as a second data source: dialect sniffing, a quote-aware record/block index
// (the counterpart of readFooter/thrift.js's footer parse), type sniffing to a typeSpec-shaped
// result, per-block statistics for pushdown, a type-override for a person's correction, and a
// dataset builder that produces the exact object shape readDataset()/newTable() already consume
// for parquet -- so infrastructure/sources/columns.js's loadMore/fillColumns and application/engine/budget/budget.js's cost math work over a
// delimited dataset unmodified, and application/engine/scan/pushdown.js needs only one small, gated branch (chunkBounds).
// See docs/csv-delimited-source.md (the spike) for the block-size choice this uses.
//
// Bounded memory: a plain (non-gzip) source is never held whole in memory after it is indexed --
// blockFields/computeBlockStats read only the block they need, by byte range, from part.src.
// A .gz source is the one exception (see readDelimitedDataset): once decompressed there is no
// offset back into the original compressed bytes to read a range from again, so it is kept.
//
// What is NOT here, deliberately: worker offload (infrastructure/workers/workers.js turns it off for a delimited column
// -- the scan is decode-then-slice, not page decode, and is not yet worth a dedicated worker
// path).

import { gzipDecompress, utcFromParts, utf8 } from "../parquet/index.js";
import { buildPartitionCols, hivePartition } from "./dataset.js";

export const DELIMITED_EXT = /\.(csv|tsv|psv)(\.gz)?$/i;
export function isDelimitedPath(path) {
  const name = path.split("/").pop();
  if (!name || name[0] === "." || name[0] === "_") return false;
  return DELIMITED_EXT.test(name);
}
export const isGzPath = (path) => /\.gz$/i.test(path);

/** Records every N of these, matching the spike's measured recommendation. */
export const BLOCK_RECORDS = 10000;
/** Above this, a compressed delimited file is refused rather than decompressed whole into memory. */
export const GZ_LIMIT_BYTES = 512 * 1024 * 1024;
/** Above this, per-block statistics are not computed: earning them is a second full-file scan, and this
    number is a conservative judgment call, not a measured one: the spike measured the record scan, not
    this increment. */
export const STATS_LIMIT_BYTES = 100 * 1024 * 1024;

const QUOTE = 0x22, CR = 0x0d, LF = 0x0a;
/**
 * Indexing a file and earning its statistics touch every byte of it on the page's own thread. They give the page a
 * turn whenever a stretch has run for about a frame, so the progress popup is drawn and Cancel is heard while a big
 * file opens, rather than the page standing still until it has.
 */
const TURN_MS = 12;
let turnFrom = 0;
async function giveTurn() {
  if (performance.now() - turnFrom < TURN_MS) return;
  await new Promise((resolve) => setTimeout(resolve, 0));
  turnFrom = performance.now();
}
const DELIM_CANDIDATES = [0x2c /* , */, 0x09 /* tab */, 0x3b /* ; */, 0x7c /* | */];

/** Byte offsets of up to `max` newline-terminated lines from `start`, for sniffing a sample. */
function sampleLines(bytes, start, max) {
  const lines = [];
  let i = start, lineStart = start, inQuotes = false;
  while (i < bytes.length && lines.length < max) {
    const c = bytes[i];
    if (c === QUOTE) { inQuotes = !inQuotes; i++; continue; }
    if (c === LF && !inQuotes) {
      const end = i > lineStart && bytes[i - 1] === CR ? i - 1 : i;
      lines.push({ start: lineStart, end });
      lineStart = i + 1;
    }
    i++;
  }
  if (lineStart < bytes.length && lines.length < max) lines.push({ start: lineStart, end: bytes.length });
  return lines;
}
/** How many unquoted occurrences of `delim` sit in [start, end). */
function countUnquoted(bytes, start, end, delim) {
  let n = 0, inQuotes = false;
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    if (c === QUOTE) inQuotes = !inQuotes;
    else if (c === delim && !inQuotes) n++;
  }
  return n;
}
/** A value that looks like a number (int or float, no thousands separator) or an ISO date/timestamp. */
function looksTyped(s) {
  return /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s) || /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?Z?$/.test(s);
}
/**
 * Delimiter, quote/escape convention, line ending, BOM and header presence, from a leading
 * sample. Header: for each column that looks numeric/date-shaped across the sample rows, does
 * the first row's value NOT look that way -- the classic sniff (Python's csv.Sniffer does the
 * same comparison). With no typed-looking column to go on, default to "has a header": most CSV
 * does, and a wrong guess here just means the header text becomes a String data row.
 */
export function sniffDialect(bytes) {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const start = bom ? 3 : 0;
  const lines = sampleLines(bytes, start, 64);
  let delimiter = DELIM_CANDIDATES[0], bestScore = -1;
  for (const d of DELIM_CANDIDATES) {
    const counts = lines.map((l) => countUnquoted(bytes, l.start, l.end, d));
    if (!counts.length || counts[0] === 0) continue;
    const consistent = counts.filter((c) => c === counts[0]).length;
    const score = consistent * 1000 + counts[0];
    if (score > bestScore) { bestScore = score; delimiter = d; }
  }
  let crlf = false;
  for (let i = start; i < bytes.length; i++) { if (bytes[i] === LF) { crlf = i > start && bytes[i - 1] === CR; break; } }
  const dialect = { delimiter, quote: QUOTE, quoted: true, newline: crlf ? "\r\n" : "\n", bom, hasHeader: true };
  dialect.hasHeader = sniffHeader(bytes, dialect);
  return dialect;
}
/** Whether the first record is a header, from the first records read the way `dialect` reads them (so a quote means here what it will mean to the scan). */
function sniffHeader(bytes, dialect) {
  const rows = [];
  forEachRecord(bytes, dialect.bom ? 3 : 0, bytes.length, (s, e) => {
    if (e > s) rows.push(splitRecord(bytes, s, e, dialect.delimiter, dialect.quote, dialect.quoted));
    return rows.length < 64;
  }, dialect);
  let hasHeader = true;
  if (rows.length > 2) {
    const cols = Math.max(...rows.map((r) => r.length));
    let typedCols = 0, headerMismatches = 0;
    for (let ci = 0; ci < cols; ci++) {
      const dataVals = rows.slice(1).map((r) => r[ci]).filter((v) => v !== undefined && v !== "");
      if (dataVals.length < 2) continue;
      const typedShare = dataVals.filter(looksTyped).length / dataVals.length;
      if (typedShare < 0.8) continue;
      typedCols++;
      const headerVal = rows[0][ci];
      if (headerVal !== undefined && headerVal !== "" && !looksTyped(headerVal)) headerMismatches++;
    }
    if (typedCols > 0) hasHeader = headerMismatches / typedCols >= 0.5;
  }
  return hasHeader;
}

/** What forEachRecord reads by when it is given no dialect: comma-separated, quoted. */
const QUOTED_COMMA = { delimiter: 0x2c, quote: QUOTE, quoted: true };
/**
 * From the opening quote at `i`, the index just past the quote that closes it (or `end` when none does):
 * a doubled quote inside is an escaped one, not the close.
 */
function pastQuoted(bytes, i, end, quote) {
  i++;
  for (;;) {
    while (i < end && bytes[i] !== quote) i++;
    if (i + 1 < end && bytes[i + 1] === quote) { i += 2; continue; }
    return i < end ? i + 1 : end;
  }
}
/**
 * Record boundaries in [start, end): `onRecord(recStart, recEnd)` for every complete record found,
 * stopping early if it returns `false`. With `dialect.quoted`, a quote that opens a field holds
 * everything up to its closing quote, newlines included, and a doubled quote is an escaped one. A
 * quote anywhere else in a field is data (5" pipe), and with `quoted` off every quote is: each line
 * is a record. Shared by the index pass and a block read, so the rule is written once.
 */
export function forEachRecord(bytes, start, end, onRecord, dialect = QUOTED_COMMA) {
  const { delimiter, quote, quoted } = dialect;
  let recStart = start, i = start, fieldStart = true;
  while (i < end) {
    const c = bytes[i];
    if (fieldStart && quoted && c === quote) { i = pastQuoted(bytes, i, end, quote); fieldStart = false; continue; }
    if (c === LF) {
      const recEnd = i > recStart && bytes[i - 1] === CR ? i - 1 : i;
      if (onRecord(recStart, recEnd) === false) return;
      recStart = i + 1;
      fieldStart = true;
    } else fieldStart = c === delimiter;
    i++;
  }
  /* a range that stops before its last newline (a block of a CRLF file ends on the CR) */
  if (recStart < end) onRecord(recStart, bytes[end - 1] === CR ? end - 1 : end);
}
/** One field's text: a field wrapped in a pair of quotes loses them and has its doubled quotes unescaped; any other is read as it is written. */
function fieldValue(bytes, s, e, quote) {
  if (e - s >= 2 && bytes[s] === quote && bytes[e - 1] === quote) {
    let doubled = false, wrapped = true;
    for (let i = s + 1; i < e - 1; i++) {
      if (bytes[i] !== quote) continue;
      if (i + 1 < e - 1 && bytes[i + 1] === quote) { doubled = true; i++; } else { wrapped = false; break; }
    }
    if (wrapped) {
      const raw = utf8.decode(bytes.subarray(s + 1, e - 1));
      return doubled ? raw.replace(/""/g, '"') : raw;
    }
  }
  return utf8.decode(bytes.subarray(s, e));
}
/**
 * One record's fields. `delimiter` and `quote` are byte codes; `quoted` is the dialect's (see
 * forEachRecord). Nothing in a field is dropped: text after a closing quote, or a quote that never
 * closes, leaves the field as it is written rather than throwing -- a refused file helps no one.
 */
export function splitRecord(bytes, start, end, delimiter, quote = QUOTE, quoted = true) {
  const fields = [];
  let i = start;
  for (;;) {
    const s = i;
    if (quoted && i < end && bytes[i] === quote) i = pastQuoted(bytes, i, end, quote);
    while (i < end && bytes[i] !== delimiter) i++;
    fields.push(fieldValue(bytes, s, i, quote));
    if (i >= end) break;
    i++;                                /* past the delimiter */
  }
  return fields;
}

/**
 * One file's records, block-indexed. Reads the whole file into memory once (decompressing a
 * `.gz` first, refused above GZ_LIMIT_BYTES since it cannot be range-read) -- the index
 * pass has to touch every byte regardless. `header` is the field-name row, or null when
 * the dialect sniff found none.
 *
 * Whether a quote can hold a delimiter or a newline is the file's to say, and it is asked here:
 * read as quoted first, and kept that way when every row has the same fields and every quoted field
 * closes where its field ends. A file that fails that but whose lines all split into the same
 * fields on the delimiter alone was written without quoting (most TSV exports), and its quotes are
 * text: read the other way, a quote in one row would swallow the rows down to the next one.
 */
export async function indexDelimited(src, path) {
  let bytes = await src.read(0, src.size);
  if (isGzPath(path)) {
    if (src.size > GZ_LIMIT_BYTES) {
      throw new Error(path + " is compressed and " + Math.round(src.size / 1048576) +
        " MB -- too large to decompress whole into memory (limit " + Math.round(GZ_LIMIT_BYTES / 1048576) + " MB).");
    }
    bytes = await gzipDecompress(bytes);
  }
  const dialect = sniffDialect(bytes);
  turnFrom = performance.now();
  const scan = await scanRecords(bytes, dialect, path);
  if (scan.ragged || scan.loose) {
    const plain = { ...dialect, quoted: false };
    plain.hasHeader = sniffHeader(bytes, plain);
    const lines = await scanRecords(bytes, plain, path);
    if (!lines.ragged && lines.header.length > 1) return { bytes, dialect: plain, ...lines };
  }
  if (scan.ragged) throw scan.ragged;
  return { bytes, dialect, ...scan };
}
/**
 * The header, the block index and the row count of `bytes` read by `dialect`. `ragged` is the error
 * for the first row whose field count differs (the scan stops there); `loose` says a quoted field
 * did not close where its field ends.
 */
async function scanRecords(bytes, dialect, path) {
  const start = dialect.bom ? 3 : 0;
  const shape = { loose: false };
  let header = null, dataStart = start, headerLine = null;
  forEachRecord(bytes, start, bytes.length, (s, e) => { headerLine = { s, e }; return false; }, dialect);
  if (dialect.hasHeader && headerLine) {
    header = splitRecord(bytes, headerLine.s, headerLine.e, dialect.delimiter, dialect.quote, dialect.quoted);
    dataStart = headerLine.e < bytes.length ? headerLine.e + (bytes[headerLine.e] === CR ? 2 : 1) : bytes.length;
  }
  const blocks = [];
  let blockStart = dataStart, inBlock = 0, colCount = header ? header.length : 0, recordCount = 0, lineNo = header ? 1 : 0;
  let ragged = null;
  /* the scan stops at a record's end when a turn is due and picks up at the next record: `from`, or -1 when it is done */
  for (let from = dataStart; from >= 0;) {
    const at = from;
    from = -1;
    forEachRecord(bytes, at, bytes.length, (s, e) => {
      lineNo++;
      if (e === s) return;                    /* a blank line (common as a trailing one) is not a row */
      if (inBlock === 0) blockStart = s;
      inBlock++; recordCount++;
      const n = fieldCount(bytes, s, e, dialect, shape);
      if (!colCount) colCount = n;
      else if (n !== colCount) {
        ragged = new Error(path + ": line " + lineNo + " has " + n + " field" + (n === 1 ? "" : "s") +
          ", the rest of the file has " + colCount + ".");
        return false;
      }
      if (inBlock === BLOCK_RECORDS) { blocks.push({ offset: blockStart, end: e + 1, records: inBlock }); inBlock = 0; }
      if ((recordCount & 2047) === 0 && performance.now() - turnFrom >= TURN_MS) { from = bytes[e] === CR ? e + 2 : e + 1; return false; }
    }, dialect);
    if (from >= 0) await giveTurn();
  }
  if (inBlock > 0) blocks.push({ offset: blockStart, end: bytes.length, records: inBlock });
  if (!header) header = Array.from({ length: colCount }, (_c, i) => "col" + (i + 1));
  return { header, dataStart, blocks, recordCount, ragged, loose: shape.loose };
}
/** How many fields one record splits into, without building the field strings -- cheap enough to run on every record during indexing to catch a ragged row (refused rather than half-applied). Sets `shape.loose` when a quoted field is followed by more text before its delimiter, or never closes. */
function fieldCount(bytes, start, end, dialect, shape) {
  const { delimiter, quote, quoted } = dialect;
  let n = 1, i = start;
  for (;;) {
    if (quoted && i < end && bytes[i] === quote) {
      const open = i;
      i = pastQuoted(bytes, i, end, quote);
      if (i - 1 === open || bytes[i - 1] !== quote || (i < end && bytes[i] !== delimiter)) shape.loose = true;
    }
    while (i < end && bytes[i] !== delimiter) i++;
    if (i >= end) return n;
    n++; i++;
  }
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TS = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?Z?$/;
const INT_RE = /^-?\d+$/;
const FLOAT_RE = /^-?\d+\.\d+([eE][+-]?\d+)?$|^-?\d+[eE][+-]?\d+$/;

/** Starting state: no evidence yet, everything still possible. */
function freshCandidate() { return { kind: null, seen: 0, sample: [] }; }
/** Folds one field value into a column's running candidate. Empty string is null: no evidence either way. */
function foldValue(cand, v) {
  if (v === "" || v == null) return cand;
  cand.seen++;
  if (cand.sample.length < 8) cand.sample.push(v);
  if (cand.kind === "string") return cand;                    /* already given up: nothing narrows it back */
  if (cand.kind === null) {
    if (/^(true|false)$/i.test(v)) { cand.kind = "bool"; return cand; }
    if (/^0\d/.test(v)) { cand.kind = "string"; return cand; }       /* leading zero: never a number, would lose it */
    if (INT_RE.test(v)) { cand.kind = "integer"; return cand; }
    if (FLOAT_RE.test(v)) { cand.kind = "double"; return cand; }
    if (ISO_DATE.test(v)) { cand.kind = "date"; return cand; }
    if (ISO_TS.test(v)) { cand.kind = "timestamp"; return cand; }
    cand.kind = "string";
    return cand;
  }
  if (cand.kind === "bool") { if (!/^(true|false)$/i.test(v)) cand.kind = "string"; return cand; }
  if (cand.kind === "integer") {
    if (/^0\d/.test(v) || (!INT_RE.test(v) && !FLOAT_RE.test(v))) { cand.kind = "string"; return cand; }
    if (!INT_RE.test(v)) cand.kind = "double";
    return cand;
  }
  if (cand.kind === "double") { if (!INT_RE.test(v) && !FLOAT_RE.test(v)) cand.kind = "string"; return cand; }
  if (cand.kind === "date") {
    if (ISO_DATE.test(v)) return cand;
    if (ISO_TS.test(v)) { cand.kind = "timestamp"; return cand; }
    cand.kind = "string";
    return cand;
  }
  if (cand.kind === "timestamp") { if (!ISO_TS.test(v) && !ISO_DATE.test(v)) cand.kind = "string"; return cand; }
  return cand;
}
/** Two files' (or two samples') candidates for the same column, combined by widening, never conflict-refused --
    text is always a safe common supertype, so a name reused for unrelated data just reads as text. */
export function widenCandidate(a, b) {
  if (!a || !a.kind) return b;
  if (!b || !b.kind) return a;
  if (a.kind === b.kind) return { kind: a.kind, seen: a.seen + b.seen, sample: a.sample.concat(b.sample).slice(0, 8) };
  const pair = [a.kind, b.kind].sort().join("/");
  const kind =
    pair === "double/integer" ? "double" :
    pair === "date/timestamp" ? "timestamp" :
    "string";
  return { kind, seen: a.seen + b.seen, sample: a.sample.concat(b.sample).slice(0, 8) };
}
/** Parses one field's text as `kind` already decided; called both while sniffing evidence and while decoding a block, so the two never disagree. Never throws: a value that does not fit is null, the same as empty. */
export function parseAs(kind, v) {
  if (v === "" || v == null) return null;
  switch (kind) {
    case "bool": return /^true$/i.test(v) ? true : /^false$/i.test(v) ? false : null;
    case "integer": { const n = +v; return Number.isSafeInteger(n) ? n : Number.isFinite(n) ? n : null; }
    case "double": { const n = +v; return Number.isFinite(n) ? n : null; }
    case "date": { const m = ISO_DATE.exec(v); return m ? utcFromParts(+m[1], +m[2] - 1, +m[3]) : null; }
    case "timestamp": {
      const m = ISO_TS.exec(v);
      if (!m) return null;
      return utcFromParts(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0, m[7] ? +(m[7] + "000").slice(0, 3) : 0);
    }
    default: return v;
  }
}
/** Every kind `parseAs`/`foldValue` know, in the order offered as an override. */
export const DELIMITED_KINDS = ["string", "integer", "double", "bool", "date", "timestamp"];
/** The typeSpec-shaped spec for one of DELIMITED_KINDS. `convert` is the identity: a block read already parses text to its final form, so nothing is left to convert at decode time (unlike parquet, where convert turns a decoded physical value into a display one). */
export function specForKind(kind) {
  const identity = (v) => v;
  if (kind === "bool") return { kind: "bool", label: "boolean", physical: "text", convert: identity };
  if (kind === "integer") return { kind: "number", label: "integer", physical: "text", convert: identity };
  if (kind === "double") return { kind: "number", label: "double", physical: "text", convert: identity };
  if (kind === "date") return { kind: "temporal", sub: "date", label: "date", physical: "text", convert: identity };
  if (kind === "timestamp") return { kind: "temporal", sub: "timestamp", utc: true, label: "timestamp", physical: "text", convert: identity };
  return { kind: "string", label: "string", physical: "text", convert: identity };
}
/** The typeSpec-shaped spec for a sniffed candidate. */
export function specForCandidate(cand) { return specForKind(cand && cand.kind ? cand.kind : "string"); }
/** The `parseAs` kind key a spec (from specForCandidate, so from widenCandidate) was built from -- the inverse of specForCandidate's mapping, since a spec's own `kind`/`label` split ("number"+"integer", "temporal"+"date") is not the same key space `parseAs` and `foldValue` use. */
export function parseAsKindOf(spec) {
  if (spec.kind === "number") return spec.label;                 /* "integer" | "double" */
  if (spec.kind === "temporal") return spec.sub;                 /* "date" | "timestamp" */
  return spec.kind;                                               /* "bool" | "string" */
}
/** Every column's candidate over a sample of blocks (the first, plus up to 3 more spread through the file). */
export async function sniffTypes(idx) {
  const { bytes, dialect, header, blocks } = idx;
  const cands = header.map(() => freshCandidate());
  const sampleBlocks = blocks.length <= 4 ? blocks : [blocks[0], blocks[Math.floor(blocks.length / 3)],
    blocks[Math.floor(blocks.length * 2 / 3)], blocks[blocks.length - 1]];
  for (const b of sampleBlocks) {
    await giveTurn();
    const block = splitBlock(bytes, b.offset, b.end, dialect, null, header.length);
    for (let ci = 0; ci < cands.length; ci++) {
      await giveTurn();
      const raw = block.fields[ci];
      for (let r = 0; r < block.n; r++) cands[ci] = foldValue(cands[ci], raw[r]);
    }
  }
  return cands;
}

/** A schema-leaf-shaped object for one delimited column: enough for typeSpec's callers to bypass it (`delimitedSpec`), for pushdown's `leaf.maxRep`/`.type` checks, and for the metadata panel's schema tree. */
export function buildDelimitedLeaf(name, spec) {
  return {
    name, path: [name], label: name, type: null, typeLength: null, rep: "OPTIONAL",
    converted: spec.kind + ":" + spec.label, logical: null, scale: 0, precision: 0,
    maxDef: 1, maxRep: 0, chain: [], children: [], delimitedSpec: spec,
  };
}
/** A column-chunk-shaped object for one column of one block: what application/engine/budget/budget.js's cellBytes and (absent statistics) pushdown's chunkBounds need, with nothing parquet-specific left for either to trip on. */
export function buildDelimitedChunk(name, spec, numValues, byteEstimate) {
  return {
    filePath: null, fileOffset: 0, columnIndexOffset: null, columnIndexLength: null,
    offsetIndexOffset: null, offsetIndexLength: null, cryptoMetadata: false, encryptedMetadata: false,
    meta: {
      type: spec.kind === "string" || spec.kind === "binary" ? "BYTE_ARRAY" : "DOUBLE",
      encodings: [], path: [name], codec: "UNCOMPRESSED", numValues,
      totalUncompressedSize: byteEstimate, totalCompressedSize: byteEstimate,
      dataPageOffset: 0, indexPageOffset: null, dictionaryPageOffset: null, statistics: null,
      encodingStats: [], bloomFilterOffset: null, bloomFilterLength: null,
    },
  };
}
const BYTES_PER_CHAR = 2;   /* rough per-char estimate for the budget's string sizing; refined once real data is scanned */

/**
 * One block's fields as columns of raw text, `fields[headerIndex]` an array with one entry per record -- only for
 * the header indexes in `want` (all of them when it is null): a field nobody asked for is stepped over as bytes
 * and never made into a string, which is where the time of a delimited read goes. A record with no quote in it,
 * most of them, is split on the delimiter alone; one with a quote goes through splitRecord.
 *
 * Few columns asked for: each wanted field is decoded on its own, so a kept value holds on to nothing else. Most
 * of them: the record is decoded once and cut into its fields, one decode in place of one per field (the fields
 * are then slices of the record's text, which they would add up to anyway).
 */
export function splitBlock(bytes, start, end, dialect, want, columns) {
  const { delimiter, quote, quoted } = dialect;
  const wanted = want ? [...new Set(want)].sort((x, y) => x - y) : Array.from({ length: columns }, (_c, i) => i);
  const out = wanted.map(() => []);
  const whole = !want || wanted.length * 2 > columns;
  const delimText = String.fromCharCode(delimiter);
  let n = 0;
  let nextQuote = bytes.indexOf(quote, start);
  if (nextQuote < 0) nextQuote = Infinity;
  const record = (s, e) => {
    if (e === s) return;                    /* a blank line: indexDelimited did not count it as a row either */
    n++;
    if (nextQuote < s) { nextQuote = bytes.indexOf(quote, s); if (nextQuote < 0) nextQuote = Infinity; }
    if (nextQuote < e || whole) {
      const parts = nextQuote < e ? splitRecord(bytes, s, e, delimiter, quote, quoted) : utf8.decode(bytes.subarray(s, e)).split(delimText);
      for (let k = 0; k < wanted.length; k++) out[k].push(parts[wanted[k]]);
      return;
    }
    let f = 0, k = 0, from = s;
    for (let i = s; k < wanted.length; i++) {
      if (i !== e && bytes[i] !== delimiter) continue;
      if (f === wanted[k]) out[k++].push(utf8.decode(bytes.subarray(from, i)));
      if (i === e) break;
      f++; from = i + 1;
    }
    for (; k < wanted.length; k++) out[k].push(undefined);
  };
  if (nextQuote >= end) {
    /* no quote in the whole block: every line is a record */
    for (let pos = start; pos < end;) {
      let nl = bytes.indexOf(LF, pos);
      if (nl < 0 || nl > end) nl = end;
      record(pos, nl > pos && bytes[nl - 1] === CR ? nl - 1 : nl);
      pos = nl + 1;
    }
  } else forEachRecord(bytes, start, end, record, dialect);
  const fields = [];
  for (let k = 0; k < wanted.length; k++) fields[wanted[k]] = out[k];
  return { n, fields };
}
/**
 * splitBlock over one block of a part, for the columns one loadMore row-group read asks for together (`ctx.keys`),
 * read and split once however many of them ask at the same moment: the promise is what `ctx` keeps (loadMore builds
 * a fresh `ctx` per group). fillColumns' catch-up path has no keys to share, so it reads and splits the block for
 * the one column it wants -- correct, just not shared, a fine tradeoff for a less common path.
 *
 * Reads the block's bytes fresh from `part.src` rather than holding the whole file in memory
 * (`part.delimited.bytes` is only set for a `.gz` source, which cannot be range-read again once
 * decompressed -- see readDelimitedDataset). Bounded memory: the file
 * itself is never all resident at once for a plain source, only the block being decoded.
 */
function blockFields(part, rg, ctx, headerIndex) {
  const cacheKey = part.path + ":" + rg.blockOffset;
  if (ctx && ctx.delimitedFieldsKey === cacheKey) return ctx.delimitedFields;
  const want = [headerIndex];
  if (ctx && ctx.keys) for (const key of ctx.keys) { const ci = rg.colIndex.get(key); if (ci !== undefined) want.push(rg.colOrder[ci].headerIndex); }
  const made = (async () => {
    const whole = part.delimited.bytes;
    const bytes = whole || await part.src.read(rg.blockOffset, rg.blockEnd);
    return splitBlock(bytes, whole ? rg.blockOffset : 0, whole ? rg.blockEnd : bytes.length, part.delimited.dialect, want, part.delimited.columns);
  })();
  if (ctx) { ctx.delimitedFields = made; ctx.delimitedFieldsKey = cacheKey; ctx.delimitedCols = new Map(); }
  return made;
}
/**
 * readColumnRows' dispatch for a delimited part (infrastructure/sources/columns.js). The field split is shared across
 * every column loadMore reads together (`ctx`), but only the columns actually asked for are
 * parsed to their typed values -- allocation still scales with columns requested, not columns
 * present, even though the byte scan itself does not (a delimited read is row-oriented,
 * so the I/O saving parquet gets from column chunks does not apply here, only the allocation one).
 */
export async function readDelimitedRows(part, rg, col, sel, took, ctx) {
  const ci = rg.colIndex.get(col.key);
  if (ci === undefined) return new Array(took).fill(null);       /* this file does not have the column */
  const { headerIndex } = rg.colOrder[ci];
  let block = await blockFields(part, rg, ctx, headerIndex);
  if (!block.fields[headerIndex]) block = await blockFields(part, rg, null, headerIndex);      /* a column the shared split was not told of */
  let values = ctx && ctx.delimitedCols && ctx.delimitedCols.get(ci);
  /* a caller working in the background is given the page's turn here, between two columns' worth of parsing */
  if (!values && ctx && ctx.breathe) for (let due = ctx.breathe(); due; due = ctx.breathe()) await due;
  if (!values) {
    const raw = block.fields[headerIndex];
    const kind = parseAsKindOf(col.spec);       /* live, not a snapshot -- an override takes effect the moment spec changes */
    values = new Array(block.n);
    for (let r = 0; r < block.n; r++) values[r] = parseAs(kind, raw[r]);
    if (ctx && ctx.delimitedCols) ctx.delimitedCols.set(ci, values);
  }
  if (!sel) return took === values.length ? values : values.slice(0, took);
  const out = [];
  for (const [from, to] of sel) for (let r = from; r < to; r++) out.push(values[r]);
  return out;
}

/** Reads and indexes every file, unions columns by name (widening types, never refusing on type alone), and returns the same shape readDataset() returns for parquet, so newTable()/loadMore/budget/pushdown all work unmodified. */
export async function readDelimitedDataset(entries, onProgress) {
  const parts = [];
  const skipped = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (onProgress) await onProgress(i, entries.length, e.path);
    let idx;
    try { idx = await indexDelimited(e.src, e.path); }
    catch (err) { skipped.push(e.path + " — " + err.message); continue; }
    parts.push({ src: e.src, path: e.path, idx, partition: hivePartition(e.path) });
  }
  if (!parts.length) {
    throw new Error(entries.length
      ? "None of the " + entries.length + " file(s) could be read:\n" + skipped.join("\n")
      : "No .csv/.tsv files here.");
  }

  /* header union, in first-seen order; each file's own candidate widened into the shared one */
  const order = [];
  const byName = new Map();   /* name -> { candidate, perFile: Map(part -> headerIndex) } */
  for (const part of parts) {
    const cands = await sniffTypes(part.idx);
    part.idx.header.forEach((name, headerIndex) => {
      let entry = byName.get(name);
      if (!entry) { entry = { candidate: freshCandidate(), perFile: new Map() }; byName.set(name, entry); order.push(name); }
      entry.candidate = widenCandidate(entry.candidate, cands[headerIndex]);
      entry.perFile.set(part, headerIndex);
    });
  }

  const columns = order.map((name) => {
    const entry = byName.get(name);
    const spec = specForCandidate(entry.candidate);
    const leaf = buildDelimitedLeaf(name, spec);
    leaf.delimitedEvidence = { seen: entry.candidate.seen, sample: entry.candidate.sample.slice(0, 5) };
    return { key: name, leaf, name, sig: leaf.converted, from: parts[0], perFile: entry.perFile };
  });

  const partitionCols = buildPartitionCols(parts);

  for (const part of parts) {
    const blocks = part.idx.blocks;
    part.rows = part.idx.recordCount;
    part.size = part.src.size;
    part.kind = "delimited";
    /* the whole file is only kept in memory when it cannot be read again by byte range -- a .gz
       source, once decompressed, has no offsets into the original compressed bytes to seek back
       to. A plain source's block reads (blockFields, computeBlockStats above) go through
       part.src.read() fresh instead, so the file is never all resident at once (bounded
       memory): only the blocks actually being decoded or stats-scanned, one at a time. */
    part.delimited = { dialect: part.idx.dialect, bytes: isGzPath(part.path) ? part.idx.bytes : null, columns: part.idx.header.length };
    part.leafByPath = new Map();
    const colsInFile = columns.filter((c) => c.perFile.has(part));
    for (const c of colsInFile) part.leafByPath.set(c.key, c.leaf);
    part.meta = buildDelimitedMeta(part, colsInFile, blocks);
    /* per-block statistics, only under STATS_LIMIT_BYTES: a second full scan, not a free one --
       the epic's own open question 2. Above the threshold, chunk.meta.statistics stays null and
       pushdown reads every block, correctly, just unnarrowed. Uses the bytes already read for
       indexing/sniffing above, not part.delimited.bytes (null for a plain source, by design). */
    if (part.size <= STATS_LIMIT_BYTES) await computeBlockStats(part.idx.bytes, part.idx.dialect, part, colsInFile);
    part.idx = null;    /* let the transient read-in buffer go once indexing, sniffing and stats have used it */
  }

  const totalRows = parts.reduce((a, p) => a + p.rows, 0);
  const totalGroups = parts.reduce((a, p) => a + p.meta.rowGroups.length, 0);
  return {
    kind: "delimited", parts, columns, partitionCols, skipped,
    reference: parts[0].meta,
    numRows: totalRows, numGroups: totalGroups,
    size: parts.reduce((a, p) => a + p.size, 0),
  };
}
/** One part's synthetic footer: a schema tree (for the metadata panel) and one row group per block, with a synthetic column chunk per column the file actually has. */
function buildDelimitedMeta(part, colsInFile, blocks) {
  const leaves = colsInFile.map((c) => c.leaf);
  const nodes = [{ name: "", children: leaves, rep: "REQUIRED" }, ...leaves];
  const rowGroups = blocks.map((b, gi) => {
    const colOrder = colsInFile.map((c) => ({ headerIndex: c.perFile.get(part) }));
    const colIndex = new Map(colsInFile.map((c, i) => [c.key, i]));
    const avgBytes = (b.end - b.offset) / Math.max(1, colsInFile.length);
    const columnsMeta = colsInFile.map((c) => buildDelimitedChunk(c.key, c.leaf.delimitedSpec, b.records,
      Math.ceil(b.records * (c.leaf.delimitedSpec.kind === "string" ? avgBytes / b.records * BYTES_PER_CHAR : 8))));
    return {
      columns: columnsMeta, totalByteSize: b.end - b.offset, numRows: b.records,
      fileOffset: b.offset, totalCompressedSize: b.end - b.offset, ordinal: gi,
      blockOffset: b.offset, blockEnd: b.end, colOrder, colIndex,
    };
  });
  const dialectName = part.idx.dialect.delimiter === 0x09 ? "tab" : part.idx.dialect.delimiter === 0x3b ? "semicolon" :
    part.idx.dialect.delimiter === 0x7c ? "pipe" : "comma";
  return {
    version: null,
    schema: { root: nodes[0], nodes, leaves },
    numRows: part.idx.recordCount,
    rowGroups,
    keyValue: [], createdBy: "paris-parquet (delimited: " + dialectName + "-separated" +
      (part.idx.dialect.hasHeader ? ", header row" : ", no header") + (part.idx.dialect.quoted ? "" : ", quotes read as text") + ")",
    columnOrders: null, encryption: null, footerSigned: false, footerLength: 0,
  };
}

/**
 * min/max/nullCount per column per block, in the same native, already-converted space
 * `readDelimitedRows` produces -- `application/engine/scan/pushdown.js`'s `chunkBounds` applies the same `sortKey`/
 * `textOf` transform to them that it applies to a decoded parquet statistic, so `clauseCanMatch`
 * itself needs no changes. A second full scan of the bytes indexDelimited already read (gated by
 * STATS_LIMIT_BYTES): the index pass only found record boundaries, it did not extract or parse
 * fields. Takes `bytes` explicitly, the transient buffer readDelimitedDataset is about to let go
 * of -- not part.delimited.bytes, which stays null for a plain (non-gzip) source (see below).
 */
async function computeBlockStats(bytes, dialect, part, colsInFile) {
  for (const rg of part.meta.rowGroups) {
    await giveTurn();
    const block = splitBlock(bytes, rg.blockOffset, rg.blockEnd, dialect, null, part.delimited.columns);
    for (let ci = 0; ci < colsInFile.length; ci++) {
      const c = colsInFile[ci];
      await giveTurn();
      const kind = parseAsKindOf(c.leaf.delimitedSpec);
      const raw = block.fields[rg.colOrder[ci].headerIndex];
      let min = null, max = null, nullCount = 0;
      for (let r = 0; r < block.n; r++) {
        const v = parseAs(kind, raw[r]);
        if (v === null) { nullCount++; continue; }
        if (min === null || v < min) min = v;
        if (max === null || v > max) max = v;
      }
      rg.columns[ci].meta.statistics = { min, max, nullCount };
    }
  }
}

/**
 * A person's correction to a sniffed type: mutates the column's spec in place (the same
 * object `table.cols[ci].spec`, `leaf.delimitedSpec` and every block's synthetic chunk already
 * point at, so nothing downstream needs to be told separately), fixes up each block's chunk
 * `type` so the budget still costs it right, and clears what was already decoded so the caller
 * can re-load it under the new type. Values that don't fit the chosen type read as null, same as
 * a value the original sniff never saw -- an override is a person's explicit decision, not a
 * second guess this code should second-guess.
 */
export function overrideDelimitedType(dataset, table, ci, kind) {
  const col = table.cols[ci];
  if (!col || !col.leaf || !col.leaf.delimitedSpec) throw new Error("not a delimited column");
  const target = col.leaf.delimitedSpec;         /* the same object col.spec already points at -- mutated in place, not replaced, so nothing downstream needs telling */
  for (const k of Object.keys(target)) delete target[k];
  Object.assign(target, specForKind(kind));
  const chunkType = kind === "string" ? "BYTE_ARRAY" : "DOUBLE";
  for (const part of dataset.parts) {
    for (const rg of part.meta.rowGroups) {
      const chunk = rg.columns.find((c) => c.meta && c.meta.path.join("\u0001") === col.key);
      if (chunk) { chunk.meta.type = chunkType; chunk.meta.statistics = null; }   /* stale under the old type -- pushdown falls back to reading every block until they're earned again */
    }
  }
  const hadRows = col.rows.length > 0;
  col.rows = [];
  col.filled = 0;
  if (dataset.whole) for (const k of [...dataset.whole.keys()]) if (k.endsWith("\u0001" + col.key)) dataset.whole.delete(k);
  return hadRows;
}
