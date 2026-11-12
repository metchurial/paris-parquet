/**
 * An in-memory object store behind a `fetch` function, speaking just enough of S3's and Azure Blob's REST dialects
 * for the adapters' unit tests: ranged GET, HEAD, create-only PUT, S3 multipart, Azure block lists, listings with
 * pages, and deletes pinned to an ETag. Its "signer" makes URLs of the form http://fake/<key>?op=…; it checks nothing
 * a real store checks about signatures (tests/live/blob/live.test.js does that against the emulators).
 */

const enc = new TextEncoder();

function joined(parts) {
  const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

/**
 * @param {{ dialect: "s3" | "azure", pageSize?: number, failPart?: number, now?: () => number }} options
 */
export function fakeObjectStore(options) {
  const objects = new Map();
  const uploads = new Map();
  const blocks = new Map();
  const log = [];
  let version = 0;
  const now = options.now ?? (() => Date.now());
  const etag = () => `"e${++version}"`;
  const xml = (body, status = 200) => new Response(body, { status, headers: { "content-type": "application/xml" } });

  const sign = async (request) => {
    log.push({ sign: request.op, key: request.key ?? request.prefix });
    const q = new URLSearchParams({ op: request.op });
    if (request.uploadId) q.set("uploadId", request.uploadId);
    if (request.partNumber) q.set("partNumber", String(request.partNumber));
    if (request.prefix != null) q.set("prefix", request.prefix);
    if (request.cursor) q.set("cursor", request.cursor);
    const method = { read: "GET", head: "HEAD", list: "GET", put: "PUT", block: "PUT", "multipart-start": "POST", "multipart-part": "PUT", "multipart-complete": "POST", "multipart-abort": "DELETE", delete: "DELETE" }[request.op];
    const headers = request.op === "put" || request.op === "multipart-complete" ? { "if-none-match": "*", ...(options.dialect === "azure" && request.op === "put" ? { "x-ms-blob-type": "BlockBlob" } : {}) }
      : request.op === "delete" ? { "if-match": request.etag } : {};
    return { url: "http://fake/" + encodeURI(request.key ?? "") + "?" + q, method, headers, expiresAt: now() + 300000 };
  };

  async function handle(url, init) {
    const u = new URL(url);
    const key = decodeURI(u.pathname.slice(1));
    const op = u.searchParams.get("op");
    const h = new Headers(init.headers || {});
    const method = init.method || "GET";
    const body = init.body == null ? new Uint8Array(0) : typeof init.body === "string" ? enc.encode(init.body) : new Uint8Array(init.body);
    log.push({ method, op, key, comp: u.searchParams.get("comp"), headers: Object.fromEntries(h), bytes: body.length });

    if (op === "list") {
      const prefix = u.searchParams.get("prefix") || "";
      const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = Number(u.searchParams.get("cursor") || 0);
      const page = all.slice(from, from + (options.pageSize ?? 1000));
      const next = from + page.length < all.length ? String(from + page.length) : null;
      if (options.dialect === "s3") {
        return xml(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Prefix>${prefix}</Prefix>` +
          page.map((k) => `<Contents><Key>${k.replace(/&/g, "&amp;")}</Key><LastModified>${new Date(objects.get(k).time).toISOString()}</LastModified><ETag>${objects.get(k).etag.replace(/"/g, "&quot;")}</ETag><Size>${objects.get(k).bytes.length}</Size></Contents>`).join("") +
          `<IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`);
      }
      return xml(`<?xml version="1.0" encoding="utf-8"?><EnumerationResults ContainerName="lake"><Prefix>${prefix}</Prefix><Blobs>` +
        page.map((k) => `<Blob><Name>${k.replace(/&/g, "&amp;")}</Name><Properties><Last-Modified>${new Date(objects.get(k).time).toUTCString()}</Last-Modified><Etag>${objects.get(k).etag}</Etag><Content-Length>${objects.get(k).bytes.length}</Content-Length></Properties></Blob>`).join("") +
        `</Blobs><NextMarker>${next ?? ""}</NextMarker></EnumerationResults>`);
    }
    const obj = objects.get(key);
    if (method === "GET" || method === "HEAD") {
      if (!obj) return new Response(null, { status: 404 });
      if (h.get("if-match") && h.get("if-match") !== obj.etag) return new Response(null, { status: 412 });
      const headers = { etag: obj.etag, "last-modified": new Date(obj.time).toUTCString(), "content-length": String(obj.bytes.length) };
      if (method === "HEAD") return new Response(null, { status: 200, headers });
      const m = /^bytes=(\d*)-(\d*)$/.exec(h.get("range") || "");
      if (!m) return new Response(obj.bytes, { status: 200, headers });
      const size = obj.bytes.length;
      const start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
      const end = m[1] === "" ? size : Math.min(size, m[2] === "" ? size : Number(m[2]) + 1);
      if (start >= size) return new Response(null, { status: 416 });
      return new Response(obj.bytes.slice(start, end), { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end - 1}/${size}`, "content-length": String(end - start) } });
    }
    const create = (bytes) => {
      if (h.get("if-none-match") === "*" && objects.has(key)) return new Response(null, { status: options.dialect === "azure" ? 409 : 412 });
      const e = etag();
      objects.set(key, { bytes, etag: e, time: now() });
      return new Response(options.dialect === "s3" && op === "multipart-complete" ? `<CompleteMultipartUploadResult><ETag>${e}</ETag></CompleteMultipartUploadResult>` : null, { status: 201, headers: { etag: e } });
    };
    if (options.dialect === "azure" && (op === "put" || op === "block")) {
      const comp = u.searchParams.get("comp");
      if (comp === "block") {
        if (op !== "block" || h.has("if-none-match")) return new Response(null, { status: 400 });
        blocks.set(key + "\u0000" + u.searchParams.get("blockid"), body);
        return new Response(null, { status: 201 });
      }
      if (comp === "blocklist") {
        const ids = [...new TextDecoder().decode(body).matchAll(/<Latest>([^<]*)<\/Latest>/g)].map((x) => x[1]);
        const parts = ids.map((id) => blocks.get(key + "\u0000" + id));
        return create(joined(parts));
      }
      return create(body);
    }
    if (op === "put") return create(body);
    if (op === "multipart-start") {
      const id = "up" + ++version;
      uploads.set(id, []);
      return xml(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (op === "multipart-part") {
      const n = Number(u.searchParams.get("partNumber"));
      if (n === options.failPart) return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
      uploads.get(u.searchParams.get("uploadId"))[n - 1] = body;
      return new Response(null, { status: 200, headers: { etag: `"p${n}"` } });
    }
    if (op === "multipart-complete") {
      const parts = uploads.get(u.searchParams.get("uploadId"));
      const r = create(joined(parts));
      if (r.status < 300) uploads.delete(u.searchParams.get("uploadId"));
      return r;
    }
    if (op === "multipart-abort") {
      uploads.delete(u.searchParams.get("uploadId"));
      return new Response(null, { status: 204 });
    }
    if (op === "delete") {
      if (!obj) return new Response(null, { status: 404 });
      if (h.get("if-match") !== obj.etag) return new Response(null, { status: 412 });
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response("unhandled " + method + " " + op, { status: 400 });
  }

  return { objects, uploads, blocks, log, sign, fetch: (url, init = {}) => handle(url, init) };
}
