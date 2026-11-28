/**
 * `/paris.json`, the one small document that tells a served page where it is (P9, decision 3): its backend, how people sign
 * in, the relays and object stores it may reach, and the shared-table catalogs. The server checks it with the same code
 * before serving it, so a mistake is reported when the server starts, not as a page that quietly misbehaves.
 *
 * Version 1:
 *
 *   {
 *     "version": 1,
 *     "backend": "https://paris.example.com",      the backend's origin, or null (default) when there is none
 *     "signIn": "password",                         "none" (default) or "password"; "password" needs a backend
 *     "relays": ["ws://127.0.0.1:8787"],            relays the person runs themselves (the Package shape)
 *     "objectStores": [{ "name": "lake", "kind": "s3", "endpoint": "https://s3.eu-west-3.amazonaws.com",
 *                        "bucket": "paris", "region": "eu-west-3" },
 *                      { "name": "blob", "kind": "azure-blob", "endpoint": "http://127.0.0.1:10000/devstoreaccount1",
 *                        "container": "paris" }],
 *     "catalogs": [{ "name": "lake", "objectStore": "lake", "warehouse": "warehouse/", "database": "paris",
 *                    "role": "paris_catalog" },
 *                  { "name": "team", "objectStore": "lake", "warehouse": "team/", "through": "backend" }],
 *     "collab": true,                               the backend runs a live editing hub (P13), which the SQL document joins
 *     "prefill": { "signIn": { "user": "paris" }, "connect": { "database": "paris", "auto": true } }
 *   }
 *
 * A catalog is an Iceberg JDBC catalog in the backend's PostgreSQL (P10, decision 2) whose tables live on one object store,
 * under `warehouse`. `database` and `role` say which connection opens it: connecting through the backend to that
 * database as that role (either left out matches any) opens the catalog too, as the same role. With `"through":
 * "backend"` (P17, decision 1) the page opens it at sign-in through the backend's `/lake/<name>/` routes instead, as the
 * signed-in person, with no database connection; such a catalog takes no `database` or `role`. Unknown keys are
 * refused, since a misspelt key would otherwise be silently ignored.
 *
 * `prefill` is for a setup made to be tried out (the Compose shape): the user name the sign-in comes filled in with,
 * and the database (and user) *Connect database* comes filled in with. It holds no password (P17, decision 3): anyone
 * who can load the page can read `/paris.json`, so a `password` there is refused, and people type their own. With
 * `connect.auto` (false by default) the page connects to `connect.database` as yourself (the backend's role of your own,
 * which its relay signs in) once signed in, and again after every later sign-in; it takes no `connect.user`.
 * This module touches nothing but its arguments: the page passes it `location` and `fetch`, the server its file.
 */

/**
 * @typedef {{ name: string, kind: "s3" | "azure-blob", endpoint: string, bucket?: string, container?: string, region?: string }} ParisObjectStore
 * @typedef {{ name: string, objectStore: string, warehouse: string, database: string | null, role: string | null, through: ParisCatalogThrough }} ParisCatalog
 * @typedef {{
 *   version: 1,
 *   backend: string | null,
 *   signIn: "none" | "password",
 *   relays: string[],
 *   objectStores: ParisObjectStore[],
 *   catalogs: ParisCatalog[],
 *   collab: boolean,
 *   prefill: ParisPrefill | null
 * }} ParisConfig
 * @typedef {{ signIn: { user: string } | null, connect: { database: string, user: string, auto: boolean } | null }} ParisPrefill
 */

const PARIS_CONFIG_KEYS = ["version", "backend", "signIn", "relays", "objectStores", "catalogs", "collab", "prefill"];
const PARIS_CONFIG_PREFILL_KEYS = { signIn: ["user"], connect: ["database", "user"] };
/** the prefill's parts that are switches, not text */
const PARIS_CONFIG_PREFILL_SWITCHES = { signIn: [], connect: ["auto"] };
const PARIS_CONFIG_STORE_KEYS = { s3: ["name", "kind", "endpoint", "bucket", "region"], "azure-blob": ["name", "kind", "endpoint", "container"] };
const PARIS_CONFIG_CATALOG_KEYS = ["name", "objectStore", "warehouse", "database", "role", "through"];

