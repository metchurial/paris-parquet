// The two ways a question to the engine ends without an answer, kept apart: refused (the engine will not answer it as
// PostgreSQL would, so it reads nothing and says which construct and why) and failed (it tried: a store answered 403,
// a file is not parquet, the memory budget ran out). Both cross a worker as plain objects and are made again here.

/** A query the engine will not run as PostgreSQL would: the construct, why, and where in the text. */
export class QueryRefused extends Error {
  /**
   * @param {string} construct
   * @param {string} why
   * @param {[number, number] | null} [range]
   */
  constructor(construct, why, range = null) {
    super(why);
    this.name = "QueryRefused";
    this.construct = construct;
    this.why = why;
    this.range = range;
  }
}

/** A store's own refusal or failure: no credential, an expired one, a key that is not there, CORS. */
export class StoreError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

/** An error as it crosses postMessage: its kind, message and the fields its kind has. @param {any} e */
export function errorOut(e) {
  if (e instanceof QueryRefused) return { kind: "refused", construct: e.construct, why: e.why, range: e.range };
  if (e?.name === "AbortError") return { kind: "aborted", message: "cancelled" };
  return { kind: e?.name === "StoreError" ? "store" : "failed", code: e?.code ?? null, message: String(e?.message ?? e) };
}

/** The error an `errorOut` record stands for. @param {any} o */
export function errorIn(o) {
  if (o.kind === "refused") return new QueryRefused(o.construct, o.why, o.range);
  if (o.kind === "aborted") {
    const e = new Error("cancelled");
    e.name = "AbortError";
    return e;
  }
  if (o.kind === "store") return new StoreError(o.code ?? "failed", o.message);
  const e = new Error(o.message);
  if (o.code) Object.assign(e, { code: o.code });
  return e;
}
