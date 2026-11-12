// Avro for Iceberg's manifests and manifest lists (P10): schemas, resolution of a writer's schema against a
// reader's, the binary encoding and object container files, with no library. How Avro values map to JavaScript (a
// long is always a bigint, a map a Map, a decimal its unscaled bigint) is set out at the top of decode.js; snappy and
// zstandard kernels are passed in through avroSnappyCodec and avroZstandardCodec.
export { AvroError } from "./binary.js";
export { AVRO_DEFLATE_CODEC, AVRO_NULL_CODEC, avroCrc32, avroSnappyCodec, avroZstandardCodec } from "./codecs.js";
export { readAvroBlocks, readAvroContainer, readAvroHeader, writeAvroContainer } from "./container.js";
export { decodeAvroDatum, encodeAvroDatum } from "./datum.js";
export { avroDecimalFromBytes, avroDecimalToBytes, avroUuidFromBytes, avroUuidToBytes } from "./logical.js";
export { avroSchemaToJson, parseAvroSchema } from "./schema.js";
