// The stress test's tables, written by the engine's own Parquet writer, one row group (131,072 rows) at a time, so a
// table of any size is written without being held. Deterministic: a seeded generator, the same bytes every run.
//   node tests/bench/stress/generate.mjs [--dir tests/bench/stress/.data] [--rows 1000000,10000000] [--cols 10,50,200]
//
// orders_<N>    N rows: order_id (1..N, in order), customer_id (1..100,000), status (4 values), amount (0.01 to 1,000),
//               quantity (1..10), ordered_at (a timestamp in 2025); snappy, dictionary where it pays
// customers     100,000 rows: customer_id, country (20 values), tier (bronze 60%, silver 30%, gold 9%, platinum 1%)
// wide_<C>      1,000,000 rows of C double columns c0..c<C-1>
import { mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pwStream } from "../../../src/infrastructure/parquet/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const DIR = path.resolve(arg("--dir", path.join(here, ".data")));
const ROWS = arg("--rows", "1000000,10000000,50000000").split(",").map(Number);
const COLS = arg("--cols", "10,50,200").split(",").map(Number);
const GROUP = 131_072;
const CUSTOMERS = 100_000;
const STATUS = ["paid", "pending", "refunded", "shipped"];
const COUNTRIES = ["AR", "AU", "BR", "CA", "CN", "DE", "ES", "FR", "GB", "ID", "IN", "IT", "JP", "KR", "MX", "NL", "PL", "SE", "TR", "US"];
const Y2025 = Date.UTC(2025, 0, 1);

/** mulberry32: a small seeded generator, so every run writes the same bytes. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Writes `n` rows to `file`, a row group at a time: `batch(from, count)` gives the columns of rows from..from+count. */
async function write(file, n, batch) {
  if (exists(file)) return void console.log(`kept    ${path.basename(file)}`);
  const t0 = Date.now();
  const fh = await open(file + ".part", "w");
  const stream = pwStream({ codec: "SNAPPY", rowGroupRows: GROUP }, { write: (b) => fh.write(b) });
  for (let from = 0; from < n; from += GROUP) await stream.write({ n: Math.min(GROUP, n - from), cols: batch(from, Math.min(GROUP, n - from)) });
  await stream.close();
  await fh.close();
  renameSync(file + ".part", file);
  console.log(`wrote   ${path.basename(file)}: ${n.toLocaleString("en")} rows, ${(statSync(file).size / 1048576).toFixed(1)} MB, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return true;
}
const exists = (f) => {
  try {
    return statSync(f).size > 0;
  } catch {
    return false;
  }
};

mkdirSync(DIR, { recursive: true });

/* the customers' tiers, always: the orders' expected answers need them even when customers.parquet is kept */
const TIER = new Array(CUSTOMERS + 1), COUNTRY = new Array(CUSTOMERS + 1);
{
  const r = rng(7);
  for (let id = 1; id <= CUSTOMERS; id++) {
    COUNTRY[id] = COUNTRIES[Math.floor(r() * COUNTRIES.length)];
    const t = r();
    TIER[id] = t < 0.6 ? "bronze" : t < 0.9 ? "silver" : t < 0.99 ? "gold" : "platinum";
  }
  await write(path.join(DIR, "customers.parquet"), CUSTOMERS, (from, k) => [
    { name: "customer_id", type: { t: "int" }, rows: Array.from({ length: k }, (_, i) => from + i + 1) },
    { name: "country", type: { t: "string" }, rows: Array.from({ length: k }, (_, i) => COUNTRY[from + i + 1]) },
    { name: "tier", type: { t: "string" }, rows: Array.from({ length: k }, (_, i) => TIER[from + i + 1]) },
  ]);
}

for (const n of ROWS) {
  const r = rng(n);
  const file = path.join(DIR, `orders_${n}.parquet`);
  const want = { rows: n, filtered: 0, platinum: 0, quantityOne: 0, customers: 0, maxAmount: 0 };
  const seen = new Uint8Array(CUSTOMERS + 1);
  const wrote = await write(file, n, (from, k) => {
    const id = new Array(k), cust = new Array(k), status = new Array(k), amount = new Array(k), qty = new Array(k), at = new Array(k);
    for (let i = 0; i < k; i++) {
      id[i] = from + i + 1;
      cust[i] = 1 + Math.floor(r() * CUSTOMERS);
      status[i] = STATUS[Math.floor(r() * 4)];
      amount[i] = Math.round(1 + r() * 99_999) / 100;
      qty[i] = 1 + Math.floor(r() * 10);
      at[i] = new Date(Y2025 + Math.floor(r() * 365 * 86_400_000));
      if (status[i] === "refunded" && qty[i] >= 8) want.filtered++;
      if (TIER[cust[i]] === "platinum") want.platinum++;
      if (qty[i] === 1) want.quantityOne++;
      if (!seen[cust[i]]) (seen[cust[i]] = 1), want.customers++;
      if (amount[i] > want.maxAmount) want.maxAmount = amount[i];
    }
    return [
      { name: "order_id", type: { t: "bigint" }, rows: id.map(BigInt) },
      { name: "customer_id", type: { t: "int" }, rows: cust },
      { name: "status", type: { t: "string" }, rows: status },
      { name: "amount", type: { t: "double" }, rows: amount },
      { name: "quantity", type: { t: "int" }, rows: qty },
      { name: "ordered_at", type: { t: "timestamp", utc: true }, rows: at },
    ];
  });
  if (wrote) writeFileSync(file.replace(/\.parquet$/, ".json"), JSON.stringify(want));
}

for (const c of COLS) {
  const r = rng(1000 + c);
  await write(path.join(DIR, `wide_${c}.parquet`), 1_000_000, (from, k) =>
    Array.from({ length: c }, (_, j) => ({ name: "c" + j, type: { t: "double" }, rows: Array.from({ length: k }, () => Math.round(r() * 1e6) / 100) })),
  );
}
writeFileSync(path.join(DIR, "README"), "Generated by tests/bench/stress/generate.mjs; delete freely.\n");
