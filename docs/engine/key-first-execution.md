# Key-first execution: bounded memory without paying for it in time

Every query that needs more than one pass first runs a pass over its keys alone, in their encoded form. That pass
decides what the payload pass reads and how many slices it needs, so the payload pass reads only surviving rows, once
each. This page gives the reasoning, the design, where it loses and what was measured. P6 (one SQL dialect), P7 (the
WebAssembly kernels) and P8 (the database source) decide the parts it rests on. Every claim about prior work cites a
paper that was read.

## 1. Contradiction

Bounding memory (A) costs time (B), because an operator whose state outgrows the budget must either write its input
out and read it back, or read the source again once per slice, and both move every byte again (C).

The source is an immutable random-access file, so a `GROUP BY` that does not fit reads the file again in `P` hash
slices and never writes (`docs/bounded-memory-plan.md`). That removes the write, not the cost: each of the `P` passes
decompresses and decodes the key column in full, hashes every row's key, and throws away `(P-1)/P` of them. In the JS
path, on the 10 M-row stress file, `GROUP BY id` (10 M groups) takes 24 s and `COUNT(DISTINCT ...)` 11 s.

The same contradiction appears in every operator whose state grows with its input:

- Joins build a hash table from one side and hold both sides and the whole output. The output alone can be the
  product of the sides.
- Sorts hold every row they order unless a `LIMIT` bounds them.
- The database source has the same problem. There, reading again means querying again, and the data can change
  between passes.

## 2. Frontier position

On the RUM triangle (Athanassoulis et al., EDBT 2016), the page trades reads against memory:

- No updates. Files are immutable. The database is read inside one snapshot.
- Memory is the side the page never exceeds. The budget is a promise.
- Read cost is the only thing the page may spend.

So the question is how to make extra passes cheap, not how to avoid them. Every expensive pass needs only the keys,
not the data.

## 3. Lower bound

The ideal, for one pass over a key column of N = 10 M rows:
- Dictionary-encoded at about 2 bytes per row, the codes are 20 MB.
- Decoding them with 128-bit SIMD at about 1 to 2 ns per value takes about 10 to 20 ms.
- An in-cache dense aggregate over the codes takes about another 10 ms.

The JS path decompresses, decodes into JS values, builds a string per key, then does a `Map` lookup: about 1 µs per
row, so 10 s per pass.

The gap is about three orders of magnitude. It is instruction-bound (closures and boxing per row) and
memory-latency-bound (a `Map` of 10 M strings), not bandwidth-bound. Two levers follow:
- Run fewer instructions per row: vectorized kernels (Boncz et al., MonetDB/X100, CIDR 2005; Kersten et al., PVLDB
  2018).
- Touch fewer rows: work per distinct value instead of per row (Abadi et al., SIGMOD 2006).

## 4. Hidden assumptions

| assumption | dropped by |
|---|---|
| One representation: a pass sees decoded values | Parquet hands over dictionary pages and RLE runs for free |
| One moment: slice counts are guessed while running | a key-only pre-pass knows `P` before any work |
| Exactness everywhere: every filter is exact | an approximate filter, then an exact check, removes most rows sooner |
| Flat output: a join's result is rows | the output is kept as per-key pairs of row lists |
| Per-row predicates | a predicate over a dictionary runs once per distinct value |
| Uniformity: every key fits one slice | a sketch finds the heavy keys, which hashing cannot split |
| Abstract RAM | the kernels use linear memory and SIMD instead of JS objects per value |

## 5. The design

### Phase K: keys only, encoded, bounded by fixed-size sketches

