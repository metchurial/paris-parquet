# Cases from PostgreSQL's regression suite

A first set of cases ported from PostgreSQL's own regression tests (`src/test/regress/sql` at tag `REL_18_6`, the
release of the reference container), with answers recorded here from PostgreSQL 18.6, not taken from upstream's
`.out` files. The upstream text is under the PostgreSQL License: see `NOTICE` in this folder.

`node tools/oracles/regress-pg.mjs` writes everything in this folder from the upstream files (fetched from GitHub at the tag)
and records the goldens with `tools/oracles/record-oracle.mjs --postgres` (each file in one psql session of a database made
afresh; see the recorder for the session settings). Run it again to refresh; it is deterministic.

## Files

| file | upstream |
|---|---|
| `select.sql`, `aggregates.sql`, `join.sql`, `window.sql`, `numeric.sql`, `strings.sql`, `case.sql`, `union.sql`, `subselect.sql`, `select_distinct.sql`, `limit.sql`, `with.sql` | the statements of the file of the same name that were kept, each after a comment naming its upstream line |
| `setup/tables.sql.inc` | the tables `test_setup.sql` makes for every test (`char_tbl`, `float8_tbl`, `int2_tbl`, `int4_tbl`, `int8_tbl`, `text_tbl`, `varchar_tbl`, `onek`, `onek2`, `tenk1`, `tenk2`), as temporary tables with their rows written out from `data/onek.data` and `data/tenk.data` |
| `results/*.sql.out` | the answers, recorded from PostgreSQL 18.6 |
| `dropped.tsv` | every statement that was not kept: file, upstream line, reason, its start |

Each file begins with `--IMPORT setup/tables.sql.inc`: the recorder and the runner run
the setup first in the file's own session; the setup's statements are not cases. Its name ends in `.inc` so the
runner does not read it as a file of cases.

## What is kept

Statements that read data: `SELECT`, `WITH`, `VALUES`, `TABLE`, with the `CREATE TABLE`, `INSERT` and `DROP TABLE`
they need. A statement upstream expects to fail is kept, and its golden is PostgreSQL's error (`ERROR:  <SQLSTATE>:
<message>`). Kept statements are upstream's text, with these changes only:

- `CREATE TABLE` becomes `CREATE TEMP TABLE` (and `UNLOGGED` goes); a table already temporary is as written.
- A `COPY ... FROM STDIN` with its rows inline, or `COPY ... FROM :'filename'` of a file in `data/`, becomes `INSERT`
  of the same rows (500 to a statement; values of numeric columns unquoted, every other value a quoted literal, as
  COPY's text input reads it).
- In the setup, columns of type `name` are `text`, and `CREATE TABLE x AS SELECT * FROM y` is a `CREATE TEMP TABLE`
  with y's columns and an `INSERT ... SELECT`.
- Transaction control is dropped, so where upstream's `ROLLBACK` undid a `CREATE TABLE` made since its `BEGIN`, a
  `DROP TABLE IF EXISTS` of that table stands in its place (marked in the file).

## What is dropped, and why

By what the statement is: `EXPLAIN`; server settings (`SET`, `RESET`, `SHOW`); transaction control; DDL beyond
temporary tables (indexes, views, functions, aggregates, operators, types, rules, triggers, `ALTER`, `DROP` of
anything but a table); tables with inheritance, partitions or storage options; writes other than `INSERT`
(`UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, data-modifying `WITH`, `INSERT ... RETURNING`); `SELECT INTO`; row locking;
cursors; prepared statements; maintenance (`ANALYZE`, `VACUUM`, ...); catalogs, `pg_*` functions and `reg*` types;
system columns; server settings or session information read in a query (`current_setting`, `current_user`, ...);
what does not give the same answer twice (`random()`, `now()`, `current_date`, sequences, `TABLESAMPLE`); psql's own
commands (`\d`, `\gset`, `\gexec`, ...) and variables; strings written for `standard_conforming_strings = off`.

