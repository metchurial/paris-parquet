# Order kernels, end to end in the browser

`node tests/bench/kernels/order-e2e.mjs APP.html FILE.parquet LABEL [OUT.json] chromium|webkit [only=N] [scroll]`, from
file://, headless Chromium 153 and WebKit 26.6 (Playwright 1.63), Apple M4 (16 GB). Before = dfe9913; after = the build
with the order kernels. The file is `tools/generators/mixed-fixture.py`'s 10 M-row stress file (42 columns, zstd, 20 row groups of
500,000 rows, 625 MB; not committed). `hi_s_*` is near-unique text (a dictionary for the first ~87,000 values of each
chunk, then plain), `cat_s_*` dictionary text of 4 to 13 values.

The machine ran other jobs throughout (load average 23 to 60 on 10 cores), so wall times swing by 2x and
more from run to run. Each statement runs in a fresh page after the file is open and its cards are counted, before
and after interleaved; the tables give medians, and every answer (a digest of the rows on screen, in order) is the
same before and after.

## Top 100 by a string column (the done-when)

Wall time from Run to the answer on screen, five runs each, load average about 35:

| browser | statement | before ms | after ms | speedup |
|---|---|---:|---:|---:|
| chromium | `ORDER BY hi_s_000 LIMIT 100` | 3399 (2837 to 4854) | 741 (527 to 1178) | 4.6x (best of five 5.4x) |
| webkit | `ORDER BY hi_s_000 LIMIT 100` | 2775 (2617 to 4153) | 463 (354 to 935) | 6.0x |
| chromium | `ORDER BY cat_s_003 DESC LIMIT 100` | 2216 | 70 | 32x |
| webkit | `ORDER BY cat_s_003 DESC LIMIT 100` | 1471 | 189 | 7.8x |

Inside the page (the plan line's own timer, phase 1 and phase 2, one run each at a quieter moment): `hi_s_000` 2,175 ms
before (phase 1 1,633 ms, of which ranking in JS 1,243 ms; phase 2 540 ms) and 280 to 526 ms after.

CPU seconds the browser used (every process: the page, its workers, the GPU and network processes), medians of two or
three runs at load average about 50, where wall times are not worth reading:

| browser | statement | before | after | ratio |
|---|---|---:|---:|---:|
| chromium | `ORDER BY hi_s_000 LIMIT 100` | 3.9 s | 1.1 s | 3.5x |
| chromium | `ORDER BY hi_s_001 DESC LIMIT 100` | 3.9 s | 0.9 s | 4.1x |
| chromium | `ORDER BY cat_s_003 DESC LIMIT 100` | 2.2 s | 0.14 s | 16x |
| chromium | `ORDER BY metric_f_001, hi_s_002 LIMIT 100` | 4.1 s | 1.4 s | 3.0x |
| chromium | `ORDER BY cat_s_001, hi_s_000 DESC LIMIT 1000` | 5.7 s | 1.5 s | 3.8x |
| webkit | `ORDER BY hi_s_000 LIMIT 100` | 4.8 s | 1.3 s | 3.8x |
| webkit | `ORDER BY metric_f_001, hi_s_002 LIMIT 100` | 5.2 s | 1.2 s | 4.3x |
| webkit | `ORDER BY cat_s_001, hi_s_000 DESC LIMIT 1000` | 7.4 s | 1.8 s | 4.2x |

What is left after the kernel is mostly decoding: the 20 chunks of the sort column (phase 1) and the pages of the
other columns that hold a winner (phase 2), which the four workers do side by side. Where the wall time gains more than
the CPU time, it is that parallel reading.

What made the difference, measured one at a time on `hi_s_000` (in-page ms, Chromium):

| step | phase 1 | phase 2 | total |
|---|---:|---:|---:|
| before | 1,633 (read 383, rank 1,243) | 542 | 2,175 |
| the order kernel ranks each row group | 404 (read 311, rank 88) | 472 | 876 |
| and the next three groups read while one is ranked | 277 (read 132, rank 110) | 300 | 577 |
| and the winners read by row selection, their sort values kept from the ranking | 195 (read 90, rank 93) | 85 | 280 |

`cat_s_003 DESC` is the row-group pruning: after the first group the K-th kept is the column's maximum, every later
group's statistics show it cannot beat that (a tie loses, coming later), and 19 of 20 groups are passed over unread.

## A full sorted scroll

`SELECT id, hi_s_000, metric_f_000 FROM t ORDER BY hi_s_000` with no LIMIT, then the pager driven to the first page,
every tenth of the way and the last page (100 rows a page, 100,000 pages). The result is a paged view: it holds
the first stretch of 120,000 rows, and a page past them is read from the stretch it falls in. Footprint of the
browser's processes (WebKit's web content, GPU and network services included), sampled every 100 ms; "opened" is the
file open with its cards counted.

In the before build, the run held as many rows as the budget allowed and ranked them in JS: it had not finished after 15 minutes
and was stopped.

After:

