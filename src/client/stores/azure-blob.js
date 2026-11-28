// An Azure Blob Storage container, read by range: a SAS (the container's, or one the app's function fetches), an
// Entra ID bearer token, the app's own presigner or broker, or nothing for a public container. Azurite works the same
// with its endpoint (http://127.0.0.1:10000/devstoreaccount1).

import { sasSigner } from "../../infrastructure/sources/store-source.js";
import { checkRead, keyPath, makeStore, signed, unsupported } from "./store.js";

/* the REST version a bearer token is accepted from; a SAS names its own */
const BEARER_VERSION = "2021-08-06";

/**
 * @param {{ account?: string, container: string, endpoint?: string, auth: any, name?: string }} o `endpoint` is the
 *   account's (https://<account>.blob.core.windows.net unless given)
 */
export function azureBlob(o) {
  const base = (o.endpoint ? o.endpoint.replace(/\/+$/, "") : `https://${o.account}.blob.core.windows.net`) + "/" + encodeURIComponent(o.container);
  const name = o.name ?? o.container;
  const urlOf = (r) => {
    if (r.op !== "list") return base + "/" + keyPath(r.key);
    const q = new URLSearchParams({ restype: "container", comp: "list", prefix: r.prefix ?? "" });
    if (r.delimiter) q.set("delimiter", r.delimiter);
    if (r.limit) q.set("maxresults", String(r.limit));
    if (r.cursor) q.set("marker", r.cursor);
    return base + "?" + q;
  };
  const method = (r) => (r.op === "head" ? "HEAD" : "GET");
  const auth = o.auth;
  const sign = async (r) => {
    checkRead(r);
    switch (auth?.kind) {
      case "anonymous": return signed({ url: urlOf(r) }, method(r));
      case "sas": {
        const { url, expiresAt } = await auth.current();
        return { ...(await sasSigner(url)(r)), expiresAt };
      }
      case "token": {
        const { token, expiresAt } = await auth.current();
        return signed({ url: urlOf(r), headers: { authorization: `Bearer ${token}`, "x-ms-version": BEARER_VERSION }, expiresAt }, method(r));
      }
      case "presigned": return signed(await auth.sign(r, { kind: "azure", name }), method(r));
      case "broker": return signed(await auth.ask({ store: name, ...r }), method(r));
      default: throw unsupported("an Azure container", auth);
    }
  };
  return makeStore({ kind: "azure", name, sign, where: base });
}