Phase K (the key pass; the page's progress popup names it so) reads only the key and predicate columns. It produces:

1. Predicates over dictionaries. Per column chunk, the predicate runs once over the dictionary page and gives a bitset
   Q, one bit per entry.
   - RLE runs become one lookup and a fill.
   - Bit-packed codes of 4 bits or fewer become `i8x16.swizzle(Q, codes)`: 16 results per instruction, then
     `i8x16.bitmask`.
   - Prior work: Raman et al., DB2 BLU, PVLDB 2013; Pedreira et al., Velox dictionary peeling, PVLDB 2022.
   - Loses where a chunk fell back to PLAIN, or where the dictionary size D approaches the row count N. Those chunks
     take the vectorized per-value path.
2. Slice tables over dictionaries. Each dictionary entry is hashed once, giving a code-to-slice table, so a slice
   filter is the predicate kernel again with Q = "codes in slice k". Inside a chunk, grouping is a dense array indexed
   by code (D ≤ 8 k entries × 8 bytes = 64 KB, in cache), merged into the global table D times per chunk instead of N
   times: about N/D fewer hashes, roughly 100 times fewer at D = 10 k and N = 1 M.
3. Sizes before work. One fixed-size pass gathers:
   - a radix histogram of key hashes (1,024 buckets × count and bytes, 16 KB);
   - a SpaceSaving heavy-hitter sketch (Metwally et al., ICDT 2005);
   - per-row byte widths from the footer's uncompressed sizes.

   Bin-packing the buckets into slices that each fit the budget B gives the number of passes P before any payload is
   read. A query that cannot fit is refused at this point, with its numbers: how many passes over how many bytes, and
   about how long at the speed this pass measured. This is the run-time decision of Spilly (SIGMOD 2025) and of DuckDB's
   partition growth (Kuiper et al., PVLDB 2025), with the source as the spill.
4. Predicate transfer between join inputs. Blocked Bloom filters (about 9.6 bits per key for a 1% false-positive rate)
   built from each input's surviving keys flow forward and backward over a spanning tree rooted at the largest input.
   That fully reduces acyclic joins before a hash table exists.
   - Prior work: Yang et al., Predicate Transfer, CIDR 2024, report 3.3 times over a Bloom join on TPC-H; Robust
     Predicate Transfer (SIGMOD 2025) keeps the worst join order within 1.6 times of the best.
   - Filters are also tested against row-group min and max and Parquet's own Bloom filters, so whole row groups are
     skipped. Snowflake reports its join pruning skips 79% of probe partitions (SIGMOD-Companion 2025).
   - Loses where a join filters nothing. As in LIP (Zhu et al., PVLDB 2017), the pass rate on the first morsels is
     measured and transfer is abandoned above 90%.

### The payload pass: once, only what survived

1. Selection pushdown into encoded pages. Parquet bit-packs in groups of 8 values, so group g starts at byte g·b. A
   group is decoded only if its byte of the survivor bitmap is non-zero, and RLE runs are skipped whole.
   - With randomly scattered survivors, the share of work skipped at survivor rate s is (1−s)⁸: 92% at s = 1%, 43% at
     s = 10%. Clustered data skips more.
   - The page index skips pages; row ranges carry the rest.
   - Prior work: Li et al., Parquet-Select, SIGMOD 2023. It needs PEXT, which WebAssembly lacks; the 8-value group
     test does not.
2. Joins without writes. For each slice from phase K, a hash table is built in the kernel arena, then the
   Bloom-reduced probe side streams through once: a Grace hash join, with the source standing in for the partition
   files (Shapiro, TODS 1986).
3. Factorized output. A many-to-many join keeps, per key, the row ids of both sides' matches.
   - The prefix sums of |A_k|·|B_k| give the exact row count without expanding anything.
   - A visible page at offset o is a binary search for the key, then a divmod to get the pair (i, j), then a fetch of
     those rows by row range.
   - COUNT and SUM distribute over the factors: SUM(a.x) = Σ_k sumA_k(x)·|B_k|.
   - 1 M × 1 M rows over 1,000 keys is 10⁹ flat rows, or 2 M row ids (16 MB) factorized.
   - Prior work: Olteanu and Schleich, Factorized Databases, SIGMOD Record 2016; Diamond joins' Lookup and Expand
     operators, PVLDB 2024.
   - Materialize streams the expansion to disk instead of holding it.
4. Heavy keys. A key the sketch marks heavy is one group in an aggregate. In a join, it stays factorized. If one
   side's row ids alone exceed B, a block nested loop re-reads the other side per block. If both sides are huge, only
   counts and aggregates are offered, and expansion is refused with the number of rows it would give. Prior work:
   Rödiger et al., Flow-Join, ICDE 2016.
5. Order without strings. Per chunk, the dictionary is sorted once into ranks, so range predicates, the first phase of
   top-N and radix selection compare fixed-width ranks. Bytes are compared only when merging winners from different
   chunks: about 1.3×10⁵ string comparisons instead of about 10⁶ at D = 10 k and N = 1 M. Prior work: the
   order-preserving codes of BLU and Blink, built here lazily per chunk.

### What it costs, and when it does not run

Phase K costs one extra read of the key columns. When the budget is not under pressure, a single-pass query does not
run it: the engine starts optimistic and switches to key-first only when the budget trips, as Spilly does. Predicate
transfer is the exception. It pays off even in memory, so it runs whenever a join has an input big enough to measure.

### The database source

For a query over database tables only, the database does the work (P8). For a mixed query:

- Phase K's key sets become `= ANY($1)` or a key range pushed into the database query.
- Each pass runs in one `REPEATABLE READ` snapshot, exported with `pg_export_snapshot()` for a second connection.
- Bulk payload arrives through `COPY ... (FORMAT binary)` straight into batches.
- `pg_stats` histograms and most-common values seed phase K's sizes as estimates only. They never skip data, because
  they are samples.

## 6. Where it still loses

- Columns with no dictionary: PLAIN chunks, or D close to N. The fallback is vectorized hashing per value, with no
  dictionary gain.
- Joins that filter nothing: one key pass for no reduction, then transfer is abandoned.
- Cyclic join graphs: predicate transfer has no full-reduction guarantee there.
- ORDER BY over an expression of both join sides, on deep pages: needs ranked enumeration (Tziavelis et al., PVLDB
  2020), which the page does not do.
- A heavy key huge on both sides: refused beyond counts and aggregates.
- iOS Safari: WebAssembly memory is far smaller there, so budgets are small and P is large.

## 7. Targets and measurements

Every kernel has a microbenchmark against three baselines: the JS path, scalar WebAssembly and SIMD128 WebAssembly
(`tests/bench/kernels/`). Inputs are uniform and Zipf (α = 1) keys, at D = 16, 1 k, 64 k and N, and data that fits in
cache as well as data that does not. End to end, the stress files run against DuckDB.

| measurement | JS path | target | falsified if | measured |
|---|---|---|---|---|
| `GROUP BY id` (10 M groups), default budget | 24 s | ≤ 3 s | phase K plus passes is slower than the JS path | 2.7 s Chromium, 4.8 s WebKit |
| `COUNT(DISTINCT hi_s_000)` | 11 s | ≤ 2 s | the dictionary path is not ≥ 5 times the per-value path at D ≤ 64 k | 1.7 s in both |
| predicate on a dictionary column, 1% selective | a closure per row | ≥ 10 times | the swizzle lookup is not ≥ 3 times scalar WebAssembly | 46 times the closures, 2.8 times scalar (2 M rows) |
| 2-way join, 200 M × 5 M, 5% survive | not bounded | within budget | build memory is not ≥ 10 times below no transfer | 491 MB held at 2,048 MB |
| join of 10⁹ output rows, first page | refused | < 1 s | factorized paging is not O(page) | 0.44 s Chromium, 0.19 s WebKit |

The raw results are in `tests/bench/kernels/results/`.

### Aggregates

`aggregate-e2e.md`. `GROUP BY id` (10 M groups) at the default budget takes 2.7 s in Chromium and 4.8 s in WebKit;
the aggregate is 0.6 to 0.8 s of it and the rest is the page showing 10 M rows. The answer stays in its column
batches, and its first page is on screen 0.12 to 0.16 s after the fold in both browsers. `COUNT(DISTINCT hi_s_000)`
takes 1.7 s in both. Both fit one pass, so phase K does not run; at a 700 MB budget `GROUP BY id` runs phase K
(0.35 s) and five exact slices in 3.8 s.

How the build differs from the design above:
- A dictionary key is resolved once per entry a chunk meets (D probes of the global table, then a gather by code), and
  every fold runs in row order into the group's record, so no partial states are merged.
- A single integer key the footer bounds densely is found by value (DuckDB's perfect hash aggregate), which is what
  makes `GROUP BY id` fast.
- Two cases go to the JS fold: an aggregate with no GROUP BY whose arena fills, and one under a budget too small for
  the arena to slice (about 32 MB) whose answer still fits. Under a 1 MB budget `COUNT(*), AVG(id), STDDEV_SAMP(id)`
  and `COUNT(DISTINCT id)` over 200,000 rows answer that way (`tests/browser/files/memory.mjs`).

### Joins

`join-e2e.md`. The 200 M × 5 M join with 5% survivors runs within the default budget: its first page, with the exact
total (9,995,219 rows, as DuckDB counts), shows in 15.2 s in Chromium and 13.7 s in WebKit, of which the join is 10 s.
The join holds 491 MB at its peak. The Bloom filter of the 5 M keys lets 6.2% of the 200 M rows through to the key
table. At a 512 MB budget phase K sizes the keys in 0.25 s and the join runs in 4 slices, 42 s, holding 314 MB. The
first page of a 10⁹-row many-to-many join shows in 0.44 s in Chromium and 0.19 s in WebKit, its total exact, the
factors 19 MB. The JS join took 173 s on a tenth of the first join and refused the second.

How the build differs from the design above:
- The transfer is forward by Bloom filter and backward exact (a key the larger side never met drops out of the
  factors, and the smaller side's rows with a partner are marked from them), between the two inputs of each join, not
  along a tree of several.
- The SQL executor's join tree reduces a file side by the other side's key set (`= ANY($1)` or a range for a
  database), testing the file side's key columns against a Bloom filter of the other side's keys first, in the
  kernels. A SQL join of 20 M × 500 k takes 3.0 s in Chromium and 7.0 s in WebKit.
- A heavy key keeps its first rows' ids and counts the rest per row group, re-read to fill a page; heavy on both sides
  it is counted and its expansion refused with the number.
- The pairs follow the larger side's rows in the order they were read, so a page reads a stretch of them, and the grid
  can go to any page of the result, which reads that page alone. COUNT, SUM and AVG over the result fold over the
  factors, each side's row once with the output rows it is in.

### Order and selection

`order-e2e.md`, `select.md`. Every ORDER BY key is order-preserving 64-bit words per row: a number its double's bits;
text its rank within a call, or across row groups its bytes seven at a time with a byte saying whether it goes on;
NULL 0 or all ones; a SQL integer or decimal an exact word (`kExact`), so a bigint past 2^53 and a numeric sort and
select in the kernels. A sort orders rows by the words. Radix selection counts them 16 bits at a time and keeps only
the bucket holding the place it wants, with each bucket's least and greatest word, whose shared bits are fixed at once.

- Within one call that is `order_select`, which PERCENTILE_CONT, PERCENTILE_DISC and the builder's percentiles use for
  16,384 values or more (`SELECT_KERNEL_MIN`). A median of 1 M doubles takes 6 ms in Chromium and 5 ms in WebKit,
  against 354 and 222 ms for a JS sort.
- Across a file it is `order_count`, a row group at a time, which finds the row a far stretch of a sorted scroll
  starts after. A jump of a tenth of the 10 M-row stress file by `hi_s_000` is three passes (two counting, one
  ranking), 1.3 to 1.7 s to the page in Chromium and 1.0 to 1.3 s in WebKit; by `cat_s_003 DESC, metric_f_000`, six
  passes.
- `order_top` compares a row first by its first key's first word against the worst kept and the bounds, and only a tie
  compares further. A ranking pass reads seven groups ahead so the four workers never wait on the ranking, and the
  winners' row groups are read side by side.
- The top 100 by `hi_s_000`, a near-unique text column of the 10 M-row stress file, takes 379 ms from Run to the answer
  in Chromium and 385 ms in WebKit (202 and 266 ms timed inside the page), 5.7 and 6.1 times the JS ranking; by a
  dictionary column, about 50 ms in Chromium, because the K-th kept rules out 19 of 20 row groups by their statistics. ORDER BY over
  1 M numerics takes 0.13 s in Chromium against 3.5 s in JS.
- A full sorted scroll of the 10 M rows holds 650 to 830 MB in Chromium and 530 to 860 MB in WebKit from the first page
  to the last. The unlimited sort is a paged view cut into stretches by keyset: each stretch begins after the row the
  last one ended on, and the last is ranked backwards from the end.
- Per-chunk ranks are the dictionary case of one rule: within a row group every key is a fixed-width integer. Text
  without a dictionary compares its first four bytes as one, then its bytes on a tie.

The builder's streamed percentiles (groups too large to keep) count over the same double words in
`src/page/domain/statistics/radix.js`.

## 8. Fallback

The JS path stays as the oracle at every step, and a kernel replaces it only where it measures faster.

## 9. References (read in full or checked by DOI)

- Athanassoulis et al., "Designing Access Methods: The RUM Conjecture", EDBT 2016.
- Raman et al., "DB2 with BLU Acceleration: So Much More than Just a Column Store", PVLDB 6(11) 2013, doi:10.14778/2536222.2536233.
- Johnson, Raman, Sidle, Swart, "Row-wise parallel predicate evaluation", PVLDB 1(1) 2008, doi:10.14778/1453856.1453925.
- Willhalm et al., "SIMD-Scan", PVLDB 2(1) 2009, doi:10.14778/1687627.1687671.
- Li & Patel, "BitWeaving", SIGMOD 2013, doi:10.1145/2463676.2465322.
- Polychroniou, Raghavan, Ross, "Rethinking SIMD Vectorization for In-Memory Databases", SIGMOD 2015, doi:10.1145/2723372.2747645.
- Afroozeh & Boncz, "The FastLanes Compression Layout", PVLDB 16(9) 2023, doi:10.14778/3598581.3598587.
- Boncz, Neumann, Leis, "FSST", PVLDB 13(11) 2020, doi:10.14778/3407790.3407851.
- Kuschewski et al., "BtrBlocks", SIGMOD 2023, doi:10.1145/3589263.
- Abadi, Madden, Ferreira, "Integrating Compression and Execution in Column-Oriented Database Systems", SIGMOD 2006, doi:10.1145/1142473.1142548.
- Li, Lu, Chandramouli, "Selection Pushdown in Column Stores using Bit Manipulation Instructions" (Parquet-Select), SIGMOD 2023, doi:10.1145/3589323.
- Boncz, Zukowski, Nes, "MonetDB/X100", CIDR 2005.
- Kersten et al., "Everything You Always Wanted to Know About Compiled and Vectorized Queries", PVLDB 11(13) 2018, doi:10.14778/3275366.3275370.
- Neumann & Freitag, "Umbra", CIDR 2020.
- Pedreira et al., "Velox", PVLDB 15(12) 2022, doi:10.14778/3554821.3554829.
- Kohn, Mühleisen, Raasveldt, "DuckDB-Wasm", PVLDB 15(12) 2022, doi:10.14778/3554821.3554847.
- Yang, Zhao, Yu, Koutris, "Predicate Transfer", CIDR 2024.
- "Debunking the Myth of Join Ordering: Toward Robust SQL Analytics" (Robust Predicate Transfer), SIGMOD 2025, arXiv:2502.15181.
- Zhu et al., "Looking Ahead Makes Query Plans Robust" (LIP), PVLDB 10(8) 2017.
- Snowflake pruning (min/max pruning for filters, LIMIT, top-k and joins), SIGMOD-Companion 2025, arXiv:2504.11540.
- Shapiro, "Join Processing in Database Systems with Large Main Memories", TODS 1986, doi:10.1145/6314.6315.
- Kuiper, Boncz, Mühleisen, "Saving Private Hash Join", PVLDB 18(8) 2025, doi:10.14778/3742728.3742762.
- Kuiper, Boncz, Mühleisen, "Robust External Hash Aggregation in the Solid State Age", ICDE 2024, doi:10.1109/ICDE60146.2024.00288.
- "Spilly", SIGMOD 2025, doi:10.1145/3698813.
- Olteanu & Schleich, "Factorized Databases", SIGMOD Record 45(2) 2016.
- Diamond joins, PVLDB 17(11) 2024, doi:10.14778/3681954.3681995.
- Tziavelis et al., "Optimal Algorithms for Ranked Enumeration of Answers to Full Conjunctive Queries", PVLDB 13(9) 2020, doi:10.14778/3397230.3397250.
- Rödiger et al., "Flow-Join", ICDE 2016, doi:10.1109/ICDE.2016.7498324.
- Metwally, Agrawal, El Abbadi, "Efficient Computation of Frequent and Top-k Elements in Data Streams" (SpaceSaving), ICDT 2005.
- Leis et al., "Morsel-Driven Parallelism", SIGMOD 2014, doi:10.1145/2588555.2610507.
