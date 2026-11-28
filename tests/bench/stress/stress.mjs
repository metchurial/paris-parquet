// The stress test: tables that grow in rows (orders, 1 M to 100 M) and in columns (wide, 10 to 200 columns of a
// million rows), and the operations an app asks of them, filters, groupings, a distinct count, a top-k and joins, run
// through the client in Chromium and WebKit with the engine in its Worker, every file read by HTTP range from a local
// server. Each answer is checked against what the generator counted while writing.
//   node tests/bench/stress/generate.mjs --dir <data>
//   node tests/bench/stress/stress.mjs --dir <data> [--rows 1000000,10000000,100000000] [--cols 10,50,200] [--runs 3]
//     [--browsers chromium,webkit] [--budget <MB>] [--out stress.json]
// Writes tests/bench/stress/results/<out>; docs/performance.md is read from it.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";
import { rangeServer } from "../../support/range-server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..", "..", "..");
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const DIR = path.resolve(arg("--dir", path.join(here, ".data")));
const ROWS = arg("--rows", "1000000,10000000,100000000").split(",").map(Number);
const COLS = arg("--cols", "10,50,200").split(",").map(Number);
const RUNS = Number(arg("--runs", "3"));
const BROWSERS = arg("--browsers", "chromium,webkit").split(",");
const BUDGET = Number(arg("--budget", "0")) || null; // MB; the engine's default (512) when not given
const OUT = arg("--out", "stress.json");

/** The queries over orders, and what each answer must be (`w` is what the generator counted). */
const ORDERS = [
  ["count", "SELECT count(*) AS n FROM orders", (r, w) => r[0].n === w.rows],
  ["filter", "SELECT count(*) AS n, sum(amount) AS total FROM orders WHERE status = 'refunded' AND quantity >= 8", (r, w) => r[0].n === w.filtered],
  ["point lookup", (n) => `SELECT order_id, amount FROM orders WHERE order_id = ${Math.floor(n / 2) + 7}`, (r, w) => r.length === 1 && r[0].order_id === Math.floor(w.rows / 2) + 7],
  ["group by status (4 groups)", "SELECT status, count(*) AS n, avg(amount) AS mean FROM orders GROUP BY status ORDER BY status", (r, w) => r.length === 4 && r.reduce((s, x) => s + x.n, 0) === w.rows],
  ["group by customer (100 k groups), top 10", "SELECT customer_id, sum(amount) AS total FROM orders GROUP BY customer_id ORDER BY total DESC LIMIT 10", (r) => r.length === 10 && r[0].total >= r[9].total],
  ["count distinct", "SELECT count(DISTINCT customer_id) AS n FROM orders", (r, w) => r[0].n === w.customers],
  ["top 10 by amount", "SELECT order_id, amount FROM orders ORDER BY amount DESC, order_id LIMIT 10", (r, w) => r.length === 10 && r[0].amount === w.maxAmount],
  ["join customers, group by country", "SELECT c.country, count(*) AS n, sum(o.amount) AS total FROM orders o JOIN customers c ON c.customer_id = o.customer_id GROUP BY c.country", (r, w) => r.length === 20 && r.reduce((s, x) => s + x.n, 0) === w.rows],
  ["join customers, 1% of them", "SELECT count(*) AS n, sum(o.amount) AS total FROM orders o JOIN customers c ON c.customer_id = o.customer_id WHERE c.tier = 'platinum'", (r, w) => r[0].n === w.platinum],
  ["self-join on order_id, 10% of one side", "SELECT count(*) AS n FROM orders a JOIN orders b ON b.order_id = a.order_id WHERE a.quantity = 1", (r, w) => r[0].n === w.quantityOne],
];
const WIDE = [
  ["sum of one column", () => "SELECT sum(c0) AS s FROM wide", (r) => typeof r[0].s === "number"],
  ["sums of ten columns", () => `SELECT ${Array.from({ length: 10 }, (_, i) => `sum(c${i}) AS s${i}`).join(", ")} FROM wide`, (r) => Object.keys(r[0]).length === 10],
  ["every column, 100 rows", () => "SELECT * FROM wide LIMIT 100", (r, c) => Object.keys(r[0]).length === c],
  ["every column where one is rare", () => "SELECT * FROM wide WHERE c0 > 9999.9", (r, c) => r.every((x) => x.c0 > 9999.9 && Object.keys(x).length === c)],
];

/** The resident memory of a browser's processes (MB): every process run from its Playwright folders (Chromium's
 *  headless shell has a folder of its own). */
