#!/usr/bin/env node
/**
 * Writes the 99 TPC-DS queries as conformance inputs, one file per query, in PostgreSQL form:
 *
 *   node tools/generators/tpcds-queries.mjs            # PYTHON (default python3) must have the duckdb module
 *
 * The text is DuckDB's `tpcds_queries()` (the standard templates with their substitution parameters already
 * chosen), and it is PostgreSQL already: its date arithmetic is folded into literals and its divisions of integers are
 * written over a decimal factor, so nothing is changed. The answers are recorded from PostgreSQL 18.6 over the data
 * tools/generators/tpcds-pg.mjs loads; where PostgreSQL's answer to the text is not what another engine would give, the file's
 * header says so (PG_NOTES).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PYTHON = process.env.PYTHON || "python3";
const queries = JSON.parse(execFileSync(PYTHON, ["-c", `
import duckdb, json
con = duckdb.connect()
con.execute("INSTALL tpcds"); con.execute("LOAD tpcds")
print(json.dumps({"version": duckdb.__version__, "queries": con.execute("SELECT query_nr, query FROM tpcds_queries() ORDER BY 1").fetchall()}))
`], { encoding: "utf-8", maxBuffer: 1 << 26 }));

/* where PostgreSQL 18's answer to the text is not the one other engines give, found by comparing recorded answers */
const PG_NOTES = {
  66: ["PostgreSQL's answer differs from Spark's for this text: a numeric division is exact to at least 16 significant digits,",
    "where Spark rounds each quotient to decimal(38,6) before the sum (apr_sales_per_sq_foot: 11.69497287241495336444, Spark 11.694972)."],
};
const FORMS = {
  postgres: { dir: "tpcds-pg", label: "PostgreSQL", form: (q) => q, notes: PG_NOTES },
};
for (const { dir: sub, label, form, notes } of Object.values(FORMS)) {
  const dir = path.join(root, "tests", "conformance", sub);
  mkdirSync(dir, { recursive: true });
  for (const [n, text] of queries.queries) {
    const name = "q" + String(n).padStart(2, "0");
    const body = form(text.trim().replace(/;?\s*$/, ";"));
    const note = notes && notes[n] ? notes[n].map((l) => "-- " + l + "\n").join("") : "";
    writeFileSync(path.join(dir, name + ".sql"), `-- TPC-DS query ${n}, ${label} form (tools/generators/tpcds-queries.mjs from DuckDB ${queries.version}'s tpcds_queries())\n${note}${body}\n`);
  }
  console.log(`${dir}: ${queries.queries.length} queries`);
}
