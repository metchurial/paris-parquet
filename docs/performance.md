# Performance

What one engine in one browser tab does as a table grows, in rows and in columns: how long each query takes, how much
of the file it reads, and where it stops. Every number here comes from `tests/bench/stress`, which anyone can run
again, and every answer was checked against counts the generator kept while it wrote the files.

## How it was measured

- **Machine.** Apple M4 (10 cores), 16 GB, macOS 26 (Darwin 25.6); Chromium 153 and WebKit 26.6 under Playwright,
  headless; 2026-11-28.
- **The engine as an app gets it.** `createEngine()` in its own Worker, with its default budget of 512 MB a query. The
  tables are opened through an `https` store from a local server that answers range requests, as an object store
  does. There is no network latency here: a bucket across the internet adds a round trip to each request.
- **The data**, written by `generate.mjs` with the engine's own Parquet writer (Snappy, row groups of 131,072 rows,
  statistics and page index):

  | table | rows | columns |
  |---|---:|---|
  | `orders` | 1 M, 10 M, 100 M (25 MB, 249 MB, 2.5 GB) | `order_id` (in order), `customer_id` (1 to 100,000), `status` (4 values), `amount`, `quantity` (1 to 10), `ordered_at` |
  | `customers` | 100,000 | `customer_id`, `country` (20 values), `tier` (1% `platinum`) |
  | `wide` | 1 M | 10, 50 or 200 random doubles, which compress poorly (70 MB, 351 MB, 1.4 GB) |

- **What a number means.** Time is from the page's call to the answer back on the page, on the first run after the
  tables are opened. Each query ran three times. The median of the three is in the results, and the shape of the
  results is the same. "Read" is what the first run fetched from the file. One query runs at a time, on the engine's
  one Worker.
- **Memory** is the resident memory of all the browser's processes, sampled every 50 ms. A tab with the engine loaded
  and nothing open holds about 280 MB.

## Rows: 1 M to 100 M

