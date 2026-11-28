/**
 * The lake catalog through the backend (P17, decision 1): the table store port over the backend's `/lake/<catalog>/`
 * routes (src/server/lake), which read and write the catalog as its role and answer each person with what their roles
 * give them. The page needs no database connection for it, only its sign-in.
 *
 * - A read sends the pointer and version of the read it keeps (last-reads.js); when neither moved the backend sends no
 *   rows, and the kept read is given back.
 * - An inline row's Avro record travels as base64.
 * - A refusal (403) is `refused`, with the backend's words, which name the bit and the path the person lacks; a table
 *   or namespace the catalog does not have (404) is `missing`, a name taken (409) `exists`, and a commit whose answer
 *   was lost on the way says so (`lost`).
 */
import { LakeCatalogError } from "../../application/ports/index.js";
import { checkTableChange, inlineRow } from "../../domain/lake/index.js";
import { lakeLastReads } from "./last-reads.js";

/**
 * @typedef {import("../../application/ports/table-store.js").TableStore} TableStore
 */

/** What each status of a refused request is, as the catalog's port names it. */
/** @type {Readonly<Record<number, any>>} */
const LAKE_BACKEND_CODES = Object.freeze({ 403: "refused", 404: "missing", 409: "exists" });
/** The codes of the port's errors (application/ports, LakeCatalogError), which the backend's answer may name. */
const LAKE_PORT_CODES = ["missing", "exists", "refused", "conflict", "unknown", "failed"];
/** Bytes per chunk when bytes become a binary string for `btoa`: under the engines' argument limits. */
const LAKE_BACKEND_CHUNK = 0x8000;

/**
 * Bytes as base64.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function lakeBase64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += LAKE_BACKEND_CHUNK) text += String.fromCharCode.apply(null, /** @type {any} */ (bytes.subarray(i, i + LAKE_BACKEND_CHUNK)));
  return btoa(text);
}

/**
 * Base64 as bytes.
 *
 * @param {string} text
 * @returns {Uint8Array}
 */
export function lakeUnbase64(text) {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** A path part, escaped. @param {string} name */
const lakePart = (name) => encodeURIComponent(name);

/**
 * The adapter.
 *
 * @param {{
 *   request: (method: string, path: string, body?: object) => Promise<any>,
 *   catalogName: string,
 *   who?: string,
 * }} options `request` is the backend client's (infrastructure/backend), which sends the sign-in's cookie; `who` the
 *   signed-in person, whom a refusal names
 * @returns {TableStore & { role(): Promise<string> }}
 */
export function backendLakeCatalog(options) {
  const catalogName = options.catalogName;
  const base = "/lake/" + lakePart(catalogName);
  const reads = lakeLastReads();
  /**
   * One request; a refusal as the port's error.
   * @param {string} method
   * @param {string} path
   * @param {object} [body]
   */
  const call = async (method, path, body) => {
    try {
      return await options.request(method, base + path, body);
    } catch (e) {
      const err = /** @type {any} */ (e);
      const said = err && typeof err.code === "string" && LAKE_PORT_CODES.includes(err.code) ? err.code : null;
      const code = said ?? (err && Object.hasOwn(LAKE_BACKEND_CODES, err.status) ? LAKE_BACKEND_CODES[err.status] : "failed");
      throw new LakeCatalogError(code, err && err.message ? `catalog ${catalogName}: ${err.message}` : `catalog ${catalogName} could not be reached`, { cause: e, lost: !!(err && err.lost === true) });
    }
  };
  /** A table's path. @param {string} namespace @param {string} table */
  const tablePath = (namespace, table) => "/tables/" + lakePart(namespace) + "/" + lakePart(table);

  /** @type {TableStore & { role(): Promise<string> }} */
  const store = {
    name: catalogName,
    role: async () => options.who || "the signed-in person",
    async listNamespaces() {
      return (await call("GET", "/namespaces")).namespaces;
    },
    async namespaceProperties(namespace) {
      try {
        return (await call("GET", "/namespaces/" + lakePart(namespace))).properties ?? null;
      } catch (e) {
        if (e instanceof LakeCatalogError && e.code === "missing") return null;
        throw e;
      }
    },
    async listTables(namespace) {
      return (await call("GET", "/namespaces/" + lakePart(namespace) + "/tables")).tables;
    },
    async loadTable(namespace, table) {
      const read = await store.read(namespace, table);
      return read ? read.pointer : null;
    },
    async createNamespace(namespace, properties = {}) {
      await call("POST", "/namespaces", { namespace, properties });
    },
    async createTable(namespace, table, metadataLocation) {
      await call("POST", "/namespaces/" + lakePart(namespace) + "/tables", { table, metadataLocation });
    },
    async may(namespace, privilege) {
      return (await call("GET", "/may/" + lakePart(namespace) + "/" + lakePart(privilege))).may === true;
    },
    async swap(namespace, table, expected, next) {
      return (await call("POST", tablePath(namespace, table) + "/swap", { expected, next })).swapped === true;
    },
    async read(namespace, table) {
      const kept = reads.get(namespace, table);
      const query = kept ? "?location=" + encodeURIComponent(kept.pointer.metadataLocation) + "&version=" + kept.version : "";
      let got;
      try {
        got = await call("GET", tablePath(namespace, table) + query);
      } catch (e) {
        if (e instanceof LakeCatalogError && e.code === "missing") {
          reads.forget(namespace, table);
          return null;
        }
        throw e;
      }
      if (got.unchanged && kept) return kept;
      return reads.keep(namespace, table, {
        pointer: { namespace, table, metadataLocation: got.pointer.metadataLocation, previousMetadataLocation: got.pointer.previousMetadataLocation ?? null },
        inline: {
          rows: got.inline.rows.map((/** @type {any} */ r) => inlineRow(String(r.id), { schemaId: r.schemaId, record: lakeUnbase64(r.record), lineageId: r.lineageId ?? null })),
          deletes: got.inline.deletes.map((/** @type {any} */ d) => ({ file: d.file, position: d.position })),
        },
        version: got.version,
      });
    },
    async history(namespace, table) {
      return (await call("GET", tablePath(namespace, table) + "/history")).history;
    },
    async pruneLog(namespace, table, windowMs) {
      return (await call("POST", tablePath(namespace, table) + "/prune", { windowMs })).pruned;
    },
    async commit(namespace, table, change) {
      checkTableChange(change);
      const body = {
        ...change,
        commitId: change.commitId ?? crypto.randomUUID(),
        addRows: change.addRows?.map((r) => ({ schemaId: r.schemaId, record: lakeBase64(r.record), ...(r.lineageId == null ? {} : { lineageId: String(r.lineageId) }) })),
      };
      const outcome = await call("POST", tablePath(namespace, table) + "/commit", body);
      if (outcome.committed && !outcome.again) reads.advance(namespace, table, change, outcome);
      return outcome;
    },
  };
  return store;
}
