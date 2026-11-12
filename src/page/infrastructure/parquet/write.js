// The parquet writer: a relation of columns goes out as a parquet file,
// one row group at a time. It mirrors the reader in infrastructure/parquet/thrift.js / infrastructure/parquet/encoding.js
// rather than sharing code with it: thrift compact is written field by field,
// pages are PLAIN or dictionary-encoded (with the DELTA and BYTE_STREAM_SPLIT
// encodings on request), definition levels are RLE, and every column chunk
// carries exact statistics plus a page index so this page's own pushdown can
// skip pages of a file it wrote. The output is a pure function of the input
// and the options: no timestamp, no random value, the same bytes every time.
//
// Bloom filters (split-block, xxHash64) are read but not written.

import { bitWidth } from "./codecs.js";
import { EncBuf, encCompress } from "./codecs-encode.js";

export const PW_T = { BOOL: 1, I8: 3, I16: 4, I32: 5, I64: 6, DOUBLE: 7, BINARY: 8, LIST: 9, STRUCT: 12 };
const pwUtf8 = new TextEncoder();

/** Writes a struct: `fields` is [[id, type, value], ...] in increasing id order; a null value is left out. */
export function pwStruct(buf, fields) {
  let last = 0;
  for (const f of fields) {
    const id = f[0], t = f[1], v = f[2];
    if (v === null || v === undefined) continue;
    const nib = t === PW_T.BOOL ? (v ? 1 : 2) : t;
    const delta = id - last;
    if (delta > 0 && delta < 16) buf.byte((delta << 4) | nib);
    else { buf.byte(nib); pwZigzag(buf, id); }
    last = id;
    if (t !== PW_T.BOOL) pwValue(buf, t, v);
  }
  buf.byte(0);
}
export function pwZigzag(buf, v) {
  if (typeof v === "bigint") {
    const z = v >= 0n ? v * 2n : -v * 2n - 1n;
    let u = z;
    buf.ensure(11);
    while (u >= 0x80n) { buf.b[buf.n++] = Number(u & 0x7fn) | 0x80; u >>= 7n; }
    buf.b[buf.n++] = Number(u);
    return;
  }
  buf.uvarint(v >= 0 ? v * 2 : -v * 2 - 1);
}
export function pwValue(buf, t, v) {
  switch (t) {
    case PW_T.I8: buf.byte(v & 0xff); return;
    case PW_T.I16: case PW_T.I32: case PW_T.I64: pwZigzag(buf, v); return;
    case PW_T.DOUBLE: {
      buf.ensure(8);
      new DataView(buf.b.buffer, buf.b.byteOffset + buf.n, 8).setFloat64(0, v, true);
      buf.n += 8;
      return;
    }
    case PW_T.BINARY: {
      const bytes = typeof v === "string" ? pwUtf8.encode(v) : v;
      buf.uvarint(bytes.length);
      buf.bytes(bytes, 0, bytes.length);
      return;
    }
    case PW_T.LIST: {
      const et = v.type, items = v.items, n = items.length;
      if (n < 15) buf.byte((n << 4) | et);
      else { buf.byte(0xf0 | et); buf.uvarint(n); }
      for (let i = 0; i < n; i++) {
        if (et === PW_T.BOOL) buf.byte(items[i] ? 1 : 2);
        else if (et === PW_T.STRUCT) pwStruct(buf, items[i]);
        else pwValue(buf, et, items[i]);
      }
      return;
    }
    case PW_T.STRUCT: pwStruct(buf, v); return;
    default: throw new Error("thrift write: unknown type " + t);
  }
}
const pwList = (type, items) => ({ type, items });

/** RLE / bit-packed hybrid, as the reader's rleHybrid reads it: runs of eight or more as RLE, the rest bit-packed. */
export function pwRleHybrid(buf, values, n, width) {
  const byteWidth = (width + 7) >> 3;
  let i = 0;
  while (i < n) {
    const v = values[i];
    let j = i + 1;
    while (j < n && values[j] === v) j++;
    if (j - i >= 8) {
      buf.uvarint((j - i) * 2);
      buf.ensure(byteWidth);
      let x = v;
      for (let k = 0; k < byteWidth; k++) { buf.b[buf.n++] = x & 0xff; x = Math.floor(x / 256); }
      i = j;
      continue;
    }
    /* literal: whole groups of eight up to a group boundary where a long run starts, or the end (the only place
       padding is allowed, since a reader takes all eight values of a group) */
    let k = i;
    for (;;) {
      k = Math.min(n, k + 8);
      if (k >= n) break;
      const w = values[k];
      let m = k + 1;
      while (m < n && values[m] === w) m++;
      if (m - k >= 8) break;
    }
    const count = k - i, groups = (count + 7) >> 3;
    buf.uvarint(groups * 2 + 1);
    buf.ensure(groups * width);
    let acc = 0, bits = 0;
    for (let q = 0; q < groups * 8; q++) {
      const val = q < count ? values[i + q] : 0;
      acc += val * 2 ** bits; bits += width;
      while (bits >= 8) { buf.b[buf.n++] = acc % 256; acc = Math.floor(acc / 256); bits -= 8; }
    }
    i = k;
  }
}

/** DELTA_BINARY_PACKED: block of 128 in four miniblocks of 32; int64 deltas run in BigInt so they stay exact. */
export function pwDeltaBinaryPacked(buf, values, n, big) {
  const BLOCK = 128, MINI = 4, PER = 32;
  buf.uvarint(BLOCK); buf.uvarint(MINI); buf.uvarint(n);
  if (n === 0) { pwZigzag(buf, 0); return; }
  const first = big ? BigInt.asIntN(64, BigInt(values[0])) : values[0];
  pwZigzag(buf, first);
  let prev = first;
  const deltas = big ? new Array(BLOCK) : new Float64Array(BLOCK);
  for (let start = 1; start < n; start += BLOCK) {
    const count = Math.min(BLOCK, n - start);
    let minDelta = null;
    for (let i = 0; i < count; i++) {
      const cur = big ? BigInt.asIntN(64, BigInt(values[start + i])) : values[start + i];
      const d = big ? BigInt.asIntN(64, cur - prev) : cur - prev;
      deltas[i] = d;
      prev = cur;
      if (minDelta === null || d < minDelta) minDelta = d;
    }
    pwZigzag(buf, minDelta);
    const widths = new Array(MINI).fill(0);
    const minis = Math.ceil(count / PER);
    for (let m = 0; m < minis; m++) {
      let maxRel = big ? 0n : 0;
      for (let i = m * PER; i < Math.min(count, (m + 1) * PER); i++) {
        const rel = deltas[i] - minDelta;
        if (rel > maxRel) maxRel = rel;
      }
      /* a width one too wide is harmless; log2 of a double rounds up at worst */
      widths[m] = big ? (maxRel === 0n ? 0 : maxRel.toString(2).length) : maxRel === 0 ? 0 : maxRel <= 0xffffffff ? bitWidth(maxRel) : Math.floor(Math.log2(maxRel)) + 1;
    }
    for (let m = 0; m < MINI; m++) buf.byte(widths[m]);
    for (let m = 0; m < minis; m++) {
      const w = widths[m];
      if (w === 0) continue;
      buf.ensure(PER * w / 8 + 8);
      /* pack in BigInt when the width can exceed what a double holds exactly */
      if (big || w > 31) {
        let acc = 0n, bits = 0;
        for (let i = m * PER; i < (m + 1) * PER; i++) {
          const rel = i < count ? BigInt(deltas[i] - minDelta) : 0n;
          acc |= rel << BigInt(bits); bits += w;
          while (bits >= 8) { buf.b[buf.n++] = Number(acc & 0xffn); acc >>= 8n; bits -= 8; }
        }
      } else {
        let acc = 0, bits = 0;
        for (let i = m * PER; i < (m + 1) * PER; i++) {
          const rel = i < count ? deltas[i] - minDelta : 0;
          acc += rel * 2 ** bits; bits += w;
          while (bits >= 8) { buf.b[buf.n++] = acc % 256; acc = Math.floor(acc / 256); bits -= 8; }
        }
      }
    }
  }
}

