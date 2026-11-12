# SQL conformance corpus: PostgreSQL 18

The measuring stick of the page's SQL engine. Every statement here has an answer recorded from PostgreSQL 18.6, and
`run.mjs` reports what the page's engine does with it. The outcomes, the comparison rules and the numbers are in
`docs/sql-scoreboard.md`, which `run.mjs --scoreboard` writes.

## Layout

| path | what | oracle |
|---|---|---|
| `core-pg/` | portable statements in PostgreSQL text, over inline `VALUES` tables (each file's header names what it is about) | PostgreSQL 18.6 |
| `tpcds-pg/` | the 99 TPC-DS queries in PostgreSQL form (DuckDB's text as it is, `tools/generators/tpcds-queries.mjs`) and `joins.sql`, over sf=1 | PostgreSQL 18.6 over the same data (`tools/generators/tpcds-pg.mjs`) |
| `examples-tpcds-pg/` | the page's TPC-DS example as its commands (`-- @paris::examples::tpc-ds::generate`, `query-1` to `query-99`), which the runner expands as the SQL box does: the generator's 24 tables as temporary tables, then the 99 queries (`tools/generators/examples-tpcds-pg.mjs`) | PostgreSQL 18.6 |
| `regress-pg/` | statements ported from PostgreSQL's own regression suite at `REL_18_6`, what was kept and dropped and why in its README (see `regress-pg/NOTICE`) | PostgreSQL 18.6 |
| `lib.mjs` | golden parser, comparison rules, statement splitter, construct attribution, Wilson interval | |
| `run.mjs` | the runner, the scoreboard writer, and `LISTED`: the known differences, each with its reason | |

Golden format: `-- !query` / `-- !query schema` / `-- !query output` blocks, with provenance lines (oracle, version,
date, command) above the first block. The schema lists PostgreSQL's own type names
(`struct<n:bigint,a:numeric,d:double precision,t:timestamp without time zone>`); a value is as PostgreSQL prints it
(ISO dates, `{a,b}` arrays, `1 day 02:00:00` intervals, `\x41` bytea), except a boolean, written `true`/`false`; an
error is psql's verbose line, `ERROR:  22012: division by zero`. The answers are recorded in a database whose text
order is by code point (the builtin `C.UTF-8` locale, so `ORDER BY` sorts as `COLLATE "C"` does, the engine's rule),
with the session time zone UTC.

## Running

```sh
node tests/conformance/run.mjs                      # every set, a table per file, totals per set
node tests/conformance/run.mjs --set regress-pg --verbose   # one set, one line per statement with the reason
node tests/conformance/run.mjs --scoreboard         # also rewrites docs/sql-scoreboard.md
node tests/conformance/run.mjs --strict             # exits 1 on a mismatch or crash not in LISTED (the CI gate)
node tools/generators/sql-survey.mjs ~/my-scripts              # what stops the page on your own files (counts only)
```

`tpcds-pg` reads the TPC-DS tables as parquet files from `TPCDS_DIR` (default `/tmp/fx/tpcds/sf1`); without them it
is skipped and says so. `python3 tests/support/tpcds.py /tmp/fx/tpcds --sf 1` writes them (DuckDB's dsdgen).

## Adding a case

1. Append the statement to a file of `core-pg/`, or start a new file next to them. A case that exercises one engine
   behaviour gets one statement, so the scoreboard can name it. Avoid `CURRENT_DATE` and friends in a golden: write
   the literal date the case is about.
2. Record PostgreSQL's answer, once, from the `metchurial-pg18` container (`PG_CONTAINER`), through its own psql, one
   session per file:
   ```sh
   node tools/oracles/record-oracle.mjs --postgres tests/conformance/core-pg/basics.sql --timeout 5
   python3 tests/support/tpcds.py /tmp/fx/tpcds --sf 1 --csv && node tools/generators/tpcds-pg.mjs /tmp/fx/tpcds/sf1
   node tools/oracles/record-oracle.mjs --postgres tests/conformance/tpcds-pg/*.sql --database paris_tpcds --timeout 600 --set enable_nestloop=off
   node tools/generators/tpcds-pg.mjs --drop
   node tools/generators/examples-tpcds-pg.mjs --record
   node tools/oracles/regress-pg.mjs
   ```
3. Run `node tests/conformance/run.mjs --scoreboard` and commit the case, its golden and the scoreboard together. A
   difference the engine cannot close goes into `LISTED` in `run.mjs` with its reason; none is left unexplained.
