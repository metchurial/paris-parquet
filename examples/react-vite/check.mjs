// The built example in real browsers (Chromium, WebKit): vite preview, then the sample store's two tables opened, the
// first query run, a diagnostic while typing, a refusal, and a folder opened as a partitioned table.
//   npm run build && npm run check
import { spawn } from "node:child_process";
import { chromium, webkit } from "playwright";

/* vite itself, not npx, so that stopping it stops the server */
const preview = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview"], { stdio: ["ignore", "ignore", "inherit"] });
/* the server is up when it answers (its output is coloured on CI), and the whole check stops after three minutes */
setTimeout(() => {
  console.log("FAIL the check took more than three minutes");
  preview.kill();
  process.exit(1);
}, 180_000).unref();
for (let i = 0; ; i++) {
  try {
    if ((await fetch("http://localhost:4173/")).ok) break;
  } catch {}
  if (i > 100) throw new Error("vite preview did not start");
  await new Promise((r) => setTimeout(r, 200));
}
let failed = 0, checked = 0, page = null;
const logs = [];
const check = (ok, what, why) => {
  checked++;
  if (!ok) failed++;
  console.log((ok ? "ok   " : "FAIL ") + what + (ok ? "" : `: ${why}`));
};
try {
  for (const [name, type] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await type.launch();
    page = await browser.newPage();
    page.on("console", (m) => logs.push(`${m.type()}: ${m.text().slice(0, 200)}`));
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto("http://localhost:4173/");
    await page.getByText("600 rows").waitFor({ timeout: 30_000 });
    check(await page.getByText(/customers/).first().isVisible(), `${name} ${browser.version()}: orders and customers opened from the sample store`, "");
    await page.getByRole("button", { name: /^Run/ }).click();
    await page.locator("#result tbody tr").first().waitFor({ timeout: 30_000 });
    const rows = await page.locator("#result tbody tr").count();
    const head = await page.locator("#result thead th").allInnerTexts();
    check(rows === 10 && head[0].startsWith("country"), `${name}: the join and GROUP BY answer, 10 rows (${head.join(" | ")})`, `${rows} rows`);
    check(/range request|footers in hand/.test(await page.locator("#report").innerText()), `${name}: the report says what was read`, await page.locator("#report").innerText());
    await page.getByLabel("SQL").fill("SELECT statu FROM orders");
    await page.locator(".diagnostics li").first().waitFor({ timeout: 10_000 });
    check(/status/.test(await page.locator(".diagnostics").innerText()), `${name}: a diagnostic while typing, with the name it meant`, await page.locator(".diagnostics").innerText());
    await page.getByLabel("SQL").fill("SELECT * FROM not_open");
    await page.getByRole("button", { name: /^Run/ }).click();
    await page.locator(".refused").waitFor({ timeout: 10_000 });
    check(/not_open/.test(await page.locator(".refused").innerText()), `${name}: a table not open is refused by name`, "");
    await page.getByRole("button", { name: "open folder as a table" }).click();
    await page.getByText("4 files").waitFor({ timeout: 30_000 });
    check(true, `${name}: events/ opened as one partitioned table of 4 files`, "");
    check(errors.length === 0, `${name}: no page error`, errors.join(" | "));
    await browser.close();
  }
} catch (e) {
  check(false, "the example ran", e.message.split("\n")[0]);
  /* what the page showed and said, to see why */
  if (page) console.log((await page.locator("main").innerText().catch(() => "")).slice(-800), "\n" + logs.slice(-10).join("\n"));
} finally {
  preview.kill();
}
console.log(failed ? `\n${failed} of ${checked} check(s) failed` : `\nall ${checked} checks passed`);
process.exit(failed ? 1 : 0);
