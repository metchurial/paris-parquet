# Aggregation on codes and in arenas, end to end

`node tests/bench/kernels/aggregate-e2e.mjs APP.html agg-10m.parquet LABEL OUT.json chromium|webkit fresh`, from file://,
each statement typed into the SQL box and run with Run in a browser of its own (the file open, its cards counted).
File: `tools/generators/mixed-fixture.py --only id,cat_i_000,cat_s_000,cat_s_003,hi_s_000,metric_f_000,metric_f_001,count_l_000,money_d_000,day_d_000,sparse_005,flag_b_000`,
10,000,000 rows, 12 columns, 20 row groups, 190 MB. Apple M4, 16 GB. Default budget: 2,048 MB (Chromium), 1,536 MB
(WebKit). Before is cac76b2 (the JS fold: string keys in a Map, hash slices doubling); after is
the build with the aggregate kernels. Peak: macOS physical footprint of the browser's processes (Chromium only; the page with the file open
was 330 to 480 MB of it). Every answer's digest is the same before and after, and equal to DuckDB's
(`tools/generators/aggregate-duckdb.py`, cells to 12 significant digits).

| browser | statement | before ms | after ms | speedup | before peak MB | after peak MB | same answer |
|---|---|---:|---:|---:|---:|---:|---|
| chromium | SELECT id, COUNT(*), SUM(metric_f_000) FROM T GROUP BY id | 61185 | 2700 | 22.7x | 3838 | 1860 | yes |
| chromium | SELECT COUNT(DISTINCT hi_s_000), COUNT(*) FROM T | 6120 | 1729 | 3.5x | 987 | 994 | yes |
| chromium | SELECT cat_s_000, COUNT(*), AVG(metric_f_000), STDDEV_SAMP(metric_f_001), MIN(metric_f_000), MAX(count_l_000), SUM(count_l_000) FROM T GROUP BY cat_s_000 | 1541 | 680 | 2.3x | 479 | 451 | yes |
| chromium | SELECT cat_i_000, cat_s_003, COUNT(*), SUM(money_d_000), AVG(count_l_000) FROM T GROUP BY cat_i_000, cat_s_003 | 3116 | 910 | 3.4x | 548 | 450 | yes |
| chromium | SELECT sparse_005, COUNT(*), COUNT(sparse_005), COUNT(DISTINCT cat_s_000), MIN(day_d_000), MAX(hi_s_000) FROM T GROUP BY sparse_005 | 2469 | 1022 | 2.4x | 463 | 480 | yes |
| chromium | SELECT count_l_000, COUNT(DISTINCT cat_i_000), VAR_SAMP(metric_f_000) FROM T WHERE metric_f_000 < 500 GROUP BY count_l_000 | 865 | 564 | 1.5x | 424 | 509 | yes |
| chromium | SELECT COUNT(*), SUM(count_l_000), AVG(metric_f_001), MIN(hi_s_000), MAX(hi_s_000) FROM T | 2223 | 831 | 2.7x | 457 | 478 | yes |
| chromium | SELECT hi_s_000, COUNT(*) FROM T GROUP BY hi_s_000 | 50108 | 5819 | 8.6x | 3673 | 1560 | yes |
| webkit | SELECT id, COUNT(*), SUM(metric_f_000) FROM T GROUP BY id | 96927 | 4774 | 20.3x | - | - | yes |
| webkit | SELECT COUNT(DISTINCT hi_s_000), COUNT(*) FROM T | 5721 | 1727 | 3.3x | - | - | yes |
| webkit | SELECT cat_s_000, COUNT(*), AVG(metric_f_000), STDDEV_SAMP(metric_f_001), MIN(metric_f_000), MAX(count_l_000), SUM(count_l_000) FROM T GROUP BY cat_s_000 | 1281 | 601 | 2.1x | - | - | yes |
| webkit | SELECT cat_i_000, cat_s_003, COUNT(*), SUM(money_d_000), AVG(count_l_000) FROM T GROUP BY cat_i_000, cat_s_003 | 3387 | 800 | 4.2x | - | - | yes |
| webkit | SELECT sparse_005, COUNT(*), COUNT(sparse_005), COUNT(DISTINCT cat_s_000), MIN(day_d_000), MAX(hi_s_000) FROM T GROUP BY sparse_005 | 2420 | 903 | 2.7x | - | - | yes |
| webkit | SELECT count_l_000, COUNT(DISTINCT cat_i_000), VAR_SAMP(metric_f_000) FROM T WHERE metric_f_000 < 500 GROUP BY count_l_000 | 612 | 456 | 1.3x | - | - | yes |
| webkit | SELECT COUNT(*), SUM(count_l_000), AVG(metric_f_001), MIN(hi_s_000), MAX(hi_s_000) FROM T | 1920 | 662 | 2.9x | - | - | yes |
| webkit | SELECT hi_s_000, COUNT(*) FROM T GROUP BY hi_s_000 | 80754 | 8752 | 9.2x | - | - | yes |

