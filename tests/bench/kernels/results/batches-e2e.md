# Column batches end to end: open, load all, aggregate (Chromium, file://)

`node tests/bench/kernels/batches-e2e.mjs APP FILE LABEL OUT [open]`. Chromium 153 headless, Apple M4 (10 cores, 16 GB), macOS physical footprint over all of the browser's processes, sampled every 100 ms; "held" is after a forced GC. Before is the build with the codec kernels only; after adds the column batches.

Files: `mixed-2m` and `mixed-10m` (`python3 tools/generators/mixed-fixture.py OUT ROWS [ROWS_PER_GROUP]`: 2 M rows with 500 k per group, 10 M with 1 M), 42 columns from `tools/generators/big-fixture.py`'s kinds (id, ts, 4 int32 and 4 text columns with dictionaries, 3 near-unique plain text, 8 doubles, 5 int64 counts, 3 float32, 3 booleans, 2 decimal(12,2), 2 dates, 6 mostly-null columns of int, double and text), zstd, 500 k and 1 M rows per row group (0.13 GB and 0.60 GB). Not committed.

Steps: open = the file picked, first screen, and the summary cards counted over the whole file in the background (every column, every row group); load all = every row of every column into a table; aggregate = a GROUP BY with COUNT, AVG, STD, MIN, MAX, SUM of int64 and of a decimal, COUNT(DISTINCT) of near-unique text, plus a numeric filter and a LIKE over every row. The answers are identical before and after.

| build | step | ms | peak MB | held MB | JS heap MB | wasm MB |
|---|---|---:|---:|---:|---:|---:|
| 2 M rows, before | open | 11,670 | 1,910 | 1,028 | 11 | 0 |
| 2 M rows, before | load all | 4,719 | 3,880 | 2,973 | 343 | 0 |
| 2 M rows, before | aggregate | 1,214 | 3,038 | 2,984 | 343 | 0 |
| 2 M rows, after | open | 4,747 | 652 | 413 | 5 | 5 |
| 2 M rows, after | load all | 394 | 1,070 | 989 | 51 | 5 |
| 2 M rows, after | aggregate | 1,273 | 1,081 | 1,025 | 51 | 5 |
| 10 M rows, before | open | 55,133 | 2,028 | 1,131 | 11 | 0 |
| 10 M rows, after | open | 20,266 | 712 | 451 | 5 | 5 |
| 10 M rows, after (all steps) | open | 20,599 | 643 | 451 | 5 | 5 |
| 10 M rows, after (all steps) | load all | 1,301 | 3,237 | 3,186 | 234 | 5 |
| 10 M rows, after (all steps) | aggregate | 6,971 | 3,778 | 3,354 | 234 | 5 |

Load all on 10 M rows was not run on the build before: at 2 M rows it already held 3.0 GB (about 15 GB at 10 M).