/**
 * How the page opens a catalog: through a database connection to its database as its role, or through the backend as
 * the signed-in person.
 *
 * @enum {string}
 */
export const ParisCatalogThrough = Object.freeze({ database: "database", backend: "backend" });
const PARIS_CATALOG_THROUGH = Object.values(ParisCatalogThrough);
const PARIS_CONFIG_NAME = /^[a-z][a-z0-9_-]{0,62}$/;

/** A URL with one of the given schemes and nothing after its origin, or a problem. */
function parisConfigOrigin(text, schemes, where, problems) {
  let url = null;
  try {
    url = typeof text === "string" ? new URL(text) : null;
  } catch {
    url = null;
  }
  if (!url || !schemes.includes(url.protocol)) {
    problems.push(where + " must be a " + schemes.map((s) => s.replace(":", "://")).join(" or ") + " URL, got " + JSON.stringify(text));
    return null;
  }
  if (url.username || url.password) problems.push(where + " must not carry a user name or password");
  if (url.search || url.hash) problems.push(where + " must not carry a query or a fragment");
  return url;
}

/** Problems with keys outside `allowed`. */
function parisConfigUnknown(value, allowed, where, problems) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) problems.push(where + ' has an unknown key "' + key + '"');
  }
}

function parisConfigIsObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parisConfigList(value, where, problems) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push(where + " must be a list");
    return [];
  }
  return value;
}

function parisConfigStore(store, where, problems) {
  if (!parisConfigIsObject(store)) {
    problems.push(where + " must be an object");
    return null;
  }
  const keys = PARIS_CONFIG_STORE_KEYS[store.kind];
  if (!keys) {
    problems.push(where + '.kind must be "s3" or "azure-blob"');
    return null;
  }
  parisConfigUnknown(store, keys, where, problems);
  if (typeof store.name !== "string" || !PARIS_CONFIG_NAME.test(store.name)) problems.push(where + ".name must be a lower-case name");
  /* a path stays: an Azure account and a path-style S3 endpoint both live under one */
  const url = parisConfigOrigin(store.endpoint, ["https:", "http:"], where + ".endpoint", problems);
  for (const key of ["bucket", "container", "region"]) {
    if (store[key] !== undefined && (typeof store[key] !== "string" || !store[key])) problems.push(where + "." + key + " must be a non-empty string");
  }
  if (!url) return null;
  const out = { name: store.name, kind: store.kind, endpoint: url.href.replace(/\/$/, "") };
  for (const key of ["bucket", "container", "region"]) if (store[key] !== undefined) out[key] = store[key];
  return out;
}

/**
 * `prefill`: each part optional, each field a string (an empty one is left for the person to type), never a password;
 * `connect.auto` a boolean, which connects as yourself once signed in, so it needs a sign-in and names no user.
 */
function parisConfigPrefill(raw, signIn, problems) {
  if (raw === undefined || raw === null) return null;
  if (!parisConfigIsObject(raw)) {
    problems.push("prefill must be an object");
    return null;
  }
  parisConfigUnknown(raw, Object.keys(PARIS_CONFIG_PREFILL_KEYS), "prefill", problems);
  const out = { signIn: null, connect: null };
  for (const [part, keys] of Object.entries(PARIS_CONFIG_PREFILL_KEYS)) {
    const value = raw[part];
    if (value === undefined || value === null) continue;
    if (!parisConfigIsObject(value)) {
      problems.push("prefill." + part + " must be an object");
      continue;
    }
    const switches = PARIS_CONFIG_PREFILL_SWITCHES[part];
    /* /paris.json is served to anyone who can reach the page: a password there would be everyone's */
    if (Object.hasOwn(value, "password")) problems.push("prefill." + part + ".password is refused: /paris.json is served to anyone, so it holds no password; people type their own");
    parisConfigUnknown(value, [...keys, ...switches, "password"], "prefill." + part, problems);
    for (const key of keys) {
      if (value[key] !== undefined && typeof value[key] !== "string") problems.push("prefill." + part + "." + key + " must be a string");
    }
    for (const key of switches) {
      if (value[key] !== undefined && typeof value[key] !== "boolean") problems.push("prefill." + part + "." + key + " must be true or false");
    }
    out[part] = Object.fromEntries([...keys.map((key) => [key, typeof value[key] === "string" ? value[key] : ""]), ...switches.map((key) => [key, value[key] === true])]);
  }
  if (out.signIn && signIn !== "password") problems.push('prefill.signIn needs signIn "password"');
  if (out.connect && out.connect.auto) {
    /* it connects as yourself once the page is signed in to its backend, with nothing typed */
    if (signIn !== "password") problems.push('prefill.connect.auto needs signIn "password": it connects once the page is signed in');
    if (out.connect.user) problems.push("prefill.connect.auto connects as yourself, with nothing typed: it takes no prefill.connect.user");
  }
  return out;
}

