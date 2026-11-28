// The stores the example can open, and how each is signed: what a form's fields make into a paris-parquet store.
// Credentials typed here stay in this tab; a real app fetches short-lived ones (STS, a SAS, an OAuth token) or signs on
// its server (the broker), and never ships an account key to the browser.
import { anonymous, azureBlob, broker, files, gcs, https, sas, s3, sts, token } from "paris-parquet";

/** The sample corpus this app serves at its own origin (the repository's data/). */
export const SAMPLE_KEYS = [
  "orders.parquet",
  "customers.parquet",
  "products.parquet",
  "events/year=2024/month=01/part-0.parquet",
  "events/year=2024/month=02/part-0.parquet",
  "events/year=2024/month=03/part-0.parquet",
  "events/year=2024/month=04/part-0.parquet",
];

export const KINDS = {
  sample: { label: "Sample data (this app)", fields: [] },
  files: { label: "Files on this computer", fields: [] },
  s3: { label: "Amazon S3 / MinIO / R2", fields: ["bucket", "region", "endpoint"], auths: ["sts", "broker", "anonymous"] },
  azure: { label: "Azure Blob Storage", fields: ["account", "container", "endpoint"], auths: ["sas", "token", "broker", "anonymous"] },
  gcs: { label: "Google Cloud Storage", fields: ["bucket", "endpoint"], auths: ["token", "broker", "anonymous"] },
  https: { label: "HTTPS server", fields: ["base", "keys"], auths: [] },
};

export const AUTH_FIELDS = {
  sts: ["accessKeyId", "secretAccessKey", "sessionToken"],
  sas: ["sasUrl"],
  token: ["bearer"],
  broker: ["brokerUrl"],
  anonymous: [],
};

/** A store from the form, or an error message. */
export function makeStore(kind, f, picked) {
  const auth = () => {
    switch (f.auth) {
      case "sts": return sts(async () => ({ accessKeyId: f.accessKeyId, secretAccessKey: f.secretAccessKey, sessionToken: f.sessionToken || undefined, expiresAt: Date.now() + 3_600_000 }));
      case "sas": return sas(f.sasUrl);
      case "token": return token(async () => ({ token: f.bearer, expiresAt: Date.now() + 3_600_000 }));
      case "broker": return broker(f.brokerUrl);
      default: return anonymous();
    }
  };
  switch (kind) {
    case "sample": return https({ base: location.origin, keys: SAMPLE_KEYS, name: "sample" });
    case "files": return picked?.length ? files(picked) : null;
    case "s3": return s3({ bucket: f.bucket, region: f.region || "us-east-1", endpoint: f.endpoint || undefined, auth: auth() });
    case "azure": return azureBlob({ account: f.account, container: f.container, endpoint: f.endpoint || undefined, auth: auth() });
    case "gcs": return gcs({ bucket: f.bucket, endpoint: f.endpoint || undefined, auth: auth() });
    case "https": return https({ base: f.base, keys: (f.keys || "").split(/[\s,]+/).filter(Boolean) });
    default: return null;
  }
}
