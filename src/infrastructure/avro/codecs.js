// The block codecs of object container files (specification 1.12, "Required Codecs", "Optional Codecs"). null and
// deflate are built in, deflate through the platform's CompressionStream and DecompressionStream, which browsers and
// Node both have. Snappy and zstandard kernels live elsewhere (the parquet codecs today, the WebAssembly kernels
// later), so they are passed in and this module adds only Avro's framing: snappy's CRC32 after each block.
import { AvroError } from "./binary.js";

/**
 * A block codec. `compress` may be absent for a codec that is only read.
 * @typedef {object} AvroCodec
 * @property {(bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>} decompress
 * @property {((bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>) | undefined} [compress]
 */

/**
 * A raw block kernel: the bytes in, the bytes out. A snappy kernel reads and writes snappy's own length prefix.
 * @typedef {(bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>} AvroCodecKernel
 */

const AVRO_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * CRC-32 (ISO-HDLC, the zlib and snappy-java one) of the bytes.
 * @param {Uint8Array} bytes
 * @returns {number} unsigned
 */
export function avroCrc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = AVRO_CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * The bytes go in as a stream of their own, not a Blob: WebKit cannot read a Blob in a worker of a file:// page
 * (WebKit bug 258443), and this may run in one.
 * @param {Uint8Array} bytes
 * @param {CompressionStream | DecompressionStream} transform
 * @returns {Promise<Uint8Array>}
 */
async function avroThroughStream(bytes, transform) {
  const input = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
  const reader = input.pipeThrough(transform).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** @type {AvroCodec} */
export const AVRO_NULL_CODEC = {
  decompress: (bytes) => bytes,
  compress: (bytes) => bytes,
};

/**
 * Python's writers (the reference avro package's old codec, fastavro, PyIceberg) make a block from
 * zlib.compress(data)[2:-1]: the zlib header goes but three of the four Adler-32 bytes stay after the deflate stream.
 * zlib's raw inflate stops at the final block and never sees them; DecompressionStream refuses trailing bytes. So a
 * block that does not inflate whole is tried again without its last three bytes, then one, two and four.
 */
const AVRO_DEFLATE_TRAILERS = [3, 1, 2, 4];

/**
 * RFC 1951 deflate with no zlib header or checksum, which is what the specification names.
 * @type {AvroCodec}
 */
export const AVRO_DEFLATE_CODEC = {
  async decompress(bytes) {
    try {
      return await avroThroughStream(bytes, new DecompressionStream("deflate-raw"));
    } catch (e) {
      for (const k of AVRO_DEFLATE_TRAILERS) {
        if (bytes.length <= k) break;
        try {
          return await avroThroughStream(bytes.subarray(0, bytes.length - k), new DecompressionStream("deflate-raw"));
        } catch {}
      }
      throw new AvroError(`avro: deflate block does not inflate: ${/** @type {Error} */ (e).message}`);
    }
  },
  compress: (bytes) => avroThroughStream(bytes, new CompressionStream("deflate-raw")),
};

/**
 * Avro's snappy codec around a snappy kernel: each block is the snappy bytes, then the big-endian CRC32 of the
 * uncompressed data, which is checked on read.
 * @param {{ decompress: AvroCodecKernel, compress?: AvroCodecKernel }} kernel
 * @returns {AvroCodec}
 */
export function avroSnappyCodec(kernel) {
  return {
    async decompress(bytes) {
      if (bytes.length < 4) throw new AvroError("avro: snappy block is shorter than its checksum");
      const body = bytes.subarray(0, bytes.length - 4);
      // No snappy element expands more than 64 bytes out of 3 in, so a larger stated length is corruption, refused
      // before the kernel allocates for it.
      const stated = avroSnappyLength(body);
      if (stated > body.length * 22 + 64) throw new AvroError(`avro: snappy block states ${stated} bytes from ${body.length}`);
      const expected = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4).getUint32(0, false);
      let out;
      try {
        out = await kernel.decompress(body);
      } catch (e) {
        throw new AvroError(`avro: snappy block does not decompress: ${/** @type {Error} */ (e).message}`);
      }
      if (avroCrc32(out) !== expected) throw new AvroError("avro: snappy block fails its CRC32 check");
      return out;
    },
    compress: kernel.compress
      ? async (bytes) => {
          const body = await /** @type {AvroCodecKernel} */ (kernel.compress)(bytes);
          const out = new Uint8Array(body.length + 4);
          out.set(body);
          new DataView(out.buffer).setUint32(body.length, avroCrc32(bytes), false);
          return out;
        }
      : undefined,
  };
}

/**
 * The uncompressed length a snappy block starts with, as a varint.
 * @param {Uint8Array} body
 * @returns {number}
 */
function avroSnappyLength(body) {
  let n = 0;
  let scale = 1;
  for (let i = 0; i < 5 && i < body.length; i++) {
    n += (body[i] & 0x7f) * scale;
    if (body[i] < 0x80) return n;
    scale *= 128;
  }
  throw new AvroError("avro: snappy block has no valid length");
}

/**
 * Avro's zstandard codec: a block is one or more zstd frames, with no framing of Avro's own.
 * @param {{ decompress: AvroCodecKernel, compress?: AvroCodecKernel }} kernel
 * @returns {AvroCodec}
 */
export function avroZstandardCodec(kernel) {
  return {
    async decompress(bytes) {
      try {
        return await kernel.decompress(bytes);
      } catch (e) {
        throw new AvroError(`avro: zstandard block does not decompress: ${/** @type {Error} */ (e).message}`);
      }
    },
    compress: kernel.compress,
  };
}

/**
 * The codecs a file may use: the built-in two and the ones passed in.
 * @param {Record<string, AvroCodec> | undefined} extra
 * @returns {Record<string, AvroCodec>}
 */
export function avroCodecTable(extra) {
  return { null: AVRO_NULL_CODEC, deflate: AVRO_DEFLATE_CODEC, ...extra };
}
