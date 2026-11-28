// Commands written as SQL comments, which the SQL box turns into SQL when Enter ends their line, or on Run (interface/builder/query-builder.js).
// What they write is commented out: the page never runs it by itself; uncommented, it runs as any SQL:
//
//   -- @paris::help                             the commands, one to a line with what each does
//   -- @paris::system::banner                   the introduction New SQL opens with, again (the page writes it: interface/panels/explore.js)
//   -- @paris::system::trace::on                the trace in the DevTools Console: on, off, or producers (pool,kernels,db)
//   -- @paris::draw::<name>                     a drawing in a block comment: christmas-1, christmas-2
//   -- @paris::examples::tpc-ds::generate       the TPC-DS example tables, made in this session (application/examples/tpcds.js)
//   -- @paris::examples::tpc-ds::query-N        TPC-DS query N (1 to 99), in PostgreSQL's form (application/examples/tpcds-queries.js)
//   -- @paris::settings::...                    a setting, as Settings sets it (appearance::mode, ::theme, ::color; feedback)
//   -- @paris::lake::expire|orphans|compact|flush <catalog>.<namespace>.<table> [options]
//                                               maintenance of a shared table, which the page carries out: expire
//                                               snapshots, remove orphan files, compact small files, flush the inline
//                                               part into files (P11)
//
// Everything they write is in the page: nothing is fetched. The text is PostgreSQL, the one dialect the box reads: the
// tables are temporary tables of the session, and the queries are DuckDB's TPC-DS text, which is PostgreSQL already.

import { TRACE_PRODUCERS } from "../ports/index.js";
import { TPCDS_TABLES, tpcdsScript } from "./tpcds.js";
import { TPCDS_QUERIES } from "./tpcds-queries.js";

const EX_PREFIX = "@paris::examples::tpc-ds::";
/* the command's name as written, and the spellings read as it (queries-N, as it was first named, for query-N) */
const EX_COMMAND_RE = /^\s*(?:--|\/\*)\s*@paris::examples::(?:tpc-ds|tpcds|tcp-ds)::(generate|quer(?:y|ies)-(\d+))\s*(?:\*\/)?\s*;?\s*$/i;

/* how the example makes its tables: temporary tables of the session, made again on every run of the command's SQL */
const EX_TABLE_FORM = {
  name: (t) => t,
  create: (name, cols) => ["DROP TABLE IF EXISTS " + name + ";", "CREATE TEMP TABLE " + name + " (\n  " + cols + "\n);"],
  after: [],
};

const EX_HELP_RE = /^\s*(?:--|\/\*)\s*@paris::help\s*(?:\*\/)?\s*;?\s*$/i;
const EX_BANNER_RE = /^\s*(?:--|\/\*)\s*@paris::system::banner\s*(?:\*\/)?\s*;?\s*$/i;
/* the trace's switch: on, off, or producers separated by commas (pool,kernels,db) */
const EX_TRACE_RE = /^\s*(?:--|\/\*)\s*@paris::system::trace::([a-z*][a-z,*\s]*?)\s*(?:\*\/)?\s*;?\s*$/i;
const EX_DRAW_RE = /^\s*(?:--|\/\*)\s*@paris::draw::([a-z0-9-]+(?:::[a-z0-9-]+)*)\s*(?:\*\/)?\s*;?\s*$/i;
/* the drawings @paris::draw:: writes, by name, and what each is (none holds a comment delimiter, so a block comment keeps
   it whole) */
