/**
 * What a person types to add a source of their own on the Sources page (`#sources/add`): the kinds of object storage
 * and a URL to one file, what each form asks for (every field with a plain line on what it is and an example), whether
 * what was typed is one, and what is kept of it when "remember in this browser" is ticked. Pure: interface/nav/sources.js
 * draws the guided steps from this, and bootstrap/sources.js reads and keeps what it says.
 */

/** Where remembered stores are kept, per browser; nothing else of the page's sources is. */
export const SRC_KEY = "paris-parquet-sources";

/**
 * Each kind's fields, by name: the label, the placeholder, what it is (`what`), an example, whether it is a credential
 * (never put in the page's address or the trace), and the Save button's word.
 */
export const SRC_FORMS = Object.freeze({
  url: { go: "Open", fields: [{ name: "url", label: "URL", placeholder: "https://…/orders.parquet", secret: true,
    what: "A link to one .parquet, .csv or .tsv file that answers without a sign-in: public, or presigned. It is read by range, a part at a time.", example: "https://data.example.org/sales/orders.parquet" }],
  why: "A public or presigned link to a .parquet, .csv or .tsv file, read by range. Kept for this page only." },
  s3: { go: "Save", fields: [
    { name: "endpoint", label: "Endpoint", placeholder: "https://s3.eu-west-1.amazonaws.com",
      what: "Where the S3 service answers: Amazon's address for the bucket's region, or your S3-compatible store's (MinIO, R2, Ceph).", example: "https://s3.eu-west-1.amazonaws.com" },
    { name: "bucket", label: "Bucket", placeholder: "my-bucket",
      what: "The bucket's name. It must let anyone list and read it, and its CORS rules must allow this page.", example: "open-data-lake" },
  ], why: "A public bucket, read without keys: this page signs nothing. For a private object, open its presigned URL." },
  azure: { go: "Save", fields: [{ name: "sas", label: "SAS URL", placeholder: "https://account.blob.core.windows.net/container?sv=…&sig=…", secret: true,
    what: "The container's URL with a shared access signature that may read and list (sp=rl): the portal makes one under the container's Shared access tokens.",
    example: "https://acme.blob.core.windows.net/lake?sv=2022-11-02&sp=rl&se=…&sig=…" }],
  why: "The container's URL with a SAS that may read and list (sp=rl)." },
});

const srcUrl = (text) => {
  try {
    const u = new URL(String(text || "").trim());
    return /^https?:$/.test(u.protocol) ? u : null;
  } catch {
    return null;
  }
};
const srcDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * Whether what was typed is a source of its kind: `{ spec }` when it is, `{ problem }` when it is not.
 * - url: `{ kind, url, name, path }`, `path` the host and the path (no query), what the page calls the file;
 * - s3: `{ kind, endpoint, bucket, name }`;
 * - azure: `{ kind, sas, name }`, `name` the account and the container.
 * @param {string} kind
 * @param {Record<string, string>} fields
 * @returns {{ spec?: any, problem?: string }}
 */
export function srcCheck(kind, fields = {}) {
  if (kind === "url") {
    const u = srcUrl(fields.url);
    if (!u) return { problem: "A URL starts with https:// (or http://)." };
    const segs = u.pathname.split("/").filter(Boolean).map(srcDecode);
    if (!segs.length) return { problem: "This URL names no file." };
    return { spec: { kind, url: u.href, name: segs[segs.length - 1], path: [u.host, ...segs].join("/") } };
  }
  if (kind === "s3") {
    const u = srcUrl(fields.endpoint);
    if (!u) return { problem: "The endpoint is a URL: https://s3.<region>.amazonaws.com, or your store's." };
    if (u.search || u.hash) return { problem: "The endpoint has no query: keys and signatures are not read from it." };
    const bucket = String(fields.bucket || "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(bucket)) return { problem: "A bucket is a plain name: letters, digits, dots, dashes." };
    return { spec: { kind, endpoint: u.origin + u.pathname.replace(/\/+$/, ""), bucket, name: bucket } };
  }
  if (kind === "azure") {
    const u = srcUrl(fields.sas);
    const segs = u ? u.pathname.split("/").filter(Boolean) : [];
    if (!u || !segs.length) return { problem: "The SAS URL is the container's: https://<account>.blob.core.windows.net/<container>?…" };
    if (!u.searchParams.get("sig")) return { problem: "This URL has no SAS: its query needs sig=…" };
    const account = u.hostname.split(".")[0];
    const container = srcDecode(segs[segs.length - 1]);
    return { spec: { kind, sas: u.href, name: (segs.length > 1 ? segs[0] : account) + "/" + container } };
  }
  return { problem: "Pick a kind." };
}

/** What is kept of a spec in this browser, when the person asked: a store's kind and fields, a URL never. */
export function srcKept(spec) {
  if (spec.kind === "s3") return { kind: "s3", endpoint: spec.endpoint, bucket: spec.bucket };
  if (spec.kind === "azure") return { kind: "azure", sas: spec.sas };
  return null;
}

/** The specs kept in this browser, from what was stored; anything that is not one is dropped. @param {string | null} text */
export function srcRestore(text) {
  let list;
  try {
    list = JSON.parse(text || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const k of list) {
    if (!k || (k.kind !== "s3" && k.kind !== "azure")) continue;
    const { spec } = srcCheck(k.kind, k);
    if (spec) out.push(spec);
  }
  return out;
}
