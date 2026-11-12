# data/

Three small parquet files and one partitioned folder (39 KB in total), so you can try the page the moment you clone
it: open `index.html`, then Open files… or Open a folder… on the Sources page, or drop a file on the page.

`tools/generators/sample-data.py` generates them, deterministically. They are checked in rather than generated on demand, so a
clone has something to open without installing pyarrow first.

| file | rows | cols | codec | what it is |
|---|---|---|---|---|
| `customers.parquet` | 40 | 7 | gzip | who ordered: city, country, tier, signup date, a nullable `newsletter` flag |
| `products.parquet` | 12 | 5 | uncompressed | the catalogue: category, `unit_price` as a decimal, `in_stock` |
| `orders.parquet` | 600 | 8 | snappy, 6 row groups | the fact table: references both, with quantity, amount, timestamp, status and a mostly-null `note` |
| `events/` | 256 in 4 parts | 5 + 2 | snappy | a hive-partitioned folder: `year=2024/month=01..04/part-0.parquet`, plus a `_SUCCESS` marker the page ignores |

## Things to try

### Joins

Open `orders` first; it joins two ways:

- `orders.customer_id` to `customers.customer_id`. 27 of the 600 orders are guest orders (`customer_id` 9999) that
  match no customer, so the inner join returns 573 rows: the missing 27 show that it is an inner join and not one that
  pads with nulls.
- `orders.product_id` to `products.product_id`, where every row matches.

`customers` and `products` are much smaller than `orders`, so they are the side that gets hashed, and `orders` is the
side whose row groups get narrowed. Join `customers` in, then join the result against `products`: open all three from
`data/` and a script reads each by its file name.

### A folder as one table

Open `data/events/` with Open a folder…. The four parts read as one 256-row table with `year` and `month` as columns
that are in none of the files: they come from the directory names, and are typed as numbers, not strings. The
`_SUCCESS` file next to them never appears as a part. `events.customer_id` covers all 40 customers, so the folder can
be joined to `customers.parquet` like any single file.

### Grouping and pivots

Join in `customers`, then `GROUP BY country` with `SUM(amount)` and `COUNT(*)`; add `status` as a second key and
switch to PIVOT to get one column per status, or ROLLUP or CUBE for subtotal rows. `country` by `category` (through
the products join) is the other pairing to pivot.

### Row groups

`orders` is written in 100-row groups, ordered by `ordered_at`, so a filter like `ordered_at > '2024-02-01'` skips
most of them. `order_id` works the same way; `status` does not.

## Scripts to try

Open `orders.parquet`, click New SQL (each one is a buffer, SQL 1, SQL 2, …, listed on the left), paste one of these
and press Run (or Ctrl/Cmd+Enter). Text the builder's zones cannot hold is read as a script and run by the plan
executor; the line under the editor says what ran, and the final `SELECT` fills the grid below. Running keeps nothing:
Derive keeps the result on screen as a numbered table (`derived_1`, `derived_2`, …), listed under derived on the left.
Every example below was run against these files, and the row counts are what it gives. The file covers 2024-01-02 to
2024-02-11 (six weeks, two months), 41 customers including the guest id 9999, and three statuses: `paid`, `pending`,
`refunded`. Three customers (1033, 1036, 1039) had every order refunded and two (1034, 1037) never had a refund, so
set operations over statuses have something on every side.

Share of the total, with a rank (10 rows): two CTEs, a `CROSS JOIN` to bring the total beside each row,
`RANK() OVER`.

```sql
WITH per_customer AS (
  SELECT customer_id, COUNT(*) AS orders, SUM(amount) AS revenue
  FROM orders
  WHERE status <> 'refunded'
  GROUP BY customer_id
),
total AS (SELECT SUM(revenue) AS all_revenue FROM per_customer)
SELECT p.customer_id, p.orders, p.revenue,
       ROUND(100 * p.revenue / t.all_revenue, 1) AS pct_of_total,
       RANK() OVER (ORDER BY p.revenue DESC) AS rnk
FROM per_customer p CROSS JOIN total t
ORDER BY rnk
LIMIT 10;
```

A running total by week, and the change from the week before (6 rows): `DATE_TRUNC`, a window with a frame, `LAG`.

```sql
WITH weekly AS (
  SELECT DATE_TRUNC('WEEK', ordered_at) AS week, COUNT(*) AS orders, SUM(amount) AS revenue
  FROM orders
  GROUP BY DATE_TRUNC('WEEK', ordered_at)
)
SELECT week, orders, revenue,
       SUM(revenue) OVER (ORDER BY week ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running,
       revenue - LAG(revenue) OVER (ORDER BY week) AS change
FROM weekly
ORDER BY week;
```

The three largest orders of every status, with their share of the status total (9 rows): a window inside a derived
table, filtered outside. PostgreSQL has no `QUALIFY`; this is the form that runs.