const EX_DRAWINGS = [
  ["christmas-1", "a Christmas tree (art by jgs)", "      *             ,\n                  _/^\\_\n                 <     >\n*                 /.-.\\         *\n         *        `/&\\`                   *\n                 ,@.*;@,\n                /_o.I %_\\    *\n   *           (`'--:o(_@;\n              /`;--.,__ `')             *\n             ;@`o % O,*`'`&\\\n       *    (`'--)_@ ;o %'()\\      *\n            /`;--._`''--._O'@;\n           /&*,()~o`;-.,_ `\"\"`)\n*          /`,@ ;+& () o*`;-';\\\n          (`\"\"--.,_0 +% @' &()\\\n          /-.,_    ``''--....-'`)  *\n     *    /@%;o`:;'--,.__   __.'\\\n         ;*,&(); @ % &^;~`\"`o;@();         *\n         /(); o^~; & ().o@*&`;&%O\\\n   jgs   `\"=\"==\"\"==,,,.,=\"==\"===\"`\n      __.----.(\\-''#####---...___...-----._\n    '`         \\)_`\"\"\"\"\"`\n            .--' ')\n          o(  )_-\\\n            `\"\"\"` `"],
  ["christmas-2", "Santa Claus (art by Row)", "            .-~~\\\n           /     \\ _\n           ~x   .-~_)_\n             ~x\".-~   ~-.\n         _   ( /         \\   _\n         ||   T  o  o     Y  ||\n       ==:l   l   <       !  I;==\n          \\\\   \\  .__/   /  //\n           \\\\ ,r\"-,___.-'r.//\n            }^ \\.( )   _.'//.\n           /    }~Xi--~  //  \\\n          Y    Y I\\ \\    \"    Y\n          |    | |o\\ \\        |\n          |    l_l  Y T       |  -Row\n          l      \"o l_j       !\n           \\                 /\n    ___,.---^.     o       .^---.._____\n\"~~~          \"           ~            ~~~\""],
];
/* the settings a command sets, as Settings has them: the path under @paris::settings::, its values, what it is */
const EX_SETTINGS = [
  ["appearance::mode", ["auto", "light", "dark"], { auto: "the page light or dark as the system is", light: "the page light", dark: "the page dark" }],
  ["appearance::theme", ["github", "vscode", "xcode"], { github: "SQL painted in GitHub's colours", vscode: "SQL painted in VS Code's colours", xcode: "SQL painted in Xcode's colours" }],
  ["appearance::color", ["default", "autumn", "crimson", "ocean", "forest"], { default: "the page's own colour set", autumn: "the autumn colour set", crimson: "the crimson colour set", ocean: "the ocean colour set", forest: "the forest colour set" }],
  ["feedback", ["quick", "relaxed", "calm"], { quick: "the ghost text and the check answer typing at once", relaxed: "... after a short pause (the default)", calm: "... after a longer pause" }],
];
const EX_SETTING_RE = /^\s*(?:--|\/\*)\s*@paris::settings::((?:appearance::)?[a-z]+)::([\w-]+)\s*(?:\*\/)?\s*;?\s*$/i;
/* a lake maintenance command: its operation, then the table and options as words (older-than=7d keep=3 dry-run) */
const EX_LAKE_RE = /^\s*(?:--|\/\*)\s*@paris::lake::(expire|orphans|compact|flush)\b((?:\s+[^\s*;]+)*)\s*(?:\*\/)?\s*;?\s*$/i;
/* what each takes, by name: its kind and what it is for the help */
const EX_LAKE_OPTIONS = {
  expire: { "older-than": "age", keep: "count" },
  orphans: { "older-than": "age", "dry-run": "flag" },
  compact: { target: "size", small: "size", "min-files": "count" },
  flush: {},
};
const EX_AGE_UNITS = { m: 60000, h: 3600000, d: 86400000 };
const EX_SIZE_UNITS = { kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 };

/* the commands as the help lists them: each one's whole name, as it is typed, and what it does */
const EX_HELP = [
  ["@paris::help", "this list: the commands the page runs, written as comments"],
  ["@paris::system::banner", "the introduction New SQL opens with, written again"],
  ["@paris::system::trace::on", "every part of the page says what it does in the DevTools Console, by producer; kept across reloads"],
  ["@paris::system::trace::off", "the trace off: nothing but warnings and errors in the Console"],
  ["@paris::system::trace::pool", "one producer, or several by commas (pool,kernels,db), of " + TRACE_PRODUCERS.join(", ")],
  ...EX_DRAWINGS.map(([name, what]) => ["@paris::draw::" + name, what + ", drawn"]),
  ["@paris::examples::tpc-ds::generate", "the 24 TPC-DS tables (retail sales, returns, stock) with about 2,000 rows, made in this session"],
  ["@paris::examples::tpc-ds::query-N", "TPC-DS query N, 1 to 99, in PostgreSQL's form (query-3, say)"],
  ...EX_SETTINGS.flatMap(([key, values, what]) => values.map((v) => ["@paris::settings::" + key + "::" + v, what[v]])),
  ["@paris::lake::expire", "<catalog.ns.table> [older-than=5d] [keep=1]: older snapshots go but the newest kept, then the files only they reached, and commit log entries over an hour old (needs maintain)"],
  ["@paris::lake::orphans", "<catalog.ns.table> [older-than=3d] [dry-run]: files no snapshot reaches and older than that are deleted (needs maintain)"],
  ["@paris::lake::compact", "<catalog.ns.table> [target=64mb] [small=48mb] [min-files=2]: small files rewritten to the target size, deletes applied (needs maintain)"],
  ["@paris::lake::flush", "<catalog.ns.table>: the rows and deletes written inline become files, so other engines see them too (needs write)"],
];

