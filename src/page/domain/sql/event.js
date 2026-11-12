// One event of the SQL event log (docs/corpus-intelligence.md §2), as the page sends it to the backend: what kind
// of thing happened, when in the person's own calendar, to which source, and for a statement its fingerprints, its
// literal-masked template and its facts. Never its text, a literal, a value of a result, or a suggestion's words.

import { sqlFactsOf } from "./facts.js";
import { sqlMask } from "./mask.js";
import { sqlFingerprint } from "./sha256.js";

/** The kinds of event (`sql_event_kinds` in the backend's migration 8). */
export const SQL_EVENT_KINDS = ["open", "type", "shown", "accepted", "dismissed", "run", "export", "join"];
/** The longest template the log keeps; a longer statement is logged by its facts alone. */
export const SQL_TEMPLATE_MAX = 16384;
/** A cut on how many facts a statement sends: a generated statement can have thousands. */
export const SQL_FACTS_MAX = 256;

const SQLE_WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * When an instant falls in a time zone's calendar (§6.5): the hour as a fraction (18.23 is 18:14), the weekday (0 is
 * Sunday), the day of the month, and the business days left in the month after this one (Monday to Friday; the
 * holidays of a fiscal calendar are the semantic layer's, not here).
 *
 * @param {Date} at
 * @param {string} timeZone an IANA zone, as `Intl.DateTimeFormat().resolvedOptions().timeZone` names it
 * @returns {{ tz: string, hour: number, weekday: number, day: number, bdToMonthEnd: number }}
 */
export function sqlLocalTime(at, timeZone) {
  let tz = timeZone || "UTC", parts;
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short" }).formatToParts(at);
  } catch (_e) {
    tz = "UTC";
    parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short" }).formatToParts(at);
  }
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const year = Number(p.year), month = Number(p.month), day = Number(p.day);
  const weekday = SQLE_WEEKDAYS[p.weekday] ?? 0;
  const hour = Math.round((Number(p.hour) + Number(p.minute) / 60 + Number(p.second) / 3600) * 100) / 100;
  /* the days after this one to the month's last, counted by their weekday alone */
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  let bdToMonthEnd = 0;
  for (let d = day + 1, w = (weekday + 1) % 7; d <= last; d++, w = (w + 1) % 7) if (w !== 0 && w !== 6) bdToMonthEnd++;
  return { tz, hour, weekday, day, bdToMonthEnd };
}

/**
 * A statement as the log knows it: the literal-masked template, its fingerprint (`templateFp`, corpus-intelligence's
 * `h2`), its facts, and `fp`, the fingerprint of the facts (metchurial's `core_id` at its strict tier: the first 64 bits
 * of SHA-256 over the sorted facts, one to a line), which names the statement in `sql_templates`. A statement the
 * front-end did not model has no facts, and is named by its template alone. Fingerprints are signed 64-bit decimals,
 * PostgreSQL's `bigint`.
 *
 * @param {string} text the statement's text, as typed or as the builder wrote it
 * @param {any} [model] its model (the front-end's `buildModels`), when it has one
 * @returns {{ fp: string, templateFp: string, template: string | null, facts: string[] } | null} null for no statement
 */
export function sqlStatementOf(text, model) {
  const masked = sqlMask(text);
  if (!masked.normal) return null;
  const facts = sqlFactsOf(model).slice(0, SQL_FACTS_MAX);
  const templateFp = sqlFingerprint(masked.normal).id;
  const fp = facts.length ? sqlFingerprint(facts.join("\n")).id : templateFp;
  return { fp, templateFp, template: masked.template.length <= SQL_TEMPLATE_MAX ? masked.template : null, facts };
}

/**
 * @typedef {{
 *   kind: string, at: string, fp?: string, templateFp?: string, dialect?: string, template?: string, facts?: string[],
 *   source?: string, rows?: number, ms?: number, groupsRead?: number, groupsSkipped?: number, context: object
 * }} SqlEvent
 */

/**
 * An event, shaped for the backend's `POST /sql-log`: what is known and nothing else, each number whole and not negative.
 *
 * @param {{ kind: string, at: Date, timeZone: string, statement?: ReturnType<typeof sqlStatementOf>, dialect?: string,
 *   source?: string | null, rows?: number | null, ms?: number | null, groupsRead?: number | null, groupsSkipped?: number | null,
 *   context?: object }} o `context` adds to the local time: where the source is (`where`), a run's `status`, a suggestion's
 *   `suggestion` and `reason`
 * @returns {SqlEvent}
 */
export function sqlEventOf(o) {
  if (!SQL_EVENT_KINDS.includes(o.kind)) throw new Error("an event's kind is one of " + SQL_EVENT_KINDS.join(", "));
  const whole = (n) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined);
  /** @type {SqlEvent} */
  const e = { kind: o.kind, at: o.at.toISOString(), context: { ...sqlLocalTime(o.at, o.timeZone), ...(o.context || {}) } };
  const st = o.statement;
  if (st) {
    e.fp = st.fp;
    e.templateFp = st.templateFp;
    e.dialect = o.dialect || "postgres";
    if (st.template !== null) e.template = st.template;
    e.facts = st.facts;
  }
  if (o.source) e.source = String(o.source).slice(0, 1024);
  for (const k of ["rows", "ms", "groupsRead", "groupsSkipped"]) {
    const n = whole(o[k]);
    if (n !== undefined) e[k] = n;
  }
  return e;
}