function rssOf(type) {
  const home = type.executablePath().split(path.sep);
  const at = home.findIndex((p) => p === "ms-playwright");
  const folder = [...home.slice(0, at + 1), type.name()].join(path.sep);
  const out = execFileSync("ps", ["-A", "-o", "rss=,command="], { encoding: "utf8", maxBuffer: 1 << 24 });
  let kb = 0;
  for (const line of out.split("\n")) if (line.includes(folder)) kb += Number(line.trim().split(/\s+/)[0]) || 0;
  return kb / 1024;
}
/** Runs `fn` while sampling memory every 50 ms: its result, with the peak. */
async function sampled(type, fn) {
  let peak = rssOf(type);
  const timer = setInterval(() => (peak = Math.max(peak, rssOf(type))), 50);
  try {
    const r = await fn();
    peak = Math.max(peak, rssOf(type));
    return { ...r, peakMB: Math.round(peak) };
  } finally {
    clearInterval(timer);
  }
}
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const site = await rangeServer({ dir: root });
const data = await rangeServer({ dir: DIR });
const results = { machine: { cpu: os.cpus()[0].model, cores: os.cpus().length, memoryGB: Math.round(os.totalmem() / 2 ** 30), os: `${os.type()} ${os.release()}`, node: process.version }, date: new Date().toISOString().slice(0, 10), runs: RUNS, budgetMB: BUDGET ?? 512, browsers: {}, sets: [] };
let failed = 0;

/** Opens `tables` in a fresh page and runs `queries` RUNS times each. */
async function set(browser, type, label, tables, queries, checkWith) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(site.url + "/tests/bench/stress/stress.html" + (BUDGET ? `?budget=${BUDGET}` : ""));
  await page.waitForFunction(() => window.ready);
  const idle = rssOf(type);
  const opened = await sampled(type, () => page.evaluate(({ base, tables }) => window.bench.open(base, tables), { base: data.url, tables }));
  const out = { label, browser: browser.browserType().name(), open: { ms: Math.round(opened.ms), peakMB: opened.peakMB, idleMB: Math.round(idle) }, queries: [] };
  console.log(`\n${out.browser} ${label}: opened in ${out.open.ms} ms`);
  for (const [name, sql, check] of queries) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) runs.push(await sampled(type, () => page.evaluate((s) => window.bench.query(s), sql)));
    const first = runs[0];
    const ok = !first.error && runs.every((r) => !r.error && check(r.rows, checkWith));
    if (!ok) failed++;
    const q = { name, sql, ok, error: first.error ?? null, firstMs: Math.round(first.ms), medianMs: Math.round(median(runs.map((r) => r.ms))), bytes: first.bytes ?? null, requests: first.requests ?? null, groupsRead: first.groupsRead ?? null, groupsSkipped: first.groupsSkipped ?? null, peakMB: Math.max(...runs.map((r) => r.peakMB)), sample: first.rows?.slice(0, 2) ?? null };
    out.queries.push(q);
    console.log(`${ok ? "ok  " : "FAIL"} ${name.padEnd(42)} ${String(q.firstMs).padStart(7)} ms first, ${String(q.medianMs).padStart(7)} ms median, ${((q.bytes ?? 0) / 1048576).toFixed(1).padStart(8)} MB read, peak ${q.peakMB} MB${q.error ? "  " + q.error : ""}`);
  }
  if (errors.length) console.log("page errors: " + errors.join(" | "));
  await page.close();
  return out;
}

try {
  for (const name of BROWSERS) {
    const type = name === "webkit" ? webkit : chromium;
    const browser = await type.launch();
    results.browsers[name] = browser.version();
    for (const n of ROWS) {
      const file = `orders_${n}.parquet`;
      const want = JSON.parse(readFileSync(path.join(DIR, `orders_${n}.json`), "utf8"));
      const qs = ORDERS.map(([q, sql, check]) => [q, typeof sql === "function" ? sql(n) : sql, check]);
      const s = await set(browser, type, `orders, ${n.toLocaleString("en")} rows`, { orders: file, customers: "customers.parquet" }, qs, want);
      results.sets.push({ kind: "rows", rows: n, fileMB: Math.round(statSync(path.join(DIR, file)).size / 1048576), ...s });
    }
    for (const c of COLS) {
      const file = `wide_${c}.parquet`;
      const qs = WIDE.map(([q, sql, check]) => [q, sql(c), check]);
      const s = await set(browser, type, `wide, ${c} columns`, { wide: file }, qs, c);
      results.sets.push({ kind: "cols", cols: c, fileMB: Math.round(statSync(path.join(DIR, file)).size / 1048576), ...s });
    }
    await browser.close();
  }
} finally {
  await site.close();
  await data.close();
}
mkdirSync(path.join(here, "results"), { recursive: true });
writeFileSync(path.join(here, "results", OUT), JSON.stringify(results, null, 1) + "\n");
console.log(failed ? `\n${failed} answer(s) wrong or failed` : "\nevery answer checked");
process.exit(failed ? 1 : 0);
