/**
 * The Sources page (`#sources`), apart from the DOM: its addresses, the kinds a source can be added as, every source the
 * page reads from as one list (object storage, databases, the files open), what each holds and who may use it, what a
 * Test found, and what to check when it failed. Pure: no network, no DOM.
 *
 * Where each source is held decides what may be done to it there:
 * - **backend**: a store the backend's credential broker signs for (`--broker`, /paris.json's `objectStores`). Set in
 *   the broker's configuration, so read-only on the page: changed there, and the backend restarted.
 * - **page**: what a person added on this page (a bucket, a container, a database connected): in this page's memory,
 *   never sent to the backend; disconnected here.
 * - **browser**: a store added with "remember in this browser": in this browser's storage too, and back on the next load.
 */

import { accessPatternMatches } from "../permissions/index.js";

/**
 * The kinds of source the guided steps add, in the chips' order: what each is, in a line, and which form it takes
 * (`forms.js`'s `SRC_FORMS` for object storage and a URL; the connection's own fields for a database; the file
 * choosers for files).
 */
export const SOURCE_KINDS = Object.freeze([
  { value: "s3", label: "S3 bucket", form: "store", does: "A public bucket of Amazon S3 or an S3-compatible store (MinIO, R2, Ceph): listed and read in place, never copied." },
  { value: "azure", label: "Azure container", form: "store", does: "An Azure Blob Storage container, reached by a SAS URL that may read and list: listed and read in place." },
  { value: "database", label: "PostgreSQL database", form: "database", does: "A PostgreSQL database, through the relay: its schemas, tables and views listed on the left, SQL over them sent to it whole." },
  { value: "url", label: "File by URL", form: "store", does: "One .parquet, .csv or .tsv file at a URL, read by range and opened in the workbench." },
  { value: "files", label: "Files on this computer", form: "files", does: "Files, or a whole folder, from this computer: read in this page, nothing uploaded." },
]);

/** The kinds a source on the list is, each a section of the list and the first segment of an item's address. */
export const SOURCE_SECTIONS = Object.freeze([
  { kind: "storage", label: "Object storage", none: "No object storage: add an S3 bucket or an Azure container." },
  { kind: "database", label: "Databases", none: "No database connected." },
  { kind: "files", label: "Files", none: "No file open in this page." },
]);
const SOURCE_ITEM_KINDS = new Set(SOURCE_SECTIONS.map((s) => s.kind));
/** The one name the files open in this page go by. */
export const SOURCE_FILES_NAME = "this-page";

/**
 * The connection's fields (interface/database/connect-form.js holds their values), each with what it is and an example,
 * as the guided steps say them under each box.
 */
export const SOURCE_DB_FIELDS = Object.freeze({
  relay: { what: "The ws:// address the relay printed when it started (paris-parquet-ui relay).", example: "ws://127.0.0.1:8787" },
  token: { what: "The token the relay printed beside its address: it lets this page through, nothing more." },
  label: { what: "A name shown on the left and in the network line, for you; the relay alone decides which server is reached.", example: "sales on db1" },
  database: { what: "The database's name on the server. Left empty, the user's name.", example: "sales" },
  user: { what: "The PostgreSQL role to log in as. A read-only one is the safer: what it may write, PostgreSQL decides.", example: "analyst" },
  password: { what: "The role's password, held in this page's memory while it is connected and never kept anywhere else." },
});

/**
 * Where the page is, from its address after `#sources/`: the list, the guided steps (with a kind already picked), or
 * one source's page.
 * @param {string} path
 * @returns {{ view: "list" } | { view: "add", kind: string | null } | { view: "item", kind: string, name: string }}
 */
export function sourceRoute(path) {
  const parts = String(path || "").split("/");
  if (!parts[0]) return { view: "list" };
  if (parts[0] === "add") return { view: "add", kind: parts.length === 2 && SOURCE_KINDS.some((k) => k.value === parts[1]) ? parts[1] : null };
  if (SOURCE_ITEM_KINDS.has(parts[0]) && parts.length === 2 && parts[1]) {
    try {
      return { view: "item", kind: parts[0], name: decodeURIComponent(parts[1]) };
    } catch (_e) {
      return { view: "list" };
    }
  }
  return { view: "list" };
}

/** The address after `#sources/` of the list (""), the guided steps (`add`, `add/s3`) or a source (`storage/lake`). */
export function sourcePath(view, kind, name) {
  if (view === "add") return kind ? "add/" + kind : "add";
  if (view === "item" && SOURCE_ITEM_KINDS.has(kind) && name) return kind + "/" + encodeURIComponent(String(name));
  return "";
}

/** A word for a store's kind: S3, Azure Blob, or a directory store (a folder the backend serves in S3's protocol). */
const sourceStoreType = (kind, directory) => (directory ? "Directory store" : kind === "azure" || kind === "azure-blob" ? "Azure Blob" : "S3");
const sourcePlural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

