// The client in real browsers (Chromium and WebKit, Playwright): the engine in its own Worker, the front end fetched
// and evaluated there, the kernels compiled there, every store request signed on the page and read by range.
//   node tests/browser/client.mjs [--browsers chromium,webkit]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";
import { rangeServer } from "../support/range-server.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const flag = process.argv.indexOf("--browsers");
const asked = (process.argv.find((a) => a.startsWith("--browsers="))?.split("=")[1] ?? (flag > 0 ? process.argv[flag + 1] : null) ?? "chromium,webkit").split(",");
const BROWSERS = asked.filter((b) => ["chromium", "webkit"].includes(b));
if (!BROWSERS.length) throw new Error("no browser to run: --browsers chromium,webkit");
const server = await rangeServer({ dir: root });
let failed = 0, checked = 0;
const check = (ok, what, why) => {
  checked++;
  console.log((ok ? "ok   " : "FAIL ") + what + (ok ? "" : ": " + why));
  if (!ok) failed++;
};
try {
  for (const name of BROWSERS) {
    const browser = await (name === "webkit" ? webkit : chromium).launch();
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(server.url + "/tests/browser/client.html");
    const r = await page.waitForFunction(() => window.result, null, { timeout: 60_000 }).then((h) => h.jsonValue(), async () => ({ error: "no result within 60 s; stopped at " + (await page.evaluate(() => window.stage)) }));
    const v = browser.version();
    check(!r.error, `${name} ${v}: the client ran`, r.error);
    check(r.table?.status === "ready" && r.table.table.rows === 600, `${name}: orders opened by its footer, 600 rows`, JSON.stringify(r.table));
    check(JSON.stringify(r.rows) === JSON.stringify([{ status: "paid", n: 334 }, { status: "refunded", n: 159 }, { status: "pending", n: 107 }]), `${name}: the GROUP BY answers as PostgreSQL does`, JSON.stringify(r.rows));
    check(r.steps?.includes("scan") && r.steps.includes("aggregate"), `${name}: the plan scanned and aggregated (${r.steps})`, JSON.stringify(r.steps));
    check(/not_here/.test(r.refused ?? ""), `${name}: a table not open is refused by name`, r.refused);
    check(r.cancelled === "AbortError", `${name}: a cancelled query stops in the worker`, r.cancelled);
    check(r.diagnostics?.[0] === "unknown-column", `${name}: diagnostics against the open table`, JSON.stringify(r.diagnostics));
    check(errors.length === 0, `${name}: no page error`, errors.join(" | "));
    await browser.close();
  }
} finally {
  await server.close();
}
console.log(failed ? `\n${failed} of ${checked} check(s) failed` : `\nall ${checked} browser checks passed`);
process.exit(failed || !checked ? 1 : 0);
