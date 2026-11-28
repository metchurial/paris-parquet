// What both example checks share: an example's built app served by vite preview, a time limit, the checks' tally.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const children = [];
let failed = 0, checked = 0;

export const check = (ok, what, why = "") => (checked++, ok || failed++, console.log((ok ? "ok   " : "FAIL ") + what + (ok ? "" : `: ${why}`)));

/** Starts a process the check stops at its end. */
export function start(command, args, options) {
  const child = spawn(command, args, { stdio: ["ignore", "ignore", "inherit"], ...options });
  children.push(child);
  return child;
}

/** Waits until a URL answers. */
export async function up(url) {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(url, { method: "GET" })).status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("not up: " + url);
}

/** Serves an example's dist/ and returns its URL. */
export async function preview(example, port, env = {}) {
  start(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--port", String(port), "--strictPort"], { cwd: path.join(root, "examples", example), env: { ...process.env, ...env } });
  const url = `http://localhost:${port}/`;
  await up(url);
  return url;
}

/**
 * Waits for `text` on the page; when it does not come, the error says what the page showed and logged instead, so a
 * failure on CI can be read without running it again.
 */
export async function shows(page, text, timeout = 60_000) {
  const logs = [];
  const log = (m) => logs.push(`${m.type()}: ${m.text()}`);
  page.on("console", log);
  try {
    await page.getByText(text).first().waitFor({ timeout });
  } catch (e) {
    const body = await page.locator("body").innerText().catch(() => "(no body)");
    throw new Error(`${text} not shown within ${timeout / 1000} s. The page showed: ${body.replace(/\s+/g, " ").slice(0, 400)}. Console: ${logs.slice(-8).join(" | ") || "nothing"}`, { cause: e });
  } finally {
    page.off("console", log);
  }
}

/** Runs the checks, stops everything, and exits with their result. */
export async function run(body, cleanup = () => {}) {
  setTimeout(() => (console.log("FAIL the check took more than four minutes"), finish()), 240_000).unref();
  try {
    await body();
  } catch (e) {
    check(false, "the example ran", e.message.split("\n")[0]);
  }
  finish();
  function finish() {
    for (const c of children) c.kill();
    cleanup();
    console.log(failed ? `\n${failed} of ${checked} check(s) failed` : `\nall ${checked} checks passed`);
    process.exit(failed || !checked ? 1 : 0);
  }
}