A ² marks a query the default budget refused (see [The memory budget](#the-memory-budget)); its time is from a run
with `createEngine({ budget: 2048 * 1024 * 1024 })`.

|  | 1 M rows: Chromium | WebKit | read | 10 M rows: Chromium | WebKit | read | 100 M rows: Chromium | WebKit | read |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| open (footers) | 38 ms | 119 ms | 25 MB file | 40 ms | 85 ms | 249 MB file | 44 ms | 94 ms | 2,485 MB file |
| count | 105 ms | 105 ms | 0 KB | 100 ms | 113 ms | 0 KB | 259 ms | 249 ms | 0 KB |
| filter | 92 ms | 133 ms | 5.4 MB | 673 ms | 995 ms | 53 MB | 6.7 s | 10.1 s | 531 MB |
| point lookup | 9 ms | 13 ms | 1.4 MB | 11 ms | 14 ms | 1.4 MB | 11 ms² | 16 ms² | 1.4 MB |
| group by status (4 groups) | 31 ms | 36 ms | 4.9 MB | 332 ms | 377 ms | 48 MB | 3.5 s | 3.7 s | 483 MB |
| group by customer (100 k groups), top 10 | 73 ms | 83 ms | 9.1 MB | 641 ms | 647 ms | 90 MB | 6.8 s | 6.6 s | 900 MB |
| count distinct | 34 ms | 38 ms | 4.2 MB | 383 ms | 424 ms | 42 MB | 3.9 s | 4.2 s | 416 MB |
| top 10 by amount | 87 ms | 88 ms | 10 MB | 828 ms | 904 ms | 104 MB | 8.1 s | 9.8 s | 1044 MB |
| join customers, group by country | 270 ms | 311 ms | 9.7 MB | 2.1 s² | 1.9 s² | 91 MB | refused | refused |  |
| join customers, 1% of them | 45 ms | 47 ms | 9.6 MB | 530 ms² | 501 ms² | 91 MB | refused | refused |  |
| self-join on order_id, 10% of one side | 139 ms | 151 ms | 13 MB | 1.6 s | 2.0 s | 126 MB | refused | refused |  |

The queries are in `stress.mjs`. The filter is `status = 'refunded' AND quantity >= 8`, and the point lookup is one
`order_id`.

**Opening a table costs its footers and nothing else.** That is 44 ms in Chromium for a 2.5 GB file of 100 M rows,
the same as for 1 M. `count(*)` reads no data at all, because the footers carry the row counts.

**A query that reads a column grows with the rows and with nothing else.**
- Grouping by `status` takes 31 ms, 332 ms and 3.5 s as the table goes from 1 M to 100 M rows: about 29 M rows a
  second.
- It reads only the columns it names: 483 MB of the 2.5 GB file at 100 M rows.
- The same holds for the filter, the distinct count, a grouping into 100,000 groups and a top 10. Each is about ten
  times slower for ten times the rows. Memory grows far more slowly than the rows: the largest of them peaked at
  656 MB, 1.3 GB and 1.5 GB for the whole browser at 1 M, 10 M and 100 M rows.

**A point lookup reads 1.4 MB at every size.** The statistics of each row group rule out all but one. At 100 M rows
the budget check refused it before it ran; with a 2 GB budget it answered in 11 ms.

**A second run is faster.** The filter over 100 M rows took 6.7 s the first time and 4.4 s after.

**Chromium and WebKit are close** on reading and grouping, within about 15%. WebKit is slower on the filter (10.1 s
against 6.7 s at 100 M) and on opening (85 to 119 ms against about 40 ms).

## Columns: 10 to 200

|  | 10 columns: Chromium | WebKit | read | 50 columns: Chromium | WebKit | read | 200 columns: Chromium | WebKit | read |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| open (footers) | 39 ms | 84 ms | 70 MB file | 40 ms | 85 ms | 351 MB file | 43 ms | 86 ms | 1,423 MB file |
| sum of one column | 140 ms | 151 ms | 7.0 MB | 149 ms | 187 ms | 7.0 MB | 148 ms | 183 ms | 7.1 MB |
| sums of ten columns | 259 ms | 233 ms | 70 MB | 259 ms | 248 ms | 70 MB | 304 ms | 261 ms | 71 MB |
| every column, 100 rows | 25 ms | 26 ms | 9.1 MB | 145 ms | 122 ms | 46 MB | 430 ms | 346 ms | 118 MB |
| every column where one is rare | 140 ms | 140 ms | 42 MB | 673 ms | 547 ms | 212 MB | 3.0 s² | 2.8 s² | 863 MB |

**A query costs the columns it names, not the columns the file has.** The sum of one column reads 7 MB and takes about
150 ms whether the file has 10, 50 or 200 columns (70 MB to 1.4 GB). Ten sums read 70 MB at every width.

**`SELECT *` pays for every column.**
- **A few rows:** 100 rows of 200 columns read 118 MB, about one page from each column.
- **A rare filter:** `WHERE c0 > 9999.9` (about ten rows of a million) reads most of the file, 863 MB at 200
  columns. The values are random, so no statistics can rule a page out.

## Joins

A join with the 100,000 customers answers in 270 ms over 1 M orders. Its 1% version, where only `platinum` customers
count, answers in 45 ms. At 10 M orders the default budget refuses both. With 2 GB they answer in 2.1 s and 0.5 s, and
the browser's processes peaked at 3.2 GB in Chromium. A self-join of `orders` on `order_id` answers in 1.6 s at 10 M rows within
the default budget. At 100 M rows every join is refused, even with 2 GB: the estimate is 6 GB for the join with
`customers`, and 3 GB for the self-join.

That is the largest gap this test found:
- **What SQL joins do today.** A join run by SQL holds its whole joined relation in memory before the `GROUP BY` above
  it folds it.
- **What the engine already has.** The key-first join of
  [engine/key-first-execution.md](engine/key-first-execution.md) joins 200 M rows with 5 M in 491 MB, through key
  sketches, a Bloom filter and factorized output. It is what a page's two-file join runs, but the SQL executor does not
  use it yet.

## The memory budget

Each query is sized before it reads anything. The engine refuses a query over its budget, with the reason, rather
than letting the tab run out of memory:

> this statement needs about 1.5 GB (reading orders), over this page's 512 MB memory budget

The test showed where that estimate is cautious beyond need:
- **A scan that keeps its rows** is sized as the whole table, before its `WHERE` and before the row groups that
  statistics rule out. That is why the point lookup over 100 M rows was refused, though it reads 1.4 MB, and the rare
  filter over 200 columns too.
- **A join** is sized as its whole output, even when a `GROUP BY` folds it to 20 rows.

A larger budget is one option away: `createEngine({ budget })`, given to the hooks by `<ParisProvider engine={...}>`.
The budget bounds what one query holds. In this test the largest single-table query at 100 M rows peaked at 1.5 GB for
all the browser's processes, against 280 MB idle.

## Running it

```sh
node tests/bench/stress/generate.mjs                 # 4.8 GB in tests/bench/stress/.data, about 2.5 minutes
node tests/bench/stress/stress.mjs                   # both browsers, about ten minutes; results/stress.json
node tests/bench/stress/stress.mjs --rows 10000000,100000000 --cols 200 --budget 2048 --out stress-2048.json
node tests/bench/stress/report.mjs                   # the tables above, from the two results
```

`--rows`, `--cols`, `--runs`, `--browsers` and `--dir` narrow or move a run. `npm run bench:stress` runs the first,
the second and the fourth.

## What these numbers do not say

- **The network.** A local server answers in microseconds. Over the internet, each request adds its round trip, and
  the engine's parallel reads hide only part of it. The results count the requests of each query.
- **Other machines.** One machine, one query at a time: a slower laptop or a phone will take longer.
- **Real data.** Random values: real columns often compress better and have statistics that rule out more.