/**
 * Checks a parsed `/paris.json` and returns it with every default filled in. Throws one error that lists every problem
 * found, so a person fixing the file sees them all at once.
 *
 * @param {unknown} value
 * @returns {ParisConfig}
 */
export function parisConfigParse(value) {
  const problems = [];
  if (!parisConfigIsObject(value)) throw new Error("paris.json must be a JSON object");
  const raw = /** @type {Record<string, any>} */ (value);
  parisConfigUnknown(raw, PARIS_CONFIG_KEYS, "paris.json", problems);
  if (raw.version !== 1) problems.push("paris.json: version must be 1");

  let backend = null;
  if (raw.backend !== undefined && raw.backend !== null) {
    const url = parisConfigOrigin(raw.backend, ["https:", "http:"], "backend", problems);
    if (url && url.pathname !== "/") problems.push("backend must be an origin only (scheme, host and port), without a path");
    if (url) backend = url.origin;
  }
  const signIn = raw.signIn ?? "none";
  if (signIn !== "none" && signIn !== "password") problems.push('signIn must be "none" or "password"');
  if (signIn === "password" && !backend) problems.push('signIn "password" needs a backend to sign in to');

  const relays = [];
  for (const [i, relay] of parisConfigList(raw.relays, "relays", problems).entries()) {
    const url = parisConfigOrigin(relay, ["wss:", "ws:"], "relays[" + i + "]", problems);
    if (url) relays.push(url.href.replace(/\/$/, ""));
  }

  const objectStores = [];
  for (const [i, store] of parisConfigList(raw.objectStores, "objectStores", problems).entries()) {
    const ok = parisConfigStore(store, "objectStores[" + i + "]", problems);
    if (!ok) continue;
    if (objectStores.some((s) => s.name === ok.name)) problems.push('objectStores: the name "' + ok.name + '" is used twice');
    objectStores.push(ok);
  }

  const catalogs = [];
  for (const [i, catalog] of parisConfigList(raw.catalogs, "catalogs", problems).entries()) {
    const where = "catalogs[" + i + "]";
    if (!parisConfigIsObject(catalog)) {
      problems.push(where + " must be an object");
      continue;
    }
    parisConfigUnknown(catalog, PARIS_CONFIG_CATALOG_KEYS, where, problems);
    if (typeof catalog.name !== "string" || !PARIS_CONFIG_NAME.test(catalog.name)) problems.push(where + ".name must be a lower-case name");
    else if (catalogs.some((c) => c.name === catalog.name)) problems.push('catalogs: the name "' + catalog.name + '" is used twice');
    if (!objectStores.some((s) => s.name === catalog.objectStore)) problems.push(where + ".objectStore must name one of objectStores");
    if (catalog.warehouse !== undefined && typeof catalog.warehouse !== "string") problems.push(where + ".warehouse must be a string");
    /* null is the parsed document's "none", which the server serves as /paris.json and the page parses again */
    for (const key of ["database", "role"]) {
      if (catalog[key] != null && (typeof catalog[key] !== "string" || !catalog[key])) problems.push(where + "." + key + " must be a non-empty string");
    }
    const through = catalog.through ?? ParisCatalogThrough.database;
    if (!PARIS_CATALOG_THROUGH.includes(through)) problems.push(where + '.through must be "' + PARIS_CATALOG_THROUGH.join('" or "') + '"');
    else if (through === ParisCatalogThrough.backend) {
      /* the backend opens it as its own role and answers each person: no connection of the page's opens it */
      for (const key of ["database", "role"]) if (catalog[key] != null) problems.push(where + "." + key + ' has no use with "through": "backend"');
      if (signIn !== "password") problems.push(where + ' with "through": "backend" needs signIn "password": the backend answers signed-in pages only');
    }
    /* the catalog's rows live in the backend's PostgreSQL, so a catalog without a backend could never be read */
    if (!backend) problems.push(where + " needs a backend: the catalog lives in its PostgreSQL");
    catalogs.push({ name: catalog.name, objectStore: catalog.objectStore, warehouse: catalog.warehouse ?? "", database: catalog.database ?? null, role: catalog.role ?? null, through });
  }

  const collab = raw.collab ?? false;
  if (typeof collab !== "boolean") problems.push("collab must be true or false");
  /* the hub lets in signed-in pages only, with the sign-in's token */
  else if (collab && signIn !== "password") problems.push('collab needs signIn "password": the hub lets in signed-in pages only');
  const prefill = parisConfigPrefill(raw.prefill, signIn, problems);

  if (problems.length) throw new Error("paris.json: " + problems.join("; "));
  return { version: 1, backend, signIn, relays, objectStores, catalogs, collab, prefill };
}

