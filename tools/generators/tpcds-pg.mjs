#!/usr/bin/env node
/**
 * Loads the TPC-DS tables (tests/support/tpcds.py --csv) into a PostgreSQL database of the container, so the PostgreSQL
 * form of the 99 queries (tests/conformance/tpcds-pg) can be recorded from a real PostgreSQL:
 *
 *   python3 tests/support/tpcds.py /tmp/fx/tpcds --sf 1 --csv
 *   node tools/generators/tpcds-pg.mjs /tmp/fx/tpcds/sf1           # PG_CONTAINER (default metchurial-pg18), database PG_TPCDS_DB (default paris_tpcds)
 *   node tools/oracles/record-oracle.mjs --postgres tests/conformance/tpcds-pg/*.sql --database paris_tpcds
 *   node tools/generators/tpcds-pg.mjs --drop                      # the database goes when the answers are recorded
 *
 * The database is made again, empty, each time, with the recorder's locale (tools/oracles/oracle-engines.mjs PG_CREATE: text
 * ordered by code point, as COLLATE "C"). Each table is created with the parquet file's own types, so PostgreSQL answers
 * over the same values the page reads: BIGINT, INTEGER, DECIMAL(p,s) as numeric(p,s) and DATE as they are; a parquet
 * string becomes varchar without a length (never char(n), which would pad and compare without trailing blanks). The
 * files are loaded with COPY ... FROM STDIN (FORMAT csv), where an empty unquoted field is NULL and "" the empty string,
 * then ANALYZE; row counts are checked against the parquet files. PYTHON (default python3) needs the duckdb module.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, openSync, readdirSync } from "node:fs";
import path from "node:path";
import { PG_CONTAINER, pgDrop, pgRecreate, psql } from "../oracles/oracle-engines.mjs";

const DB = process.env.PG_TPCDS_DB || "paris_tpcds";
if (process.argv[2] === "--drop") { pgDrop(DB); console.log("dropped " + DB); process.exit(0); }
const dir = process.argv[2];
if (!dir) { console.error("usage: node tools/generators/tpcds-pg.mjs <dir with *.parquet and csv/*.del> | --drop"); process.exit(2); }
const PYTHON = process.env.PYTHON || "python3";

const tables = readdirSync(dir).filter((f) => f.endsWith(".parquet")).map((f) => f.replace(/\.parquet$/, "")).sort();
const described = JSON.parse(execFileSync(PYTHON, ["-c", `
import duckdb, json, sys
con = duckdb.connect()
out = {}
for t in sys.argv[2:]:
    p = sys.argv[1] + "/" + t + ".parquet"
    cols = con.execute(f"DESCRIBE SELECT * FROM '{p}'").fetchall()
    out[t] = {"cols": [[c[0], c[1]] for c in cols], "rows": con.execute(f"SELECT count(*) FROM '{p}'").fetchone()[0]}
print(json.dumps(out))
`, dir, ...tables], { encoding: "utf-8", maxBuffer: 1 << 26 }));

const pgType = (t) => (t === "VARCHAR" ? "varchar" : t.replace(/^DECIMAL/, "numeric").toLowerCase());
pgRecreate(DB);
for (const t of tables) {
  const d = described[t];
  const ddl = `CREATE TABLE ${t} (${d.cols.map(([n, ty]) => n + " " + pgType(ty)).join(", ")});\n`;
  const made = psql(DB, ddl, true);
  if (made.status !== 0) throw new Error(t + ": " + made.stderr);
  const t0 = Date.now();
  const fd = openSync(path.join(dir, "csv", t + ".del"), "r");
  const res = spawnSync("docker", ["exec", "-i", PG_CONTAINER, "psql", "-U", "postgres", "-d", DB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", `COPY ${t} FROM STDIN (FORMAT csv)`], { stdio: [fd, "pipe", "pipe"], encoding: "utf-8" });
  closeSync(fd);
  if (res.status !== 0) throw new Error(t + ": " + res.stderr);
  const count = psql(DB, `\\pset tuples_only on\n\\pset format unaligned\nANALYZE ${t};\nSELECT count(*) FROM ${t};\n`, true);
  const loaded = +count.stdout.trim();
  const ok = loaded === d.rows;
  console.log(`${ok ? "ok  " : "FAIL"} ${t}: ${loaded} rows in PostgreSQL, ${d.rows} in parquet (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (!ok) process.exitCode = 1;
}
