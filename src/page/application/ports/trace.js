// Trace: what each part of the page does, in the DevTools Console, by producer, at no cost when off.
//
// A producer (`page`, `engine`, `pool/2`, `db`...) asks once for its tracer, `traceFor(name)`, and writes through it.
// Its `on` is a plain boolean: a call site reads `t.on && t.info("...")`, so when the producer is off no string is
// built and no call is made. `warn` and `error` print whatever the switch says, as the page always printed them.
// Where the lines go is the sink bootstrap installs (infrastructure/trace: the Console, with a badge per producer);
// until then a warning or an error waits, a few at most, and chatter is dropped.
//
// The rules (docs/architecture.md, "Trace"): never a line per row or per page, only primitives (strings, numbers,
// booleans) so nothing is kept alive by the Console, and `group` closed in `finally`.

/** The producers, by family: `pool/2` takes `pool`'s switch. */
export const TRACE_PRODUCERS = ["page", "engine", "ui", "pool", "kernels", "sql", "db", "backend", "lake", "session"];

/** How many warnings and errors wait for the sink, at most. */
const TRACE_EARLY_MAX = 50;

const traceState = {
  /** every producer on (`*`), or the families in `mask` */
  all: false,
  /** @type {Set<string>} */
  mask: new Set(),
  /** @type {null | ((name: string, level: string, args: unknown[]) => void)} */
  sink: null,
  /** @type {{ name: string, level: string, args: unknown[] }[]} */
  early: [],
  /** @type {((mask: string) => void)[]} */
  listeners: [],
};
/** @type {Map<string, Tracer>} */
const traceCache = new Map();

/**
 * @typedef {{ name: string, on: boolean, debug: (...a: unknown[]) => void, info: (...a: unknown[]) => void,
 *   warn: (...a: unknown[]) => void, error: (...a: unknown[]) => void, group: (label: string) => void,
 *   groupEnd: () => void }} Tracer
 */

const traceFamily = (name) => String(name).split("/")[0];
const traceIsOn = (name) => traceState.all || traceState.mask.has(traceFamily(name));

function traceWrite(name, level, args) {
  if (traceState.sink) return traceState.sink(name, level, args);
  if ((level === "warn" || level === "error") && traceState.early.length < TRACE_EARLY_MAX) traceState.early.push({ name, level, args });
}

/**
 * The tracer of a producer, one per name, made once. `debug` and `info` write only while it is on (`on`); `warn` and
 * `error` always; `group` opens a collapsed group (closed by `groupEnd`, in `finally`), only while on.
 * @param {string} name
 * @returns {Tracer}
 */
export function traceFor(name) {
  const had = traceCache.get(name);
  if (had) return had;
  let open = 0;
  /** @type {Tracer} */
  const t = {
    name,
    on: traceIsOn(name),
    debug: (...args) => { if (t.on) traceWrite(name, "debug", args); },
    info: (...args) => { if (t.on) traceWrite(name, "info", args); },
    warn: (...args) => traceWrite(name, "warn", args),
    error: (...args) => traceWrite(name, "error", args),
    group: (label) => {
      if (!t.on) return;
      open++;
      traceWrite(name, "group", [label]);
    },
    /* a group opened while on closes even if the switch went off meanwhile */
    groupEnd: () => {
      if (!open) return;
      open--;
      traceWrite(name, "groupEnd", []);
    },
  };
  traceCache.set(name, t);
  return t;
}

/**
 * An error as one string for the trace: its message, then its stack (V8's starts with the message already; WebKit's
 * and Firefox's do not), since the sink takes no objects.
 */
export function traceText(e) {
  if (e === null || e === undefined) return String(e);
  const message = e.message !== undefined ? String(e.name && e.name !== "Error" ? e.name + ": " + e.message : e.message) : String(e);
  const stack = typeof e.stack === "string" ? e.stack : "";
  return !stack ? message : stack.includes(message) ? stack : message + "\n" + stack;
}

/**
 * The first words of a SQL text, for a line: comment lines skipped, whitespace folded, at most 80 characters.
 * @param {string} text @param {number} [from] @param {number} [to]
 */
export function traceHead(text, from = 0, to = text.length) {
  let out = "";
  for (let at = from; at < to && out.length <= 80;) {
    let end = text.indexOf("\n", at);
    if (end < 0 || end > to) end = to;
    const line = text.slice(at, end).trim();
    if (line && !line.startsWith("--")) out += (out ? " " : "") + line.replace(/\s+/g, " ");
    at = end + 1;
  }
  return out.length > 80 ? out.slice(0, 79) + "…" : out;
}

/**
 * Runs `work` inside one collapsed group of `t` (a Run, with its lines folded under it), its label built only while
 * the producer is on, and closed whatever the work does. Here, in the port, so every edition carries it whole.
 * @template T
 * @param {Tracer} t @param {() => string} label @param {() => T | Promise<T>} work
 * @returns {Promise<T>}
 */
export async function traceGroup(t, label, work) {
  const opened = t.on;
  if (opened) t.group(label());
  try {
    return await work();
  } finally {
    if (opened) t.groupEnd();
  }
}

/** Where the lines go from now on (bootstrap's sink); what waited is written first. */
export function traceInstall(sink) {
  traceState.sink = sink;
  const early = traceState.early.splice(0);
  for (const e of early) sink(e.name, e.level, e.args);
}

/** The switch as text: `*` for every producer, `` for none, or the families on (`pool,db`). */
export function traceMask() {
  return traceState.all ? "*" : [...traceState.mask].join(",");
}

/**
 * Sets the switch: `*` or `on` for every producer, `` or `off` for none, or a list of families (`pool,kernels,db`).
 * Returns the switch as set, or `{ error }` naming what is not a producer.
 * @param {string | string[]} mask
 * @returns {{ mask: string } | { error: string }}
 */
export function traceSet(mask) {
  const words = (Array.isArray(mask) ? mask : String(mask ?? "").split(/[\s,]+/)).map((w) => String(w).trim().toLowerCase()).filter(Boolean);
  const all = words.includes("*") || words.includes("on") || words.includes("all");
  const none = !all && (words.length === 0 || words.every((w) => w === "off"));
  const families = all || none ? [] : words.map(traceFamily);
  const unknown = families.filter((w) => !TRACE_PRODUCERS.includes(w));
  if (unknown.length) return { error: "trace has no producer " + unknown.join(", ") + ": it takes on, off, or some of " + TRACE_PRODUCERS.join(", ") };
  traceState.all = all;
  traceState.mask = new Set(families);
  for (const t of traceCache.values()) t.on = traceIsOn(t.name);
  const set = traceMask();
  for (const fn of traceState.listeners) fn(set);
  return { mask: set };
}

/** Hears each change of the switch (bootstrap keeps it in localStorage, and tells the workers). */
export function traceOnChange(fn) {
  traceState.listeners.push(fn);
}
