// Object container files (specification 1.12, "Object Container Files"): the magic `Obj` 1, a metadata map holding
// the writer's schema (avro.schema) and codec (avro.codec), a 16-byte sync marker, then blocks of a record count, a
// byte size, the (compressed) records and the sync marker again. Iceberg's manifests and manifest lists are these.
import { AvroCursor, AvroError, AvroSink, avroPlainBytes, avroUtf8, avroUtf8Encode } from "./binary.js";
import { avroCodecTable } from "./codecs.js";
import { avroCompileDecoder } from "./decode.js";
import { avroCompileEncoder } from "./encode.js";
import { avroSchemaToJson, parseAvroSchema } from "./schema.js";

const AVRO_MAGIC = Uint8Array.of(0x4f, 0x62, 0x6a, 0x01);
const AVRO_MAX_EMPTY_RECORDS = 1 << 24;
const avroMetadataDecoder = new TextDecoder("utf-8");

/**
 * @typedef {import("./schema.js").AvroType} AvroType
 * @typedef {import("./codecs.js").AvroCodec} AvroCodec
 */

/**
 * @typedef {object} AvroHeader
 * @property {AvroType} schema the writer's schema
 * @property {string} codec
 * @property {Record<string, string>} metadata every entry as UTF-8 text (Iceberg's are JSON or plain text)
 * @property {Map<string, Uint8Array>} rawMetadata every entry's bytes, in file order
 * @property {Uint8Array} syncMarker
 * @property {number} dataOffset where the first block starts
 */

/**
 * @typedef {object} AvroReadOptions
 * @property {string | object | AvroType} [readerSchema] the shape to read records as; the writer's schema by default
 * @property {Record<string, AvroCodec>} [codecs] codecs beyond null and deflate, by their avro.codec name
 * @property {boolean} [logicalTypes] false keeps decimals and fixed uuids as their bytes
 */

/**
 * @typedef {object} AvroBlock
 * @property {number} offset where the block starts in the file
 * @property {number} count
 * @property {unknown[]} records
 */

/** @param {Uint8Array | ArrayBuffer} bytes */
function avroBytes(bytes) {
  if (bytes instanceof Uint8Array) return avroPlainBytes(bytes);
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  throw new AvroError("avro: expected a Uint8Array or ArrayBuffer");
}

/**
 * Reads the header alone: enough to know the schema and codec before any block is touched.
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {AvroHeader}
 */
export function readAvroHeader(input) {
  const bytes = avroBytes(input);
  const c = new AvroCursor(bytes);
  c.need(4);
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== AVRO_MAGIC[i]) throw new AvroError("avro: not an object container file (no Obj\\x01 magic)");
  }
  c.pos = 4;
  /** @type {Map<string, Uint8Array>} */
  const rawMetadata = new Map();
  for (;;) {
    let n = c.size();
    if (n === 0) break;
    if (n < 0) {
      n = -n;
      c.size();
    }
    if (n * 2 > c.remaining()) throw new AvroError(`avro: metadata block of ${n} entries cannot fit at offset ${c.pos}`);
    for (let i = 0; i < n; i++) {
      const key = c.string();
      rawMetadata.set(key, c.bytesValue());
    }
  }
  c.need(16);
  const syncMarker = bytes.slice(c.pos, c.pos + 16);
  c.pos += 16;
  const schemaBytes = rawMetadata.get("avro.schema");
  if (!schemaBytes) throw new AvroError("avro: file has no avro.schema");
  const schema = parseAvroSchema(avroUtf8(schemaBytes));
  const codecBytes = rawMetadata.get("avro.codec");
  const codec = codecBytes && codecBytes.length ? avroUtf8(codecBytes) : "null";
  /** @type {Record<string, string>} */
  const metadata = {};
  for (const [k, v] of rawMetadata) Object.defineProperty(metadata, k, { value: avroMetadataDecoder.decode(v), enumerable: true, writable: true, configurable: true });
  return { schema, codec, metadata, rawMetadata, syncMarker, dataOffset: c.pos };
}

/**
 * The file's blocks one at a time, each decompressed and decoded, so a caller can stop early or keep only a block's
 * records in memory.
 * @param {Uint8Array | ArrayBuffer} input
 * @param {AvroReadOptions} [options]
 * @returns {AsyncGenerator<AvroBlock>}
 */