function pwPutI64(buf, v) {
  buf.ensure(8);
  const dv = new DataView(buf.b.buffer, buf.b.byteOffset + buf.n, 8);
  if (typeof v === "bigint") dv.setBigInt64(0, BigInt.asIntN(64, v), true);
  else {
    const hi = Math.floor(v / 4294967296), lo = v - hi * 4294967296;
    dv.setUint32(0, lo, true);
    dv.setInt32(4, hi, true);
  }
  buf.n += 8;
}
function pwPutPlain(buf, kind, v, typeLength) {
  switch (kind) {
    case "i32": buf.ensure(4); new DataView(buf.b.buffer, buf.b.byteOffset + buf.n, 4).setInt32(0, v | 0, true); buf.n += 4; return;
    case "u32": buf.ensure(4); new DataView(buf.b.buffer, buf.b.byteOffset + buf.n, 4).setUint32(0, v >>> 0, true); buf.n += 4; return;
    case "i64": pwPutI64(buf, v); return;
    case "f32": buf.ensure(4); new DataView(buf.b.buffer, buf.b.byteOffset + buf.n, 4).setFloat32(0, v, true); buf.n += 4; return;
    case "f64": buf.ensure(8); new DataView(buf.b.buffer, buf.b.byteOffset + buf.n, 8).setFloat64(0, v, true); buf.n += 8; return;
    case "bytes": {
      if (typeof v === "string") {
        buf.ensure(4 + v.length * 3);
        const r = pwUtf8.encodeInto(v, buf.b.subarray(buf.n + 4));
        new DataView(buf.b.buffer, buf.b.byteOffset + buf.n, 4).setUint32(0, r.written, true);
        buf.n += 4 + r.written;
      } else {
        buf.ensure(4 + v.length);
        new DataView(buf.b.buffer, buf.b.byteOffset + buf.n, 4).setUint32(0, v.length, true);
        buf.n += 4;
        buf.b.set(v, buf.n); buf.n += v.length;
      }
      return;
    }
    case "flba": buf.ensure(typeLength); buf.b.set(v, buf.n); buf.n += typeLength; return;
    default: throw new Error("plain: unknown kind " + kind);
  }
}
/** One PLAIN-encoded value on its own, the form statistics take (a byte array without its length). */
function pwStatBytes(kind, v, typeLength) {
  const buf = new EncBuf(16);
  if (kind === "bool") buf.byte(v ? 1 : 0);
  else if (kind === "bytes") { const bytes = typeof v === "string" ? pwUtf8.encode(v) : v; buf.bytes(bytes, 0, bytes.length); }
  else pwPutPlain(buf, kind, v, typeLength);
  return buf.done();
}
const pwPhysBytes = (kind, v, typeLength) => kind === "i32" || kind === "u32" || kind === "f32" ? 4 : kind === "i64" || kind === "f64" ? 8
  : kind === "bool" ? 0.125 : kind === "flba" ? typeLength : typeof v === "string" ? 4 + v.length : 4 + v.length;

/* ordering for statistics: numeric for numbers and BigInt, code points for text (that is UTF-8 byte order), bytes for binary */
function pwCmpNum(a, b) {
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  const x = typeof a === "bigint" ? a : BigInt(a), y = typeof b === "bigint" ? b : BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
function pwCmpText(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let ca = a.charCodeAt(i), cb = b.charCodeAt(i);
    if (ca === cb) continue;
    /* surrogates sort above every BMP code unit in UTF-8 order, unlike UTF-16 */
    if (ca >= 0xd800 && ca <= 0xdfff) ca += 0x10000;
    if (cb >= 0xd800 && cb <= 0xdfff) cb += 0x10000;
    return ca < cb ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}
function pwCmpBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}
function pwComparator(kind) {
  if (kind === "bool") return (a, b) => (a === b ? 0 : a ? 1 : -1);
  if (kind === "bytes") return (a, b) => (typeof a === "string" && typeof b === "string" ? pwCmpText(a, b) : pwCmpBytes(pwAsBytes(a), pwAsBytes(b)));
  if (kind === "flba") return pwCmpBytes;
  return pwCmpNum;
}
const pwAsBytes = (v) => (typeof v === "string" ? pwUtf8.encode(v) : v);
/** A Map key for a physical value: floats keep -0 apart from 0, binary is keyed by its bytes. */
function pwDictKey(kind, v) {
  if (kind === "f32" || kind === "f64") return v === 0 && 1 / v < 0 ? "-0" : v;
  if (kind === "bytes" || kind === "flba") {
    if (typeof v === "string") return v;
    let s = "";
    for (let i = 0; i < v.length; i += 4096) s += String.fromCharCode.apply(null, v.subarray(i, i + 4096));
    return "\u0000" + s;
  }
  return v;
}