/**
 * The origins a served page talks to besides its own: the backend (by HTTP and by WebSocket), the relays and the
 * object stores. The server lists exactly these in the page's Content-Security-Policy.
 *
 * @param {ParisConfig} config
 * @returns {string[]}
 */
export function parisConfigOrigins(config) {
  const out = new Set();
  if (config.backend) {
    const url = new URL(config.backend);
    out.add(url.origin);
    out.add((url.protocol === "https:" ? "wss://" : "ws://") + url.host);
  }
  for (const relay of config.relays) out.add(new URL(relay).origin);
  for (const store of config.objectStores) out.add(new URL(store.endpoint).origin);
  return [...out];
}

/** The marker the `serve` role puts in the page's head: `<meta name="paris-config" content="paris.json">`. */
export const PARIS_CONFIG_META = "paris-config";

/**
 * Reads `/paris.json` once, when the page is served over HTTP by a server that says it has one: the `serve` role marks
 * the page with a `paris-config` meta element naming the document. Without the mark nothing is asked, so the page makes
 * no request of its own from a file (P9, decision 3) or from any other host (a static site, GitHub Pages), exactly as
 * before. A document that is named but missing or wrong is reported in `problem`, and the page goes on as from a file.
 *
 * @param {{
 *   location: { protocol: string, href: string },
 *   marked: string | null,
 *   fetch: (url: string, init?: object) => Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>
 * }} env `marked` is the meta element's content, or null when the page has none
 * @returns {Promise<{ config: ParisConfig | null, problem: string | null }>}
 */
export async function parisConfigLoad(env) {
  if (!env.marked) return { config: null, problem: null };
  if (env.location.protocol !== "http:" && env.location.protocol !== "https:") return { config: null, problem: null };
  try {
    /* relative to the page, so a page served under a path prefix finds its own document */
    const url = new URL(env.marked, env.location.href);
    if (url.origin !== new URL(env.location.href).origin) return { config: null, problem: "paris.json: the page names a document on another origin" };
    const response = await env.fetch(url.href, { cache: "no-cache", credentials: "same-origin" });
    if (!response.ok) return { config: null, problem: "paris.json: the server answered " + response.status };
    return { config: parisConfigParse(await response.json()), problem: null };
  } catch (e) {
    return { config: null, problem: String(e?.message ?? e) };
  }
}
