/**
 * SCRAM-SHA-256 (RFC 5802, RFC 7677) as PostgreSQL speaks it, on WebCrypto: PBKDF2 for the salted password, HMAC and
 * SHA-256 for the keys. There is no channel binding: the page never sees the TLS connection (the relay or the browser
 * holds it), so the gs2 header is `n,,` and SCRAM-SHA-256-PLUS is never chosen.
 */

const PG_SCRAM_GS2 = "n,,";
const PG_SCRAM_ENC = new TextEncoder();

/**
 * SASLprep's tables (RFC 4013, from RFC 3454), as code point ranges: the characters mapped to nothing (B.1), the
 * non-ASCII spaces mapped to U+0020 (C.1.2), and what is prohibited in the output: controls (C.2.1, C.2.2), private
 * use (C.3), non-characters (C.4), surrogates (C.5), characters inappropriate for plain text or canonical
 * representation (C.6, C.7), changing display properties (C.8) and tagging characters (C.9).
 */
const PG_SASL_NOTHING = [[0xad, 0xad], [0x34f, 0x34f], [0x1806, 0x1806], [0x180b, 0x180d], [0x200b, 0x200d], [0x2060, 0x2060], [0xfe00, 0xfe0f], [0xfeff, 0xfeff]];
const PG_SASL_SPACE = [[0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200b], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]];
const PG_SASL_PROHIBITED = [
  [0x0, 0x1f], [0x7f, 0x9f], [0x340, 0x341], [0x6dd, 0x6dd], [0x70f, 0x70f], [0x180e, 0x180e], [0x200c, 0x200f], [0x2028, 0x202e],
  [0x2060, 0x2063], [0x206a, 0x206f], [0x2ff0, 0x2ffb], [0xd800, 0xdfff], [0xe000, 0xf8ff], [0xfdd0, 0xfdef], [0xfeff, 0xfeff],
  [0xfff9, 0xffff], [0x1d173, 0x1d17a], [0xe0001, 0xe0001], [0xe0020, 0xe007f], [0xf0000, 0x10ffff],
];

/** Right-to-left characters (RandALCat), approximated by script: JS regular expressions have no Bidi_Class. */
const PG_SASL_RTL = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}]/u;
const PG_SASL_LETTER = /\p{L}/u;

function pgInRanges(cp, ranges) {
  for (const [lo, hi] of ranges) if (cp >= lo && cp <= hi) return true;
  return false;
}

/**
 * SASLprep (RFC 4013) of a password, or null where the server would give up on it.
 *
 * PostgreSQL prepares the password the same way when it stores the verifier and, when SASLprep fails, keeps the raw
 * password instead (src/common/saslprep.c); returning null tells the caller to do the same, which is what keeps both
 * sides agreeing. One known difference: the server also refuses code points unassigned in Unicode 3.2 (table A.1),
 * which this does not check, so a password holding a character newer than Unicode 3.2 together with one NFKC changes
 * would be prepared here and kept raw there.
 *
 * @param {string} password
 * @returns {string | null}
 */
export function pgSaslPrep(password) {
  /* an all-ASCII password is left as it is by every SASLprep step except the control check: the common case, and the
     one the server also short-cuts */
  if (/^[\x20-\x7E]*$/.test(password)) return password;
  let mapped = "";
  for (const ch of password) {
    const cp = /** @type {number} */ (ch.codePointAt(0));
    if (pgInRanges(cp, PG_SASL_NOTHING)) continue;
    mapped += pgInRanges(cp, PG_SASL_SPACE) ? " " : ch;
  }
  mapped = mapped.normalize("NFKC");
  const chars = [...mapped];
  if (chars.length === 0) return null;
  for (const ch of chars) {
    const cp = /** @type {number} */ (ch.codePointAt(0));
    /* the plane 1-16 non-characters (U+nFFFE, U+nFFFF) of C.4 */
    if (pgInRanges(cp, PG_SASL_PROHIBITED) || (cp & 0xfffe) === 0xfffe) return null;
  }
  /* RFC 3454 §6: a string with right-to-left characters holds no left-to-right one and starts and ends with one */
  if (chars.some((ch) => PG_SASL_RTL.test(ch))) {
    const ltr = chars.some((ch) => PG_SASL_LETTER.test(ch) && !PG_SASL_RTL.test(ch));
    if (ltr || !PG_SASL_RTL.test(chars[0]) || !PG_SASL_RTL.test(chars[chars.length - 1])) return null;
  }
  return mapped;
}

