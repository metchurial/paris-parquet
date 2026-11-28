// examples/local in Chromium and WebKit: orders and customers picked from data/, opened, and SQL over them.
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
    await page.locator("input[type=file]").setInputFiles(["orders.parquet", "customers.parquet"].map((f) => path.join(root, "data", f)));
    await page.getByText(/orders · 600 rows/).waitFor({ timeout: 30_000 });
    await page.getByText(/customers · 40 rows/).waitFor({ timeout: 30_000 });
    check(true, `${name} ${browser.version()}: two picked files opened as orders and customers`);
    await page.locator("textarea").fill("SELECT c.country, count(*) AS orders FROM orders o JOIN customers c ON c.customer_id = o.customer_id GROUP BY c.country ORDER BY orders DESC");
    await page.getByRole("button", { name: "Run" }).click();
    await page.locator("tbody tr").first().waitFor({ timeout: 30_000 });
    const head = await page.locator("thead th").allInnerTexts();
    check(head.join() === "country,orders" && (await page.locator("tbody tr").count()) > 0, `${name}: a join over the two files answers`, head.join());
    check(errors.length === 0, `${name}: no page error`, errors.join(" | "));
    await browser.close();
  }
});
