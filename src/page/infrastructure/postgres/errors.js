/**
 * The server's ErrorResponse and NoticeResponse: a list of one-letter field codes, each followed by a string.
 */

import { pgText } from "./wire.js";

const PG_FIELD_NAMES = {
  S: "localizedSeverity", V: "severity", C: "code", M: "message", D: "detail", H: "hint", P: "position",
  p: "internalPosition", q: "internalQuery", W: "where", s: "schema", t: "table", c: "column", d: "dataType",
  n: "constraint", F: "file", L: "line", R: "routine",
};

/**
 * The fields of an ErrorResponse or NoticeResponse body, by name (`code` is the SQLSTATE).
 *
 * @param {Uint8Array} body
 * @returns {Record<string, string>}
 */
export function pgNoticeFields(body) {
  /** @type {Record<string, string>} */
  const out = {};
  let p = 0;
  while (p < body.length && body[p] !== 0) {
    const code = String.fromCharCode(body[p]);
    const z = body.indexOf(0, p + 1);
    const end = z < 0 ? body.length : z;
    out[PG_FIELD_NAMES[code] ?? code] = pgText(body, p + 1, end);
    p = end + 1;
  }
  if (!out.severity && out.localizedSeverity) out.severity = out.localizedSeverity;
  return out;
}

/**
 * A NoticeResponse as the trace prints it, the way psql would: the severity, the SQLSTATE and the message, then
 * the detail, the hint and the context when the server sent them.
 *
 * @param {Record<string, string>} fields from `pgNoticeFields`
 * @returns {string}
 */
export function pgNoticeText(fields) {
  let out = (fields.severity || "NOTICE") + " " + (fields.code || "-----") + ": " + (fields.message ?? "");
  if (fields.detail) out += "\nDETAIL: " + fields.detail;
  if (fields.hint) out += "\nHINT: " + fields.hint;
  if (fields.where) out += "\nCONTEXT: " + fields.where;
  return out;
}

/** An error the server reported, with its SQLSTATE and the rest of what it said. */
export class PgError extends Error {
  /** @param {Record<string, string>} fields from `pgNoticeFields` */
  constructor(fields) {
    super(fields.message ?? "PostgreSQL error");
    this.name = "PgError";
    /** the SQLSTATE, such as "28P01" for a wrong password */
    this.code = fields.code ?? "";
    this.severity = fields.severity ?? "ERROR";
    this.detail = fields.detail;
    this.hint = fields.hint;
    /** 1-based character position in the query text, when the server pointed at one */
    this.position = fields.position === undefined ? undefined : Number(fields.position);
    this.fields = fields;
  }
}

/** An ErrorResponse body as a PgError. */
export function pgErrorOf(body) {
  return new PgError(pgNoticeFields(body));
}
