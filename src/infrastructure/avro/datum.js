// One value without a container, for the specification's examples and for Avro carried inside something else.
import { AvroCursor, AvroError, AvroSink } from "./binary.js";
import { avroCompileDecoder } from "./decode.js";
import { avroCompileEncoder } from "./encode.js";
import { parseAvroSchema } from "./schema.js";

/**
 * @typedef {import("./schema.js").AvroType} AvroType
 */

/**
 * The binary encoding of one value.
 * @param {string | object | AvroType} schema
 * @param {unknown} value
 * @returns {Uint8Array}
 */
export function encodeAvroDatum(schema, value) {
  const out = new AvroSink(64);
  avroCompileEncoder(parseAvroSchema(schema))(out, value);
  return out.done();
}

/**
 * One value from its binary encoding; bytes left over are an error.
 * @param {string | object | AvroType} schema the writer's schema
 * @param {Uint8Array} bytes
 * @param {{ readerSchema?: string | object | AvroType, logicalTypes?: boolean }} [options]
 * @returns {unknown}
 */
export function decodeAvroDatum(schema, bytes, options = {}) {
  const writer = parseAvroSchema(schema);
  const reader = options.readerSchema === undefined ? writer : parseAvroSchema(options.readerSchema);
  const c = new AvroCursor(bytes);
  const value = avroCompileDecoder(writer, reader, { logicalTypes: options.logicalTypes }).decode(c);
  if (c.pos !== c.end) throw new AvroError(`avro: ${c.end - c.pos} byte(s) left after the value`);
  return value;
}