function pgBase64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function pgUnbase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function pgSubtle() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("SCRAM needs WebCrypto (crypto.subtle), which this page does not have: it must be opened from file://, https:// or localhost");
  return subtle;
}

async function pgHmac(keyBytes, message) {
  const subtle = pgSubtle();
  const key = await subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle.sign("HMAC", key, typeof message === "string" ? PG_SCRAM_ENC.encode(message) : message));
}

/** Parses "a=1,b=2" attribute lists; a value may itself contain "=". */
function pgScramAttributes(text) {
  const out = new Map();
  for (const part of text.split(",")) {
    const eq = part.indexOf("=");
    if (eq === 1) out.set(part[0], part.slice(2));
  }
  return out;
}

/** A client nonce: 18 random bytes as base64, printable and comma-free as SCRAM requires. */
export function pgScramNonce() {
  const bytes = new Uint8Array(18);
  globalThis.crypto.getRandomValues(bytes);
  return pgBase64(bytes);
}

/**
 * One SCRAM-SHA-256 exchange, client side.
 *
 * PostgreSQL takes the user name from the startup packet and ignores the one in SCRAM, so `user` is "" there; it is a
 * parameter only so the RFC 7677 example can be checked.
 */
export class PgScramClient {
  /**
   * @param {string} password
   * @param {{ user?: string, nonce?: string }} [options]
   */
  constructor(password, options = {}) {
    this.password = password;
    this.nonce = options.nonce ?? pgScramNonce();
    const user = (options.user ?? "").replace(/=/g, "=3D").replace(/,/g, "=2C");
    this.clientFirstBare = "n=" + user + ",r=" + this.nonce;
    /** @type {string | null} */
    this.serverSignature = null;
    /** the server's PBKDF2 iteration count, once its first message is read */
    this.iterations = 0;
  }

  /** The client-first-message, sent in SASLInitialResponse. */
  first() {
    return PG_SCRAM_GS2 + this.clientFirstBare;
  }

  /**
   * The client-final-message, given the server-first-message.
   *
   * @param {string} serverFirst
   * @returns {Promise<string>}
   */
  async final(serverFirst) {
    const attrs = pgScramAttributes(serverFirst);
    if (attrs.has("e")) throw new Error("SCRAM: the server refused the exchange: " + attrs.get("e"));
    const nonce = attrs.get("r"), salt = attrs.get("s"), iterations = Number(attrs.get("i"));
    if (!nonce || !nonce.startsWith(this.nonce) || nonce.length === this.nonce.length) throw new Error("SCRAM: the server's nonce does not extend ours");
    if (!salt) throw new Error("SCRAM: the server sent no salt");
    /* a huge count would freeze the page in PBKDF2; PostgreSQL's default is 4096 and its maximum setting 2^31 */
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10_000_000) throw new Error("SCRAM: unusable iteration count " + attrs.get("i"));
    /* the one thing of the server's message the trace may say: a count, not the nonce or the salt */
    this.iterations = iterations;
    const prepared = pgSaslPrep(this.password) ?? this.password;
    const subtle = pgSubtle();
    const base = await subtle.importKey("raw", PG_SCRAM_ENC.encode(prepared), "PBKDF2", false, ["deriveBits"]);
    const salted = new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: pgUnbase64(salt), iterations }, base, 256));
    const clientKey = await pgHmac(salted, "Client Key");
    const storedKey = new Uint8Array(await subtle.digest("SHA-256", clientKey));
    const withoutProof = "c=" + btoa(PG_SCRAM_GS2) + ",r=" + nonce;
    const authMessage = this.clientFirstBare + "," + serverFirst + "," + withoutProof;
    const signature = await pgHmac(storedKey, authMessage);
    const proof = clientKey.map((b, i) => b ^ signature[i]);
    const serverKey = await pgHmac(salted, "Server Key");
    this.serverSignature = pgBase64(await pgHmac(serverKey, authMessage));
    return withoutProof + ",p=" + pgBase64(proof);
  }

  /**
   * Checks the server-final-message: the server proves it knew the verifier too. Throws when it did not.
   *
   * @param {string} serverFinal
   */
  verify(serverFinal) {
    const attrs = pgScramAttributes(serverFinal);
    if (attrs.has("e")) throw new Error("SCRAM: the server refused the proof: " + attrs.get("e"));
    if (this.serverSignature === null || attrs.get("v") !== this.serverSignature) {
      throw new Error("SCRAM: the server's signature is wrong; it does not know this password, so the connection is dropped");
    }
  }
}
