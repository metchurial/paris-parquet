// Table metadata is JSON whose snapshot ids are random 63-bit longs: JSON.parse would round them to the nearest double,
// and a rounded id names no snapshot. This parser keeps every integer outside the safe range as a bigint; everything
// else is what JSON.parse gives. (The reviver's `context.source` would do it too, but not in every browser the page
// supports.)

/** Why table metadata could not be read; `code` says which way it failed. */
export class IcebergError extends Error {
  /**
   * @param {string} message
   * @param {"corrupt" | "unsupported" | "missing" | "invalid"} [code]
   */
  constructor(message, code = "corrupt") {
    super(message);
    this.name = "IcebergError";
    this.code = code;
  }
}

const ICE_JSON_WORDS = /** @type {const} */ ([["true", true], ["false", false], ["null", null]]);
const ICE_JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * Parses JSON text, giving integers beyond ±(2^53 − 1) as bigints.
 *
 * @param {string} text
 * @returns {any}
 */
export function iceParseJson(text) {
  let i = 0;
  const fail = (what) => {
    throw new IcebergError(`metadata JSON: ${what} at offset ${i}`);
  };
  const space = () => {
    for (;;) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else return;
    }
  };
  const string = () => {
    let out = "";
    let from = ++i;
    for (;;) {
      const c = text.charCodeAt(i);
      if (Number.isNaN(c)) fail("unterminated string");
      if (c === 34) {
        out += text.slice(from, i++);
        return out;
      }
      if (c === 92) {
        out += text.slice(from, i);
        const e = text[i + 1];
        i += 2;
        if (e === "u") {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("bad \\u escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          const map = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
          if (!Object.hasOwn(map, e)) fail("bad escape");
          out += map[e];
        }
        from = i;
      } else if (c < 32) {
        fail("control character in string");
      } else {
        i++;
      }
    }
  };
  const value = () => {
    space();
    const c = text[i];
    if (c === "{") {
      i++;
      const obj = {};
      space();
      if (text[i] === "}") {
        i++;
        return obj;
      }
      for (;;) {
        space();
        if (text[i] !== '"') fail("expected a key");
        const key = string();
        space();
        if (text[i++] !== ":") fail("expected ':'");
        Object.defineProperty(obj, key, { value: value(), enumerable: true, writable: true, configurable: true });
        space();
        const next = text[i++];
        if (next === "}") return obj;
        if (next !== ",") fail("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++;
      const arr = [];
      space();
      if (text[i] === "]") {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(value());
        space();
        const next = text[i++];
        if (next === "]") return arr;
        if (next !== ",") fail("expected ',' or ']'");
      }
    }
    if (c === '"') return string();
    for (const [word, v] of ICE_JSON_WORDS) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    ICE_JSON_NUMBER.lastIndex = i;
    const m = ICE_JSON_NUMBER.exec(text);
    if (!m) fail("unexpected character");
    i += m[0].length;
    const n = Number(m[0]);
    if (/^-?\d+$/.test(m[0]) && !Number.isSafeInteger(n)) return BigInt(m[0]);
    return n;
  };
  const out = value();
  space();
  if (i !== text.length) fail("text after the value");
  return out;
}

/**
 * JSON text of a value whose integers may be bigints (snapshot ids, sequence numbers): each bigint is written as the
 * integer it is, never rounded and never quoted, so iceParseJson (and any reader with exact longs) gets it back.
 *
 * @param {unknown} value
 * @param {number} [indent]
 * @returns {string}
 */
export function iceStringifyJson(value, indent) {
  /* a marker no real string will hold: bigints travel through JSON.stringify as marked strings, then lose the quotes */
  const mark = "\u0001big" + Math.random().toString(36).slice(2) + ":";
  const text = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? mark + v.toString() : v), indent);
  const quoted = JSON.stringify(mark).slice(1, -1);
  return text.replace(new RegExp('"' + quoted.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&") + '(-?\\d+)"', "g"), "$1");
}
