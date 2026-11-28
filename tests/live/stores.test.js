// Each store against the emulator its vendor documents (MinIO for S3, Azurite for Azure Blob, fake-gcs-server for
// GCS), with each way of signing it takes: a table opened by its footers, a partitioned folder read through a listing,
// a query over them. Needs Docker; without it the suite says so and skips.
//   node --test tests/live/stores.test.js
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { anonymous, azureBlob, broker, createEngine, gcs, presigned, presignV4, s3, sas, sts, token } from "../../src/client/index.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const IMAGES = { minio: "bitnamilegacy/minio@sha256:451fe6858cb770cc9d0e77ba811ce287420f781c7c1b806a386f6896471a349c", azurite: "mcr.microsoft.com/azure-storage/azurite:3.35.0", gcs: "fsouza/fake-gcs-server:1.52.2" };
const KEYS = ["orders.parquet", "events/year=2024/month=01/part-0.parquet", "events/year=2024/month=02/part-0.parquet", "events/year=2024/month=03/part-0.parquet", "events/year=2024/month=04/part-0.parquet"];
const MINIO = { accessKeyId: "parisadmin", secretAccessKey: "parisadmin-secret" };
/* Azurite's well-known development account */
const AZ = { account: "devstoreaccount1", key: "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==" };

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const hasDocker = (() => {
  try {
    docker("info", "--format", "{{.ServerVersion}}");
    return true;
  } catch {
    return false;
  }
})();
const started = [];
function run(image, port, args = [], env = {}) {
  const id = docker("run", "-d", "--rm", "-p", `127.0.0.1::${port}`, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), image, ...args);
  started.push(id);
  return { id, port: Number(docker("port", id, String(port)).split("\n")[0].split(":").pop()) };
}
async function up(url, ok = (r) => r.status < 500) {
  for (let i = 0; i < 120; i++) {
    try {
      if (ok(await fetch(url))) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("not up: " + url);
}
const ready = async (entry) => {
  while (entry.getSnapshot().status === "loading") await new Promise((r) => setTimeout(r, 10));
  return entry.getSnapshot();
};

/* an account SAS for Azurite, as Azure's docs define the string to sign (version 2021-08-06) */
function azuriteSas(permissions = "rwdlac") {
  const sv = "2021-08-06", se = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const toSign = [AZ.account, permissions, "b", "sco", "", se, "", "http,https", sv, "", ""].join("\n");
  const sig = createHmac("sha256", Buffer.from(AZ.key, "base64")).update(toSign, "utf8").digest("base64");
  return new URLSearchParams({ sv, ss: "b", srt: "sco", sp: permissions, se, spr: "http,https", sig }).toString();
}

/** What every store is checked for: orders by its footers, events through a listing, and a query over both. */
async function checkStore(store) {
  const engine = createEngine({ worker: false });
  const orders = engine.table(store, "orders.parquet");
  const events = engine.table(store, "events/", { as: "events" });
  const r1 = orders.acquire(), r2 = events.acquire();
  const [o, e] = [await ready(orders), await ready(events)];
  assert.equal(o.status, "ready", String(o.error));
  assert.equal(e.status, "ready", String(e.error));
  assert.deepEqual([o.table.rows, e.table.files], [600, 4]);
  const { data } = await engine.query("SELECT (SELECT count(*) FROM orders) AS orders, (SELECT count(DISTINCT month) FROM events) AS months");
  assert.deepEqual(data.rows[0], { orders: 600, months: 4 });
  const top = await engine.list(store, "events/");
  assert.deepEqual(top.prefixes, ["events/year=2024/"]);
  r1();
  r2();
}

describe("object stores, against their emulators", { skip: hasDocker ? false : "Docker is not available" }, () => {
  let minio, azurite, fake, brokerServer;
  before(async () => {
    minio = run(IMAGES.minio, 9000, [], { MINIO_ROOT_USER: MINIO.accessKeyId, MINIO_ROOT_PASSWORD: MINIO.secretAccessKey });
    azurite = run(IMAGES.azurite, 10000, ["azurite-blob", "--blobHost", "0.0.0.0", "--loose", "--skipApiVersionCheck"]);
    fake = run(IMAGES.gcs, 4443, ["-scheme", "http", "-port", "4443"]);
    const s3url = `http://127.0.0.1:${minio.port}`, azurl = `http://127.0.0.1:${azurite.port}/${AZ.account}`, gcsurl = `http://127.0.0.1:${fake.port}`;
    await Promise.all([up(`${s3url}/minio/health/live`, (r) => r.ok), up(azurl), up(`${gcsurl}/storage/v1/b`)]);

    /* MinIO: a bucket and the objects, by presigned PUTs */
    const put = async (key, body) => {
      const url = await presignV4({ url: `${s3url}/lake${key ? "/" + key : ""}`, method: "PUT", region: "us-east-1", credentials: MINIO, expiresIn: 300 });
      const r = await fetch(url, { method: "PUT", body });
      assert.ok(r.ok, `minio put ${key}: ${r.status} ${await r.text()}`);
    };
    await put("", undefined);
    for (const k of KEYS) await put(k, readFileSync(path.join(root, "data", k)));

    /* Azurite: a container and the blobs, with an account SAS */
    const q = azuriteSas();
    assert.ok((await fetch(`${azurl}/lake?restype=container&${q}`, { method: "PUT" })).ok, "azurite container");
    for (const k of KEYS) {
      const r = await fetch(`${azurl}/lake/${k}?${q}`, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob" }, body: readFileSync(path.join(root, "data", k)) });
      assert.ok(r.ok, `azurite put ${k}: ${r.status}`);
    }

    /* fake-gcs-server: a bucket and the objects, by its JSON API */
    assert.ok((await fetch(`${gcsurl}/storage/v1/b`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "lake" }) })).ok, "gcs bucket");
    for (const k of KEYS) {
      const r = await fetch(`${gcsurl}/upload/storage/v1/b/lake/o?uploadType=media&name=${encodeURIComponent(k)}`, { method: "POST", body: readFileSync(path.join(root, "data", k)) });
      assert.ok(r.ok, `gcs put ${k}: ${r.status}`);
    }

    /* the app's broker: it holds MinIO's keys and signs each request it is asked for */
    brokerServer = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        const r = JSON.parse(body);
        const u = new URL(`${s3url}/lake/${r.op === "list" ? "" : r.key}`);
        if (r.op === "list") {
          u.searchParams.set("list-type", "2");
          u.searchParams.set("prefix", r.prefix ?? "");
          if (r.delimiter) u.searchParams.set("delimiter", r.delimiter);
          if (r.cursor) u.searchParams.set("continuation-token", r.cursor);
        }
        const url = await presignV4({ url: u.toString(), method: r.op === "head" ? "HEAD" : "GET", region: "us-east-1", credentials: MINIO, expiresIn: 300 });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url, expiresAt: Date.now() + 300_000 }));
      });
    });
    await new Promise((r) => brokerServer.listen(0, "127.0.0.1", r));
    Object.assign(globalThis, { __live: { s3url, azurl, gcsurl, broker: `http://127.0.0.1:${brokerServer.address().port}` } });
  });
  after(() => {
    brokerServer?.close();
    for (const id of started) try { docker("rm", "-f", id); } catch {}
  });

  it("S3 (MinIO) with temporary keys, signed here with SigV4", async () => {
    await checkStore(s3({ bucket: "lake", endpoint: globalThis.__live.s3url, auth: sts(async () => ({ ...MINIO, expiresAt: Date.now() + 3_600_000 })) }));
  });
  it("S3 (MinIO) with the app's own presigned URLs", async () => {
    const auth = presigned(async (r) => {
      const u = new URL(`${globalThis.__live.s3url}/lake/${r.op === "list" ? "" : r.key}`);
      if (r.op === "list") for (const [k, v] of Object.entries({ "list-type": "2", prefix: r.prefix ?? "", ...(r.delimiter ? { delimiter: r.delimiter } : {}) })) u.searchParams.set(k, v);
      return { url: await presignV4({ url: u.toString(), region: "us-east-1", credentials: MINIO, expiresIn: 120 }), expiresAt: Date.now() + 120_000 };
    });
    await checkStore(s3({ bucket: "lake", endpoint: globalThis.__live.s3url, auth }));
  });
  it("S3 (MinIO) through the app's broker: the browser holds no key", async () => {
    await checkStore(s3({ bucket: "lake", endpoint: globalThis.__live.s3url, auth: broker(globalThis.__live.broker) }));
  });
  it("S3 (MinIO) refuses a read without a credential", async () => {
    const engine = createEngine({ worker: false });
    const t = engine.table(s3({ bucket: "lake", endpoint: globalThis.__live.s3url, auth: anonymous() }), "orders.parquet");
    const release = t.acquire();
    assert.equal((await ready(t)).status, "error");
    release();
  });
  it("Azure Blob (Azurite) with a SAS", async () => {
    await checkStore(azureBlob({ container: "lake", endpoint: globalThis.__live.azurl.replace(/\/devstoreaccount1$/, "/devstoreaccount1"), auth: sas(`${globalThis.__live.azurl}/lake?${azuriteSas("rl")}`) }));
  });
  it("Azure Blob (Azurite) with a SAS the app fetches when it needs one", async () => {
    let fetched = 0;
    await checkStore(azureBlob({ container: "lake", endpoint: globalThis.__live.azurl, auth: sas(async () => (fetched++, `${globalThis.__live.azurl}/lake?${azuriteSas("rl")}`)) }));
    assert.equal(fetched, 1, "one SAS for every request until it nears its expiry");
  });
  it("GCS (fake-gcs-server) with a bearer token", async () => {
    await checkStore(gcs({ bucket: "lake", endpoint: globalThis.__live.gcsurl, auth: token(async () => ({ token: "a-token", expiresAt: Date.now() + 3_600_000 })) }));
  });
  it("GCS (fake-gcs-server), a public bucket", async () => {
    await checkStore(gcs({ bucket: "lake", endpoint: globalThis.__live.gcsurl, auth: anonymous() }));
  });
});
