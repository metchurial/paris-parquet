/**
 * Test support: a batch's values as psql prints them (`-At`, DateStyle ISO, IntervalStyle postgres, TimeZone UTC,
 * bytea_output hex), so the client's columnar decoding can be compared with the server's own text output.
 * Floats are compared by value instead (see `pgSameFloat`), since psql's shortest-digits text and JS's agree on the
 * value but not always on the spelling.
 */
import { execFileSync } from "node:child_process";

const utf8 = new TextDecoder();
const pad = (n, w = 2) => String(n).padStart(w, "0");

/** Year, month, day of a day count from 1970-01-01 (proleptic Gregorian). */
function civil(days) {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

/** A date as "YYYY-MM-DD", with " BC" after it for year 0 and before; returns the BC suffix apart for timestamps. */
function dateParts(days) {
  const [y, m, d] = civil(days);
  const bc = y <= 0;
  return { text: pad(bc ? 1 - y : y, 4) + "-" + pad(m) + "-" + pad(d), bc };
}

/** Seconds with their fraction, trailing zeros dropped, as PostgreSQL's AppendSeconds writes them. */
function seconds(sec, micros) {
  return pad(sec) + (micros ? "." + pad(micros, 6).replace(/0+$/, "") : "");
}

function clock(us) {
  const h = us / 3600000000n, mi = (us / 60000000n) % 60n, s = (us / 1000000n) % 60n, f = us % 1000000n;
  return pad(h) + ":" + pad(mi) + ":" + seconds(Number(s), Number(f));
}

const I64_MAX = 9223372036854775807n, I64_MIN = -9223372036854775808n;

function timestamp(us, tz) {
  if (us === I64_MAX) return "infinity";
  if (us === I64_MIN) return "-infinity";
  let days = us / 86400000000n, rem = us % 86400000000n;
  if (rem < 0n) {
    rem += 86400000000n;
    days -= 1n;
  }
  const date = dateParts(Number(days));
  return date.text + " " + clock(rem) + (tz ? "+00" : "") + (date.bc ? " BC" : "");
}

function interval(months, days, micros) {
  if (months === 2147483647 && days === 2147483647 && micros === I64_MAX) return "infinity";
  if (months === -2147483648 && days === -2147483648 && micros === I64_MIN) return "-infinity";
  const parts = [];
  let zero = true, before = false;
  /* PostgreSQL's AddPostgresIntPart: a "+" marks a positive part that follows a negative one */
  const part = (value, unit) => {
    if (value === 0) return;
    parts.push((before && value > 0 ? "+" : "") + value + " " + unit + (value !== 1 ? "s" : ""));
    before = value < 0;
    zero = false;
  };
  part(Math.trunc(months / 12), "year");
  part(months % 12, "mon");
  part(days, "day");
  if (zero || micros !== 0n) {
    const neg = micros < 0n, abs = neg ? -micros : micros;
    parts.push((neg ? "-" : before ? "+" : "") + clock(abs));
  }
  return parts.join(" ");
}

/**
 * The value at row `i` of a batch column, as psql's text, or null for NULL. Floats come back as numbers.
 * @param {import("../../src/page/infrastructure/postgres/batch.js").PgColumn} col
 * @param {number} i
 * @returns {string | number | null}
 */
export function pgCellText(col, i) {
  if (!(col.validity[i >> 3] & (1 << (i & 7)))) return null;
  const v = col.values?.[i];
  switch (col.kind) {
    case "int32":
    case "int64":
      return String(v);
    case "float64":
      return /** @type {number} */ (v);
    case "bool":
      return v ? "t" : "f";
    case "date":
      if (v === 2147483647) return "infinity";
      if (v === -2147483648) return "-infinity";
      return ((d) => d.text + (d.bc ? " BC" : ""))(dateParts(/** @type {number} */ (v)));
    case "time":
      return clock(/** @type {bigint} */ (v));
    case "timestamp":
    case "timestamptz":
      return timestamp(/** @type {bigint} */ (v), col.kind === "timestamptz");
    case "interval":
      return interval(col.months[i], col.days[i], /** @type {bigint} */ (v));
    case "bytes":
      return "\\x" + Buffer.from(col.bytes.subarray(col.offsets[i], col.offsets[i + 1])).toString("hex");
    default:
      return utf8.decode(col.bytes.subarray(col.offsets[i], col.offsets[i + 1]));
  }
}

/** All rows of some batches as arrays of `pgCellText` values. */
export function pgRowsOf(batches) {
  const rows = [];
  for (const b of batches) {
    for (let i = 0; i < b.rowCount; i++) rows.push(b.columns.map((c) => pgCellText(c, i)));
  }
  return rows;
}

/** Whether a decoded float equals psql's text of it; float4 (oid 700) is compared at single precision. */
export function pgSameFloat(value, text, oid) {
  if (text === "NaN") return Number.isNaN(value);
  const parsed = text === "Infinity" ? Infinity : text === "-Infinity" ? -Infinity : Number(text);
  return Object.is(oid === 700 ? Math.fround(parsed) : parsed, value);
}

const UNIT = "\x1f", RECORD = "\x1e", NULL = "<null>";

/**
 * Runs a query through psql and returns its rows as text (null for NULL). psql runs in the server's Docker container
 * when `container` is given, else from PATH with the URL.
 *
 * @param {{ container?: string, url: string, database: string, user: string }} target
 * @param {string} sql
 * @returns {(string | null)[][]}
 */
export function psqlRows(target, sql) {
  const flags = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-F", UNIT, "-R", RECORD, "-P", "null=" + NULL, "-c", sql];
  const env = "-c TimeZone=UTC -c DateStyle=ISO -c IntervalStyle=postgres -c bytea_output=hex -c extra_float_digits=1";
  const out = target.container
    ? execFileSync("docker", ["exec", "-e", "PGOPTIONS=" + env, target.container, "psql", "-U", target.user, "-d", target.database, ...flags], { encoding: "utf8" })
    : execFileSync("psql", [target.url, ...flags], { encoding: "utf8", env: { ...process.env, PGOPTIONS: env } });
  const body = out.endsWith("\n") ? out.slice(0, -1) : out;
  if (body === "") return [];
  return body.split(RECORD).map((r) => r.split(UNIT).map((v) => (v === NULL ? null : v)));
}

/** Whether psql can be run for a target: in its container, or from PATH. */
export function psqlAvailable(target) {
  try {
    if (target.container) execFileSync("docker", ["exec", target.container, "psql", "--version"], { stdio: "ignore" });
    else execFileSync("psql", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
