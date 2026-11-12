/**
 * MD5 (RFC 1321), only for PostgreSQL's legacy `md5` password method: WebCrypto has no MD5, and the method is refused
 * unless the user allows it, so this small implementation is all the page carries for it.
 */

const PG_MD5_SHIFT = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
const PG_MD5_K = Int32Array.from({ length: 64 }, (_x, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
const PG_HEX = "0123456789abcdef";

/**
 * The MD5 digest of some bytes.
 *
 * @param {Uint8Array} message
 * @returns {Uint8Array} 16 bytes
 */
export function pgMd5(message) {
  const n = message.length;
  const padded = new Uint8Array((((n + 8) >>> 6) + 1) << 6);
  padded.set(message);
  padded[n] = 0x80;
  const bits = n * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, bits >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(bits / 2 ** 32), true);
  let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
  const m = new Int32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) m[i] = view.getInt32(off + i * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      const t = (a + f + PG_MD5_K[i] + m[g]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + ((t << PG_MD5_SHIFT[i]) | (t >>> (32 - PG_MD5_SHIFT[i])))) | 0;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setInt32(0, a0, true);
  ov.setInt32(4, b0, true);
  ov.setInt32(8, c0, true);
  ov.setInt32(12, d0, true);
  return out;
}

/** Lower-case hex of some bytes. */
export function pgHex(bytes) {
  let s = "";
  for (const b of bytes) s += PG_HEX[b >> 4] + PG_HEX[b & 15];
  return s;
}

/**
 * The answer to AuthenticationMD5Password: "md5" + md5hex(md5hex(password + user) + salt), as the server stores and
 * then salts it.
 *
 * @param {string} user
 * @param {string} password
 * @param {Uint8Array} salt the 4 bytes the server sent
 * @returns {string}
 */
export function pgMd5Password(user, password, salt) {
  const enc = new TextEncoder();
  const inner = pgHex(pgMd5(enc.encode(password + user)));
  const salted = new Uint8Array(32 + salt.length);
  salted.set(enc.encode(inner));
  salted.set(salt, 32);
  return "md5" + pgHex(pgMd5(salted));
}
