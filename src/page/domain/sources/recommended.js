// The datasets recommended to a person, as the Datasets page shows them (the backend ranks them):
// which TBL facts a listed dataset is named by in the SQL event log, so a recommendation finds its rows, and each
// reason in plain words. Pure: no DOM, no network.

const recUp = (s) => String(s).toUpperCase();

/**
 * The TBL facts (`TBL|SCHEMA|NAME`, upper-cased, as domain/sql/facts.js writes them) a dataset's row is named by: a
 * lake table by its namespace and name, a database relation by its schema and name (and by its name alone in
 * `public`), a file by its name without the extension, as the backend names a ref.
 * @param {{ source: string, schema?: string, name: string }} row
 * @returns {string[]}
 */
export function recFactsOfRow(row) {
  const name = String(row.name || "");
  if (row.source === "files") {
    const base = name.replace(/\.gz$/i, "").replace(/\.[A-Za-z0-9]+$/, "").replace(/[^A-Za-z0-9_]/g, "_");
    return base ? ["TBL|(no-schema)|" + recUp(base)] : [];
  }
  if (!row.schema || !name) return [];
  const out = ["TBL|" + recUp(row.schema) + "|" + recUp(name)];
  if (String(row.source).startsWith("db-") && row.schema.toLowerCase() === "public") out.push("TBL|(no-schema)|" + recUp(name));
  return out;
}

/**
 * A fact's schema and name, as a source is asked for them: `(no-schema)` is a database's `public`, and a file's.
 * @param {string} fact
 * @returns {{ schema: string | null, name: string } | null}
 */
export function recFactParts(fact) {
  const m = /^TBL\|([^|]+)\|(.+)$/.exec(String(fact));
  if (!m) return null;
  return { schema: m[1] === "(no-schema)" ? null : m[1], name: m[2] };
}

const recTimes = (n) => n + (n === 1 ? " time" : " times");
const recPeople = (n, others) => n + (others ? (n === 1 ? " other" : " others") : n === 1 ? " person" : " people");

/**
 * One reason in plain words. `today` is the day it is read on (YYYY-MM-DD, UTC), for how long ago.
 * @param {any} r a reason as the backend says it
 * @param {string} [today]
 */
export function recReasonText(r, today = new Date().toISOString().slice(0, 10)) {
  if (!r) return "";
  if (r.kind === "personal") {
    if (r.runs30 > 0) return "You used it " + recTimes(r.runs30) + " in the last 30 days";
    const days = r.last ? Math.round((Date.parse(today) - Date.parse(r.last)) / 864e5) : NaN;
    if (Number.isFinite(days) && days >= 0) return "You last used it " + (days < 60 ? days + " days ago" : Math.round(days / 30) + " months ago") + ", " + recTimes(r.runs) + " in all";
    return "You used it " + recTimes(r.runs);
  }
  if (r.kind === "team") return "Used by " + recPeople(r.people, r.others) + " in " + r.group;
  if (r.kind === "enterprise") return "Used by " + recPeople(r.people, r.others) + " across the organization";
  if (r.kind === "co-use") return "Often used with " + r.name;
  return "";
}

/**
 * A recommendation's reasons as one line: the strongest two, joined.
 * @param {{ reasons?: any[] }} item
 * @param {string} [today]
 */
export function recReasonsText(item, today) {
  return ((item && item.reasons) || []).slice(0, 2).map((r) => recReasonText(r, today)).filter(Boolean).join(" · ");
}