Where the time goes for `GROUP BY id` (10 M groups) after: the whole-file aggregate (read 20 row groups of two columns,
fold, read the answer back) takes 0.6 to 0.8 s in both browsers; the rest is the page showing a 10 M-row answer
(`runQuery` copies every column of the kept answer, then `setView`), 1.1 s again on its own in WebKit.

## The result view

In the after build, the kernels' answer is read back as column batches (typed arrays copied out of the arena) and shown through the
same reader a file's columns use, so a value is made only for a row on screen; `runQuery` orders it by an index and
limits it by a count instead of copying it; the cards are drawn from its first 100,000 rows and the rest is counted in
the background. Same file and statements, `fresh`, both builds on one machine on the same day (a busy one: load average
about 30, so every figure is slower than the table above).

| browser | statement | before ms | after ms | before peak MB | after peak MB | same answer |
|---|---|---:|---:|---:|---:|---|
| chromium | `GROUP BY id` (10 M groups) | 3140 | 680 | 1835 | 1075 | yes |
| chromium | `GROUP BY hi_s_000` (9,988,352 groups) | 5121 | 2434 | 1544 | 1174 | yes |
| webkit | `GROUP BY id` | 3507 | 1382 | - | - | yes |
| webkit | `GROUP BY hi_s_000` | 7925 | 3471 | - | - | yes |

These times run to the page being idle, which includes reading the browsing table back after the run. The answer
itself: from the end of the fold to its first page on screen took 1.0 s (Chromium) and 1.7 s (WebKit) before, of which
0.3 s reading the answer back into JS arrays and the rest `runQuery`'s copy and the cards over all 10 M rows, done
twice; it takes 0.13 to 0.16 s (Chromium) and 0.12 to 0.15 s (WebKit) after, timed inside the page. From the click to the
first page (`GROUP BY id`, three runs each, the busy machine): Chromium 1.77 s before, 0.71 s after; WebKit 2.26 s
before, 1.17 s after, of which the fold is 0.35 to 0.7 s. The other six statements' answers are a few rows and did not
change.

Phase K at smaller budgets (Chromium):

| budget | statement | outcome |
|---:|---|---|
| 700 MB | GROUP BY id | the one pass filled its arena; phase K (0.35 s) estimated 9,979,420 groups, 5 exact group slices, 3.8 s, same answer |
| 300 MB | COUNT(DISTINCT hi_s_000) | phase K (0.5 s), 5 value slices, 3.8 s, same answer |
| 120 MB | COUNT(DISTINCT hi_s_000) | 27 value slices, 11.5 s, same answer |
| 300 MB | GROUP BY id | refused before any slice: about 9,979,420 groups, 609 MB of totals and a 457 MB answer, over the budget |

## The SQL executor

The same answers through the SQL executor rather than the builder: `aggregate-e2e.mjs ... executor fresh` runs each
statement as a CTE's body (`WITH q AS (...) SELECT * FROM q`), and adds HAVING with an ORDER BY of all 10 M groups
(statement 8) and an ORDER BY with LIMIT 100 (statement 9). In the before build, the executor turned each group's state into a JS
value through the aggregate's `result`, and its select list, HAVING, ORDER BY and LIMIT copied every row into JS
arrays. After, the state is read back as column batches and those operators pass them on: an item that reads a column
as it is takes its rows, and HAVING, ORDER BY and LIMIT pick rows by an index over them. Before is abea055,
after is the build with the batch operators, on one machine on the same day with a load average of 30 to 85 (other work running), so the
times scatter far more than the footprints. Every answer has the same digest before and after.

Peak footprint of Chromium's processes, median of three fresh runs each (the page with the file open is 370 to 490 MB of it):

| statement | before MB | after MB |
|---|---:|---:|
| `GROUP BY id` (10 M groups) | 1,827 | 1,167 |
| `GROUP BY hi_s_000` (9,988,352 groups) | 1,954 | 1,156 |
| `GROUP BY id HAVING COUNT(*) > 0 ORDER BY s DESC` | 2,310 | 1,582 |
| `GROUP BY id ORDER BY s DESC LIMIT 100` | 1,614 | 1,324 |

Inside the page, from the executor's own report (one run each, load average 30): from the end of the fold to the
answer of `GROUP BY id`, reading the state back and making the select list, took 2.8 s (Chromium) and 3.0 s (WebKit)
before, and takes 0.47 s and 0.37 s after. The HAVING and ORDER BY statement took 14.3 s and 14.7 s before, 9.0 s and
11.5 s after; most of it is the sort itself (6.8 s and 8.7 s), a JS comparator over 10 M row numbers, which the
order kernels did not run for the executor in that build. Click to idle (first run, both browsers fresh per statement):

