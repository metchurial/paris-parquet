#!/usr/bin/env node
/**
 * Records a golden answer file from a real engine, in the `.sql.out` format the conformance runner reads:
 *
 *   node tools/oracles/record-oracle.mjs --postgres tests/conformance/core-pg/basics.sql   [-o out.sql.out]
 *   node tools/oracles/record-oracle.mjs --postgres tests/conformance/tpcds-pg/*.sql --database paris_tpcds
 *   node tools/oracles/record-oracle.mjs --duckdb some.sql                                  a third opinion
 *
 * PostgreSQL: the container named by PG_CONTAINER (default `metchurial-pg18`), user postgres, through its psql; each
 *      file in ONE psql session (so a temporary table lives across its statements), in the database PG_DB (default
 *      paris_conformance, dropped and made again first, empty) or the one --database names (kept as it is: the TPC-DS
 *      tables tools/generators/tpcds-pg.mjs loaded). A query is recorded through \gdesc (its columns' names and PostgreSQL types)
 *      and COPY (...) TO STDOUT (its rows); an error as psql's verbose line, `ERROR:  <SQLSTATE>: <message>`; a boolean
 *      as true/false, every other value as PostgreSQL prints it. A `--IMPORT other.sql` line (relative to the file) runs
 *      that file's statements first in the same session, without recording them. --timeout <seconds> sets
 *      statement_timeout; --set name=value (again for more) sets a planner switch in every session, which changes how
 *      long a query takes and never its answer (TPC-DS: --set enable_nestloop=off).
 * DuckDB: the python of env PYTHON with the duckdb module.
 *
 * The output is written next to the input under results/<name>.sql.out unless -o says otherwise, with a provenance
 * header (oracle, version, date, command) above the first `-- !query`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { splitSql } from "../../tests/conformance/lib.mjs";
import { PG_CONTAINER, PG_DB, pgRun } from "./oracle-engines.mjs";

const args = process.argv.slice(2);
const oracle = (args.find((a) => /^--(duckdb|postgres)$/.test(a)) || "").slice(2);
const valued = new Set(["-o", "--database", "--timeout", "--set"]);
const optOf = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const files = args.filter((a, i) => !a.startsWith("-") && !valued.has(args[i - 1]));
const pgSettings = Object.fromEntries(args.filter((_a, i) => args[i - 1] === "--set").map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]));
const pgDatabase = optOf("--database"), timeout = optOf("--timeout");
if (!oracle || !files.length || (optOf("-o") && files.length > 1)) {
  console.error("usage: node tools/oracles/record-oracle.mjs --postgres|--duckdb <file.sql>... [-o out.sql.out] [--database <PostgreSQL database>] [--timeout <seconds>] [--set <name=value>]");
  process.exit(2);
}
const outPathOf = (file) => optOf("-o") || path.join(path.dirname(file), "results", path.basename(file) + ".out");
const PYTHON = process.env.PYTHON || "python3";
const today = new Date().toISOString().slice(0, 10);
const extra = (pgDatabase ? " --database " + pgDatabase : "") + (timeout ? " --timeout " + timeout : "") + Object.entries(pgSettings).map(([k, v]) => " --set " + k + "=" + v).join("");

/* several files: each its own group (its own psql session), each its own golden */
const dialect = oracle === "postgres" ? "postgres" : undefined;
/* `--IMPORT other.sql` lines: the statements of those files, in order (the setup, run first and not recorded) */
const importsOf = (file) => [...readFileSync(file, "utf-8").matchAll(/^--IMPORT (\S+)\s*$/gm)].flatMap((m) => {
  const p = path.join(path.dirname(file), m[1]);
  return [...importsOf(p), ...splitSql(readFileSync(p, "utf-8"), dialect)];
});
const perFile = files.map((file) => ({ file, statements: splitSql(readFileSync(file, "utf-8"), dialect), setup: dialect ? importsOf(file) : [] }));

function emit(header, file, cases) {
  const outPath = outPathOf(file);
  const parts = [header.map((l) => "-- " + l.replace("{file}", file)).join("\n"), ""];
  for (const c of cases) {
    parts.push("-- !query", c.sql, "-- !query schema", c.schema, "-- !query output", c.output, "", "");
  }
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, parts.join("\n") + "\n");
  const errors = cases.filter((c) => c.error).length;
  console.log(`${outPath}: ${cases.length} statements recorded from ${oracle} (${errors} raised an error)`);
}
const text = (r) => r.rows.map((row) => row.map((v) => (v === null ? "NULL" : v)).join("\t")).join("\n");

