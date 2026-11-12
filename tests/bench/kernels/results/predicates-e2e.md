# Predicates on encoded data, end to end in the browser

`node tests/bench/kernels/predicates-e2e.mjs APP.html FILE.parquet LABEL OUT.json chromium|webkit`, from file://, headless
Chromium 153.0.8010.12 and WebKit 26.6 (Playwright 1.63), Apple M4 (16 GB). Before = 0123e4b (the
PostgreSQL-only engine, with column batches); after = the same with the predicate kernels. The files are
`tools/generators/mixed-fixture.py`'s 2 M- and 10 M-row stress files (42 columns, zstd, 500,000 rows per row group; not committed).

- held: the three WHERE columns of every row are loaded into a table, then the builder's WHERE runs over them
  (before: compileFilter's closure per row; after: the predicate program in the kernels). Median of 7.
- SQL: the statement through the page's own SQL box (the executor, PostgreSQL's rules). Median of 3. "refused" is
  the page's memory refusal before reading (`SELECT *` of 10 M rows), the same before and after.
- answer: the matching rows (held) or a digest of every cell of the result (SQL), before against after.

| browser | file | step | before ms | after ms | speedup | answer |
|---|---|---|---:|---:|---:|---|
| chromium | mixed-2m | load the 3 WHERE columns | 52 | 39 | 1.3x | n/a |
| chromium | mixed-2m | held: sparse_005 = 'alpha' (dictionary, 1.2%) | 20.9 | 1.1 | 19.0x | same |
| chromium | mixed-2m | held: cat_s_003 = 'country-03' (dictionary, 7.7%) | 26.1 | 1.6 | 16.3x | same |
| chromium | mixed-2m | held: metric_f_000 < 10 (1%) | 19.9 | 2 | 9.9x | same |
| chromium | mixed-2m | held: metric_f_000 < 500 (50%) | 33.6 | 3.7 | 9.1x | same |
| chromium | mixed-2m | held: sparse_005 = 'alpha' AND metric_f_000 < 500 | 27.5 | 2.1 | 13.1x | same |
| chromium | mixed-2m | SELECT COUNT(*) FROM T WHERE sparse_005 = 'alpha' | 63.7 | 31.1 | 2.0x | same |
| chromium | mixed-2m | SELECT * FROM T WHERE sparse_005 = 'alpha' | 464.6 | 330.2 | 1.4x | same |
| chromium | mixed-2m | SELECT id, hi_s_000, metric_f_001 FROM T WHERE sparse_005 = 'alpha' | 107.8 | 88.3 | 1.2x | same |
| chromium | mixed-2m | SELECT COUNT(*), AVG(metric_f_001) FROM T WHERE metric_f_000 < 10 | 66.3 | 36.7 | 1.8x | same |
| chromium | mixed-2m | SELECT id, metric_f_000, cat_s_000 FROM T WHERE metric_f_000 BETWEEN 100 AND 199.99 | 163.5 | 91 | 1.8x | same |
| chromium | mixed-2m | SELECT cat_s_000, COUNT(*) FROM T WHERE cat_s_003 = 'country-03' AND metric_f_000 < 500 GROUP BY cat_s_000 | 107.7 | 41.9 | 2.6x | same |
| chromium | mixed-2m | SELECT id, cat_s_001 FROM T WHERE cat_s_003 IN ('country-03', 'country-07') OR sparse_005 IS NULL LIMIT 20 | 13.5 | 14.1 | 1.0x | same |
| chromium | mixed-2m | SELECT COUNT(*) FROM T WHERE hi_s_000 LIKE 'ab%' | 151.2 | 65.2 | 2.3x | same |
| chromium | mixed-10m | load the 3 WHERE columns | 1232 | 783 | 1.6x | n/a |
| chromium | mixed-10m | held: sparse_005 = 'alpha' (dictionary, 1.2%) | 103.3 | 4.8 | 21.5x | same |
| chromium | mixed-10m | held: cat_s_003 = 'country-03' (dictionary, 7.7%) | 128.9 | 8 | 16.1x | same |
| chromium | mixed-10m | held: metric_f_000 < 10 (1%) | 94.9 | 8.3 | 11.4x | same |
| chromium | mixed-10m | held: metric_f_000 < 500 (50%) | 166.6 | 17.9 | 9.3x | same |
| chromium | mixed-10m | held: sparse_005 = 'alpha' AND metric_f_000 < 500 | 128.9 | 9.7 | 13.3x | same |
| chromium | mixed-10m | SELECT COUNT(*) FROM T WHERE sparse_005 = 'alpha' | 216.2 | 110.8 | 2.0x | same |
| chromium | mixed-10m | SELECT * FROM T WHERE sparse_005 = 'alpha' | refused | refused | n/a | same |
| chromium | mixed-10m | SELECT id, hi_s_000, metric_f_001 FROM T WHERE sparse_005 = 'alpha' | 411.6 | 361.7 | 1.1x | same |
| chromium | mixed-10m | SELECT COUNT(*), AVG(metric_f_001) FROM T WHERE metric_f_000 < 10 | 275.2 | 112.7 | 2.4x | same |
| chromium | mixed-10m | SELECT id, metric_f_000, cat_s_000 FROM T WHERE metric_f_000 BETWEEN 100 AND 199.99 | 773.7 | 372.6 | 2.1x | same |
| chromium | mixed-10m | SELECT cat_s_000, COUNT(*) FROM T WHERE cat_s_003 = 'country-03' AND metric_f_000 < 500 GROUP BY cat_s_000 | 510.5 | 153.3 | 3.3x | same |
| chromium | mixed-10m | SELECT id, cat_s_001 FROM T WHERE cat_s_003 IN ('country-03', 'country-07') OR sparse_005 IS NULL LIMIT 20 | 22.1 | 16.5 | 1.3x | same |
| chromium | mixed-10m | SELECT COUNT(*) FROM T WHERE hi_s_000 LIKE 'ab%' | 759.8 | 302 | 2.5x | same |
| webkit | mixed-2m | load the 3 WHERE columns | 138 | 123 | 1.1x | n/a |
| webkit | mixed-2m | held: sparse_005 = 'alpha' (dictionary, 1.2%) | 20 | 1 | 20.0x | same |
| webkit | mixed-2m | held: cat_s_003 = 'country-03' (dictionary, 7.7%) | 21 | 1 | 21.0x | same |
| webkit | mixed-2m | held: metric_f_000 < 10 (1%) | 16 | 2 | 8.0x | same |
| webkit | mixed-2m | held: metric_f_000 < 500 (50%) | 28 | 2 | 14.0x | same |
| webkit | mixed-2m | held: sparse_005 = 'alpha' AND metric_f_000 < 500 | 22 | 2 | 11.0x | same |
| webkit | mixed-2m | SELECT COUNT(*) FROM T WHERE sparse_005 = 'alpha' | 70 | 49 | 1.4x | same |
| webkit | mixed-2m | SELECT * FROM T WHERE sparse_005 = 'alpha' | 419 | 365 | 1.1x | same |
| webkit | mixed-2m | SELECT id, hi_s_000, metric_f_001 FROM T WHERE sparse_005 = 'alpha' | 111 | 104 | 1.1x | same |
| webkit | mixed-2m | SELECT COUNT(*), AVG(metric_f_001) FROM T WHERE metric_f_000 < 10 | 102 | 43 | 2.4x | same |
| webkit | mixed-2m | SELECT id, metric_f_000, cat_s_000 FROM T WHERE metric_f_000 BETWEEN 100 AND 199.99 | 214 | 102 | 2.1x | same |
| webkit | mixed-2m | SELECT cat_s_000, COUNT(*) FROM T WHERE cat_s_003 = 'country-03' AND metric_f_000 < 500 GROUP BY cat_s_000 | 111 | 55 | 2.0x | same |
| webkit | mixed-2m | SELECT id, cat_s_001 FROM T WHERE cat_s_003 IN ('country-03', 'country-07') OR sparse_005 IS NULL LIMIT 20 | 29 | 27 | 1.1x | same |
| webkit | mixed-2m | SELECT COUNT(*) FROM T WHERE hi_s_000 LIKE 'ab%' | 252 | 70 | 3.6x | same |
| webkit | mixed-10m | load the 3 WHERE columns | 506 | 625 | 0.8x | n/a |
| webkit | mixed-10m | held: sparse_005 = 'alpha' (dictionary, 1.2%) | 97 | 4 | 24.3x | same |
| webkit | mixed-10m | held: cat_s_003 = 'country-03' (dictionary, 7.7%) | 107 | 7 | 15.3x | same |
| webkit | mixed-10m | held: metric_f_000 < 10 (1%) | 79 | 7 | 11.3x | same |
| webkit | mixed-10m | held: metric_f_000 < 500 (50%) | 135 | 11 | 12.3x | same |
| webkit | mixed-10m | held: sparse_005 = 'alpha' AND metric_f_000 < 500 | 105 | 8 | 13.1x | same |
| webkit | mixed-10m | SELECT COUNT(*) FROM T WHERE sparse_005 = 'alpha' | 241 | 131 | 1.8x | same |
| webkit | mixed-10m | SELECT * FROM T WHERE sparse_005 = 'alpha' | refused | refused | n/a | same |
| webkit | mixed-10m | SELECT id, hi_s_000, metric_f_001 FROM T WHERE sparse_005 = 'alpha' | 405 | 347 | 1.2x | same |
| webkit | mixed-10m | SELECT COUNT(*), AVG(metric_f_001) FROM T WHERE metric_f_000 < 10 | 401 | 120 | 3.3x | same |
| webkit | mixed-10m | SELECT id, metric_f_000, cat_s_000 FROM T WHERE metric_f_000 BETWEEN 100 AND 199.99 | 931 | 368 | 2.5x | same |
| webkit | mixed-10m | SELECT cat_s_000, COUNT(*) FROM T WHERE cat_s_003 = 'country-03' AND metric_f_000 < 500 GROUP BY cat_s_000 | 459 | 166 | 2.8x | same |
| webkit | mixed-10m | SELECT id, cat_s_001 FROM T WHERE cat_s_003 IN ('country-03', 'country-07') OR sparse_005 IS NULL LIMIT 20 | 36 | 32 | 1.1x | same |
| webkit | mixed-10m | SELECT COUNT(*) FROM T WHERE hi_s_000 LIKE 'ab%' | 1123 | 288 | 3.9x | same |

Where it is not faster, said plainly: a SQL statement still decompresses every page of the columns it reads, and
decodes the WHERE's columns whole, so the end-to-end gain is 1.1x to 3.9x where the WHERE alone is 8x to 24x faster.
`... IN (...) OR sparse_005 IS NULL LIMIT 20` is even (13.5 vs 14.1 ms in Chromium on 2 M rows): it stops in the first
row group either way. Loading the WHERE columns of 10 M rows in WebKit was slower (506 vs 625 ms; the same step is
faster in Chromium and on 2 M rows in both).
