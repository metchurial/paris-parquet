// The tables of docs/performance.md, from the stress test's results.
//   node tests/bench/stress/report.mjs [results/stress.json] [results/stress-2048.json]
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const [main, big] = [process.argv[2] ?? "results/stress.json", process.argv[3] ?? "results/stress-2048.json"].map((f) => {
  try {
    return JSON.parse(readFileSync(path.resolve(here, f), "utf8"));
  } catch {
    return null;
  }
});
const ms = (q) => (!q ? "" : q.error ? "refused" : q.firstMs >= 1000 ? (q.firstMs / 1000).toFixed(1) + " s" : q.firstMs + " ms");
const mb = (b) => (b === null || b === undefined ? "" : b < 1048576 ? (b / 1024).toFixed(0) + " KB" : (b / 1048576).toFixed(b < 10 * 1048576 ? 1 : 0) + " MB");
const n = (x) => (x >= 1e6 ? x / 1e6 + " M" : x.toLocaleString("en"));
const find = (r, browser, kind, size) => r?.sets.find((s) => s.browser === browser && s.kind === kind && (kind === "rows" ? s.rows : s.cols) === size);

function table(kind, sizes, label) {
  const queries = find(main, "chromium", kind, sizes[0]).queries.map((q) => q.name);
  const head = ["", ...sizes.flatMap((s) => [`${n(s)} ${label}: Chromium`, "WebKit", "read"])];
  console.log("| " + head.join(" | ") + " |");
  console.log("|" + head.map((_, i) => (i ? "---:" : "---")).join("|") + "|");
  const open = ["open (footers)", ...sizes.flatMap((s) => [find(main, "chromium", kind, s).open.ms + " ms", find(main, "webkit", kind, s)?.open.ms + " ms", find(main, "chromium", kind, s).fileMB.toLocaleString("en") + " MB file"])];
  console.log("| " + open.join(" | ") + " |");
  for (const name of queries) {
    const cells = [name];
    for (const s of sizes) {
      const c = find(main, "chromium", kind, s).queries.find((q) => q.name === name), w = find(main, "webkit", kind, s)?.queries.find((q) => q.name === name);
      const c2 = find(big, "chromium", kind, s)?.queries.find((q) => q.name === name), w2 = find(big, "webkit", kind, s)?.queries.find((q) => q.name === name);
      /* refused at the default budget: the 2 GB run's time, marked */
      const cell = (q, q2) => (q?.error && q2 && !q2.error ? ms(q2) + "²" : ms(q));
      cells.push(cell(c, c2), cell(w, w2), mb((c?.error ? c2 : c)?.bytes));
    }
    console.log("| " + cells.join(" | ") + " |");
  }
}
console.log(`machine: ${main.machine.cpu}, ${main.machine.cores} cores, ${main.machine.memoryGB} GB; ${main.machine.os}; Chromium ${main.browsers.chromium}, WebKit ${main.browsers.webkit}; ${main.date}\n`);
table("rows", [1e6, 1e7, 1e8], "rows");
console.log();
table("cols", [10, 50, 200], "columns");
console.log("\nrefused at the default budget:");
for (const s of main.sets) for (const q of s.queries) if (q.error) console.log(`- ${s.browser} ${s.label}, ${q.name}: ${q.error}`);
console.log("\npeak memory (MB, all the browser's processes), largest set:");
for (const s of main.sets) console.log(`- ${s.browser} ${s.label}: idle ${s.open.idleMB}, peak ${Math.max(...s.queries.map((q) => q.peakMB))}`);