```sql
SELECT * FROM (
  SELECT status, order_id, amount,
         ROW_NUMBER() OVER (PARTITION BY status ORDER BY amount DESC, order_id) AS rn,
         ROUND(100 * amount / SUM(amount) OVER (PARTITION BY status), 2) AS pct_of_status
  FROM orders
) ranked
WHERE rn <= 3
ORDER BY status, rn;
```

First and latest order per customer, days between, for the regulars (8 rows): three derived tables joined on the same
key, and date subtraction.

```sql
SELECT f.customer_id, f.ordered_at AS first_order, l.ordered_at AS last_order,
       l.ordered_at::date - f.ordered_at::date AS days_active, n.orders
FROM (SELECT customer_id, MIN(ordered_at) AS ordered_at FROM orders GROUP BY customer_id) f
JOIN (SELECT customer_id, MAX(ordered_at) AS ordered_at FROM orders GROUP BY customer_id) l ON l.customer_id = f.customer_id
JOIN (SELECT customer_id, COUNT(*) AS orders FROM orders GROUP BY customer_id) n ON n.customer_id = f.customer_id
WHERE n.orders >= 15
ORDER BY days_active DESC, f.customer_id
LIMIT 8;
```

Customers who ordered in every month the file covers (10 rows): relational division with `HAVING` against a scalar
subquery.

```sql
SELECT customer_id, COUNT(*) AS orders, SUM(amount) AS revenue
FROM orders
GROUP BY customer_id
HAVING COUNT(DISTINCT EXTRACT(MONTH FROM ordered_at)) = (SELECT COUNT(DISTINCT EXTRACT(MONTH FROM ordered_at)) FROM orders)
ORDER BY revenue DESC
LIMIT 10;
```

Customers with both a refunded and a paid order, and those with refunds only (38 rows: 35 with both, 1033, 1036 and
1039 with refunds only): `INTERSECT`, `EXCEPT` and `UNION ALL` in one statement.

```sql
SELECT customer_id, 'both' AS which FROM (
  SELECT customer_id FROM orders WHERE status = 'refunded'
  INTERSECT
  SELECT customer_id FROM orders WHERE status = 'paid'
) a
UNION ALL
SELECT customer_id, 'refunds only' FROM (
  SELECT customer_id FROM orders WHERE status = 'refunded'
  EXCEPT
  SELECT customer_id FROM orders WHERE status = 'paid'
) b
ORDER BY which, customer_id;
```

Products bought together (10 rows): a self join of the file on the customer, `COUNT(DISTINCT)`, `HAVING`.

```sql
SELECT a.product_id AS product, b.product_id AS with_product, COUNT(DISTINCT a.customer_id) AS customers
FROM orders a
JOIN orders b ON b.customer_id = a.customer_id AND b.product_id > a.product_id
WHERE a.customer_id <> 9999
GROUP BY a.product_id, b.product_id
HAVING COUNT(DISTINCT a.customer_id) >= 20
ORDER BY customers DESC, product, with_product
LIMIT 10;
```

Orders far above their customer's average (10 rows): the join form of a correlated subquery.

```sql
SELECT o.order_id, o.customer_id, o.amount, ROUND(o.amount - a.avg_amount, 2) AS above_average
FROM orders o
JOIN (SELECT customer_id, AVG(amount) AS avg_amount FROM orders GROUP BY customer_id) a ON a.customer_id = o.customer_id
WHERE o.amount > a.avg_amount * 2
ORDER BY above_average DESC
LIMIT 10;
```

A temp view, then a pivot by hand (two statements, 3 rows): `CREATE TEMP VIEW` over the file, `CASE` buckets, one
column per status.

```sql
CREATE OR REPLACE TEMP VIEW big_orders AS
SELECT *, CASE WHEN amount >= 300 THEN 'large' WHEN amount >= 100 THEN 'medium' ELSE 'small' END AS size
FROM orders WHERE note IS NULL;
SELECT size,
       SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid,
       SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN status = 'refunded' THEN 1 ELSE 0 END) AS refunded,
       COUNT(*) AS total, ROUND(AVG(amount), 2) AS avg_amount
FROM big_orders
GROUP BY size
ORDER BY avg_amount DESC;
```

A temp table filled from the file, then joined back to it (two statements, 10 rows): `CREATE TEMP TABLE … AS`,
`FETCH FIRST`. The temp table `spend` shows in the tree and stays for the session.

```sql
CREATE TEMP TABLE spend AS
SELECT customer_id, EXTRACT(MONTH FROM ordered_at) AS month, SUM(amount) AS total
FROM orders
WHERE status <> 'refunded'
GROUP BY customer_id, EXTRACT(MONTH FROM ordered_at);
SELECT s.customer_id, s.month, s.total, o.order_id, o.amount
FROM spend s
JOIN orders o ON o.customer_id = s.customer_id AND EXTRACT(MONTH FROM o.ordered_at) = s.month
WHERE o.amount > s.total * 0.5 AND s.total > 200
ORDER BY s.total DESC, o.amount DESC
FETCH FIRST 10 ROWS ONLY;
```

