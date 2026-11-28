// examples/minio end to end: MinIO in Docker on a port of its own, the sample data seeded, the signing server, the built
// app in Chromium and WebKit reading orders and the events/ folder from the bucket.
//   (cd examples/minio && npm install) && node tests/examples/minio.mjs
import { execFileSync } from "node:child_process";
import path from "node:path";
import { chromium, webkit } from "playwright";
import { check, preview, root, run, start, up } from "./harness.mjs";

const dir = path.join(root, "examples", "minio");
let container = null;
await run(async () => {
  container = execFileSync("docker", ["run", "-d", "--rm", "-p", "127.0.0.1::9000", "-e", "MINIO_ROOT_USER=minio", "-e", "MINIO_ROOT_PASSWORD=minio-secret", "-e", "MINIO_API_CORS_ALLOW_ORIGIN=*",
    "bitnamilegacy/minio@sha256:451fe6858cb770cc9d0e77ba811ce287420f781c7c1b806a386f6896471a349c"], { encoding: "utf8" }).trim();
  const port = execFileSync("docker", ["port", container, "9000"], { encoding: "utf8" }).split("\n")[0].split(":").pop().trim();
  const env = { ...process.env, MINIO_URL: `http://127.0.0.1:${port}`, VITE_MINIO_URL: `http://127.0.0.1:${port}`, PORT: "8796" };
  await up(`${env.MINIO_URL}/minio/health/live`);
  execFileSync(process.execPath, ["seed.mjs"], { cwd: dir, env, stdio: "ignore" });
  /* the build carries MinIO's address (VITE_MINIO_URL), so it is built here for this port */
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build"], { cwd: dir, env, stdio: "ignore" });
  start(process.execPath, ["server.mjs"], { cwd: dir, env });
  const url = await preview("minio", 4182, env);
  for (const [name, type] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await type.launch();
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(url);
    await page.getByText(/orders · 600 rows in 1 file/).waitFor({ timeout: 30_000 });
    await page.getByText(/events · 256 rows in 4 file/).waitFor({ timeout: 30_000 });
    check(true, `${name} ${browser.version()}: orders and the events/ folder opened from the bucket, every request signed by the server`);
    await page.getByRole("button", { name: "Run" }).click();
    await page.locator("tbody tr").first().waitFor({ timeout: 30_000 });
    check((await page.locator("thead th").allInnerTexts()).join() === "event,n", `${name}: the query answers`);
    check(errors.length === 0, `${name}: no page error`, errors.join(" | "));
    await browser.close();
  }
}, () => container && execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" }));
