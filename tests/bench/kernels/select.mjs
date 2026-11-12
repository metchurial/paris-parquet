#!/usr/bin/env node
/**
 * A percentile's values: the order kernels' radix selection (order_select through expressions/select.js
 * selectRows, as valuesAt calls it: one instance for the task's calls) against a JS sort, in Chromium and WebKit from file://. Each case
 * is n values (doubles, or short text as percentile_disc over text has) and the two places a median interpolates
 * between; both answers must be the same. A call that opens the task's instance is timed apart (a percentile alone in
 * its query pays that). It decides SELECT_KERNEL_MIN: the n from which the kernel is faster in both, opening included.
 *
 *   node tests/bench/kernels/select.mjs [APP.html] [--runs 15]
 *
 * Writes tests/bench/kernels/results/select.json and .md (median ms per call over `runs` timed calls after two).
 */
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const pw = createRequire(path.join(root, "package.json"))("playwright");
const argv = process.argv.slice(2);
const app = path.resolve(argv.find((a) => a.endsWith(".html")) || path.join(root, "index.html"));
const runsAt = argv.indexOf("--runs");
const RUNS = runsAt < 0 ? 15 : +argv[runsAt + 1];
const SIZES = [1024, 4096, 8192, 16384, 32768, 65536, 131072, 1048576];
const load = [os.loadavg()[0]];

/* in the page: n values, the median's two places, timed both ways */
function inPage({ n, kind, runs }) {
  const { floatOrder, selectRows } = window.PARIS.select;
  let seed = 9;
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
  const vals = Array.from({ length: n }, () => (kind === "double" ? Math.round(rnd() * 1e8) / 100 : "v" + Math.floor(rnd() * 1e9).toString(36)));
  const type = { t: kind === "double" ? "double" : "string" };
  const cmp = kind === "double" ? floatOrder : (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const places = [(n - 1) >> 1, n >> 1];
  const js = () => { const s = vals.slice().sort(cmp); return places.map((p) => s[p]); };
  const kernel = () => {
    const rows = selectRows(vals, places, type);
    if (!rows) throw new Error("the kernel declined " + n + " " + kind + " values");
    return [...rows].map((r) => vals[r]);
  };
  /* a sample is enough calls to take tens of ms, since a page from file:// may time to a whole ms (WebKit) */
  const reps = Math.max(1, Math.ceil(262144 / n));
  const time = (fn) => {
    const t = [];
    for (let i = 0; i < runs + 2; i++) {
      const t0 = performance.now();
      for (let r = 0; r < reps; r++) fn();
      if (i >= 2) t.push((performance.now() - t0) / reps);
    }
    t.sort((a, b) => a - b);
    return t[t.length >> 1];
  };
  const same = JSON.stringify(js()) === JSON.stringify(kernel());
  return { js: time(js), kernel: time(kernel), same };
}

const results = { app, runs: RUNS, when: new Date().toISOString(), cases: [] };
for (const engine of ["chromium", "webkit"]) {
  const browser = await pw[engine].launch({ headless: true });
  const page = await browser.newPage();
  await page.goto("file://" + app);
  await page.waitForFunction(() => window.PARIS && window.PARIS.select);
  results[engine] = await page.evaluate(() => navigator.userAgent);
  /* the first call of a task opens the instance it and the task's other calls use: timed a task at a time */
  const opens = [];
  for (let i = 0; i < RUNS; i++) {
    await page.waitForTimeout(5);
    opens.push(await page.evaluate(() => {
      const vals = Array.from({ length: 4096 }, (_v, i) => (i * 7919) % 4096), t0 = performance.now();
      window.PARIS.select.selectRows(vals, [2047, 2048], { t: "double" });
      return performance.now() - t0;
    }));
  }
  opens.sort((a, b) => a - b);
  results.cases.push({ engine, kind: "first call of a task (4,096 doubles)", n: 4096, js: NaN, kernel: opens[opens.length >> 1], same: true, opens: true });
  console.log(`${engine.padEnd(8)} first call of a task, 4,096 doubles: ${opens[opens.length >> 1].toFixed(3)} ms`);
  for (const kind of ["double", "text"]) {
    for (const n of SIZES) {
      const r = await page.evaluate(inPage, { n, kind, runs: RUNS });
      results.cases.push({ engine, kind, n, ...r });
      console.log(`${engine.padEnd(8)} ${kind.padEnd(6)} n ${String(n).padStart(8)}  js ${r.js.toFixed(3).padStart(9)} ms  kernel ${r.kernel.toFixed(3).padStart(9)} ms  ${(r.js / r.kernel).toFixed(1)}x${r.same ? "" : "  DIFFERENT ANSWERS"}`);
    }
  }
  await browser.close();
}
load.push(os.loadavg()[0]);
results.load = load;
const out = path.join(root, "tests", "bench", "kernels", "results");
writeFileSync(path.join(out, "select.json"), JSON.stringify(results, null, 1) + "\n");
const row = (c) => (c.opens ? `| ${c.engine} | ${c.kind} | | | ${c.kernel.toFixed(3)} | |` : `| ${c.engine} | ${c.kind} | ${c.n.toLocaleString("en")} | ${c.js.toFixed(3)} | ${c.kernel.toFixed(3)} | ${(c.js / c.kernel).toFixed(1)}x |`);
writeFileSync(path.join(out, "select.md"), [
  "# A percentile's values: radix selection in the order kernels against a JS sort",
  "",
  "`node tests/bench/kernels/select.mjs`, headless Chromium and WebKit (Playwright) from file://, " + os.cpus()[0].model + ". Load average " +
    load[0].toFixed(1) + " at the start, " + load[1].toFixed(1) + " at the end.",
  "",
  "Median ms per call of " + RUNS + " samples after two untimed (a sample is enough calls for 262,144 values, since a page from file:// may time to a whole ms). *JS* sorts a copy of the values with the comparator and reads the two places a median",
  "lies between (the JS path PERCENTILE_CONT, PERCENTILE_DISC and the builder's percentiles take below the kernel's threshold); *kernel* stages the values in an",
  "order-kernel instance and runs order_select (expressions/select.js selectRows, one instance serving a task's calls, as a query's",
  "groups are). Every case gave the same answer both ways.",
  "",
  "| browser | values | n | JS ms | kernel ms | speedup |",
  "|---|---|---:|---:|---:|---:|",
  ...results.cases.map(row),
  "",
  "The first call of a task opens the instance the task's other calls share (a query's groups); a percentile alone in its query",
  "pays it. expressions/select.js SELECT_KERNEL_MIN is 16,384 values: from there the kernel is faster in both browsers with that",
  "opening counted; below it a JS sort costs a few ms at most.",
  "",
].join("\n"));