/** Every command as the help lists it: its whole name and what it does (the search finds them by both). */
export function exampleCommandHelp() {
  return EX_HELP.map(([name, what]) => [name, what]);
}
/** Every command's full name, the order they are offered in. */
export function exampleCommands() {
  return ["@paris::help", "@paris::system::banner", "@paris::system::trace::on", "@paris::system::trace::off", ...TRACE_PRODUCERS.map((p) => "@paris::system::trace::" + p), ...EX_DRAWINGS.map(([name]) => "@paris::draw::" + name), EX_PREFIX + "generate", ...TPCDS_QUERIES.map((_q, i) => EX_PREFIX + "query-" + (i + 1)),
    ...EX_SETTINGS.flatMap(([key, values]) => values.map((v) => "@paris::settings::" + key + "::" + v)),
    ...Object.keys(EX_LAKE_OPTIONS).map((op) => "@paris::lake::" + op)];
}
/**
 * The help: every command by its whole name, as it is typed, and what it does, one to a line. Every line says something
 * after the name, so no line of the help is itself a command (a Run over the help sets nothing).
 */
export function exampleHelp() {
  const width = Math.max(...EX_HELP.map(([name]) => name.length)) + 4;
  return [
    "-- The page's own commands. Type one on a line of its own and press Enter (or Run): it writes its SQL into the box,",
    "-- commented out; the page does not run it. Select those lines, Ctrl/Cmd+/ to uncomment, then Run. A settings command",
    "-- sets what it names at once, as Settings does, and the line under the box says what was set. A command's line stays,",
    "-- with '-- ran at <time>' under it; Enter on it again runs it again.",
    "--",
    ...EX_HELP.map(([name, what]) => ("-- " + name + (what ? " ".repeat(width - name.length) + what : "")).replace(/\s+$/, "")),
  ].join("\n");
}

/**
 * What the ghost text offers after what has been typed of a command (`@paris::se`): one level of the path at a time, the
 * rest of the level being typed or the next level's names, so each level is a choice (settings, then appearance or
 * feedback, then mode, theme or color...). Numbered names (query-1 to query-99) are offered once as `query-`, then their
 * numbers. Each is the typed text with the level completed.
 */
export function exampleCompletions(typed) {
  const t = String(typed || "");
  if (!t.startsWith("@")) return [];
  const low = t.toLowerCase(), out = [];
  for (const c of exampleCommands()) {
    if (!c.toLowerCase().startsWith(low) || c.length <= t.length) continue;
    const rest = c.slice(t.length);
    /* a level just ended (the text ends with ::, or the rest starts with it): the next level's name; otherwise the rest of this one */
    const lead = rest.startsWith("::") ? 2 : 0, cut = rest.indexOf("::", lead);
    let part = cut < 0 ? rest : rest.slice(0, cut);
    const numbered = /^(.*?-)\d+$/.exec(part);
    if (numbered && numbered[1].length > lead) part = numbered[1];
    const full = t + part;
    if (!out.includes(full)) out.push(full);
  }
  return out;
}

