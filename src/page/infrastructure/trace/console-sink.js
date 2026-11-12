// The trace's sink: each line to the DevTools Console, under its producer's badge. The only place in the
// page that calls `console` (the lint rule allows it here and nowhere else in src/page).
//
// - A badge per producer, made once: `%c pool/2 %c`, bold and white on the producer's colour (it reads in a light and a
//   dark DevTools alike), then a reset; the text follows as its own arguments, so nothing is concatenated for the prefix
//   and a `%` in the text is never read as a format.
// - A stamp, `+1234ms` from the realm's start, so lines from the page and its workers can be ordered by eye.
// - Primitives only. The Console keeps the last messages and their arguments for a DevTools opened later, so an object
//   passed once (a batch, a buffer) would stay alive: in tests one throws, in the page it is written `[object]`.
// - A cap per producer, counted by family in each realm (`pool/1` to `pool/4` share the pool's): past `cap` lines in a
//   second the rest are dropped, and once the second is over one line says how many. A mistake, or a burst of jobs
//   (the cards' count over every column chunk of a wide file), costs at most `cap` lines a second, never a stall.

/** Each family's colour: white on it reads in a light and a dark DevTools. */
const TRACE_HUES = {
  page: "#57606a", engine: "#8250df", ui: "#0969da", pool: "#1a7f37", kernels: "#9a6700", sql: "#bf3989",
  db: "#0550ae", backend: "#cf222e", lake: "#0a7d6e", session: "#6e5494",
};
/** A producer's badge style: bold white on its family's colour (the tests draw the badges with it too). */
export function traceBadgeStyle(name) {
  const hue = TRACE_HUES[String(name).split("/")[0]] ?? "#57606a";
  return "background:" + hue + ";color:#fff;font-weight:700;border-radius:3px;padding:0 4px";
}
const TRACE_METHODS = { debug: "debug", info: "info", warn: "warn", error: "error", group: "groupCollapsed", groupEnd: "groupEnd" };

/**
 * A sink for `traceInstall`, writing to `console`.
 * @param {{ console?: Console, now?: () => number, strict?: boolean, cap?: number, later?: (fn: () => void, ms: number) => unknown }} [o]
 *   `strict` throws on an argument that is not a primitive (the tests); `later` is setTimeout (a test's own clock).
 * @returns {(name: string, level: string, args: unknown[]) => void}
 */
export function consoleSink(o = {}) {
  const out = o.console ?? globalThis.console;
  const now = o.now ?? (() => performance.now());
  const cap = o.cap ?? 200;
  const later = o.later ?? ((fn, ms) => setTimeout(fn, ms));
  /** @type {Map<string, { fmt: string, style: string, second: number, count: number, dropped: number, waiting: boolean }>} */
  const families = new Map();
  /** @type {Map<string, { fmt: string, style: string, rate: { second: number, count: number, dropped: number, waiting: boolean, fmt: string, style: string } }>} */
  const badges = new Map();
  const badgeOf = (name) => {
    let b = badges.get(name);
    if (!b) {
      const family = String(name).split("/")[0];
      let rate = families.get(family);
      if (!rate) {
        rate = { fmt: "%c " + family + " %c", style: traceBadgeStyle(family), second: 0, count: 0, dropped: 0, waiting: false };
        families.set(family, rate);
      }
      b = { fmt: "%c " + name + " %c", style: traceBadgeStyle(name), rate };
      badges.set(name, b);
    }
    return b;
  };
  const stamp = () => "+" + Math.round(now()) + "ms";
  const clean = (args) => args.map((a) => {
    if (a === null || a === undefined || typeof a === "string" || typeof a === "number" || typeof a === "boolean" || typeof a === "bigint") return a;
    if (o.strict) throw new TypeError("trace takes strings, numbers and booleans only, not " + Object.prototype.toString.call(a) + ": an object passed to the Console stays alive");
    return "[object]";
  });
  return (name, level, args) => {
    const b = badgeOf(name), r = b.rate, method = TRACE_METHODS[level] ?? "info";
    const at = now();
    if (at - r.second >= 1000) { r.second = at; r.count = 0; }
    /* a group and its end are never dropped: an end without its group would close another */
    if (level !== "groupEnd" && level !== "group" && ++r.count > cap) {
      r.dropped++;
      if (!r.waiting) {
        r.waiting = true;
        later(() => {
          out.warn(r.fmt, r.style, "", stamp(), r.dropped.toLocaleString("en-US") + " line" + (r.dropped === 1 ? "" : "s") + " dropped (over " + cap + " a second)");
          r.dropped = 0;
          r.waiting = false;
        }, Math.max(0, 1000 - (at - r.second)));
      }
      return;
    }
    if (level === "groupEnd") return void out.groupEnd();
    out[method](b.fmt, b.style, "", stamp(), ...clean(args));
  };
}