const DUCK_RUNNER = String.raw`
import json, sys, datetime, decimal, duckdb
stmts = json.load(open(sys.argv[1]))
con = duckdb.connect()
def render(v):
    if v is None: return "NULL"
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, float):
        if v != v: return "NaN"
        if v == float("inf"): return "Infinity"
        if v == float("-inf"): return "-Infinity"
        return repr(v)
    if isinstance(v, decimal.Decimal): return format(v, "f")
    if isinstance(v, datetime.datetime):
        s = v.strftime("%Y-%m-%d %H:%M:%S")
        if v.microsecond: s += ("." + ("%06d" % v.microsecond)).rstrip("0")
        return s
    if isinstance(v, datetime.date): return v.isoformat()
    if isinstance(v, datetime.time):
        s = v.strftime("%H:%M:%S")
        if v.microsecond: s += ("." + ("%06d" % v.microsecond)).rstrip("0")
        return s
    if isinstance(v, (bytes, bytearray)): return "[" + " ".join("%02x" % b for b in v) + "]"
    if isinstance(v, (list, tuple)): return "[" + ",".join(render(x) for x in v) + "]"
    if isinstance(v, dict): return "{" + ",".join(render(k) + ":" + render(x) for k, x in v.items()) + "}"
    return str(v)
out = []
for s in stmts:
    try:
        cur = con.execute(s)
        if cur.description:
            cols = [(d[0], str(d[1]).lower()) for d in cur.description]
            rows = cur.fetchall()
            out.append({"schema": "struct<" + ",".join(n + ":" + t for n, t in cols) + ">", "rows": [[render(v) for v in r] for r in rows]})
        else:
            out.append({"schema": "struct<>", "rows": []})
    except Exception as e:
        out.append({"error": type(e).__name__ + "\n" + str(e).strip().split("\n")[0]})
json.dump({"version": duckdb.__version__, "results": out}, sys.stdout)
`;

function recordDuck() {
  for (const { file, statements } of perFile) {
    const dir = mkdtempSync(path.join(tmpdir(), "paris-duck-"));
    try {
      writeFileSync(path.join(dir, "run.py"), DUCK_RUNNER);
      writeFileSync(path.join(dir, "statements.json"), JSON.stringify(statements));
      const res = spawnSync(PYTHON, [path.join(dir, "run.py"), path.join(dir, "statements.json")], { encoding: "utf-8", maxBuffer: 1 << 26 });
      if (res.status !== 0) { console.error(res.stderr.slice(-4000)); throw new Error("duckdb runner failed"); }
      const { version, results } = JSON.parse(res.stdout);
      const cases = statements.map((s, i) => {
        const r = results[i];
        if (r.error) return { sql: s, schema: "struct<>", output: r.error, error: true };
        return { sql: s, schema: r.schema, output: r.rows.map((row) => row.join("\t")).join("\n") };
      });
      emit([`Recorded by tools/oracles/record-oracle.mjs from DuckDB ${version} (python module) on ${today}`, `command: node tools/oracles/record-oracle.mjs --duckdb {file}`], file, cases);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function recordPostgres() {
  const { version, results } = pgRun(perFile.map((f) => ({ setup: f.setup, statements: f.statements })), { database: pgDatabase || undefined, timeoutMs: timeout ? +timeout * 1000 : 0, settings: pgSettings });
  perFile.forEach(({ file, statements }, g) => {
    const cases = statements.map((s, i) => {
      const r = results[g][i];
      if (r.error) return { sql: s, schema: "struct<>", output: r.error, error: true };
      /* the format has one line per row and a tab between cells: a value holding either cannot be written back as it was */
      if (r.rows.some((row) => row.some((v) => v !== null && /[\t\n\r]/.test(v)))) console.warn(`${file}: statement ${i + 1} has a value with a tab or a line break, which the golden format cannot carry`);
      if (r.noColumns) console.warn(`${file}: statement ${i + 1} is a query without columns, written as a statement without a result`);
      return { sql: s, schema: r.schema, output: text(r) };
    });
    emit([`Recorded by tools/oracles/record-oracle.mjs from PostgreSQL ${version} (container ${PG_CONTAINER}, database ${pgDatabase || PG_DB + " made afresh"}, UTF8 with the builtin C.UTF-8 locale: text ordered by code point, as COLLATE "C"; session TimeZone UTC, DateStyle ISO, extra_float_digits 1; one psql session per file, \\gdesc + COPY TO STDOUT) on ${today}`,
      `command: node tools/oracles/record-oracle.mjs --postgres {file}${extra}`], file, cases);
  });
}

if (oracle === "postgres") recordPostgres();
else recordDuck();