/** The command a line holds, `{ command, n }`, or null when the line is anything else. */
export function exampleCommandAt(line) {
  if (EX_HELP_RE.test(String(line || ""))) return { command: "help" };
  if (EX_BANNER_RE.test(String(line || ""))) return { command: "banner" };
  const trace = EX_TRACE_RE.exec(String(line || ""));
  if (trace) return { command: "trace", mask: trace[1].replace(/\s+/g, "").toLowerCase() };
  const draw = EX_DRAW_RE.exec(String(line || ""));
  if (draw) return { command: "draw", name: draw[1].toLowerCase() };
  const set = EX_SETTING_RE.exec(String(line || ""));
  if (set) return { command: "setting", key: set[1].toLowerCase(), value: set[2].toLowerCase() };
  const lake = EX_LAKE_RE.exec(String(line || ""));
  if (lake) {
    const words = lake[2].trim().split(/\s+/).filter(Boolean);
    /* the table's name first, when anything follows: the help's lines (<catalog.ns.table> …) are not commands */
    if (words.length && !/^[\w$]+\.[\w$]+\.[\w$]+$/.test(words[0])) return null;
    return { command: "lake", action: lake[1].toLowerCase(), words };
  }
  const m = EX_COMMAND_RE.exec(String(line || ""));
  if (!m) return null;
  return m[2] ? { command: "queries", n: Number(m[2]) } : { command: "generate" };
}

/** The SQL a command stands for, in PostgreSQL: `{ text }`, or `{ error }`. */
export function expandExample(cmd) {
  if (!cmd) return { error: "not a command" };
  /* the help is comments already: written as it is (`plain`), not commented out again */
  if (cmd.command === "help") return { text: exampleHelp(), plain: true };
  /* the banner is the page's own text (the SQL view's introduction): the page writes it (`banner`) */
  if (cmd.command === "banner") return { text: "", plain: true, banner: true };
  if (cmd.command === "draw") {
    const d = EX_DRAWINGS.find(([name]) => name === cmd.name);
    if (!d) return { error: "@paris::draw:: has " + EX_DRAWINGS.map(([name]) => name).join(", ") };
    return { text: "/*\n" + d[2] + "\n*/", plain: true };
  }
  /* a setting: the page sets it (`setting`, interface/builder/query-builder.js), the command's line goes, `say` is told under the box */
  if (cmd.command === "setting") {
    const s = EX_SETTINGS.find(([key]) => key === cmd.key);
    if (!s) return { error: "@paris::settings:: has " + EX_SETTINGS.map(([key]) => key).join(", ") };
    if (!s[1].includes(cmd.value)) return { error: "@paris::settings::" + s[0] + ":: takes " + s[1].join(", ") };
    /* nothing is written: the command's line goes, and the line under the box says what was set */
    return { setting: { key: s[0], value: cmd.value }, text: "", plain: true, say: s[0].replace("::", " ") + ": " + cmd.value + " (Settings keeps it)" };
  }
  if (cmd.command === "lake") return lakeCommand(cmd);
  /* the trace's switch: the page sets it (interface/builder/query-builder.js); nothing is written, the line under the box says what is on */
  if (cmd.command === "trace") {
    const words = cmd.mask.split(",").filter(Boolean);
    const all = words.includes("on") || words.includes("*"), none = words.every((w) => w === "off");
    const unknown = all || none ? [] : words.filter((w) => !TRACE_PRODUCERS.includes(w));
    if (unknown.length) return { error: "@paris::system::trace:: takes on, off, or producers among " + TRACE_PRODUCERS.join(", ") + " (not " + unknown.join(", ") + ")" };
    const mask = all ? "*" : none ? "" : words.join(",");
    return { trace: mask, text: "", plain: true, say: mask === "*" ? "trace on: every producer, in the DevTools Console" : mask ? "trace on: " + words.join(", ") + ", in the DevTools Console" : "trace off" };
  }
  if (cmd.command === "generate") {
    const s = tpcdsScript(EX_TABLE_FORM);
    return {
      text: "-- TPC-DS example data, written by the page: " + s.tables + " tables, " + s.rows.toLocaleString("en-US") + " rows, the same every time.\n" +
        "-- Not TPC's own generator: the values are chosen so the conditions of the 99 queries meet rows.\n" +
        "-- Run makes the tables in this session; " + EX_PREFIX + "query-1 to query-" + TPCDS_QUERIES.length + " writes a query over them.\n" + s.text,
      tables: TPCDS_TABLES.map((t) => t.name),
    };
  }
  const n = cmd.n;
  if (!(n >= 1 && n <= TPCDS_QUERIES.length)) return { error: "TPC-DS has " + TPCDS_QUERIES.length + " queries: " + EX_PREFIX + "query-1 to query-" + TPCDS_QUERIES.length };
  return { text: "-- TPC-DS query " + n + "\n" + TPCDS_QUERIES[n - 1] };
}