| browser | statement | before ms | after ms |
|---|---|---:|---:|
| chromium | `GROUP BY id` | 4,354 | 3,519 |
| chromium | `GROUP BY hi_s_000` | 4,073 | 3,541 |
| chromium | HAVING, ORDER BY | 10,844 | 11,025 |
| chromium | ORDER BY, LIMIT 100 | 2,951 | 3,469 |
| webkit | `GROUP BY id` | 5,166 | 2,360 |
| webkit | `GROUP BY hi_s_000` | 5,555 | 2,524 |
| webkit | HAVING, ORDER BY | 12,960 | 8,867 |
| webkit | ORDER BY, LIMIT 100 | 6,688 | 1,912 |

The Chromium "after" run met a burst of load: its small statements, whose answers did not change, took two to four
times what they took in the "before" run. An exact AVG over 10 M groups ordered for a top 10 (`AVG(count_l_000)`,
numeric) took 10.3 s before and 8.2 s after (Chromium): each average is worked out in BigInt when its row is first read
and kept, as a sort reads it many times.

## The SQL executor's ORDER BY in the order kernels

The executor's sort runs in the order kernels (`order_sort`): each ORDER BY key becomes one 64-bit word per row
whose unsigned order is the key's (a double's bits made to sort as integers, text its rank among the call's texts,
NULL below or above every value), and the rows are sorted by those words a byte at a time, last key first. The JS
comparator (`rxComparator`) stays the oracle and still sorts what the kernels do not take (numeric, booleans,
intervals, arrays, an integer past 2^53, text JS reads differently from its bytes) and anything under 8,192 rows.
A top-N of a few rows (k under a quarter of the rows) stays JS's heap: measured against the kernel's heap over the same
rows it was as fast or faster in both browsers (top 100 of 10 M doubles: Chromium 114 ms JS, 81 ms kernel; WebKit 79
and 76 ms; of 1 M texts: Chromium 16 and 29 ms, WebKit 17 and 63 ms), and it holds no copy of the column.

`aggregate-e2e.mjs ... executor fresh only=8,9`, the 10 M-row file above (named t.parquet), one machine with a load
average of 9 to 27 (other work running). Before is b8e1cee, after the build with `order_sort`, run alternately, three
fresh browsers each; medians. Peak is the browsers' physical footprint (WebKit's processes included). Every
answer has the same digest, and the same digest taken in the answer's own order (`ordered`), before and after.

| browser | statement | before ms | after ms | before peak MB | after peak MB |
|---|---|---:|---:|---:|---:|
| chromium | HAVING, ORDER BY (statement 8) | 8,508 | 2,354 | 1,490 | 1,414 |
| chromium | ORDER BY, LIMIT 100 (statement 9) | 1,544 | 1,760 | 1,301 | 1,336 |
| webkit | HAVING, ORDER BY (statement 8) | 8,601 | 2,212 | 1,979 | 2,193 |
| webkit | ORDER BY, LIMIT 100 (statement 9) | 1,526 | 2,079 | 1,466 | 1,541 |

Statement 9 runs the same code before and after (the JS heap); alternating the two builds four more times in Chromium
gave 2,043 ms after and 2,133 ms before (medians), so its difference above is the load. WebKit's peak for statement 8
is about 210 MB higher: the sort's arena holds the staged key, the row numbers and their words twice (24 bytes a row,
240 MB for 10 M rows) until the run ends, where JavaScriptCore's sort held less; Chromium's is lower.

The sort alone, rows read from an index over a batch as the executor holds them after HAVING (one ranker reused, so
an instance's opening, 0.04 ms in Chromium and 0.8 ms in WebKit, is not in these):

| browser | keys | 8,192 rows | 65,536 | 1 M |
|---|---|---|---|---|
| chromium | doubles | 0.12 ms (JS 1.97) | 0.80 ms (JS 20.8) | 22.6 ms (JS 453) |
| chromium | text | 0.28 ms (JS 2.62) | 2.50 ms (JS 28.9) | 52.9 ms (JS 915) |
| webkit | doubles | 0.13 ms (JS 1.71) | 1.33 ms (JS 17.3) | 29 ms (JS 325) |
| webkit | text | 0.29 ms (JS 2.46) | 3.33 ms (JS 32.3) | 69 ms (JS 1,122) |

Two measurements shaped the text path. Ranking a call's texts with a merge sort over indexes took 1.2 s for 1 M random
texts (each compare two cache misses); sorting them by their first eight bytes as words with the same radix sort, and
only runs that share those by their bytes, takes 56 ms. Staging 1 M JS strings with a TextEncoder call each took about
500 ms; writing an ASCII string's char codes straight into its view takes 57 ms (that staging is shared with the
aggregation and join kernels, which gain the same). Doubles from JS values are written straight into the arena
too, so a column of millions is not held twice while it is staged.
