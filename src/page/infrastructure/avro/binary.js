// Avro's binary encoding of primitive values (specification 1.12, "Binary Encoding"): zig-zag varints for int and
// long, little-endian IEEE floats, length-prefixed bytes and strings. Every read checks the bytes are there, so a
// truncated or corrupt input ends in an AvroError rather than in a value read past the end.

const avroUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const avroUtf8Encoder = new TextEncoder();
const AVRO_LONG_MIN = -(2n ** 63n);
const AVRO_LONG_MAX = 2n ** 63n - 1n;

/** What every malformed input, impossible schema or unwritable value is reported as. */
export class AvroError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "AvroError";
  }
}

/** A read position over Avro bytes; reads past `end` throw instead of returning undefined. */
export class AvroCursor {
  /**
   * @param {Uint8Array} bytes
   * @param {number} [start]
   * @param {number} [end]
   */
  constructor(bytes, start = 0, end = bytes.length) {
    this.bytes = avroPlainBytes(bytes);
    this.pos = start;
    this.end = end;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /** @returns {number} */
  remaining() {
    return this.end - this.pos;
  }

  /** @param {number} n */
  need(n) {
    if (n > this.end - this.pos) throw new AvroError(`avro: input ends ${n - (this.end - this.pos)} byte(s) early at offset ${this.pos}`);
  }

  /** @returns {number} */
  byte() {
    if (this.pos >= this.end) throw new AvroError(`avro: input ends early at offset ${this.pos}`);
    return this.bytes[this.pos++];
  }

  /**
   * The unsigned varint under the zig-zag, as a number while it fits in 53 bits and as a bigint beyond. Seven bytes
   * carry 49 bits, so the number path is exact; the tenth byte may only hold bit 63.
   * @returns {number | bigint}
   */
  varint() {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 7; i++) {
      const b = this.byte();
      value += (b & 0x7f) * scale;
      if (b < 0x80) return value;
      scale *= 128;
    }
    let big = BigInt(value);
    let shift = 49n;
    for (let i = 7; i < 10; i++) {
      const b = this.byte();
      if (i === 9 && b > 1) throw new AvroError(`avro: long overflows 64 bits at offset ${this.pos - 1}`);
      big |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
      shift += 7n;
    }
    throw new AvroError(`avro: long overflows 64 bits at offset ${this.pos - 1}`);
  }

  /** @returns {bigint} */
  long() {
    const u = this.varint();
    if (typeof u === "number") return BigInt(u % 2 === 0 ? u / 2 : -(u + 1) / 2);
    return (u >> 1n) ^ -(u & 1n);
  }

  /**
   * A long that is a count or a length, as a number: lengths in a file are well below 2^53, and anything larger is
   * corruption.
   * @returns {number}
   */
  size() {
    const u = this.varint();
    if (typeof u !== "number") throw new AvroError(`avro: count or length out of range at offset ${this.pos}`);
    return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }

  /** @returns {number} */
  int() {
    const start = this.pos;
    const u = this.varint();
    if (typeof u !== "number" || u > 0xffffffff || this.pos - start > 5) throw new AvroError(`avro: int overflows 32 bits at offset ${start}`);
    return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }

  /** @returns {boolean} */
  boolean() {
    const b = this.byte();
    if (b > 1) throw new AvroError(`avro: boolean byte ${b} at offset ${this.pos - 1}`);
    return b === 1;
  }