/**
 * Every source, a row each, from what the page holds now:
 * - `served`: /paris.json's `objectStores`, the stores the backend's broker signs for;
 * - `broker`: what the backend says of them (`GET /admin/broker/stores`, to an admin; null otherwise): their kind, bucket
 *   or container and namespaces;
 * - `catalogs`: the lake catalogs, by the store each is kept in, with the namespaces listed so far;
 * - `added`: the stores added on this page; `databases`: the databases connected; `files`: the files open.
 *
 * A row: `kind` (its section), `name` (unique in its section: its address), `type`, `held` (backend, page or browser),
 * `where`, `holds` (its namespaces, schemas or files), `who` (who may use it), `key` (its Datasets source, when it has one)
 * and `ref` (what bootstrap knows it by: a store's name or id, a database's id).
 *
 * @param {{ served?: any[], broker?: any[] | null, catalogs?: any[], added?: any[], databases?: any[], files?: string[] }} input
 */
export function sourceRows(input) {
  const rows = [];
  const broker = new Map((input.broker || []).map((b) => [b.name, b]));
  const catalogs = input.catalogs || [];
  for (const s of input.served || []) {
    const b = broker.get(s.name) || null;
    const namespaces = b ? b.namespaces.map((n) => n.name)
      : [...new Set(catalogs.filter((c) => c.objectStore === s.name).flatMap((c) => (c.namespaces || []).map((n) => n.name)))];
    const place = b ? b.bucket || b.container || "" : s.bucket || s.container || "";
    rows.push({
      kind: "storage", name: s.name, type: sourceStoreType(b ? b.kind : s.kind, b && b.directory), held: "backend", ref: s.name, key: "store-" + s.name,
      where: [sourceHost(b ? b.endpoint : s.endpoint), place].filter(Boolean).join(" · "), holds: namespaces, namespacesKnown: !!b || namespaces.length > 0,
      catalogs: catalogs.filter((c) => c.objectStore === s.name).map((c) => c.name),
      who: "Signed-in people whose roles give a lake permission on " + s.name + ", and admins",
    });
  }
  const taken = new Set(rows.map((r) => r.name));
  for (const a of input.added || []) {
    let name = a.name;
    for (let n = 2; taken.has(name); n++) name = a.name + " (" + n + ")";
    taken.add(name);
    rows.push({
      kind: "storage", name, type: sourceStoreType(a.kind, false), held: a.remembered ? "browser" : "page", ref: a.id, key: a.key, where: a.where || "", holds: [], namespacesKnown: false, catalogs: [],
      who: "Only you, in this page: what you typed to reach it is never sent to the backend",
    });
  }
  const dbNames = new Set();
  for (const d of input.databases || []) {
    let name = d.name;
    for (let n = 2; dbNames.has(name); n++) name = d.name + " (" + n + ")";
    dbNames.add(name);
    const schemas = d.schemas || [];
    rows.push({
      kind: "database", name, type: "PostgreSQL", held: "page", ref: d.id, key: "db-" + d.id, where: [d.label, d.viaBackend ? "through the backend's relay" : d.relay].filter(Boolean).join(" · "),
      holds: schemas.map((s) => s.name), tables: schemas.reduce((n, s) => n + s.tables, 0),
      who: "You, in this page, logged in as " + (d.user || "its role") + ": what that role may read and write, PostgreSQL decides",
    });
  }
  const files = input.files || [];
  if (files.length) {
    rows.push({ kind: "files", name: SOURCE_FILES_NAME, title: "Files in this page", type: "Files", held: "page", ref: SOURCE_FILES_NAME, key: "files", where: "this computer, or links",
      holds: files.slice(), who: "Only you, in this page: nothing is uploaded" });
  }
  return rows;
}

/** A store's address as the list shows it: its host (and port), never a query. */
function sourceHost(endpoint) {
  try {
    const u = new URL(String(endpoint || ""));
    return u.host + (u.pathname.length > 1 ? u.pathname.replace(/\/$/, "") : "");
  } catch (_e) {
    return "";
  }
}

/** What a row holds, in a few words: "namespaces demo, sales", "3 schemas, 12 tables", "4 files". */
export function sourceHoldsText(row) {
  const list = (xs) => (xs.length <= 3 ? xs.join(", ") : xs.slice(0, 3).join(", ") + " and " + (xs.length - 3) + " more");
  if (row.kind === "database") return sourcePlural(row.holds.length, "schema") + ", " + sourcePlural(row.tables || 0, "table");
  if (row.kind === "files") return sourcePlural(row.holds.length, "file");
  if (row.holds.length) return (row.holds.length === 1 ? "namespace " : "namespaces ") + list(row.holds);
  return row.held === "backend" ? "namespaces not known to this page" : "its objects, listed on the Datasets page";
}