By what it did when it ran: a statement that fails only because what it needs was made by a dropped (or failed)
statement, or by another regression file (a table, a function, a type, an operator); an `INSERT` that breaks a key
only because upstream's dropped `TRUNCATE` or `DELETE` made room; a result whose values hold a tab or a line break,
or that has no columns (the golden format can carry neither); more than 1,000 rows; past the 30 s timeout. The run
repeats until nothing more is dropped. The tables of `test_setup.sql` that need inheritance or geometric types
(`person`, `emp`, `student`, `stud_emp`, `road`, `point_tbl`) and its types and functions are not ported.

Because settings and writes are dropped, an answer here can differ from upstream's `.out` for the same text: for
example `aggregates.sql` sets `extra_float_digits = 0` upstream, and the recorder's sessions print the shortest
exact double; a `DELETE` upstream makes before a query is not run here. The answers here are PostgreSQL's own for
the statements as kept, which is what the page is measured against.

## Counts

<!-- counts: written by tools/oracles/regress-pg.mjs -->

4645 upstream statements and psql commands in 12 files: 3004 kept, 1641 dropped. The files hold 3033 statements: the kept ones (a COPY's rows written as INSERTs of up to 500 rows) and 29 `DROP TABLE` standing where a dropped `ROLLBACK` undid a table. The setup file holds 42 statements.

| file | upstream | kept | dropped |
|---|---:|---:|---:|
| select.sql | 87 | 50 | 37 |
| aggregates.sql | 554 | 272 | 282 |
| join.sql | 925 | 420 | 505 |
| window.sql | 402 | 287 | 115 |
| numeric.sql | 1058 | 989 | 69 |
| strings.sql | 507 | 456 | 51 |
| case.sql | 64 | 36 | 28 |
| union.sql | 198 | 90 | 108 |
| subselect.sql | 356 | 160 | 196 |
| select_distinct.sql | 101 | 43 | 58 |
| limit.sql | 85 | 17 | 68 |
| with.sql | 308 | 184 | 124 |
| all | 4645 | 3004 | 1641 |

| why dropped | statements |
|---|---:|
| EXPLAIN | 601 |
| server setting | 227 |
| needs an object made by a statement that is dropped or failed | 128 |
| transaction control | 98 |
| system catalog or pg_* function | 51 |
| data-modifying WITH | 50 |
| DDL: CREATE INDEX | 45 |
| DDL: CREATE FUNCTION | 44 |
| maintenance | 41 |
| cursor | 40 |
| DDL: CREATE VIEW | 38 |
| write other than INSERT | 36 |
| needs an object made by another regression file | 30 |
| table inheritance, partitioning or storage options | 30 |
| not the same answer twice | 28 |
| result without columns | 17 |
| DDL: CREATE AGGREGATE | 15 |
| DDL: ALTER TABLE | 14 |
| DDL: CREATE RULE | 14 |
| DDL: DROP FUNCTION | 11 |
| row locking | 9 |
| written for standard_conforming_strings = off | 8 |
| DDL: DROP VIEW | 7 |
| DDL: CREATE TYPE | 6 |
| DDL: DROP INDEX | 6 |
| psql command \d+ | 6 |
| needs an operator made by a dropped CREATE OPERATOR | 4 |
| prepared statement | 4 |
| DDL: ALTER FUNCTION | 3 |
| DDL: CREATE OPERATOR | 3 |
| DDL: CREATE TRIGGER | 3 |
| DDL: DROP RULE | 3 |
| DDL: DROP TRIGGER | 3 |
| breaks a key of emp1, whose dropped write (UPDATE, DELETE, TRUNCATE) upstream made room | 2 |
| DDL: CREATE DOMAIN | 2 |
| DDL: CREATE SEQUENCE | 2 |
| DDL: DROP TYPE | 2 |
| psql command \pset | 2 |
| psql command \sv | 2 |
| table inheritance | 2 |
| a value with a tab or a line break | 1 |
| DDL: CREATE STATISTICS | 1 |
| psql command \d | 1 |
| system column | 1 |

<!-- end of counts -->
