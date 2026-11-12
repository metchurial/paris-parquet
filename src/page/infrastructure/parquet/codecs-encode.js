// Compressors for the pages the parquet writer emits: the other half of
// infrastructure/parquet/codecs.js. Snappy and LZ4 (raw block format) are small LZ77 encoders written
// here, and the WebAssembly encoder kernels (paris-kernels src/codecs) give the same bytes
// faster, so encCompress tries those first; gzip is the browser's CompressionStream.
// ZSTD is written by its kernel alone (there is no JS zstd encoder), so a browser
// that cannot run the kernels cannot write it. BROTLI and LZO are refused by name.
//
// Every encoder takes a Uint8Array and gives back a fresh Uint8Array that the
// decoders in infrastructure/parquet/codecs.js (and pyarrow, duckdb) read back to the same bytes.

import { KERNELS, kernelCompress } from "../kernels/index.js";
import { throughTransform } from "./codecs.js";

/** Grows a byte buffer by doubling; the encoders append into it without a size guess up front. */
export class EncBuf {
  constructor(cap) {
    this.b = new Uint8Array(Math.max(64, cap | 0));
    this.n = 0;
  }
  ensure(k) {
    if (this.n + k <= this.b.length) return;
    let c = this.b.length * 2;
    while (c < this.n + k) c *= 2;
    const nb = new Uint8Array(c);
    nb.set(this.b.subarray(0, this.n));
    this.b = nb;
  }
  byte(v) { this.ensure(1); this.b[this.n++] = v; }
  bytes(src, from, to) {
    const len = to - from;
    this.ensure(len);
    this.b.set(from === 0 && to === src.length ? src : src.subarray(from, to), this.n);
    this.n += len;
  }
  uvarint(v) {
    this.ensure(10);
    while (v >= 0x80) { this.b[this.n++] = (v % 128) | 0x80; v = Math.floor(v / 128); }
    this.b[this.n++] = v;
  }
  done() { return this.b.slice(0, this.n); }
}

const ENC_HASH_BITS = 14, ENC_HASH_SIZE = 1 << ENC_HASH_BITS;
/* a 32-bit multiply (Math.imul): the encoder kernels hash the same way, which is what makes their output these bytes */
const encHash4 = (b, p) => (Math.imul(b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24), 0x1e35a7bd) >>> (32 - ENC_HASH_BITS));

/** Snappy block format: a varint of the uncompressed length, then literal and copy tags. */
export function encSnappy(src) {
  const n = src.length;
  const out = new EncBuf(32 + n + (n >> 6));
  out.uvarint(n);
  if (n === 0) return out.done();
  const table = new Int32Array(ENC_HASH_SIZE).fill(-1);
  let lit = 0;                                     /* start of the pending literal run */
  let p = 0;
  const limit = n - 4;                             /* a match needs four bytes to hash */
  while (p < limit) {
    const h = encHash4(src, p);
    const cand = table[h];
    table[h] = p;
    if (cand >= 0 && p - cand <= 0xffffffff &&
        src[cand] === src[p] && src[cand + 1] === src[p + 1] && src[cand + 2] === src[p + 2] && src[cand + 3] === src[p + 3]) {
      if (lit < p) encSnappyLiteral(out, src, lit, p);
      let len = 4;
      while (p + len < n && src[cand + len] === src[p + len]) len++;
      const off = p - cand;
      /* copies of at most 64 bytes; leave the last piece at least four long */
      let rest = len;
      while (rest >= 68) { encSnappyCopy(out, off, 64); rest -= 64; }
      if (rest > 64) { encSnappyCopy(out, off, 60); rest -= 60; }
      encSnappyCopy(out, off, rest);
      p += len;
      lit = p;
      if (p < limit) table[encHash4(src, p - 1)] = p - 1;
    } else {
      p++;
    }
  }
  if (lit < n) encSnappyLiteral(out, src, lit, n);
  return out.done();
}
export function encSnappyLiteral(out, src, from, to) {
  const len = to - from, n = len - 1;
  if (n < 60) out.byte(n << 2);
  else if (n < 0x100) { out.byte(60 << 2); out.byte(n); }
  else if (n < 0x10000) { out.byte(61 << 2); out.byte(n & 0xff); out.byte(n >> 8); }
  else if (n < 0x1000000) { out.byte(62 << 2); out.byte(n & 0xff); out.byte((n >> 8) & 0xff); out.byte(n >> 16); }
  else { out.byte(63 << 2); out.byte(n & 0xff); out.byte((n >> 8) & 0xff); out.byte((n >> 16) & 0xff); out.byte((n >>> 24) & 0xff); }
  out.bytes(src, from, to);
}
export function encSnappyCopy(out, off, len) {
  if (len >= 4 && len <= 11 && off < 2048) {
    out.byte(1 | ((len - 4) << 2) | ((off >> 8) << 5));
    out.byte(off & 0xff);
  } else if (off < 65536) {
    out.byte(2 | ((len - 1) << 2));
    out.byte(off & 0xff); out.byte(off >> 8);
  } else {
    out.byte(3 | ((len - 1) << 2));
    out.byte(off & 0xff); out.byte((off >> 8) & 0xff); out.byte((off >> 16) & 0xff); out.byte((off >>> 24) & 0xff);
  }
}

