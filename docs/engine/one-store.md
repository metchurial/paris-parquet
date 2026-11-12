# One store: small writes live where the commit already is

A shared table keeps its recent rows in the same transactional store as its catalog pointer, so one transaction
commits both and one read sees both. Files are only ever added. P11 decides this; this page gives the reasoning, the
mechanism in each shape, where it loses, and what was measured. It follows the method of
`docs/engine/key-first-execution.md`: the contradiction, its bound, the assumption that creates it, one idea, and where
that idea still loses. Claims about other systems cite what was read.

## 1. Contradiction

Making a row write visible to analytical reads in the same transaction (A) costs write latency and file churn (B),
because a Parquet file cannot absorb one row's change, and an Iceberg commit is a set of new files plus a catalog swap
(C).

Committing one row to an Iceberg table through files alone writes:
- a data file;
- a manifest;
- a manifest list;
- a metadata file;
- then one compare-and-swap on the catalog row (P10).

That is four object-store writes and two catalog round trips for one row. A thousand such writes leave thousands of
tiny files that compaction must later rewrite.

The usual way out is two systems: a row database for writes, then change data capture (CDC) into the lake. Every CDC
pipeline surveyed commits to Iceberg at a checkpoint, 15 to 60 seconds later:
- Flink's sink commits on `notifyCheckpointComplete`;
- RisingWave commits every 60 checkpoints;
- Lakebase's change feed writes about every 15 seconds.

A replication slot also holds WAL until the consumer catches up (PostgreSQL manual, logical decoding).

## 2. Frontier position

This is a trade between write cost, read freshness and read speed.

| system | write cost | read freshness | read speed |
|---|---|---|---|
| Iceberg alone | high | perfect | high |
| CDC to Iceberg | cheap | late | high |
| rows only (a heap) | cheap | perfect | slow for scans |

The question is whether one design keeps writes cheap and freshness perfect, and loses read speed only within a bound
we choose.

## 3. Lower bound

- Small write. The ideal is one durable append in a store that already commits transactions: one PostgreSQL round trip
  and one WAL flush, or one IndexedDB transaction. An IndexedDB `durability: "strict"` commit costs about 0.5 ms in
  Chromium and about 5 ms in WebKit (2026-11-03, headless, 200 commits). A PostgreSQL commit through the relay is
  about one network round trip.
- Files alone. A one-row commit through files is about four object puts plus two catalog round trips. The ACID
  test's long run committed 7,157 operations in 2,346 s across six writers, about 3 commits per second, including
  conflicts and maintenance.
- Read. The ideal is the files a snapshot names, plus the rows not yet in files, read once. If those rows are bounded,
  reading them whole costs one round trip. Analytical speed is the kernels' over the files; the extra rows are a small
  add-on.

A files-only design sits against coordination: every write pays the full file-and-catalog commit.

## 4. Hidden assumptions

| assumption | holds here? |
|---|---|
| A write is visible only once it is in a file | No. Every surveyed HTAP system drops it: readers see a row delta and the files under one snapshot (HANA, SQL Server, TiFlash, DuckLake) |
| The catalog and the row store are different systems | No. The catalog is PostgreSQL |
| A transaction is one engine's transaction | No. The catalog swap is a PostgreSQL transaction (P10) |
| The browser has no durable transactional store | No. IndexedDB transactions are atomic and survive a restart in Chromium and WebKit, from `file://` too (probed 2026-11-03) |
| Placement is the engine's business | No. PostgreSQL delegates it: a tablespace is a directory, and the file system under it decides the rest |

## 5. The idea

A shared table is three things:
1. Its Iceberg files, which never change.
2. Its pointer: the catalog row that names the current metadata file.
3. Its inline part: rows written since the last flush, and deletes of rows that are already in files.

The pointer and the inline part live in one store: PostgreSQL in the served shapes with a backend, IndexedDB in the
browser shapes. Three rules follow.

### Writing

A small `INSERT` adds inline rows, and a `DELETE` adds inline deletes, each in one transaction of the store. No file is
written. An `UPDATE` is a delete plus an insert. A delete is keyed the way Iceberg keys it, by data file and row
position. Inline rows are Avro records of the table's schema, written by the page's own Avro code.

In PostgreSQL the commit is one pipelined message: Parse, Bind, Describe and Execute for each statement, then one Sync.
The table store sends `BEGIN` and the commit's statements that way, checks the answers in the commit rule's order, then
sends `COMMIT` or `ROLLBACK`. A failed check rolls the whole transaction back. That is two round trips per commit.

- Prior work: DuckLake inlines small inserts and deletes as rows of its catalog database, with a default limit of 10
  rows (ducklake.select, data inlining).
- Prior work: pg_lake commits its Iceberg catalog in the same PostgreSQL transaction as heap changes (pg_lake
  `docs/concepts.md`).