/**
 * A lake maintenance command as what the page carries out: `{ lake: { action, name, options } }`, the table's name as
 * its three parts and the options read (`olderThanAgeMs`, `retainLast`, `dryRun`, `targetFileBytes`, `smallFileBytes`,
 * `minFiles`); or `{ error }` naming what is wrong. Nothing is written into the box: the page runs it and says what it
 * did under the command.
 */
function lakeCommand(cmd) {
  const [name, ...rest] = cmd.words;
  const usage = "@paris::lake::" + cmd.action + " <catalog>.<namespace>.<table>" + Object.keys(EX_LAKE_OPTIONS[cmd.action]).map((k) => " [" + k + (EX_LAKE_OPTIONS[cmd.action][k] === "flag" ? "" : "=…") + "]").join("");
  const parts = name ? name.split(".") : [];
  if (parts.length !== 3 || parts.some((p) => !p)) return { error: usage + ": name the table as catalog.namespace.table" };
  const options = {};
  for (const word of rest) {
    const m = /^([a-z-]+)(?:=(.+))?$/i.exec(word);
    const key = m ? m[1].toLowerCase() : word;
    const kind = EX_LAKE_OPTIONS[cmd.action][key];
    if (!m || !kind) return { error: usage + ": " + word + " is not an option of " + cmd.action };
    const value = m[2];
    if (kind === "flag") {
      if (value != null) return { error: usage + ": " + key + " takes no value" };
      options.dryRun = true;
      continue;
    }
    if (value == null) return { error: usage + ": " + key + " needs a value (" + key + "=…)" };
    if (kind === "age") {
      const a = /^(\d+(?:\.\d+)?)([mhd])$/i.exec(value);
      if (!a) return { error: usage + ": " + key + " is an age such as 7d, 12h or 30m" };
      options.olderThanAgeMs = Number(a[1]) * EX_AGE_UNITS[a[2].toLowerCase()];
    } else if (kind === "size") {
      const b = /^(\d+(?:\.\d+)?)(kb|mb|gb)$/i.exec(value);
      if (!b) return { error: usage + ": " + key + " is a size such as 64mb" };
      options[key === "target" ? "targetFileBytes" : "smallFileBytes"] = Math.round(Number(b[1]) * EX_SIZE_UNITS[b[2].toLowerCase()]);
    } else {
      if (!/^\d+$/.test(value) || Number(value) < 1) return { error: usage + ": " + key + " is a whole number from 1" };
      options[key === "keep" ? "retainLast" : "minFiles"] = Number(value);
    }
  }
  return { lake: { action: cmd.action, name: parts, options }, text: "", plain: true, say: cmd.action + " " + parts.join(".") + ": running" };
}

/**
 * What a command writes into the SQL box: its SQL commented out, one `-- ` more on every line (its own comments too), so the
 * page never runs it by itself and one uncommenting (Ctrl/Cmd+/ over the lines) gives back exactly the SQL. Blank lines stay.
 */
export function commentedExample(text) {
  return ["-- Commented out: select these lines, press Ctrl/Cmd+/ to uncomment them, then Run. The page does not run them by itself."]
    .concat(String(text).split("\n"))
    .map((line) => (line.trim() ? "-- " + line : line))
    .join("\n");
}

/** A text with every line that is a command replaced by what it writes (the conformance sets are written this way). */
export function expandExampleLines(text) {
  return String(text)
    .split("\n")
    .map((line) => {
      const cmd = exampleCommandAt(line);
      if (!cmd) return line;
      const r = expandExample(cmd);
      if (r.error) throw new Error(r.error);
      return r.text;   /* the help is comments: in a script it is as good as nothing */
    })
    .join("\n");
}
