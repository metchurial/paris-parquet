/**
 * The console recorder (every browser suite runs through it): what a page and its workers write to the
 * DevTools Console, as `{ where, type, text, format }` per message, `format` being the first argument as given (the
 * trace's badge, `%c pool/2 %c`), so a test can tell a trace line from anything else.
 *
 *   const rec = recordConsole(page);  ...  rec.messages, rec.trace("pool"), rec.secrets()
 */

/** What must never appear in a console line: a password, a SCRAM proof or nonce, a relay token, a cookie, a signed URL. */
export const SECRET_PATTERNS = [
  /X-Amz-(Signature|Credential)=/i,
  /[?&]sig=[^&\s]+/i,
  /\bse=\d{4}-\d\d-\d\dT[^&\s]*&sp=/i,
  /\b(c|r|s|p)=[A-Za-z0-9+/]{16,}={0,2},/,
  /paris-session=/i,
  /\bpassword\b\s*[:=]\s*\S+/i,
  /\b(relay|session)[ _-]?token\b\s*[:=]\s*\S{12,}/i,
];

/**
 * Records the page's console and its workers'. Playwright (1.63, Chromium and WebKit alike) hands a dedicated worker's
 * messages to the page's "console" event too, with `worker()` set, and again to the worker's own: listening to both
 * counted each worker line twice. So one listener, and `where` is "page" or "worker N", N told apart by the worker
 * object itself (the pool's workers share one blob URL; their names are in their badges).
 */
export function recordConsole(page) {
  const messages = [];
  const workers = new Map();
  const whereOf = (m) => {
    const w = typeof m.worker === "function" ? m.worker() : null;
    if (!w) return "page";
    if (!workers.has(w)) workers.set(w, workers.size + 1);
    return "worker " + workers.get(w);
  };
  /* each message is kept in the order it came: reading its first argument is a round trip, and a group's end (which
     has none) would otherwise be kept before the lines written ahead of it (WebKit) */
  let queue = Promise.resolve();
  page.on("console", (m) => {
    const where = whereOf(m);
    const read = m.args()[0]?.jsonValue().catch(() => null);      /* null too for a closed context */
    queue = queue.then(async () => {
      let format = await read;
      /* Firefox applies the format before Playwright hands the message on: its first argument is the badge's text,
         " pool/2 ", the styles gone; it is told back to the format every other browser reports */
      if (typeof format === "string" && /^ \S+ $/.test(format) && /^ \S+ {2}\+\d+ms/.test(m.text())) format = "%c " + format.trim() + " %c";
      messages.push({ where, type: m.type(), text: m.text(), format: typeof format === "string" ? format : null, args: m.args().length });
    });
  });
  return {
    messages,
    /** the trace lines of a producer family (its badge), or every trace line */
    trace: (family) => messages.filter((m) => m.format && /^%c (\S+) %c$/.test(m.format) && (!family || m.format.split(" ")[1].split("/")[0] === family)),
    /** messages that are not the trace's: what a quiet page must not print (a group's end carries no badge, and only
        the trace opens groups) */
    other: () => messages.filter((m) => m.type !== "endGroup" && !(m.format && /^%c \S+ %c$/.test(m.format))),
    /** every line matching a secret pattern */
    secrets: () => messages.filter((m) => SECRET_PATTERNS.some((p) => p.test(m.text))),
    clear: () => { messages.length = 0; },
    /** waits until every message heard so far is kept: read after it, never straight after the action that wrote them */
    settled: async () => { await new Promise((r) => setTimeout(r, 50)); await queue; },
  };
}

/**
 * What a quiet page must not write, for one console message: a line that holds a secret (any type), or a log,
 * info or debug message that is not a trace line under a badge (only a page with the trace on writes those). Returns
 * `{ secret, noise }`, either null. Warnings, errors and a group's end pass.
 *
 * @param {import("playwright").ConsoleMessage} m
 */
export async function quietBreach(m) {
  const text = m.text();
  const secret = SECRET_PATTERNS.some((p) => p.test(text)) ? text.slice(0, 120) : null;
  const type = m.type();
  if (type === "error" || type === "warning" || type === "endGroup") return { secret, noise: null };
  let format = null;
  try { format = await m.args()[0]?.jsonValue(); } catch { /* a closed page */ }
  if (typeof format === "string" && /^%c \S+ %c$/.test(format)) return { secret, noise: null };
  /* a worker's message whose worker has gone cannot be read back, but its text still starts with the badge's format */
  if (format === null && /^%c \S+ %c /.test(text)) return { secret, noise: null };
  /* Firefox applies the format before Playwright hands the message on: the badge's text, then the stamp */
  if (typeof format === "string" && /^ \S+ $/.test(format) && /^ \S+ {2}\+\d+ms/.test(text)) return { secret, noise: null };
  return { secret, noise: type + ": " + text.slice(0, 200) };
}

/**
 * Watches a page for what a quiet page must not write, into `into` as readable strings ("console log: …", "a secret in
 * the console: …"): the deploy smokes put them with the page's errors, so "no page error" covers them.
 *
 * @param {import("playwright").Page} page
 * @param {string[]} into
 */
export function watchQuietInto(page, into) {
  page.on("console", async (m) => {
    const { secret, noise } = await quietBreach(m);
    if (secret) into.push("a secret in the console: " + secret);
    if (noise) into.push("console " + noise);
  });
}