| page | Chromium ms | Chromium peak MB | WebKit ms | WebKit peak MB |
|---:|---:|---:|---:|---:|
| opened | | 521 | | 736 |
| 1 (run) | 2,204 | 653 | 3,919 | 757 |
| 2 | 17 | 655 | 36 | 531 |
| 10,000 | 8,676 | 834 | 8,768 | 828 |
| 20,000 | 8,509 | 822 | 9,286 | 812 |
| 30,000 | 8,397 | 802 | 9,180 | 779 |
| 40,000 | 9,592 | 779 | 10,704 | 821 |
| 50,000 | 8,656 | 773 | 9,195 | 862 |
| 60,000 | 8,528 | 804 | 8,819 | 774 |
| 70,000 | 9,462 | 778 | 8,533 | 779 |
| 80,000 | 7,903 | 767 | 7,249 | 832 |
| 90,000 | 7,926 | 754 | 5,966 | 770 |
| 100,000 | 1,322 | 670 | 1,036 | 656 |

Memory holds between 650 and 830 MB in Chromium and 530 and 860 MB in WebKit from the first page to the last. A jump
of a tenth of the file walks eight stretches (a pass of the ORDER BY column each, about a second at this load) and
fetches only the last; the last page is one pass backwards. The same scroll in Chromium by `cat_s_003 DESC,
metric_f_000` (ties everywhere) holds 590 to 700 MB. Every page shown, in all three scrolls, was checked against
pyarrow's sort of the file (by the keys, then by row position): all 36 match.

## Far jumps by radix selection, and the top 100 measured again

Same bench and file (regenerated with `tools/generators/mixed-fixture.py`, same seed), 2026-11-04, the machine again
running other jobs: load average 10 to 22 on 10 cores. Main is 58ac4c2; after is the build where a stretch
further than three from every stretch seen starts after the row radix selection finds (`order_count`: counting passes
of the ORDER BY columns, then one ranking pass), instead of a ranking pass per stretch on the way. Every page shown in
the four scrolls after was checked against pyarrow's sort of the file (by the keys, then the row's place): all 96 rows match.

`ORDER BY hi_s_000`, a page every tenth of the way (ms from the page number entered to the page on screen; passes is
reading the ORDER BY column once each):

| page | Chromium main | Chromium after | WebKit main | WebKit after | passes after (main) |
|---:|---:|---:|---:|---:|---|
| 10,000 | 7,251 | 2,124 | 5,763 | 2,091 | 2 counting + 1 ranking (8 ranking) |
| 20,000 | 7,301 | 1,768 | 5,696 | 2,165 | 3 (8) |
| 30,000 | 7,562 | 1,767 | 6,085 | 2,091 | 3 (8) |
| 40,000 | 7,852 | 1,980 | 7,653 | 2,376 | 3 (9) |
| 50,000 | 7,075 | 1,872 | 6,145 | 1,945 | 3 (8) |
| 60,000 | 6,507 | 2,374 | 6,221 | 1,732 | 3 (8) |
| 70,000 | 6,732 | 2,161 | 6,032 | 2,020 | 3 (9) |
| 80,000 | 5,649 | 2,286 | 5,296 | 2,130 | 3 (8) |
| 90,000 | 5,304 | 1,876 | 4,997 | 1,825 | 3 (8) |
| 100,000 (the last) | 891 | 1,399 | 847 | 1,043 | 1 backwards (1) |

The passes themselves took 1.1 to 1.5 s of each jump in both browsers; the rest is fetching the stretch's other columns.
A jump costs three passes wherever it lands, where walking cost one per stretch between (a jump to the middle from the
start: 41). The first counting pass sorts the rows into 65,536 buckets by the first two bytes of `hi_s_000`, which
leaves about 39,000 in the one holding the place; the second gathers those and compares them.

By `cat_s_003 DESC, metric_f_000` (13 values of `country-NN`, then doubles with ties), every jump of a tenth was six
passes (five counting: the shared `country` fixed in one, the `-NN` in two, the double in one, then the gather), 0.9
to 1.4 s of passes and 1.7 to 2.5 s to the page in both browsers. Memory held as before: 630 to 750 MB in Chromium,
570 to 1,650 MB in WebKit (its web content process swings with the decoding workers).

### The top 100 by `hi_s_000`, against the 5x target

`only=0`, before (dfe9913, the build without the order kernels) and after interleaved, five runs each, load average 10 to 16:

| browser | before ms (runs) | after ms (runs) | median speedup | CPU s before / after |
|---|---|---|---:|---|
| chromium | 2,494 (2,300 to 2,749) | 625 (587 to 1,363) | 4.0x | 2.99 / 0.85 (3.5x) |
| webkit | 3,157 (2,526 to 3,474) | 860 (562 to 1,777) | 3.7x | 3.36 / 1.14 (2.9x) |