export function pwDecimalUnscaled(text, scale) {
  const s = String(text).trim();
  const neg = s[0] === "-";
  const body = neg || s[0] === "+" ? s.slice(1) : s;
  const dot = body.indexOf(".");
  let int = dot < 0 ? body : body.slice(0, dot), frac = dot < 0 ? "" : body.slice(dot + 1);
  if (!/^\d*$/.test(int) || !/^\d*$/.test(frac)) throw new Error("not a decimal: " + text);
  let round = false;
  if (frac.length > scale) { round = frac.charCodeAt(scale) >= 53; frac = frac.slice(0, scale); }
  while (frac.length < scale) frac += "0";
  let v = BigInt((int || "0") + frac);
  if (round) v += 1n;
  return neg ? -v : v;
}
function pwDecimalDigits(rows, n) {
  let int = 1, frac = 0;
  for (let i = 0; i < n; i++) {
    const v = rows[i];
    if (v === null || v === undefined) continue;
    const s = String(v).replace(/^[-+]/, "");
    const dot = s.indexOf(".");
    const ip = dot < 0 ? s : s.slice(0, dot), fp = dot < 0 ? "" : s.slice(dot + 1);
    if (ip.replace(/^0+/, "").length > int) int = ip.replace(/^0+/, "").length;
    if (fp.length > frac) frac = fp.length;
  }
  return { precision: Math.max(1, int + frac), scale: frac };
}
function pwBigToBE(v, len) {
  const out = new Uint8Array(len);
  let x = BigInt.asUintN(len * 8, v);
  for (let i = len - 1; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
}
const pwDecimalBytes = (p) => Math.ceil((p * Math.log2(10) + 1) / 8);

export const PW_DEFAULTS = {
  codec: "SNAPPY", rowGroupRows: 131072, rowGroupBytes: 128 * 1024 * 1024, pageBytes: 1024 * 1024,
  dictionary: true, dictionaryMaxBytes: 1024 * 1024, statistics: true, pageIndex: true, pageVersion: 1,
  timestampUnit: "MICROS", createdBy: "paris-parquet", keyValue: {}, encodings: {}, columnCodec: {}, required: {},
  dropRefused: false,
};
const PW_CT = { UTF8: 0, ENUM: 4, DECIMAL: 5, DATE: 6, TIME_MILLIS: 7, TIME_MICROS: 8, TIMESTAMP_MILLIS: 9, TIMESTAMP_MICROS: 10,
  UINT_8: 11, UINT_16: 12, UINT_32: 13, UINT_64: 14, INT_8: 15, INT_16: 16, INT_32: 17, INT_64: 18, JSON: 19 };
const PW_PTYPE = { BOOLEAN: 0, INT32: 1, INT64: 2, FLOAT: 4, DOUBLE: 5, BYTE_ARRAY: 6, FIXED_LEN_BYTE_ARRAY: 7 };
const PW_UNIT_ID = { MILLIS: 1, MICROS: 2, NANOS: 3 };
const pwUnitStruct = (unit) => [[PW_UNIT_ID[unit], PW_T.STRUCT, []]];

const pwIsNull = (v) => v === null || v === undefined;
const pwUuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function pwUuidBytes(s) {
  const h = s.replace(/-/g, ""), out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Looks at the values when the spec does not settle the physical type (derived numbers, fixed-length binary). */
function pwInspect(rows, n) {
  let allInt = true, fits32 = true, any = false, fixedLen = -1, allUuid = true;
  for (let i = 0; i < n; i++) {
    const v = rows[i];
    if (pwIsNull(v)) continue;
    any = true;
    if (typeof v === "bigint") { fits32 = false; continue; }
    if (typeof v === "number") {
      if (!Number.isInteger(v)) { allInt = false; fits32 = false; }
      else if (v < -2147483648 || v > 2147483647) fits32 = false;
      continue;
    }
    allInt = false; fits32 = false;
    if (v instanceof Uint8Array) { fixedLen = fixedLen === -1 ? v.length : fixedLen === v.length ? fixedLen : -2; allUuid = false; }
    else if (typeof v === "string") { if (!pwUuidRe.test(v)) allUuid = false; }
    else allUuid = false;
  }
  return { any, allInt, fits32, fixedLen, allUuid };
}

/**
 * Decides one column's leaf: physical type, logical type, the converter from
 * the runtime value to the physical one, and how it compares for statistics.
 */
export function pwColumnPlan(col, options, n) {
  const spec = col.spec || {}, type = col.type || null, rows = col.rows;
  const name = col.name;
  const label = spec.label || "";
  const utc = spec.utc === true || !!(type && type.utc === true);
  let physical = null, kind = null, logical = null, converted = null, typeLength = null, precision = null, scale = null, toPhys = null, unit = null, digitsFromValues = false;
  const refuse = (why) => ({ name, refused: why });

  const t = type ? type.t : null;
  const numLabel = /^(u?int(8|16|32|64)|float(16)?|double|count)$/.test(label) ? label : null;
  const isDecimal = spec.decimal === true || t === "decimal";
  const leaf = col.leaf || null;

  if (spec.kind === "nested" || t === "array" || t === "map" || t === "struct") return refuse("nested values are not written yet (#63)");
  if (t === "interval" || label === "interval") return refuse("an interval cannot be stored in a parquet column; cast it first");
  if (spec.kind === "binary" && label.startsWith("fixed[") && !isDecimal) {
    const len = +label.slice(6, -1);
    const ins = pwInspect(rows, n);
    if (ins.fixedLen === len || !ins.any) { physical = "FIXED_LEN_BYTE_ARRAY"; kind = "flba"; typeLength = len; toPhys = (v) => v; }
  }
  if (physical) { /* settled above */ }
  else if (isDecimal) {
    let p = leaf && leaf.precision ? (leaf.logical && leaf.logical.precision != null ? leaf.logical.precision : leaf.precision) : type && type.p != null ? type.p : null;
    let s = leaf && leaf.precision ? (leaf.logical && leaf.logical.scale != null ? leaf.logical.scale : leaf.scale || 0) : type && type.s != null ? type.s : null;
    if (p == null || s == null) {
      const m = /^decimal\((\d+),(\d+)\)$/.exec(label);
      if (m) { p = +m[1]; s = +m[2]; } else { const d = pwDecimalDigits(rows, n); p = d.precision; s = d.scale; digitsFromValues = true; }
    }
    precision = p; scale = s;
    logical = [[5, PW_T.STRUCT, [[1, PW_T.I32, s], [2, PW_T.I32, p]]]];
    converted = PW_CT.DECIMAL;
    if (p <= 9) { physical = "INT32"; kind = "i32"; toPhys = (v) => Number(pwDecimalUnscaled(v, s)); }
    else if (p <= 18) { physical = "INT64"; kind = "i64"; toPhys = (v) => pwDecimalUnscaled(v, s); }
    else {
      physical = "FIXED_LEN_BYTE_ARRAY"; kind = "flba"; typeLength = pwDecimalBytes(p);
      toPhys = (v) => pwBigToBE(pwDecimalUnscaled(v, s), typeLength);
    }
    /* a decimal value may also arrive as a number or BigInt from the engine */
    const inner = toPhys;
    toPhys = (v) => inner(typeof v === "string" ? v : typeof v === "bigint" ? v.toString() : String(v));
  } else if (spec.kind === "bool" || t === "boolean") { physical = "BOOLEAN"; kind = "bool"; toPhys = (v) => v === true || v === 1; }
  else if (spec.kind === "temporal" || t === "date" || t === "time" || t === "timestamp") {
    const sub = spec.sub || t;
    if (sub === "date") { physical = "INT32"; kind = "i32"; logical = [[6, PW_T.STRUCT, []]]; converted = PW_CT.DATE; toPhys = (v) => Math.round(v / 86400000); }
    else if (sub === "time") {
      unit = label === "time[millis]" ? "MILLIS" : "MICROS";
      if (unit === "MILLIS") { physical = "INT32"; kind = "i32"; converted = PW_CT.TIME_MILLIS; toPhys = (v) => Math.round(v); }
      else { physical = "INT64"; kind = "i64"; converted = PW_CT.TIME_MICROS; toPhys = (v) => Math.round(v * 1000); }
      logical = [[7, PW_T.STRUCT, [[1, PW_T.BOOL, utc], [2, PW_T.STRUCT, pwUnitStruct(unit)]]]];
    } else {
      unit = options.timestampUnit || "MICROS";
      physical = "INT64"; kind = "i64";
      if (unit === "MILLIS") { toPhys = (v) => Math.round(v); converted = utc ? PW_CT.TIMESTAMP_MILLIS : null; }
      else if (unit === "MICROS") { toPhys = (v) => Math.round(v * 1000); converted = utc ? PW_CT.TIMESTAMP_MICROS : null; }
      else if (unit === "NANOS") { toPhys = (v) => BigInt(Math.round(v * 1000)) * 1000n; }
      else return refuse("unknown timestamp unit " + unit);
      logical = [[8, PW_T.STRUCT, [[1, PW_T.BOOL, utc], [2, PW_T.STRUCT, pwUnitStruct(unit)]]]];
    }
  } else if (spec.kind === "string" || t === "string") {
    const ins = label === "uuid" ? pwInspect(rows, n) : null;
    if (ins && ins.any && ins.allUuid) { physical = "FIXED_LEN_BYTE_ARRAY"; kind = "flba"; typeLength = 16; logical = [[14, PW_T.STRUCT, []]]; toPhys = pwUuidBytes; }
    else if (label.endsWith("(utf-8)")) {
      /* bytes the reader sniffed as text: the file said binary, so the copy says binary too */
      physical = "BYTE_ARRAY"; kind = "bytes"; toPhys = (v) => v;
    } else {
      physical = "BYTE_ARRAY"; kind = "bytes";
      const which = label === "json" ? 12 : label === "enum" ? 4 : 1;
      logical = [[which, PW_T.STRUCT, []]];
      converted = which === 12 ? PW_CT.JSON : which === 4 ? PW_CT.ENUM : PW_CT.UTF8;
      toPhys = (v) => (typeof v === "string" ? v : v instanceof Uint8Array ? v : String(v));
    }
  } else if (spec.kind === "binary" || t === "binary") { physical = "BYTE_ARRAY"; kind = "bytes"; toPhys = (v) => v; }
  else if (spec.kind === "number" || t === "int" || t === "smallint" || t === "tinyint" || t === "bigint" || t === "float" || t === "double") {
    const pick = numLabel || (t === "int" ? "int32" : t === "smallint" ? "int16" : t === "tinyint" ? "int8" : t === "bigint" ? "int64" : t === "float" ? "float" : t === "double" ? "double" : null);
    let chosen = pick;
    if (!chosen) {
      const ins = pwInspect(rows, n);
      chosen = spec.physical === "DOUBLE" || spec.physical === "FLOAT" ? "double" : !ins.any ? "int32" : ins.allInt ? (ins.fits32 ? "int32" : "int64") : "double";
    }
    switch (chosen) {
      case "int8": case "int16": case "int32":
        physical = "INT32"; kind = "i32"; toPhys = (v) => Number(v);
        if (chosen !== "int32") { const bits = +chosen.slice(3); logical = [[10, PW_T.STRUCT, [[1, PW_T.I8, bits], [2, PW_T.BOOL, true]]]]; converted = PW_CT["INT_" + bits]; }
        break;
      case "uint8": case "uint16": case "uint32": {
        const bits = +chosen.slice(4);
        physical = "INT32"; kind = "u32"; toPhys = (v) => Number(v);
        logical = [[10, PW_T.STRUCT, [[1, PW_T.I8, bits], [2, PW_T.BOOL, false]]]]; converted = PW_CT["UINT_" + bits];
        break;
      }
      case "int64": case "count": physical = "INT64"; kind = "i64"; toPhys = (v) => v; break;
      case "uint64":
        physical = "INT64"; kind = "i64"; toPhys = (v) => v;
        logical = [[10, PW_T.STRUCT, [[1, PW_T.I8, 64], [2, PW_T.BOOL, false]]]]; converted = PW_CT.UINT_64;
        break;
      case "float": case "float16": physical = "FLOAT"; kind = "f32"; toPhys = (v) => Number(v); break;
      default: physical = "DOUBLE"; kind = "f64"; toPhys = (v) => Number(v);
    }
  } else if (t === "null" || spec.kind === undefined) {
    const ins = pwInspect(rows, n);
    if (ins.any) return refuse("values of an unknown type");
    physical = "INT32"; kind = "i32"; toPhys = (v) => v;
  } else return refuse("a " + (spec.label || spec.kind || t) + " column cannot be written");

  const required = options.required && options.required[name] === true || (type && type.nullable === false);
  const encoding = options.encodings && options.encodings[name] ? String(options.encodings[name]).toUpperCase() : null;
  if (encoding && !pwEncodingFits(encoding, kind, physical)) return refuse(encoding + " cannot encode a " + physical + " column");
  const codec = options.columnCodec && options.columnCodec[name] ? String(options.columnCodec[name]).toUpperCase() : options.codec;
  const dictionary = encoding ? encoding === "RLE_DICTIONARY" : kind !== "bool" && (typeof options.dictionary === "object" && options.dictionary ? options.dictionary[name] !== false : options.dictionary !== false);
  return { name, physical, kind, logical, converted, typeLength, precision, scale, unit, utc, toPhys, required, encoding, codec, dictionary,
    cmp: pwComparator(kind), col, digitsFromValues };
}
function pwEncodingFits(enc, kind, physical) {
  switch (enc) {
    case "PLAIN": case "RLE_DICTIONARY": return true;
    case "RLE": return kind === "bool";
    case "DELTA_BINARY_PACKED": return physical === "INT32" || physical === "INT64";
    case "DELTA_LENGTH_BYTE_ARRAY": return physical === "BYTE_ARRAY";
    case "BYTE_STREAM_SPLIT": return physical === "FLOAT" || physical === "DOUBLE" || physical === "INT32" || physical === "INT64" || physical === "FIXED_LEN_BYTE_ARRAY";
    default: return false;
  }
}
const PW_ENC_ID = { PLAIN: 0, RLE: 3, DELTA_BINARY_PACKED: 5, DELTA_LENGTH_BYTE_ARRAY: 6, RLE_DICTIONARY: 8, BYTE_STREAM_SPLIT: 9 };
const PW_CODEC_ID = { UNCOMPRESSED: 0, SNAPPY: 1, GZIP: 2, LZO: 3, BROTLI: 4, LZ4: 5, ZSTD: 6, LZ4_RAW: 7 };

/** What the writer would do with a relation: the leaf per column, the refusals, the options with defaults filled. */
export function pwPlan(relation, options) {
  const opts = Object.assign({}, PW_DEFAULTS, options || {});
  opts.codec = String(opts.codec || "SNAPPY").toUpperCase();
  const n = relation.n != null ? relation.n : (relation.cols[0] ? relation.cols[0].rows.length : 0);
  const columns = [], refusals = [], schema = [];
  for (const col of relation.cols) {
    const p = pwColumnPlan(col, opts, n);
    if (p.refused) { refusals.push({ column: col.name, why: p.refused }); continue; }
    if (PW_CODEC_ID[p.codec] === undefined) { refusals.push({ column: col.name, why: "unknown codec " + p.codec }); continue; }
    columns.push(p);
    schema.push({ name: p.name, physical: p.physical, logical: p.logical ? pwLogicalName(p.logical[0][0]) : null, repetition: p.required ? "REQUIRED" : "OPTIONAL",
      typeLength: p.typeLength, precision: p.precision, scale: p.scale, unit: p.unit, utc: p.utc, encoding: p.encoding || (p.dictionary ? "RLE_DICTIONARY" : "PLAIN"), codec: p.codec });
  }
  return { schema, refusals, options: opts, columns, rows: n };
}
const pwLogicalName = (id) => ({ 1: "STRING", 4: "ENUM", 5: "DECIMAL", 6: "DATE", 7: "TIME", 8: "TIMESTAMP", 10: "INTEGER", 12: "JSON", 14: "UUID" })[id] || null;

/** Encodes the values of one page with the encoding chosen for it; `phys` holds only the non-null values. */
function pwEncodeValues(buf, enc, plan, phys, count) {
  const kind = plan.kind;
  switch (enc) {
    case "PLAIN":
      if (kind === "bool") {
        buf.ensure((count + 7) >> 3);
        let acc = 0, bits = 0;
        for (let i = 0; i < count; i++) { if (phys[i]) acc |= 1 << bits; if (++bits === 8) { buf.b[buf.n++] = acc; acc = 0; bits = 0; } }
        if (bits) buf.b[buf.n++] = acc;
      } else for (let i = 0; i < count; i++) pwPutPlain(buf, kind, phys[i], plan.typeLength);
      return;
    case "RLE": {
      const at = buf.n;
      buf.ensure(4); buf.n += 4;
      const bits = new Int32Array(count);
      for (let i = 0; i < count; i++) bits[i] = phys[i] ? 1 : 0;
      pwRleHybrid(buf, bits, count, 1);
      new DataView(buf.b.buffer, buf.b.byteOffset + at, 4).setUint32(0, buf.n - at - 4, true);
      return;
    }
    case "DELTA_BINARY_PACKED": pwDeltaBinaryPacked(buf, phys, count, plan.physical === "INT64"); return;
    case "DELTA_LENGTH_BYTE_ARRAY": {
      const bytes = new Array(count), lens = new Float64Array(count);
      for (let i = 0; i < count; i++) { bytes[i] = pwAsBytes(phys[i]); lens[i] = bytes[i].length; }
      pwDeltaBinaryPacked(buf, lens, count, false);
      for (let i = 0; i < count; i++) buf.bytes(bytes[i], 0, bytes[i].length);
      return;
    }
    case "BYTE_STREAM_SPLIT": {
      const w = plan.physical === "FLOAT" || plan.physical === "INT32" ? 4 : plan.physical === "DOUBLE" || plan.physical === "INT64" ? 8 : plan.typeLength;
      const tmp = new EncBuf(count * w + 8);
      for (let i = 0; i < count; i++) pwPutPlain(tmp, kind, phys[i], plan.typeLength);
      buf.ensure(count * w);
      for (let j = 0; j < w; j++) for (let i = 0; i < count; i++) buf.b[buf.n++] = tmp.b[i * w + j];
      return;
    }
    default: throw new Error("unknown encoding " + enc);
  }
}

/** Definition levels for a flat OPTIONAL column: 1 where a value is, 0 for null; RLE with the v1 length prefix when asked. */
function pwDefLevels(buf, defs, count, prefixed) {
  const at = buf.n;
  if (prefixed) { buf.ensure(4); buf.n += 4; }
  pwRleHybrid(buf, defs, count, 1);
  if (prefixed) new DataView(buf.b.buffer, buf.b.byteOffset + at, 4).setUint32(0, buf.n - at - 4, true);
  return buf.n - at;
}

function pwStatsStruct(plan, st, deprecatedToo) {
  if (!st) return null;
  const has = st.min !== undefined;
  const minB = has ? pwStatBytes(plan.kind, st.min, plan.typeLength) : null;
  const maxB = has ? pwStatBytes(plan.kind, st.max, plan.typeLength) : null;
  const dep = deprecatedToo && has && plan.kind !== "bytes" && plan.kind !== "flba";
  return [[1, PW_T.BINARY, dep ? maxB : null], [2, PW_T.BINARY, dep ? minB : null], [3, PW_T.I64, st.nulls],
    [5, PW_T.BINARY, maxB], [6, PW_T.BINARY, minB]];
}
/** Folds one value into a running min/max; NaN stays out, and a zero takes the sign the spec asks for at the edges. */
function pwStatFeed(st, plan, v) {
  if ((plan.kind === "f32" || plan.kind === "f64") && v !== v) return;
  if (st.min === undefined) { st.min = v; st.max = v; return; }
  if (plan.cmp(v, st.min) < 0) st.min = v;
  if (plan.cmp(v, st.max) > 0) st.max = v;
}
function pwStatDone(st, plan) {
  if (st.min !== undefined && (plan.kind === "f32" || plan.kind === "f64")) {
    if (st.min === 0) st.min = -0;
    if (st.max === 0) st.max = 0;
  }
  return st;
}

/**
 * Writes one column chunk for rows [from, to) of the column into `out`,
 * page by page, and returns what the footer and the page index need.
 */
async function pwColumnChunk(plan, from, to, opts, out, fileOffset) {
  const rows = plan.col.rows, count = to - from;
  const kind = plan.kind, codec = plan.codec;
  const toPhys = plan.toPhys;
  const chunkStart = out.n;
  /* physical values (nulls skipped) and definition levels */
  const phys = new Array(count);
  const defs = new Int32Array(count);
  let nonNull = 0, bytesEst = 0;
  for (let i = 0; i < count; i++) {
    const v = rows[from + i];
    if (pwIsNull(v)) { defs[i] = 0; continue; }
    const p = toPhys(v);
    phys[nonNull++] = p;
    defs[i] = 1;
    bytesEst += pwPhysBytes(kind, p, plan.typeLength);
  }
  phys.length = nonNull;
  if (plan.required && nonNull !== count) throw new Error("Column " + plan.name + " is declared NOT NULL but has nulls.");
  const perRow = (bytesEst + count * 0.125) / Math.max(1, count);
  let deltaSafe = true;
  if (plan.encoding === "DELTA_BINARY_PACKED" && plan.physical === "INT64") {
    for (let i = 0; i < nonNull; i++) {
      const v = phys[i];
      if (typeof v === "bigint" && (v > 9007199254740991n || v < -9007199254740991n)) { deltaSafe = false; break; }
    }
  }
  const pageRows = Math.max(1, Math.min(count, Math.floor(opts.pageBytes / Math.max(perRow, 1e-3))));

  /* dictionary: built page by page so a chunk can fall back to PLAIN mid-way when the dictionary outgrows its cap */
  let dictOn = plan.dictionary, dictBytes = 0;
  const dictMap = dictOn ? new Map() : null, dictEntries = dictOn ? [] : null;
  const pages = [];                                  /* {enc, body: EncBuf, values, nulls, stats, first} */
  const chunkStats = { nulls: 0 };
  const encList = new Set();
  let vi = 0;
  for (let start = 0; start < count; start += pageRows) {
    const end = Math.min(count, start + pageRows);
    const pageValues = end - start;
    let pageNonNull = 0;
    for (let i = start; i < end; i++) if (defs[i]) pageNonNull++;
    const st = { nulls: pageValues - pageNonNull };
    if (opts.statistics) for (let i = 0; i < pageNonNull; i++) pwStatFeed(st, plan, phys[vi + i]);
    let enc = plan.encoding && plan.encoding !== "RLE_DICTIONARY" ? plan.encoding : "PLAIN";
    /* the reader's DELTA decoder keeps int64 values in doubles, so a chunk with values past 2^53 stays PLAIN */
    if (enc === "DELTA_BINARY_PACKED" && plan.physical === "INT64" && !deltaSafe) enc = "PLAIN";
    let indices = null;
    /* a page with no values adds nothing to a dictionary; without entries so far it is written PLAIN, so no
       dictionary-encoded page ever precedes the dictionary page */
    if (dictOn && pageNonNull === 0 && dictEntries.length === 0) indices = null;
    else if (dictOn) {
      const added = [];
      let bytes = dictBytes;
      indices = new Int32Array(pageNonNull);
      for (let i = 0; i < pageNonNull; i++) {
        const v = phys[vi + i], key = pwDictKey(kind, v);
        let idx = dictMap.get(key);
        if (idx === undefined) {
          idx = dictEntries.length;
          dictMap.set(key, idx); dictEntries.push(v); added.push(key);
          bytes += pwPhysBytes(kind, v, plan.typeLength);
        }
        indices[i] = idx;
      }
      if (bytes > opts.dictionaryMaxBytes && plan.encoding !== "RLE_DICTIONARY") {
        for (const k of added) dictMap.delete(k);
        dictEntries.length -= added.length;
        dictOn = false; indices = null;
      } else { dictBytes = bytes; enc = "RLE_DICTIONARY"; }
    }
    const body = new EncBuf(Math.ceil((end - start) * Math.max(perRow, 1)) + 64);
    let defLen = 0;
    const prefixed = opts.pageVersion !== 2;
    if (!plan.required) defLen = pwDefLevels(body, defs.subarray(start, end), pageValues, prefixed);
    const valuesAt = body.n;
    if (enc === "RLE_DICTIONARY") {
      const w = Math.max(1, bitWidth(Math.max(0, dictEntries.length - 1)));
      body.byte(w);
      pwRleHybrid(body, indices, pageNonNull, w);
    } else if (pageNonNull > 0 || enc === "DELTA_BINARY_PACKED" || enc === "DELTA_LENGTH_BYTE_ARRAY") {
      /* a DELTA stream carries a header even when it holds no values: pyarrow reads it before counting */
      pwEncodeValues(body, enc, plan, phys.slice(vi, vi + pageNonNull), pageNonNull);
    }
    encList.add(enc);
    pages.push({ enc, body, defLen, valuesAt, values: pageValues, nulls: st.nulls, stats: opts.statistics ? pwStatDone(st, plan) : null, first: start });
    chunkStats.nulls += st.nulls;
    vi += pageNonNull;
  }
  if (opts.statistics) for (let i = 0; i < nonNull; i++) pwStatFeed(chunkStats, plan, phys[i]);
  pwStatDone(chunkStats, plan);

  /* dictionary page first */
  let dictOffset = null, uncompTotal = 0, compTotal = 0;
  const encStats = [];
  const hasDict = dictEntries && dictEntries.length > 0 && encList.has("RLE_DICTIONARY");
  if (hasDict) {
    const d = new EncBuf(dictBytes + 64);
    pwEncodeValues(d, "PLAIN", plan, dictEntries, dictEntries.length);
    const raw = d.done();
    const comp = await encCompress(codec, raw);
    dictOffset = fileOffset + (out.n - chunkStart);
    const hAt = out.n;
    pwStruct(out, [[1, PW_T.I32, 2], [2, PW_T.I32, raw.length], [3, PW_T.I32, comp.length],
      [7, PW_T.STRUCT, [[1, PW_T.I32, dictEntries.length], [2, PW_T.I32, 0], [3, PW_T.BOOL, false]]]]);
    const hLen = out.n - hAt;
    out.bytes(comp, 0, comp.length);
    uncompTotal += hLen + raw.length; compTotal += hLen + comp.length;
    encStats.push([[1, PW_T.I32, 2], [2, PW_T.I32, 0], [3, PW_T.I32, 1]]);
  }
  /* data pages */
  const locations = [], pageStats = [];
  let dataOffset = null;
  const perEnc = new Map();
  for (const pg of pages) {
    const raw = pg.body.done();
    let header, payload;
    const encId = PW_ENC_ID[pg.enc];
    const stats = pg.stats ? pwStatsStruct(plan, pg.stats, false) : null;
    if (opts.pageVersion === 2) {
      const levels = raw.subarray(0, pg.defLen), vals = raw.subarray(pg.defLen);
      const compressed = codec !== "UNCOMPRESSED";
      const cv = compressed ? await encCompress(codec, vals) : vals;
      payload = new Uint8Array(levels.length + cv.length);
      payload.set(levels, 0); payload.set(cv, levels.length);
      header = [[1, PW_T.I32, 3], [2, PW_T.I32, raw.length], [3, PW_T.I32, payload.length],
        [8, PW_T.STRUCT, [[1, PW_T.I32, pg.values], [2, PW_T.I32, pg.nulls], [3, PW_T.I32, pg.values], [4, PW_T.I32, encId],
          [5, PW_T.I32, pg.defLen], [6, PW_T.I32, 0], [7, PW_T.BOOL, compressed], [8, PW_T.STRUCT, stats]]]];
    } else {
      payload = await encCompress(codec, raw);
      header = [[1, PW_T.I32, 0], [2, PW_T.I32, raw.length], [3, PW_T.I32, payload.length],
        [5, PW_T.STRUCT, [[1, PW_T.I32, pg.values], [2, PW_T.I32, encId], [3, PW_T.I32, 3], [4, PW_T.I32, 3], [5, PW_T.STRUCT, stats]]]];
    }
    const at = fileOffset + (out.n - chunkStart);
    if (dataOffset === null) dataOffset = at;
    const hAt = out.n;
    pwStruct(out, header);
    const hLen = out.n - hAt;
    out.bytes(payload, 0, payload.length);
    uncompTotal += hLen + raw.length; compTotal += hLen + payload.length;
    locations.push({ offset: at, size: hLen + payload.length, first: pg.first });
    pageStats.push(pg.stats ? { nulls: pg.nulls, allNull: pg.nulls === pg.values, min: pg.stats.min, max: pg.stats.max } : null);
    perEnc.set(pg.enc, (perEnc.get(pg.enc) || 0) + 1);
  }
  for (const [enc, c] of perEnc) encStats.push([[1, PW_T.I32, 0], [2, PW_T.I32, PW_ENC_ID[enc]], [3, PW_T.I32, c]]);
  const encodings = [];
  if (hasDict) { encodings.push(0, 8); }
  for (const e of perEnc.keys()) if (e !== "RLE_DICTIONARY" && !encodings.includes(PW_ENC_ID[e])) encodings.push(PW_ENC_ID[e]);
  if (!plan.required && !encodings.includes(3)) encodings.push(3);
  const stats = opts.statistics ? pwStatsStruct(plan, chunkStats, true) : null;
  const meta = [[1, PW_T.I32, PW_PTYPE[plan.physical]], [2, PW_T.LIST, pwList(PW_T.I32, encodings)],
    [3, PW_T.LIST, pwList(PW_T.BINARY, [plan.name])], [4, PW_T.I32, PW_CODEC_ID[codec]], [5, PW_T.I64, count],
    [6, PW_T.I64, uncompTotal], [7, PW_T.I64, compTotal], [9, PW_T.I64, dataOffset === null ? fileOffset : dataOffset],
    [11, PW_T.I64, dictOffset], [12, PW_T.STRUCT, stats], [13, PW_T.LIST, pwList(PW_T.STRUCT, encStats)]];
  return { meta, uncomp: uncompTotal, comp: compTotal, fileOffset, locations, pageStats, count };
}

/* `fieldIds` ({ name: id }) gives a leaf its field_id: an Iceberg table finds its columns in a data file by id */
function pwSchemaElements(plan) {
  const ids = plan.options.fieldIds || {};
  const root = [[4, PW_T.BINARY, "schema"], [5, PW_T.I32, plan.columns.length]];
  const leaves = plan.columns.map((c) => [[1, PW_T.I32, PW_PTYPE[c.physical]], [2, PW_T.I32, c.typeLength], [3, PW_T.I32, c.required ? 0 : 1],
    [4, PW_T.BINARY, c.name], [6, PW_T.I32, c.converted], [7, PW_T.I32, c.scale], [8, PW_T.I32, c.precision],
    [9, PW_T.I32, Object.hasOwn(ids, c.name) ? ids[c.name] : null], [10, PW_T.STRUCT, c.logical]]);
  return [root].concat(leaves);
}

/** Rows per row group: the row cap, or what the byte cap allows by a sample of the first rows. */
function pwGroupRows(plan, n) {
  const o = plan.options;
  if (n === 0) return 0;
  let per = 0;
  const sample = Math.min(n, 1024);
  for (const c of plan.columns) {
    let bytes = 0;
    for (let i = 0; i < sample; i++) {
      const v = c.col.rows[i];
      if (pwIsNull(v)) continue;
      bytes += c.kind === "bytes" ? 4 + (typeof v === "string" ? v.length : v.length) : c.kind === "flba" ? c.typeLength : c.kind === "bool" ? 0.125 : c.kind === "i64" || c.kind === "f64" ? 8 : 4;
    }
    per += bytes / sample + 0.125;
  }
  const byBytes = Math.max(1, Math.floor(o.rowGroupBytes / Math.max(per, 1)));
  return Math.max(1, Math.min(o.rowGroupRows, byBytes));
}

/**
 * Writes the relation to `sink` ({ write(bytes), close() }), one row group at
 * a time. Refusals from the plan stop the write unless `dropRefused` is set.
 */
export async function pwWrite(relation, options, sink) {
  const stream = pwStream(options, sink);
  await stream.write(relation);
  return stream.close();
}

/**
 * A parquet file written as its rows arrive: `write(relation)` adds the relation's rows as one or more row groups and
 * keeps only what the footer needs (each chunk's place, statistics and page index), so a result that streams in from a
 * database is written without ever being held whole. The first relation settles the schema; every later one must have
 * the same columns in the same order. A decimal whose precision and scale were read from the first rows' values (a
 * free `numeric`) refuses a later value that needs more digits, rather than rounding it.
 *
 * @param {object} [options] as pwWrite's (PW_DEFAULTS)
 * @param {{ write(bytes: Uint8Array): unknown, close?(): unknown }} sink
 * @returns {{ write(relation: { cols: object[], n?: number }): Promise<void>, close(): Promise<object>, rows(): number }}
 */
export function pwStream(options, sink) {
  const t0 = Date.now();
  let plan = null, opts = null, indexes = null, pos = 0, bytesOut = 0, rowsIn = 0, started = false;
  const groups = [];                                  /* per group: { chunks:[...], rows, offset, uncomp, comp } */
  const emit = async (bytes) => { const r = sink.write(bytes); if (r && r.then) await r; pos += bytes.length; bytesOut += bytes.length; };
  const checkAbort = () => { const signal = opts && opts.signal; if (signal && signal.aborted) { const e = new Error("Materialize cancelled."); e.name = "AbortError"; throw e; } };
  const begin = async (relation) => {
    plan = pwPlan(relation, options);
    opts = plan.options;
    if (plan.refusals.length && !opts.dropRefused) {
      const err = new Error("Not materialized: " + plan.refusals.map((r) => r.column + ": " + r.why).join("; "));
      err.refusals = plan.refusals;
      throw err;
    }
    if (PW_CODEC_ID[opts.codec] === undefined) throw new Error("Not materialized: unknown compression codec " + opts.codec);
    indexes = plan.columns.map((c) => relation.cols.indexOf(c.col));
    started = true;
    await emit(new Uint8Array([0x50, 0x41, 0x52, 0x31]));
  };
  /* a later batch of a decimal planned from the first rows' digits: its values must fit what the file says */
  const checkDigits = (c, n) => {
    if (!c.digitsFromValues) return;
    const d = pwDecimalDigits(c.col.rows, n);
    if (d.scale > c.scale || d.precision - d.scale > c.precision - c.scale) {
      const scale = Math.max(d.scale, c.scale), digits = Math.max(d.precision - d.scale, c.precision - c.scale) + scale;
      throw new Error("Not materialized: column " + c.name + " has a value needing numeric(" + digits + "," + scale +
        ") after its first rows chose numeric(" + c.precision + "," + c.scale + "); cast it to a numeric with a precision and scale first");
    }
  };
  return {
    rows: () => rowsIn,
    async write(relation) {
      const first = !started;
      if (first) await begin(relation);
      const n = relation.n != null ? relation.n : (relation.cols[0] ? relation.cols[0].rows.length : 0);
      if (!first) {
        if (relation.cols.length !== indexes.length + plan.refusals.length) throw new Error("Not materialized: a later batch has " + relation.cols.length + " columns, the first had " + (indexes.length + plan.refusals.length));
        plan.columns.forEach((c, i) => { c.col = relation.cols[indexes[i]]; checkDigits(c, n); });
      }
      if (n === 0) return;
      const groupRows = pwGroupRows(plan, n);
      const count = Math.ceil(n / groupRows);
      for (let g = 0; g < count; g++) {
        checkAbort();
        const from = g * groupRows, to = Math.min(n, from + groupRows);
        const group = { chunks: [], rows: to - from, offset: pos, uncomp: 0, comp: 0 };
        for (const c of plan.columns) {
          checkAbort();
          const out = new EncBuf(4096);
          const chunk = await pwColumnChunk(c, from, to, opts, out, pos);
          await emit(out.done());
          group.chunks.push(chunk);
          group.uncomp += chunk.uncomp; group.comp += chunk.comp;
        }
        groups.push(group);
        if (opts.onProgress) await opts.onProgress({ rowGroup: groups.length, rowGroups: groups.length - g - 1 + count, bytes: bytesOut, rows: rowsIn + to });
      }
      rowsIn += n;
    },
    async close() {
      if (!started) throw new Error("Not materialized: nothing was written, so the file has no columns");
      return pwFinish(plan, opts, groups, { emit, pos: () => pos, bytes: () => bytesOut, rows: rowsIn, t0, sink });
    },
  };
}

/** The page index, the footer and the tail after the last row group; then the sink is closed. */
async function pwFinish(plan, opts, groups, io) {
  const { emit } = io;
  const n = io.rows;
  /* the page index, after the data and before the footer */
  const idx = new EncBuf(4096);
  const idxBase = io.pos();
  for (const group of groups) {
    for (let ci = 0; ci < group.chunks.length; ci++) {
      const chunk = group.chunks[ci], plc = plan.columns[ci];
      chunk.columnIndex = null; chunk.offsetIndex = null;
      if (!opts.pageIndex) continue;
      if (opts.statistics && chunk.pageStats.every((s) => s && (s.allNull || s.min !== undefined))) {
        const nullPages = chunk.pageStats.map((s) => s.allNull);
        const mins = chunk.pageStats.map((s) => (s.allNull ? new Uint8Array(0) : pwStatBytes(plc.kind, s.min, plc.typeLength)));
        const maxes = chunk.pageStats.map((s) => (s.allNull ? new Uint8Array(0) : pwStatBytes(plc.kind, s.max, plc.typeLength)));
        let asc = true, desc = true, prev = null;
        for (const s of chunk.pageStats) {
          if (s.allNull) continue;
          if (prev) { if (plc.cmp(s.min, prev.max) < 0) asc = false; if (plc.cmp(s.max, prev.min) > 0) desc = false; }
          prev = s;
        }
        const order = asc ? 1 : desc ? 2 : 0;
        const at = idx.n;
        pwStruct(idx, [[1, PW_T.LIST, pwList(PW_T.BOOL, nullPages)], [2, PW_T.LIST, pwList(PW_T.BINARY, mins)],
          [3, PW_T.LIST, pwList(PW_T.BINARY, maxes)], [4, PW_T.I32, order], [5, PW_T.LIST, pwList(PW_T.I64, chunk.pageStats.map((s) => s.nulls))]]);
        chunk.columnIndex = { offset: idxBase + at, length: idx.n - at };
      }
      const at = idx.n;
      pwStruct(idx, [[1, PW_T.LIST, pwList(PW_T.STRUCT, chunk.locations.map((l) => [[1, PW_T.I64, l.offset], [2, PW_T.I32, l.size], [3, PW_T.I64, l.first]]))]]);
      chunk.offsetIndex = { offset: idxBase + at, length: idx.n - at };
    }
  }
  await emit(idx.done());

  /* the footer */
  const rgStructs = groups.map((group, gi) => [[1, PW_T.LIST, pwList(PW_T.STRUCT, group.chunks.map((chunk) => [
    [2, PW_T.I64, chunk.fileOffset], [3, PW_T.STRUCT, chunk.meta],
    [4, PW_T.I64, chunk.offsetIndex ? chunk.offsetIndex.offset : null], [5, PW_T.I32, chunk.offsetIndex ? chunk.offsetIndex.length : null],
    [6, PW_T.I64, chunk.columnIndex ? chunk.columnIndex.offset : null], [7, PW_T.I32, chunk.columnIndex ? chunk.columnIndex.length : null]]))],
    [2, PW_T.I64, group.uncomp], [3, PW_T.I64, group.rows], [5, PW_T.I64, group.offset], [6, PW_T.I64, group.comp], [7, PW_T.I16, gi]]);
  const kv = Object.keys(opts.keyValue || {}).sort().map((k) => [[1, PW_T.BINARY, k], [2, PW_T.BINARY, opts.keyValue[k] == null ? null : String(opts.keyValue[k])]]);
  const footer = new EncBuf(4096);
  pwStruct(footer, [[1, PW_T.I32, 2], [2, PW_T.LIST, pwList(PW_T.STRUCT, pwSchemaElements(plan))], [3, PW_T.I64, n],
    [4, PW_T.LIST, pwList(PW_T.STRUCT, rgStructs)], [5, PW_T.LIST, kv.length ? pwList(PW_T.STRUCT, kv) : null],
    [6, PW_T.BINARY, opts.createdBy], [7, PW_T.LIST, pwList(PW_T.STRUCT, plan.columns.map(() => [[1, PW_T.STRUCT, []]]))]]);
  const fb = footer.done();
  await emit(fb);
  const tail = new Uint8Array(8);
  new DataView(tail.buffer).setUint32(0, fb.length, true);
  tail.set([0x50, 0x41, 0x52, 0x31], 4);
  await emit(tail);
  if (io.sink.close) { const r = io.sink.close(); if (r && r.then) await r; }
  /* the pages' size before compression, summed over every column chunk: what the codec saved is this over the file */
  const uncompressedBytes = groups.reduce((s, g) => s + g.uncomp, 0);
  /* where each row group starts and what each column took on disk: an Iceberg manifest records both (split offsets,
     column sizes) */
  const rowGroupOffsets = groups.map((g) => g.offset);
  const columnBytes = plan.columns.map((c, ci) => ({ name: c.name, bytes: groups.reduce((s, g) => s + g.chunks[ci].comp, 0) }));
  return { rows: n, bytes: io.bytes(), uncompressedBytes, rowGroups: groups.length, ms: Date.now() - io.t0, codec: opts.codec, refusals: plan.refusals, columns: plan.columns.length,
    rowGroupOffsets, columnBytes };
}

/** The whole file in memory: the spill format and what the tests read back. */
export async function pwEncode(relation, options) {
  const chunks = [];
  let total = 0;
  const sink = { write(b) { chunks.push(b); total += b.length; }, close() {} };
  await pwWrite(relation, options, sink);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
