/**
 * PostgreSQL's frontend/backend framing: splitting the server's byte stream into messages, and writing the client's.
 *
 * A message is a type byte, a 4-byte big-endian length that counts itself, and a body. The transport delivers chunks
 * that cut messages anywhere, so the reader keeps the unfinished one; a message that sits whole inside a chunk is
 * handed out as a view of that chunk, without a copy, which is the common case for the many small DataRows of a result.
 */

const pgUtf8Encoder = new TextEncoder();
const pgUtf8Decoder = new TextDecoder("utf-8", { fatal: false });

/** The protocol's codes for the untyped first packets, the ones that carry no type byte. */
export const PG_CODES = Object.freeze({
  cancelRequest: 80877102,
  sslRequest: 80877103,
  gssEncRequest: 80877104,
});

/** Reads a big-endian signed 32-bit integer. */
export function pgInt32(bytes, at) {
  return (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
}

/** Reads a big-endian signed 16-bit integer. */
export function pgInt16(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16)) >> 16;
}

/** Decodes UTF-8 bytes into a string: only for the control path (names, errors, settings), never for result values. */
export function pgText(bytes, start = 0, end = bytes.length) {
  return pgUtf8Decoder.decode(bytes.subarray(start, end));
}

/** Encodes a string as UTF-8. */
export function pgEncode(text) {
  return pgUtf8Encoder.encode(text);
}

/**
 * Reads the NUL-terminated strings of a message body, from `at`, in order.
 *
 * @param {Uint8Array} body
 * @param {number} at
 * @param {number} [count] how many to read; all up to the body's end (or an empty string) when left out
 * @returns {{ strings: string[], end: number }}
 */
export function pgStrings(body, at, count = Infinity) {
  const strings = [];
  let p = at;
  while (strings.length < count && p < body.length) {
    const z = body.indexOf(0, p);
    if (z < 0) throw new Error("PostgreSQL message: a string has no terminating NUL");
    if (z === p && count === Infinity) return { strings, end: p + 1 };
    strings.push(pgText(body, p, z));
    p = z + 1;
  }
  return { strings, end: p };
}

/**
 * Splits the server's byte stream into messages. Feed it chunks in arrival order; it calls `emit(type, body)` once per
 * complete message, synchronously. `type` is the type byte as a number; `body` excludes the type and length.
 * A body is never overwritten later, so a handler may keep it.
 */
export class PgMessageReader {
  /** @param {(type: number, body: Uint8Array) => void} emit */
  constructor(emit) {
    this.emit = emit;
    this.head = new Uint8Array(5);
    this.headLength = 0;
    /** @type {Uint8Array | null} the body being filled across chunks */
    this.body = null;
    this.bodyLength = 0;
    this.limit = 1 << 30;
  }

  /** @param {Uint8Array} chunk */
  push(chunk) {
    let p = 0;
    const n = chunk.length;
    while (p < n) {
      if (this.body) {
        const take = Math.min(this.body.length - this.bodyLength, n - p);
        this.body.set(chunk.subarray(p, p + take), this.bodyLength);
        this.bodyLength += take;
        p += take;
        if (this.bodyLength === this.body.length) this.finish();
        continue;
      }
      if (this.headLength === 0 && n - p >= 5) {
        const length = pgInt32(chunk, p + 1);
        this.check(length);
        if (n - p >= 1 + length) {
          const type = chunk[p];
          const body = chunk.subarray(p + 5, p + 1 + length);
          p += 1 + length;
          this.emit(type, body);
          continue;
        }
      }
      while (this.headLength < 5 && p < n) this.head[this.headLength++] = chunk[p++];
      if (this.headLength < 5) return;
      const length = pgInt32(this.head, 1);
      this.check(length);
      this.body = new Uint8Array(length - 4);
      this.bodyLength = 0;
      if (this.body.length === 0) this.finish();
    }
  }

  /** @private */
  check(length) {
    /* a length below 4 or past the limit means the stream is not PostgreSQL's, or is out of step: stop rather than
       allocate whatever the bytes happen to say */
    if (length < 4 || length > this.limit) throw new Error("PostgreSQL message: impossible length " + length);
  }

  /** @private */
  finish() {
    const type = this.head[0], body = /** @type {Uint8Array} */ (this.body);
    this.body = null;
    this.headLength = 0;
    this.emit(type, body);
  }
}

/**
 * Builds client messages into one growing buffer; `take()` hands out everything written so far, so several messages
 * (Parse, Bind, Execute, Sync) go to the transport as one send.
 */
export class PgMessageWriter {
  constructor() {
    this.buf = new Uint8Array(1024);
    this.length = 0;
    this.start = -1;
  }

  /** @private */
  room(n) {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  /** Starts a message with a type byte (a character such as "P"), or an untyped startup packet when `type` is null. */
  begin(type) {
    if (type !== null) this.u8(type.charCodeAt(0));
    this.start = this.length;
    return this.i32(0);
  }

  /** Writes the length of the message begun last. */
  end() {
    const len = this.length - this.start;
    const b = this.buf, s = this.start;
    b[s] = len >>> 24;
    b[s + 1] = len >>> 16;
    b[s + 2] = len >>> 8;
    b[s + 3] = len;
    this.start = -1;
    return this;
  }

  u8(v) {
    this.room(1);
    this.buf[this.length++] = v;
    return this;
  }

  i16(v) {
    this.room(2);
    this.buf[this.length++] = v >>> 8;
    this.buf[this.length++] = v;
    return this;
  }

  i32(v) {
    this.room(4);
    const b = this.buf;
    b[this.length++] = v >>> 24;
    b[this.length++] = v >>> 16;
    b[this.length++] = v >>> 8;
    b[this.length++] = v;
    return this;
  }

  /** @param {Uint8Array} bytes */
  bytes(bytes) {
    this.room(bytes.length);
    this.buf.set(bytes, this.length);
    this.length += bytes.length;
    return this;
  }

  /** A string as UTF-8 followed by NUL. A NUL inside would end the string early on the server, so it is refused. */
  cstr(text) {
    if (text.includes("\0")) throw new Error("PostgreSQL strings cannot contain a NUL character");
    this.room(text.length * 3 + 1);
    const { written } = pgUtf8Encoder.encodeInto(text, this.buf.subarray(this.length));
    this.length += written;
    return this.u8(0);
  }

  /** Everything written since the last take, as a fresh array the caller owns. */
  take() {
    const out = this.buf.slice(0, this.length);
    this.length = 0;
    return out;
  }
}