The 5x target is missed in both browsers at this load: the order kernel's ranking is a small part of what is left
(about 90 ms), and the rest is decoding the 20 chunks of the sort column, fetching the winners and the run's fixed cost,
which the before run pays too. On a quieter machine the same comparison measured 5.4x at best in Chromium and 6.0x in WebKit.

## The top 100 by a string column at 5x, and exact integer and decimal words

Same bench and file, 2026-11-04, load average 6.9 to 9.1 on 10 cores (other jobs on the machine). Before is
dfe9913 (the build without the order kernels), main is 921c88e, after is the build described below.

Where the time of `ORDER BY hi_s_000 LIMIT 100` went on main, timed inside the page (one run, Chromium; WebKit alike):
about 300 ms from Run to the answer, of which the ranking pass 180 ms (the main thread waiting for the next group
100 ms, ranking 80 ms, of which the kernel 70 ms) and fetching the winners 100 ms. The four decoding workers had at
most four groups in flight, so each sat idle while this thread ranked (the waits came in fours: about 20 ms on every
fourth group, none between); the winners were read a row group at a time, twenty round trips of a few rows each; and
order_top built two texts and compared them for every row, against the worst kept and the bound, and checked every
row's text in a pass of its own.

What the after build changes, one mechanism each:

- order_top compares a row first by its first key's first order word (the words order_select and order_count already
  use: seven bytes and whether the text goes on) against the worst row kept and the bounds; only a tie compares the
  rows key by key. The first key's text is checked as it is read rather than in a pass before. A row group of 500,000
  near-unique texts: 4.9 → 3.4 ms (Chromium), 4.6 → 3.1 ms (WebKit).
- A ranking pass reads up to seven groups ahead instead of three, so each worker has a group queued while this thread
  ranks: waiting for groups 100 → 45 ms.
- The winners' row groups are read three ahead (loadMore's `ahead`), side by side in the workers: 100 → 45 ms in
  Chromium, 100 → 70 ms in WebKit.

The bench times Run to the answer twice: from Node and inside the page ("page", from the click to the
busy flag clearing). The difference, about 150 to 250 ms, is the bench's own: each 100 ms footprint sample runs `ps`
and `footprint` synchronously and holds Node's loop, so it sees the answer late. Every build pays it, so it narrows the
ratio from Node.

`only=0`, before, main and after interleaved, five runs each (medians, range):

| browser | before ms | main ms | after ms | after vs before | after vs main |
|---|---|---|---|---:|---:|
| chromium, from Node | 2,160 (2,128 to 2,194) | 484 (463 to 501) | 379 (356 to 456) | 5.7x | 1.28x |
| chromium, in the page | 1,947 (1,918 to 1,991) | 320 (312 to 334) | 202 (179 to 212) | 9.6x | 1.58x |
| webkit, from Node | 2,357 (2,271 to 2,416) | 505 (432 to 603) | 385 (318 to 444) | 6.1x | 1.31x |
| webkit, in the page | 2,194 (2,141 to 2,223) | 383 (317 to 499) | 266 (223 to 293) | 8.2x | 1.44x |

CPU seconds: 2.63 → 0.80 (Chromium), 2.82 → 0.95 (WebKit). Every answer has the same digest. The other five
statements, main against after, one run each: no slower beyond noise in either browser, same digests (`cat_s_003
DESC`, 19 of 20 groups ruled out, 50 → 54 ms in the page in Chromium, 98 → 107 ms in WebKit).

The sorted scroll by `hi_s_000` after: Chromium 580 to 780 MB and WebKit 490 to 620 MB from the first page to the
last; a jump of a tenth is three passes as before and 1.3 to 1.7 s to the page in Chromium, 1.0 to 1.3 s in WebKit
(1.8 to 2.4 s on main). All 48 rows shown were checked against pyarrow's sort of the file.

Exact words for SQL's bigint and numeric: a key with a SQL type orders integers and decimals by value (`kExact`):
a bigint as an int64 and a numeric as its unscaled integer at one scale (its type's, or the most decimals its values
show), a word each with its sign bit turned. A value a word cannot stand for (past 64 bits, either end of int64's
range, which are NULL's words, numeric's NaN or infinities, an exponent) makes the call decline to JS, as before.
ORDER BY over 1 M values, the kernel against the executor's JS sort (one run each, in the page):

| values | Chromium kernel / JS | WebKit kernel / JS |
|---|---|---|
| bigint, JS numbers (kernel on main: 22 / 21 ms) | 24 ms | 22 ms |
| bigint, half of them past 2^53 | 41 / 361 ms | 39 / 570 ms |
| numeric(12,2) | 127 / 3,676 ms | 150 / 5,337 ms |
| numeric, scales 0 to 3 | 135 / 3,525 ms | 237 / 4,067 ms |

A bigint held as JS numbers is staged as two 32-bit halves, not a BigInt each, which keeps it as fast as when it went
as a double. PERCENTILE_DISC over such values selects in the kernel (order_select) too. The builder's streamed
percentiles still count in JS (`domain/statistics/radix.js`): no measurement says they need the kernel.