### Reading

A reader reads the pointer and the whole inline part in one transaction. The inline part is kept small (the flush
limit), so this is one round trip, and the pair is always consistent. The engine scans the snapshot's files, skips rows
deleted by the snapshot's own deletes and by the inline deletes, and adds the inline rows. The files are immutable, so
the rest of the read needs no transaction.

The inline part changes only with a commit, and every commit takes the next version. A store keeps the last read of
each table and gives it back, frozen, while the pointer and version are unchanged: IndexedDB reads the catalog row
only, and PostgreSQL's one statement leaves the rows out. A store's own commit moves its kept read forward when the
commit took the next version (`advance` in `src/page/infrastructure/lake-catalog/last-reads.js`), so the next `INSERT`
reads only the pointer and version. The scan makes the inline rows' file once per inline part. The engine also keeps
each metadata file it has read, by table and location, since a metadata file never changes once written.

The catalog's row-level security asks once per statement: the policies test whether a row's namespace is among the
role's (`paris_namespaces` in `deploy/catalog/rights.sql`), so PostgreSQL reads the grants once and probes a hash table
per row.

- Prior work: the delta-plus-main read of SAP HANA (Sikka et al. 2012), SQL Server's delta rowgroups and delete buffers
  (Larson et al. 2015), and Positional Delta Trees (Héman et al. 2010), which key changes by position.
- What it costs: a scan pays for every inline row. Larson et al. report scans about half again as slow with 400,000
  changed rows; LHBench (Jain et al. 2023) finds Iceberg merge-on-read loses to copy-on-write at about 10,000 delta
  rows. The flush limit keeps the inline part below that.

### Flushing

A flush runs when a table's inline part passes 10,000 rows and deletes or 8 MiB of rows (`LAKE_INLINE_LIMIT` in
`src/page/infrastructure/iceberg/lake.js`), on demand (`-- @paris::lake::flush`), and before compacting a file that has
inline deletes. A statement whose own change passes that limit writes files directly. A flush does this:
1. Write the inline rows as new data files, and the inline deletes as delete files (deletion vectors on v3 tables),
   plus the manifests and the metadata file. All are uniquely named and written create-only, outside any transaction.
2. In one store transaction, swap the pointer to the new metadata and remove the inline rows and deletes that were
   flushed.

If step 2 loses the swap, nothing changed and the new files are orphans, which maintenance removes. The flush is
another commit, so the ACID test tests it as one.

- Prior work: pg_lake's documented pattern moves rows from a heap staging table into Iceberg in one transaction, each
  row once. The double-buffered delta merge of HYRISE (Krueger et al. 2011) and the tile migration of Arulraj et al.
  2016 swap the new layout in atomically too.

### Placement

The inline tables live in a PostgreSQL tablespace, `paris_inline`, whose directory is on the file system you choose
for small, hot writes: a volume of its own in Compose. Files go to the warehouse location: a volume the backend serves
as a store in Compose, and browser storage in the browser shapes.

PostgreSQL 18 offers only placement and cost hints per tablespace (`seq_page_cost`, `random_page_cost`,
`effective_io_concurrency`, `maintenance_io_concurrency`). Studies of hot and cold placement find a gain only when the
separation reaches the device (Stoica and Ailamaki 2013; Bjørling et al. 2021). The tablespace is an operational
choice, not a speed claim.

### Across the shapes

