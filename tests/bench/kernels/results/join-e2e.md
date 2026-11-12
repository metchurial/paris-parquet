# The key-first join end to end

Measured through the page's two-file join from `file://`, a fresh browser per run, Apple M4. Time is from the
click on Run join to the first page on screen with the result's exact total; "next page" is one Load more (20,000 rows).
Peak is macOS physical footprint over the browser's processes (Chromium only; "opened" is the page with A open before
the join). "Join bytes" is what the join itself held at its peak (key table arena, Bloom filter, row ids by key,
matched bitmaps), from its report. Files from `tools/generators/join-fixture.py`.

## The issue's shapes, at the issue's scale

| join | browser | budget | first page | of it, the join | next page | peak MB (opened) | join bytes | result |
|---|---|---:|---:|---:|---:|---:|---:|---|
| 200 M x 5 M, 5% survive (`survivors`) | Chromium | 2,048 MB (default) | 15.2 s | 10.7 s | 5.1 s | 844 (421) | 491 MB | 9,995,219 rows |
| same | WebKit | 1,536 MB (default) | 13.7 s | 9.9 s | 3.2 s | - | 491 MB | 9,995,219 rows |
| same | Chromium | 512 MB | 42.1 s | 37.7 s (phase K 0.25 s, 4 slices) | 6.1 s | 761 (417) | 314 MB | 9,995,219 rows |
| 1 M x 1 M over 1,000 keys (`m2m`) | Chromium | 2,048 MB | 0.44 s | 0.09 s | 1.3 s | 311 (292) | 19 MB | 1,000,000,000 rows |
| same | WebKit | 1,536 MB | 0.19 s | 0.10 s | 0.06 s | - | 19 MB | 1,000,000,000 rows |

DuckDB 1.5.5 (native, all cores) over the same files: `count(*)` of the 200 M x 5 M join is 9,995,219 (0.44 s) and of
the many-to-many join 1,000,000,000 (0.99 s); the page's exact totals are the same. Every row of every first page has
equal keys on both sides (checked in the page), and the differential check (`tests/integration/check-joins.mjs`)
compares whole results with DuckDB's row by row.

- Predicate transfer. The 5 M keys' Bloom filter (6 MB, ten bits a key) let 12,403,472 of the 200 M rows through:
  the 10.0 M that survive and 2.4 M false positives (1.2% of the rest). Only those are looked up. In the many-to-many
  join every row has a partner: the filter kept all of its first 262,144 rows and was dropped (LIP).
- Row groups. The survivors' keys are spread over every row group, so statistics rule none out (191 of 191 read):
  the filter does the work here. With 256 keys or fewer, each key is tested against every row group's min and max and
  its Parquet Bloom filter.
- Phase K. At 512 MB the 5 M keys did not fit the key table's share (40%): the keys alone were sketched (0.25 s),
  packed into 4 slices, and each slice read both sides' key columns again. Same answer, 2.8x the time, 36% less held.
- Where the time goes. In the 200 M join, 10 s is reading and decoding 200 M keys from a 1.7 GB file and testing
  them, single-threaded; the rest of the first page (4.5 s) and the next page are fetching 20,000 rows scattered over
  all 191 row groups, since a page is in key order and the keys are spread. The many-to-many page is 20 rows of A
  against 1,000 rows of B: two reads.

## The JavaScript join (`joinOff`)

| join | browser | first page | peak MB (opened) | result |
|---|---|---:|---:|---|
| 20 M x 500 k, 5% survive | Chromium, JS join | 172.9 s | 484 (317) | 1,000,548 rows, held whole |
| same | Chromium, key first | 1.7 s (join 0.95 s) | 398 (338) | 1,000,548 rows, first 20,000 shown |
| 200 M x 5 M, 5% survive | Chromium, JS join | - | - | the page was closed under it (the renderer did not survive) |
| 1 M x 1 M over 1,000 keys | Chromium, JS join | 0.09 s | 274 (296) | refused: "the join would produce 1,000,000,000 rows of 5 columns, about 75 GB once decoded" |

## Pages in the larger side's order, any page, SQL joins

The 200 M x 5 M join (`survivors`), default budget, the same day for both builds on a busy machine (load average about
30, so every time here is slower than the table above). Before pages in key order; after pages in the larger side's row order. "After the
join" is the first page's time less the join's own (its report's `ms`): fetching the page's rows.

| browser | after the join, before | after | next page (Load more), before | after |
|---|---:|---:|---:|---:|
| Chromium | 8.4 s | 1.7 s | 9.5 s | 3.9 s |
| WebKit | 11.5 s | 0.56 s | 9.8 s | 0.2 s |

A page in key order took rows from all 191 row groups of the larger file; in its own row order it takes them from one or
two. The pager counts every row of the result (99,953 pages of 100) and a jump reads that page alone: to pages
24,988, 49,977 and 99,853, 29 to 38 ms in Chromium and 66 to 108 ms in WebKit. In the before build, the grid reached only the rows
loaded.

COUNT(*), SUM and AVG over the result in the builder are answered over the factors (before: "0 groups from 0 rows"). On
20 M x 500 k, `COUNT(*), SUM(v), SUM(w), AVG(w), COUNT(id)` took 1.3 s in Chromium and equals DuckDB's
(1,000,548 | 499,793,809 | 499,996,585 | 499.72273694 | 1,000,548).

An SQL join of two files, `SELECT COUNT(*), SUM(l.v), SUM(s.w) FROM large l JOIN small s ON l.k = s.k` over 20 M x 500 k:
16.2 to 19.3 s before, 3.0 s after in Chromium; 16.8 s before, 7.0 s after in WebKit, the same answer. The other side's
keys' Bloom filter is tested against each row group's key columns in the kernels, and only the rows it passes are asked
the exact key set.
