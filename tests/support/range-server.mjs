// A static server for the client's tests: files from a folder by HTTP range, with an ETag and If-Match as object
// stores answer them, CORS for a browser, an optional check of each request's credential, and a count of every
// request by path, so a test can say how many a table's footers took.
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

/* the types a browser needs to run what the server sends: a module, a page, the kernels */
const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".json": "application/json", ".wasm": "application/wasm" };

/**
 * @param {{ dir: string, allow?: (req: import("node:http").IncomingMessage, url: URL) => boolean, routes?: Record<string, (req: any, res: any, body: string) => void> }} o
 * @returns {Promise<{ url: string, requests: Map<string, number>, ranges: string[], close: () => Promise<void> }>}
 */
export async function rangeServer(o) {
  const requests = new Map();
  const ranges = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "range, if-match, authorization, content-type, x-ms-version");
    res.setHeader("access-control-expose-headers", "etag, content-range, content-length, accept-ranges");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    const route = o.routes?.[url.pathname];
    if (route) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => route(req, res, body));
      return undefined;
    }
    requests.set(url.pathname, (requests.get(url.pathname) ?? 0) + 1);
    if (o.allow && !o.allow(req, url)) return res.writeHead(403).end("denied");
    const file = path.join(o.dir, decodeURIComponent(url.pathname));
    let st;
    try {
      st = statSync(file);
    } catch {
      return res.writeHead(404).end("missing");
    }
    const etag = `"${st.size}-${Math.floor(st.mtimeMs)}"`;
    const type = TYPES[path.extname(file)];
    if (type) res.setHeader("content-type", type);
    if (req.headers["if-match"] && req.headers["if-match"] !== etag) return res.writeHead(412).end();
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    if (!m) {
      res.writeHead(200, { etag, "content-length": st.size, "accept-ranges": "bytes" });
      return req.method === "HEAD" ? res.end() : createReadStream(file).pipe(res);
    }
    const start = Number(m[1]), end = Math.min(m[2] ? Number(m[2]) : st.size - 1, st.size - 1);
    ranges.push(`${url.pathname} ${start}-${end}`);
    res.writeHead(206, { etag, "content-range": `bytes ${start}-${end}/${st.size}`, "content-length": end - start + 1, "accept-ranges": "bytes" });
    /* only the range, read from disk: a file of gigabytes costs a range what the range is */
    return req.method === "HEAD" ? res.end() : createReadStream(file, { start, end }).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, ranges, close: () => new Promise((r) => server.close(() => r())) };
}