| shape | edition | pointer and inline part | files | writers |
|---|---|---|---|---|
| File (`file://`) | `index_acid.html` | IndexedDB | the same IndexedDB database, as bytes in 1 MiB pieces | one origin; Web Locks for flush and compaction |
| Package (`serve --edition acid`) | `index_acid.html` | IndexedDB | the same IndexedDB database | one origin |
| One container (the image's default) | `index_acid.html` | IndexedDB | the same IndexedDB database | one origin |
| Compose | `index_acid.html` | PostgreSQL 18, inline tables in tablespace `paris_inline` on their own volume | a directory volume the backend serves as a store with signed, create-only URLs, in S3's protocol | many, through the backend |

The Enterprise Kubernetes shape commits the same way as Compose, with `paris_inline` on its own volume and the files
on object storage.

`index.html` has no store: it reads files and databases and writes nothing shared.

The engine sees two ports in every shape:
- A `TableStore` holds the pointer and the inline part, with a transaction around a commit. It has a PostgreSQL
  adapter and an IndexedDB adapter.
- A `BlobStore` holds the files. It has an IndexedDB adapter for the browser and a directory adapter in the server.

The browser's files are in the same IndexedDB database as the store, not in OPFS. A put is one transaction whose `add`
refuses a key already there, which is the create-only write Iceberg needs, across tabs. OPFS has no create-only write,
and Chromium refuses OPFS on `file://`. The bytes are kept as pieces of 1 MiB, not as Blobs: WebKit refuses to store a
Blob in IndexedDB, and a read of a range reads only the pieces it covers. A table can be exported and imported as a
folder of Iceberg files.

## 6. Where it still loses

- Other engines see only flushed data. Spark, PyIceberg or Trino read the Iceberg files and not the inline part, so
  their freshness is the flush cadence. A `flush` command and the flush limit bound the gap.
- Time travel shows flushed history only. Rows that were inline at an old snapshot and flushed later appear from the
  flush snapshot on.
- The first scan after a commit pays for the inline part. It reads and decodes the whole inline part once: about 5 µs
  per inline row, 50 ms for 10,000 rows in the File shape. A table scanned again reads one catalog row. `TODO: confirm
  the first read of 10,000 inline rows in Compose with the per-statement row-level security.`
- Hot rows churn. Updating the same row many times between flushes adds an inline delete and an inline row each time.
  A flush settles it, and the limit bounds it.
- Browser shapes are one origin on one device. Storage can be evicted (`navigator.storage.persist()` returned false in
  every probe), so `index_acid.html` offers export and import of a table. On `file://`, every local HTML file shares
  one origin, so database names are prefixed per edition, and the page says so. Neither BroadcastChannel nor `storage`
  events reach another WebKit tab on `file://` (probed 2026-11-04), so a tab learns of another's commits by reading
  the tables' versions from the store every two seconds while it is shown.
- The tablespace gives no speed by itself. Expect a separate volume, quota and backup class for small writes, and no
  measurable scan gain.
- Isolation is per table. A flush and a concurrent delete of the same file conflict (P10, decision 3). The store
  offers no cross-table transactions.

## 7. Measurements

Apple M4, 10 cores, 16 GiB; Chromium 153 and WebKit 26.6; 2026-11-04. The machine ran other jobs, so each number
carries the one-minute load average it was taken under. The bench is `tests/bench/one-store/one-store.mjs`; its raw
numbers are in `tests/bench/one-store/results/`.

- File: `index_acid.html` from `file://`. The Package and One container shapes run the same page with the same
  IndexedDB store.
- Compose: PostgreSQL through the relay, files on the backend's directory store.
- Each statement's time is the script runner's own (`ms`), without the page's rendering.
- The files path writes one row inline and then flushes it: a data file, a manifest, a manifest list, a metadata file
  and the swap.

| measurement | shape | measured (load) | target | falsified if | verdict |
|---|---|---|---|---|---|
| one-row `INSERT`, p50 (p95), in a script of 200 | Compose, Chromium | 3.5 ms (6.4), load 6.4; 5.5 ms (8.0), load 9.5 | ≤ 5 ms | > 20 ms | met at moderate load, at the line under load |
| | File, Chromium | 0.9 ms (4.1), load 12.4 | ≤ 2 ms | > 25 ms | met |
| | File, WebKit | 2 ms (3), load 10.3 | ≤ 10 ms | > 25 ms | met |
| one-row `INSERT`, p50 (p95), one per Run | File, Chromium | 1.6 ms (2.6), load 6.7; 1.7 ms (4.3), load 8.9 | | | |
| | File, WebKit | 4 ms (14), load 6.8; 4 ms (9) | | | |
| | Compose, Chromium | 7.9 ms (15.2), load 7.4 | | | |
| one row through files, p50 | File, Chromium | 7.6 ms, load 10 | | | inline is about 8 times cheaper |
| | File, WebKit | 13 to 18 ms, load 15.7 | | | inline is 6 to 9 times cheaper |
| | Compose, Chromium | 48 to 59 ms at loads 6 to 10; 214 ms (p95 576) at load 12 | | | inline is about 10 times cheaper |
| objects written by 1,000 one-row `INSERT`s and one flush | every shape | 4: one data file, one manifest, one manifest list, one metadata file; none before the flush | ≤ 4 data files plus metadata | more than 10 | met |
| scan of 10,010,000 rows, 10,000 of them inline, against flushed (medians of 15, 9 and 21 scans) | File, Chromium | 130.1 / 130.7 ms = 1.00, load 10.8; 139.7 / 132.7 = 1.05, load 7.9 | ≤ 10% slower | > 25% slower | met |
| | File, WebKit | 146 / 140 ms = 1.04, load 10.2; 147 / 128 = 1.15, load 7.9 (spread 134 to 200 against 112 to 160) | | | met in one run, within the noise in the other |
| | Compose, Chromium | 507.9 / 472.5 ms = 1.07, load 11.9; 0.75 and 1.28 at loads 11.6 and 17.2 (single scans 240 to 1,570 ms) | | | met by the part the inline rows cost; the 10M-row ratio is noise |
| two tabs, 1,000 inline writes each, one flushing every 50 (`tests/browser/lake-local`) | File, Chromium | 2,000 commits and 20 flushes in 5.1 s (`file://`) and 5.2 s (http): about 390 commits/s; 0 violations, exactly 2,001 rows | exact count, 0 violations | any lost or doubled row | met |
| | File, WebKit | the same in 13.3 s and 12.8 s: about 150 commits/s; 0 violations | | | met |

The Enterprise ACID test ran 321 operations by 6 writers and 3 readers with inline writes, flushes and maintenance
on Kubernetes (kind) with 0 violations, and its interoperability suite checks that PyIceberg reads every flushed
snapshot equal.

What the numbers say:

- Compose writes. Two round trips through the relay are the floor, 1.2 to 2.8 ms. The read before the commit is a
  third, and encoding, the script runner and the page add about 1 ms. A profile of 100 one-row `INSERT`s gave a 1.2 ms
  read and a 2.3 ms commit, 3.7 ms in all. Going lower needs the read and the commit in one round trip (a function in
  the catalog that decides the commit), or fewer hops than browser, relay, PostgreSQL.
- Scan cost. A table scanned again pays one catalog row: opening it takes 2.6 ms with 10,000 rows inline against
  3.6 ms flushed in Chromium (WebKit 4.6 against 5.7), and in Compose the store read is 1.7 ms against 2.8 ms and a
  1M-row scan 64.3 ms against 68.2 ms flushed. The first scan after a commit is 205.6 against 153.5 ms flushed in
  Chromium and 208 against 151 ms in WebKit (10M rows). Decoding 10,000 inline rows takes 13 to 15 ms once per version,
  so no kernel is needed.
- One per Run. After a mouse click, Chromium holds the page's tasks (timers, `postMessage`, the answers of IndexedDB
  and `fetch`) until it has drawn the next frame, 13 to 15 ms; WebKit holds them 0 to 1 ms. `runScriptUi` waits for
  one task before the first statement, so a statement's `ms` is its own; a Run still takes 15 to 17 ms from click to
  done in Chromium, since the browser holds the answer either way. In WebKit a Run's one `INSERT` is 2 to 3 ms above
  the same `INSERT` in a script, likely the progress popup restyling the table while the statement's read is out.
