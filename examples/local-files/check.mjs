// The built example in Chromium and WebKit: two files picked (the repository's orders and customers) and a folder
// (data/events, four Hive-partitioned files), each opened as a table, and SQL over all three.
//   npm run build && npm run check
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";

const data = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const URL_ = "http://localhost:4174/";
const preview = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview"], { stdio: ["ignore", "ignore", "inherit"] });
setTimeout(() => (console.log("FAIL the check took more than three minutes"), preview.kill(), process.exit(1)), 180_000).unref();
for (let i = 0; ; i++) {
  try {
    if ((await fetch(URL_)).ok) break;
  } catch {}
  if (i > 100) throw new Error("vite preview did not start");
  await new Promise((r) => setTimeout(r, 200));
}
let failed = 0, checked = 0, page = null;
const check = (ok, what, why = "") => (checked++, ok || failed++, console.log((ok ? "ok   " : "FAIL ") + what + (ok ? "" : `: ${why}`)));
try {
  for (const [name, type] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await type.launch();
    page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(URL_);
    await page.getByTestId("files").setInputFiles([path.join(data, "orders.parquet"), path.join(data, "customers.parquet")]);
    await page.getByText("600 rows").waitFor({ timeout: 30_000 });
    await page.getByText("40 rows").waitFor({ timeout: 30_000 });
    check(true, `${name} ${browser.version()}: two picked files opened, orders (600 rows) and customers (40)`);
    if (name === "chromium") {
      /* a folder input: Playwright uploads a directory to Chromium's webkitdirectory */
      await page.getByTestId("folder").setInputFiles(path.join(data, "events"));
      await page.getByText(/events\/, 4 files/).waitFor({ timeout: 30_000 });
      check(true, `${name}: a folder opened as one table of its 4 partitioned files`);
    }
    await page.getByLabel("SQL").fill("SELECT c.country, count(*) AS orders FROM orders o JOIN customers c ON c.customer_id = o.customer_id GROUP BY c.country ORDER BY orders DESC");
    await page.getByRole("button", { name: /^Run/ }).click();
    await page.locator("#result tbody tr").first().waitFor({ timeout: 30_000 });
    const head = await page.locator("#result thead th").allInnerTexts();
    check(head.join() === "country,orders", `${name}: a join over the two files answers (${await page.locator("#report").innerText()})`, head.join());
    if (name === "chromium") {
      await page.getByLabel("SQL").fill("SELECT month, count(*) AS n FROM events GROUP BY month ORDER BY month");
      await page.getByRole("button", { name: /^Run/ }).click();
      await page.getByText(/^4 rows/).waitFor({ timeout: 30_000 });
      check(true, `${name}: the folder's partition column (month) groups its 4 files`);
    }
    check(errors.length === 0, `${name}: no page error`, errors.join(" | "));
    await browser.close();
  }
} catch (e) {
  check(false, "the example ran", e.message.split("\n")[0]);
  if (page) console.log((await page.locator("main").innerText().catch(() => "")).slice(-700));
} finally {
  preview.kill();
}
console.log(failed ? `\n${failed} of ${checked} check(s) failed` : `\nall ${checked} checks passed`);
process.exit(failed ? 1 : 0);
