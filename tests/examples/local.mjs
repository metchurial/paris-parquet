// examples/local in Chromium and WebKit: orders and customers picked from data/ as files, the events/ folder as one
// table of its four part files, and SQL over all three.
//   (cd examples/local && npm install && npm run build) && node tests/examples/local.mjs
import path from "node:path";
import { chromium, webkit } from "playwright";
import { check, preview, root, run } from "./harness.mjs";

await run(async () => {
  const url = await preview("local", 4181);
  for (const [name, type] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await type.launch();
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(url);
    await page.locator("input[type=file][multiple]").setInputFiles(["orders.parquet", "customers.parquet"].map((f) => path.join(root, "data", f)));
    await page.locator("input[webkitdirectory]").setInputFiles(path.join(root, "data", "events"));
    await page.getByText(/orders · 600 rows/).waitFor({ timeout: 30_000 });
    await page.getByText(/customers · 40 rows/).waitFor({ timeout: 30_000 });
    const events = page.getByText(/events · 256 rows in 4 files/);
    await events.waitFor({ timeout: 30_000 });
    const cols = (await events.innerText()).split(" · ").pop().split(", ");
    check(cols.includes("year") && cols.includes("month"), `${name} ${browser.version()}: two files opened as orders and customers, the events folder as one table with its partitions as columns`, cols.join());
    await page.locator("textarea").fill("SELECT c.country, count(*) AS orders FROM orders o JOIN customers c ON c.customer_id = o.customer_id GROUP BY c.country ORDER BY orders DESC");
    await page.getByRole("button", { name: "Run" }).click();
    await page.locator("tbody tr").first().waitFor({ timeout: 30_000 });
    const head = await page.locator("thead th").allInnerTexts();
    check(head.join() === "country,orders" && (await page.locator("tbody tr").count()) > 0, `${name}: a join over the two files answers`, head.join());
    await page.locator("textarea").fill("SELECT e.month, c.country, count(*) AS events FROM events e JOIN customers c ON c.customer_id = e.customer_id GROUP BY e.month, c.country ORDER BY e.month, events DESC");
    await page.getByRole("button", { name: "Run" }).click();
    await page.locator("thead th", { hasText: /^month$/ }).waitFor({ timeout: 30_000 });
    const months = new Set(await page.locator("tbody tr td:first-child").allInnerTexts());
    check(months.size === 4, `${name}: a join of the folder's table with a file's answers, over all four parts`, [...months].join());
    check(errors.length === 0, `${name}: no page error`, errors.join(" | "));
    await browser.close();
  }
});