A parameters row in a temp table, crossed into every customer (with `customers.parquet` open too; two statements, 40
rows by 12 columns): the date frame of the orders computed once into a one-row `params`, then `CROSS JOIN`ed beside
each customer for tenure and a signup check.

```sql
CREATE TEMP TABLE params AS
SELECT MIN(ordered_at)::date AS first_day,
       MAX(ordered_at)::date AS last_day,
       MAX(ordered_at)::date + 1 AS as_of,
       MIN(ordered_at)::date + 21 AS midpoint,
       MAX(ordered_at)::date - MIN(ordered_at)::date + 1 AS days_covered
FROM orders;
SELECT c.customer_id,
       c.name,
       c.city,
       c.country,
       CASE WHEN c.country IN ('FR', 'DE', 'ES', 'PT') THEN 'Europe' WHEN c.country = 'KR' THEN 'Asia' ELSE 'Other' END AS market,
       c.tier,
       CASE c.tier WHEN 'pro' THEN 3 WHEN 'plus' THEN 2 ELSE 1 END AS tier_rank,
       c.signup_date,
       EXTRACT(YEAR FROM c.signup_date)::text || '-Q' || EXTRACT(QUARTER FROM c.signup_date)::text AS signup_cohort,
       GREATEST(0, pr.as_of - c.signup_date) AS tenure_days,
       CASE WHEN c.signup_date > pr.first_day THEN 1 ELSE 0 END AS signed_up_in_or_after_period,
       CASE WHEN c.newsletter IS NULL THEN 'unknown' WHEN c.newsletter THEN 'subscribed' ELSE 'opted out' END AS newsletter_status
FROM customers AS c
CROSS JOIN params AS pr;
```

### Building on a result

Run any of the above and Derive it. The result is `derived_1`: clicked on the left, the editor says
`SELECT * FROM derived_1;`, and under it the script it came from, in one block comment between
`/* @paris:script begin` and `@paris:script end */`, so its lines copy out as plain SQL. The block is never part of
the query, and anything that keeps texts can cut it on those two markers. Double-click its row in the tree to give it
a name of your own; the name is what the builder writes and what later scripts read.

Under the row, a caret opens what the result is made of: each CTE, view, derived table and subquery is a row with its
row count, nested as it was made. A CTE several parts read is listed where it was computed and, under every other part
that reads it, as a light row (`params, computed under target`) that opens it. None of them is kept: the first click
runs the statement again, as it ran (the tables as that statement read them, even if the script changed them after
it), for that part alone, and shows it. From then on a script can read it by its name, or as `derived_1.weekly` (a part
whose name is taken, by an open file or another part, is listed as `derived_1_weekly`).
`tests/integration/derived-tree` checks every part of the scripts here against PostgreSQL 18.6. A later script reads
the result like a table:

```sql
SELECT d.customer_id, d.total, COUNT(*) AS n
FROM derived_1 d JOIN orders o ON o.customer_id = d.customer_id
GROUP BY d.customer_id, d.total
ORDER BY n DESC
LIMIT 3;
```

### Across the files

Every dataset opened in this page load is a table by its file name, whichever one is on screen: open all three, click
any of them, and a script reads the others (5 rows).

```sql
SELECT c.country, p.category, COUNT(*) AS n
FROM orders o
JOIN customers c ON c.customer_id = o.customer_id
JOIN products p ON p.product_id = o.product_id
GROUP BY c.country, p.category
ORDER BY n DESC, c.country, p.category
LIMIT 5;
```

### The long ones

`customer-scorecard.sql` (40 rows by 86 columns) is a thousand-line single statement, 51 CTEs over all three files,
that scores every customer: RFM segment, Pareto band, momentum from the first three weeks to the last three, refunds
against their country's rate, a next-best offer from their favourite category, and a 0 to 100 health score with its
parts. Open all three files, paste it into a New SQL, and Run.

`target-mart.sql` (73 rows by 70 columns) is the CTE shape a reporting mart usually takes, one statement that reads
down. `params` holds the run's dates. `target` holds the records: the last week's paid and pending orders, each with
its own look-back starts (`d - 7`, and `d - INTERVAL '1 month'` and `'3 months'` cast back to a `date`). `hist` is the
slice of `orders` those look-backs can reach. Nine blocks of CTEs, each ending in an `att_*` CTE keyed by the target's
`order_id`, attach customer, product, week, month and quarter history, previous order, category habits, refunds and
peer comparisons. The final `SELECT` left-joins them all onto `target` and adds flags and a segment. Open all three
files, paste it into a New SQL, and Run; Derive it, and the caret under the result opens any CTE on its own.

The Compose shape seeds a larger dataset, a TPC-DS-schema one in `lake.tpcds` (`deploy/compose/README.md`).

## Regenerating

```sh
python3 tools/generators/sample-data.py              # needs pyarrow; writes data/
uv run --with pyarrow tools/generators/sample-data.py   # or without installing it
```

The generator is seeded, so an unedited regeneration is byte-identical and leaves `git status` clean, as long as it is
the same pyarrow, which stamps its own version into the footer.