export async function* readAvroBlocks(input, options = {}) {
  const bytes = avroBytes(input);
  const header = readAvroHeader(bytes);
  const table = avroCodecTable(options.codecs);
  if (!Object.hasOwn(table, header.codec)) throw new AvroError(`avro: codec "${header.codec}" is not available; pass it in options.codecs`);
  const codec = table[header.codec];
  const reader = options.readerSchema === undefined ? header.schema : parseAvroSchema(options.readerSchema);
  const { decode, minSize } = avroCompileDecoder(header.schema, reader, { logicalTypes: options.logicalTypes });
  const c = new AvroCursor(bytes, header.dataOffset);
  while (c.pos < c.end) {
    const offset = c.pos;
    const count = c.size();
    const size = c.size();
    if (count < 0 || size < 0) throw new AvroError(`avro: block at offset ${offset} has a negative count or size`);
    c.need(size + 16);
    const data = bytes.subarray(c.pos, c.pos + size);
    c.pos += size;
    for (let i = 0; i < 16; i++) {
      if (bytes[c.pos + i] !== header.syncMarker[i]) throw new AvroError(`avro: block at offset ${offset} does not end with the file's sync marker`);
    }
    c.pos += 16;
    const raw = await codec.decompress(data);
    if (minSize > 0 ? count * minSize > raw.length : count > AVRO_MAX_EMPTY_RECORDS) {
      throw new AvroError(`avro: block at offset ${offset} claims ${count} record(s) in ${raw.length} byte(s)`);
    }
    const bc = new AvroCursor(raw);
    const records = new Array(count);
    for (let i = 0; i < count; i++) records[i] = decode(bc);
    if (bc.pos !== bc.end) throw new AvroError(`avro: block at offset ${offset} has ${bc.end - bc.pos} byte(s) after its ${count} record(s)`);
    yield { offset, count, records };
  }
}

/**
 * A whole file: its header and every record.
 * @param {Uint8Array | ArrayBuffer} input
 * @param {AvroReadOptions} [options]
 * @returns {Promise<AvroHeader & { records: unknown[] }>}
 */
export async function readAvroContainer(input, options = {}) {
  const bytes = avroBytes(input);
  const header = readAvroHeader(bytes);
  const records = [];
  for await (const block of readAvroBlocks(bytes, options)) {
    for (const r of block.records) records.push(r);
  }
  return { ...header, records };
}

/**
 * @typedef {object} AvroWriteOptions
 * @property {string} [codec] "null" (the default), "deflate", or a name in `codecs`
 * @property {Record<string, AvroCodec>} [codecs]
 * @property {Uint8Array} [syncMarker] sixteen bytes; random by default. Fixing it makes the output a function of the
 *   input alone, which the tests rely on
 * @property {Record<string, string | Uint8Array>} [metadata] written after avro.schema and avro.codec, in this order;
 *   keys starting with "avro." are the specification's and refused
 * @property {number} [blockRecords] the most records in one block (default 4000)
 * @property {number} [blockBytes] a block is closed once its uncompressed records reach this size (default 64000,
 *   Java's sync interval)
 */

/**
 * An object container file of the records.
 * @param {string | object | AvroType} schema
 * @param {Iterable<unknown> | AsyncIterable<unknown>} records
 * @param {AvroWriteOptions} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function writeAvroContainer(schema, records, options = {}) {
  const parsed = parseAvroSchema(schema);
  const codecName = options.codec ?? "null";
  const table = avroCodecTable(options.codecs);
  const codec = Object.hasOwn(table, codecName) ? table[codecName] : undefined;
  if (!codec || !codec.compress) throw new AvroError(`avro: codec "${codecName}" cannot write; pass it in options.codecs`);
  const syncMarker = options.syncMarker ?? crypto.getRandomValues(new Uint8Array(16));
  if (!(syncMarker instanceof Uint8Array) || syncMarker.length !== 16) throw new AvroError("avro: the sync marker must be 16 bytes");
  const blockRecords = options.blockRecords ?? 4000;
  const blockBytes = options.blockBytes ?? 64000;
  if (!(blockRecords >= 1) || !(blockBytes >= 1)) throw new AvroError("avro: blockRecords and blockBytes must be positive");

  const file = new AvroSink(4096);
  file.raw(AVRO_MAGIC);
  /** @type {[string, Uint8Array][]} */
  const entries = [
    ["avro.schema", avroUtf8Encode(parsed.json ?? JSON.stringify(avroSchemaToJson(parsed)))],
    ["avro.codec", avroUtf8Encode(codecName)],
  ];
  for (const [k, v] of Object.entries(options.metadata ?? {})) {
    if (k.startsWith("avro.")) throw new AvroError(`avro: metadata key "${k}" is reserved`);
    entries.push([k, typeof v === "string" ? avroUtf8Encode(v) : v]);
  }
  file.size(entries.length);
  for (const [k, v] of entries) {
    file.string(k);
    file.bytesValue(v);
  }
  file.size(0);
  file.raw(syncMarker);

  const encode = avroCompileEncoder(parsed);
  const block = new AvroSink(Math.min(blockBytes, 1 << 20) + 1024);
  let count = 0;
  const flush = async () => {
    const data = await /** @type {NonNullable<AvroCodec["compress"]>} */ (codec.compress)(block.bytes.subarray(0, block.length));
    file.size(count);
    file.size(data.length);
    file.raw(data);
    file.raw(syncMarker);
    block.reset();
    count = 0;
  };
  for await (const record of records) {
    encode(block, record);
    count++;
    if (count >= blockRecords || block.length >= blockBytes) await flush();
  }
  if (count) await flush();
  return file.done();
}
