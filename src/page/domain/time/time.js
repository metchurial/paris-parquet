// The times the page shows, in one zone: the deployment's when an admin set one (an IANA name such as Asia/Seoul,
// `GET /auth/session`'s `timeZone`), else the browser's own. Every date and time the
// page writes for people goes through `timeWhen`, so a run's time, a comment's, a version's and the Monitor's axes all
// read in the same zone; the zone itself is said where a time stands alone (a tooltip's full date, the Monitor's
// "as of" and its axes).
//
// The words are the browser's locale's (Intl, as `toLocaleString` writes them); only the zone is the setting's. The
// module keeps the zone and nothing else: whoever learns it (the sign-in, the Settings pane) says it with
// `timeZoneUse`.

/** @type {string | null} the deployment's zone, or null: each browser's own */
let timeZoneSetting = null;
const timeFormats = new Map();

/** Whether a name is a time zone this runtime knows (IANA, as `Asia/Seoul`, or `UTC`). */
export function timeZoneOk(zone) {
  if (typeof zone !== "string" || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch (_e) {
    return false;
  }
}

/**
 * The deployment's zone from now on, or null for each browser's own. A name this runtime does not know is null.
 * Says whether it changed.
 * @param {string | null | undefined} zone
 */
export function timeZoneUse(zone) {
  const next = timeZoneOk(zone) ? /** @type {string} */ (zone) : null;
  if (next === timeZoneSetting) return false;
  timeZoneSetting = next;
  return true;
}

/** The deployment's zone, or null when there is none (each browser shows its own). */
export const timeZoneDeployment = () => timeZoneSetting;

/** The browser's own zone, as Intl names it. */
export function timeZoneBrowser() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch (_e) {
    return "UTC";
  }
}

/** The zone the page shows times in: the deployment's, else the browser's. */
export const timeZoneShown = () => timeZoneSetting || timeZoneBrowser();

/** The zone a cron that names none is read in: the deployment's, else UTC (data quality's schedules). */
export const timeZoneSchedules = () => timeZoneSetting || "UTC";

/** A formatter of the browser's locale in a zone, kept by its options. */
function timeFormat(key, options, zone) {
  const k = key + "|" + (zone || "");
  let f = timeFormats.get(k);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat(undefined, { ...options, timeZone: zone || undefined });
    } catch (_e) {
      f = new Intl.DateTimeFormat(undefined, options);
    }
    timeFormats.set(k, f);
  }
  return f;
}

/**
 * The ways a time is written: `short` (a list's row: 11/10/26, 3:04 PM), `medium` (Nov 10, 2026, 3:04 PM), `date`
 * (Nov 10, 2026), `time` (3:04:05 PM), `hm` (03:04 PM, an axis), `datetime` (11/10/2026, 3:04:05 PM), `full` (a
 * tooltip's: the date, the time to the second and the zone).
 */
const TIME_STYLES = Object.freeze({
  short: { dateStyle: "short", timeStyle: "short" },
  medium: { dateStyle: "medium", timeStyle: "short" },
  date: { dateStyle: "medium" },
  time: { hour: "numeric", minute: "2-digit", second: "2-digit" },
  hm: { hour: "2-digit", minute: "2-digit" },
  datetime: { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" },
  full: { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short" },
});

/** A moment as milliseconds, from a Date, a number or an ISO text; NaN when it is none. */
const timeMs = (at) => (at instanceof Date ? at.getTime() : typeof at === "number" ? at : Date.parse(String(at ?? "")));

/**
 * A moment written for people, in the zone the page shows times in (or `zone`): "" for none.
 * @param {Date | number | string | null | undefined} at
 * @param {keyof typeof TIME_STYLES} [style]
 * @param {string | null} [zone]
 */
export function timeWhen(at, style = "full", zone = timeZoneShown()) {
  const t = timeMs(at);
  if (!Number.isFinite(t)) return "";
  return timeFormat(style, TIME_STYLES[style] || TIME_STYLES.full, zone).format(new Date(t));
}

/**
 * A moment's fields in a zone (the one the page shows times in unless named): its year, month (1-12), day, hour
 * (0-23), minute, second.
 * @param {Date | number | string} at
 * @param {string | null} [zone]
 */
export function timeFields(at, zone = timeZoneShown()) {
  const t = timeMs(at);
  const f = timeFormat("fields", { hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }, zone);
  const p = {};
  for (const x of f.formatToParts(new Date(t))) p[x.type] = x.value;
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day), hour: Number(p.hour) % 24, minute: Number(p.minute), second: Number(p.second) };
}

const two = (n) => String(n).padStart(2, "0");
/** A moment's day in the zone, as 2026-11-10. */
export function timeDay(at, zone = timeZoneShown()) {
  const f = timeFields(at, zone);
  return f.year + "-" + two(f.month) + "-" + two(f.day);
}
/** A moment to the second in the zone, as 2026-11-10 15:04:05 (a line a command writes). */
export function timeStamp(at, zone = timeZoneShown()) {
  const f = timeFields(at, zone);
  return timeDay(at, zone) + " " + two(f.hour) + ":" + two(f.minute) + ":" + two(f.second);
}
/** A moment's hour and minute in the zone, as 15:04. */
export function timeHm(at, zone = timeZoneShown()) {
  const f = timeFields(at, zone);
  return two(f.hour) + ":" + two(f.minute);
}
/** Whether two moments fall on the same day in the zone. */
export const timeSameDay = (a, b, zone = timeZoneShown()) => timeDay(a, zone) === timeDay(b, zone);

/**
 * How far a zone's clock is ahead of UTC at a moment, in minutes (Asia/Seoul: 540; America/New_York: -300 in winter).
 * @param {string} zone
 * @param {Date | number | string} at
 */
export function timeZoneOffset(zone, at) {
  const t = Math.floor(timeMs(at) / 60000) * 60000;
  const f = timeFields(t, zone);
  return Math.round((Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute) - t) / 60000);
}

/** An offset as people read it beside a zone: GMT+9, GMT-5, GMT+5:30, GMT. */
export function timeOffsetText(minutes) {
  if (!minutes) return "GMT";
  const a = Math.abs(minutes), h = Math.floor(a / 60), m = a % 60;
  return "GMT" + (minutes < 0 ? "-" : "+") + h + (m ? ":" + two(m) : "");
}

/**
 * A zone's short name at a moment, as the Monitor's axes and a full date say it: the abbreviation Intl knows in English
 * (EST, PDT), else its offset (GMT+9 for Asia/Seoul).
 * @param {Date | number | string} at
 * @param {string | null} [zone]
 */
export function timeZoneShort(at, zone = timeZoneShown()) {
  const t = timeMs(at);
  const k = "zone-en|" + (zone || "");
  let f = timeFormats.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone || undefined, timeZoneName: "short" });
    timeFormats.set(k, f);
  }
  const name = (f.formatToParts(new Date(t)).find((x) => x.type === "timeZoneName") || {}).value || "";
  return name || timeOffsetText(timeZoneOffset(zone || timeZoneBrowser(), t));
}

/** Every zone this runtime knows, UTC first, as the Settings list offers them. */
export function timeZoneNames() {
  let names = [];
  try {
    names = /** @type {any} */ (Intl).supportedValuesOf("timeZone");
  } catch (_e) {
    names = [];
  }
  return ["UTC", ...names.filter((z) => z !== "UTC")];
}
