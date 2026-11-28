// The example end to end: MinIO in Docker (its own port), the sample data seeded, the app's server, the built app in
// Chromium and WebKit, the bucket read with temporary keys from MinIO's STS and through the broker.
//   npm run build && npm run check
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { chromium, webkit } from "playwright";

const children = [];
let container = null;
const stop = () => {
  for (const c of children) c.kill();
  if (container) try { execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" }); } catch {}
};
setTimeout(() => (console.log("FAIL the check took more than four minutes"), stop(), process.exit(1)), 240_000).unref();
const up = async (url) => {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("not up: " + url);
};

let failed = 0, checked = 0, api = 0;
const check = (ok, what, why = "") => (checked++, ok || failed++, console.log((ok ? "ok   " : "FAIL ") + what + (ok ? "" : `: ${why}`)));
try {
  container = execFileSync("docker", ["run", "-d", "--rm", "-p", "127.0.0.1::9000", "-e", "MINIO_ROOT_USER=parisdev", "-e", "MINIO_ROOT_PASSWORD=parisdev-secret-not-real",
    "-e", "MINIO_API_CORS_ALLOW_ORIGIN=http://localhost:4175", "bitnamilegacy/minio@sha256:451fe6858cb770cc9d0e77ba811ce287420f781c7c1b806a386f6896471a349c"], { encoding: "utf8" }).trim();
  const port = execFileSync("docker", ["port", container, "9000"], { encoding: "utf8" }).split("\n")[0].split(":").pop().trim();
  /* the app's server on a free port of its own; the preview's /api follows it (vite.config.js reads PORT) */
  api = await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });
  const env = { ...process.env, MINIO_URL: `http://127.0.0.1:${port}`, PORT: String(api) };
  execFileSync(process.execPath, ["seed.mjs"], { env, stdio: "inherit" });
  children.push(spawn(process.execPath, ["server.mjs"], { env, stdio: ["ignore", "ignore", "inherit"] }));
  children.push(spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview"], { env, stdio: ["ignore", "ignore", "inherit"] }));
  await up(`http://127.0.0.1:${api}/api/config`);
  await up("http://localhost:4175/");
  for (const [name, type] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await type.launch();
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto("http://localhost:4175/");
    for (const mode of ["temporary keys", "the app's server signs"]) {
      await page.getByLabel(new RegExp(mode)).check();
      await page.getByText("256 rows in 4 files").waitFor({ timeout: 30_000 });
      await page.getByText("600 rows in 1 file").waitFor({ timeout: 30_000 });
      check(await page.getByRole("button", { name: "events/" }).isVisible(), `${name} ${browser.version()}, ${mode}: listed the bucket, opened events/ (4 files) and orders`);
      await page.getByRole("button", { name: /^Run/ }).click();
      await page.locator("#result tbody tr").first().waitFor({ timeout: 30_000 });
      const head = await page.locator("#result thead th").allInnerTexts();
      check(head.join() === "event,events,customers,avg_seconds", `${name}, ${mode}: the query answers (${await page.locator("#report").innerText()})`, head.join());
    }
    check(errors.length === 0, `${name}: no page error`, errors.join(" | "));
    await browser.close();
  }
  const used = await (await fetch(`http://127.0.0.1:${api}/api/config`)).json();
  check(used.handedOut >= 2 && used.signed > 0, `the server handed out temporary keys ${used.handedOut} times and signed ${used.signed} requests`, JSON.stringify(used));
} catch (e) {
  check(false, "the example ran", e.message.split("\n")[0]);
} finally {
  stop();
}
console.log(failed ? `\n${failed} of ${checked} check(s) failed` : `\nall ${checked} checks passed`);
process.exit(failed ? 1 : 0);