- Load. Every number was taken with a load average between 6 and 18 on 10 cores. Scan medians moved by up to a third
  between runs, and Compose's single 10M-row scans by up to five times. Where two runs disagree, both are given.

## 8. References (read in full or checked by DOI)

- Sikka et al., "Efficient Transaction Processing in SAP HANA Database: The End of a Column Store Myth", SIGMOD 2012, doi:10.1145/2213836.2213946.
- Krueger et al., "Fast Updates on Read-Optimized Databases Using Multi-Core CPUs", PVLDB 5(1) 2011, doi:10.14778/2047485.2047491.
- Héman et al., "Positional Update Handling in Column Stores", SIGMOD 2010, doi:10.1145/1807167.1807227.
- Larson et al., "Real-Time Analytical Processing with SQL Server", PVLDB 8(12) 2015, doi:10.14778/2824032.2824071.
- Arulraj, Pavlo, Menon, "Bridging the Archipelago between Row-Stores and Column-Stores for Hybrid Workloads", SIGMOD 2016, doi:10.1145/2882903.2915231.
- Huang et al., "TiDB: A Raft-based HTAP Database", PVLDB 13(12) 2020, doi:10.14778/3415478.3415535.
- Armbrust et al., "Delta Lake: High-Performance ACID Table Storage over Cloud Object Stores", PVLDB 13(12) 2020, doi:10.14778/3415478.3415560.
- Jain et al., "Analyzing and Comparing Lakehouse Storage Systems", CIDR 2023.
- Agiwal et al., "Napa: Powering Scalable Data Warehousing with Robust Query Performance at Google", PVLDB 14(12) 2021, doi:10.14778/3476311.3476377.
- Stoica, Ailamaki, "Improving Flash Write Performance by Using Update Frequency", PVLDB 6(9) 2013, doi:10.14778/2536360.2536372.
- Bjørling et al., "ZNS: Avoiding the Block Interface Tax for Flash-based SSDs", USENIX ATC 2021.
- Apache Iceberg table spec (row lineage, deletion vectors, metastore commits) and Puffin spec, read on github.com/apache/iceberg main, 2026-11-03.
- DuckLake specification 1.1 and data inlining docs, ducklake.select, read 2026-11-03.
- pg_lake `docs/concepts.md` and `docs/iceberg-tables.md`, github.com/Snowflake-Labs/pg_lake, read 2026-11-03.
- PostgreSQL 18 manual: `CREATE TABLESPACE`, `ALTER TABLESPACE`, asynchronous I/O (`io_method`), logical decoding.
- Browser storage probes (IndexedDB, OPFS, Web Locks, BroadcastChannel; Chromium 153 and WebKit 26.6, `file://` and http), 2026-11-03.