/** LZ4 block format (parquet LZ4_RAW): token, literals, 2-byte offset, match length; the tail stays literal. */
export function encLz4Raw(src) {
  const n = src.length;
  const out = new EncBuf(32 + n + (n >> 6));
  if (n === 0) return out.done();
  const table = new Int32Array(ENC_HASH_SIZE).fill(-1);
  let lit = 0, p = 0;
  /* the last match must start 12 bytes before the end and the last 5 bytes are literals */
  const matchLimit = n - 12, endLimit = n - 5;
  while (p < matchLimit) {
    const h = encHash4(src, p);
    const cand = table[h];
    table[h] = p;
    if (cand >= 0 && p - cand < 65536 &&
        src[cand] === src[p] && src[cand + 1] === src[p + 1] && src[cand + 2] === src[p + 2] && src[cand + 3] === src[p + 3]) {
      let len = 4;
      while (p + len < endLimit && src[cand + len] === src[p + len]) len++;
      encLz4Sequence(out, src, lit, p, p - cand, len);
      p += len;
      lit = p;
    } else {
      p++;
    }
  }
  /* final literals only: a token with a match length of 0 and no offset */
  const litLen = n - lit;
  encLz4Length(out, litLen, 15, 0);
  out.bytes(src, lit, n);
  return out.done();
}
function encLz4Length(out, len, tokenMax, low) {
  /* the token's nibble holds up to 15 (or 15 meaning "more follows"), the rest in 255-byte steps */
  if (len < tokenMax) { out.byte((len << 4) | low); return; }
  out.byte((15 << 4) | low);
  let rest = len - 15;
  while (rest >= 255) { out.byte(255); rest -= 255; }
  out.byte(rest);
}
function encLz4Sequence(out, src, litFrom, litTo, off, matchLen) {
  const litLen = litTo - litFrom, ml = matchLen - 4;
  /* token: literal length high nibble, match length low nibble */
  const litNib = litLen < 15 ? litLen : 15, mlNib = ml < 15 ? ml : 15;
  out.byte((litNib << 4) | mlNib);
  if (litLen >= 15) { let rest = litLen - 15; while (rest >= 255) { out.byte(255); rest -= 255; } out.byte(rest); }
  out.bytes(src, litFrom, litTo);
  out.byte(off & 0xff); out.byte(off >> 8);
  if (ml >= 15) { let rest = ml - 15; while (rest >= 255) { out.byte(255); rest -= 255; } out.byte(rest); }
}

/** One gzip member through the platform's CompressionStream (the stream API has no level parameter). */
export async function encGzip(src) {
  return throughTransform(src, new CompressionStream("gzip"));
}

export const ENC_CODECS = ["UNCOMPRESSED", "SNAPPY", "GZIP", "LZ4_RAW", "ZSTD"];
/**
 * The one dispatch the writer calls; a codec without an encoder here is refused by name.
 * @param {string} codec
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
export async function encCompress(codec, bytes) {
  switch (codec) {
    case "UNCOMPRESSED": return bytes;
    case "SNAPPY": return kernelCompress("SNAPPY", bytes) || encSnappy(bytes);
    case "GZIP": return await encGzip(bytes);
    case "LZ4_RAW": return kernelCompress("LZ4_RAW", bytes) || encLz4Raw(bytes);
    case "ZSTD": {
      const z = kernelCompress("ZSTD", bytes);
      if (z) return z;
      throw new Error("Not written: ZSTD is compressed by the page's WebAssembly kernel, which " +
        (KERNELS.off ? "is switched off" : "this browser cannot run" + (KERNELS.reason ? " (" + KERNELS.reason + ")" : "")) +
        ". Choose UNCOMPRESSED, SNAPPY, GZIP or LZ4_RAW.");
    }
    case "BROTLI": case "LZO": case "LZ4":
      throw new Error("Not written: this page has no " + codec + " encoder yet (it reads " + codec +
        (codec === "LZ4" ? "; write LZ4_RAW instead" : "") + "). Choose UNCOMPRESSED, SNAPPY, GZIP, LZ4_RAW or ZSTD.");
    default: throw new Error("Not written: unknown compression codec " + codec + ".");
  }
}