  /** @returns {number} */
  float() {
    this.need(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  /** @returns {number} */
  double() {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  /** @returns {number} */
  length() {
    const n = this.size();
    if (n < 0) throw new AvroError(`avro: negative length ${n} at offset ${this.pos}`);
    this.need(n);
    return n;
  }

  /**
   * A copy, so a value never pins the block buffer it came from.
   * @param {number} n
   * @returns {Uint8Array}
   */
  fixed(n) {
    this.need(n);
    const out = this.bytes.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** @returns {Uint8Array} */
  bytesValue() {
    return this.fixed(this.length());
  }

  /** @returns {string} */
  string() {
    const n = this.length();
    let s;
    try {
      s = avroUtf8Decoder.decode(this.bytes.subarray(this.pos, this.pos + n));
    } catch {
      throw new AvroError(`avro: string at offset ${this.pos} is not UTF-8`);
    }
    this.pos += n;
    return s;
  }

  /** @param {number} n */
  skip(n) {
    this.need(n);
    this.pos += n;
  }

  skipVarint() {
    for (let i = 0; i < 10; i++) if (this.byte() < 0x80) return;
    throw new AvroError(`avro: varint longer than 10 bytes at offset ${this.pos}`);
  }
}

/** A growing byte buffer the encoders append to. */
export class AvroSink {
  /** @param {number} [capacity] */
  constructor(capacity = 1024) {
    this.bytes = new Uint8Array(Math.max(16, capacity));
    this.view = new DataView(this.bytes.buffer);
    this.length = 0;
  }

  /** @param {number} n */
  ensure(n) {
    if (this.length + n <= this.bytes.length) return;
    let cap = this.bytes.length * 2;
    while (cap < this.length + n) cap *= 2;
    const grown = new Uint8Array(cap);
    grown.set(this.bytes.subarray(0, this.length));
    this.bytes = grown;
    this.view = new DataView(grown.buffer);
  }

  /** @param {number} b */
  byte(b) {
    this.ensure(1);
    this.bytes[this.length++] = b;
  }

  /** @param {Uint8Array} src */
  raw(src) {
    this.ensure(src.length);
    this.bytes.set(src, this.length);
    this.length += src.length;
  }

  /**
   * An unsigned varint of a non-negative safe integer.
   * @param {number} u
   */
  uvarint(u) {
    this.ensure(10);
    while (u >= 0x80) {
      this.bytes[this.length++] = (u % 128) | 0x80;
      u = Math.floor(u / 128);
    }
    this.bytes[this.length++] = u;
  }

  /** @param {number | bigint} v */
  long(v) {
    if (typeof v === "number") {
      if (!Number.isInteger(v)) throw new AvroError(`avro: long value ${v} is not an integer`);
      // Below 2^52 in magnitude the zig-zag of a number is exact; beyond it the bigint path keeps every bit.
      if (Math.abs(v) < 2 ** 52) {
        this.uvarint(v >= 0 ? v * 2 : -v * 2 - 1);
        return;
      }
      v = BigInt(v);
    } else if (typeof v !== "bigint") {
      throw new AvroError(`avro: long value ${String(v)} is not a number or bigint`);
    }
    if (v < AVRO_LONG_MIN || v > AVRO_LONG_MAX) throw new AvroError(`avro: long value ${v} overflows 64 bits`);
    let u = v >= 0n ? v << 1n : ((-v) << 1n) - 1n;
    this.ensure(10);
    while (u >= 0x80n) {
      this.bytes[this.length++] = Number(u & 0x7fn) | 0x80;
      u >>= 7n;
    }
    this.bytes[this.length++] = Number(u);
  }

  /** @param {number} v */
  int(v) {
    if (!Number.isInteger(v) || v < -0x80000000 || v > 0x7fffffff) throw new AvroError(`avro: int value ${v} is not a 32-bit integer`);
    this.uvarint(((v << 1) ^ (v >> 31)) >>> 0);
  }

  /** @param {number} n */
  size(n) {
    this.uvarint(n >= 0 ? n * 2 : -n * 2 - 1);
  }

  /** @param {boolean} v */
  boolean(v) {
    this.byte(v ? 1 : 0);
  }

  /** @param {number} v */
  float(v) {
    this.ensure(4);
    this.view.setFloat32(this.length, v, true);
    this.length += 4;
  }

  /** @param {number} v */
  double(v) {
    this.ensure(8);
    this.view.setFloat64(this.length, v, true);
    this.length += 8;
  }

  /** @param {Uint8Array} v */
  bytesValue(v) {
    this.size(v.length);
    this.raw(v);
  }

  /** @param {string} s */
  string(s) {
    this.bytesValue(avroUtf8Encoder.encode(s));
  }

  /** @returns {Uint8Array} */
  done() {
    return this.bytes.slice(0, this.length);
  }

  reset() {
    this.length = 0;
  }
}

/**
 * A plain Uint8Array over the same memory. A subclass such as Node's Buffer changes slice() into a view, and values
 * read from a file must be copies that are plain Uint8Arrays.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function avroPlainBytes(bytes) {
  return Object.getPrototypeOf(bytes) === Uint8Array.prototype ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Bytes as a byte-per-code-point string and back: how the specification writes bytes and fixed defaults in JSON.
 * @param {string} s
 * @returns {Uint8Array}
 */
export function avroLatin1Bytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 255) throw new AvroError(`avro: default byte string has code point ${c} above 255`);
    out[i] = c;
  }
  return out;
}

/** @param {Uint8Array} bytes */
export function avroUtf8(bytes) {
  try {
    return avroUtf8Decoder.decode(bytes);
  } catch {
    throw new AvroError("avro: text is not UTF-8");
  }
}

/** @param {string} s */
export function avroUtf8Encode(s) {
  return avroUtf8Encoder.encode(s);
}