/** Where a row is held, said: who set it, and where it is changed. */
export function sourceHeldText(row) {
  if (row.held === "backend") return "Set in the backend's broker configuration (--broker): read-only here. Change it there and restart the backend.";
  if (row.held === "browser") return "Added on this page and remembered in this browser: it comes back on the next load, here only.";
  if (row.kind === "database") return "Connected on this page: its sessions end when you disconnect, sign out, or close the page.";
  if (row.kind === "files") return "Opened on this page: read from where they are, kept in its memory until it closes.";
  return "Added on this page, in its memory: gone when the page closes, unless you remember it in this browser.";
}

/** How many of each kind there are, for Home's card. @param {ReturnType<typeof sourceRows>} rows */
export function sourceCounts(rows) {
  const n = (k) => rows.filter((r) => r.kind === k).length;
  const files = rows.find((r) => r.kind === "files");
  return { stores: n("storage"), backend: rows.filter((r) => r.held === "backend").length, databases: n("database"), files: files ? files.holds.length : 0 };
}

/**
 * What a row's last Test said, as the list and its page show it: an icon's name (the Monitor's), a word, and a line.
 * Nothing is checked by itself: a source is "Not tested" until someone presses Test.
 * @param {{ state: "testing" | "ok" | "failed", at: number, text: string, check?: string } | undefined} test
 * @param {number} now
 */
export function sourceStatus(test, now) {
  if (!test) return { icon: "none", word: "Not tested", line: "Not tested yet: Test asks it once, and nothing polls." };
  if (test.state === "testing") return { icon: "none", word: "Testing…", line: "Asking it now…" };
  const ago = sourceAgo(now - test.at);
  if (test.state === "ok") return { icon: "healthy", word: "Reachable", line: test.text + " (" + ago + ")" };
  return { icon: "down", word: "Unreachable", line: test.text + (test.check ? " " + test.check : "") + " (" + ago + ")" };
}
function sourceAgo(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return "just now";
  if (s < 60) return s + " s ago";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  return Math.round(s / 3600) + " h ago";
}

/**
 * What to check when a Test or a Save failed, from what failed: a store that did not answer (its address, or its CORS
 * rules), one that refused (a private bucket, an expired SAS, a role without the permission), one that is not there.
 * A database's problems are said by the connection's own words (application/use-cases' dbProblemOf), which say what to
 * check already.
 * @param {string} kind "s3", "azure", "url", "served"
 * @param {string} message what failed, as the reader said it
 * @param {string} [origin] this page's origin, which a store's CORS rules must allow
 * @returns {string}
 */
export function sourceAdvice(kind, message, origin) {
  const m = String(message || "");
  const from = origin && origin !== "null" ? " (" + origin + ")" : "";
  if (/no answer|load failed|network/i.test(m)) {
    return kind === "served" ? "Check that the backend is up and that the store's endpoint in its broker configuration is the one browsers reach."
      : "Check the address, that the service is up, and that its CORS rules allow this page's origin" + from + " to GET with a Range header.";
  }
  if (/broker would not sign|needs (Read|Create|Delete)|unknown namespace|not a namespace/i.test(m)) {
    return "Check the roles of the one signed in: they need a lake permission with Read on the store's namespace (Users & Roles).";
  }
  if (/\b404\b|NoSuchBucket|ContainerNotFound|not found/i.test(m)) {
    return kind === "azure" ? "Check the container's name in the URL: the account answered, the container is not there." : "Check the bucket's name and the endpoint's region: the service answered, the bucket is not there.";
  }
  if (/\b40[13]\b|AccessDenied|AuthorizationFailure|AuthenticationFailed|Forbidden|refused|signature/i.test(m)) {
    if (kind === "azure") return "Check the SAS: not expired (se=), allowed to read and list (sp=rl), and made for this container.";
    if (kind === "s3") return "Check that the bucket lets anyone list and read it (s3:ListBucket and s3:GetObject for everyone); a private object opens by its presigned URL.";
    if (kind === "url") return "Check the link: a presigned one may have expired; make a new one.";
    return "Check the store's keys in the broker's configuration.";
  }
  return "";
}

/**
 * Who may use a store the backend signs for, from the permissions an admin reads (the access pages' slot): those of
 * the lake's kinds whose pattern's first level is the store's name (the broker asks paris_can() about
 * `<store>.<namespace>[.<table>]`), each with the roles it is in. Admins may always; the rest is what roles give.
 * @param {string} store
 * @param {{ name: string, kind: string, pattern: string, actions: number, roles?: string[] }[]} permissions
 */
export function sourceWhoMay(store, permissions) {
  return (permissions || []).filter((p) => /^lake-/.test(p.kind) && accessPatternMatches(String(p.pattern).split(".")[0], store))
    .sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
}
