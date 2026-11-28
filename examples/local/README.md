# Query local files

Pick Parquet or CSV files, or a folder of them, and query them together with SQL, right in the browser. Nothing is
uploaded.

```
npm install
npm run dev
```

From the repository's `data/` folder, pick `orders.parquet` and `customers.parquet` under Files, and the `events`
folder under A folder. Each file is a table named after it. The folder is one table, `events`: its four part files
are read as one, and its `year=2024/month=01` folders become the columns `year` and `month`. Then join them:

```sql
SELECT e.month, c.country, count(*) AS events
FROM events e JOIN customers c ON c.customer_id = e.customer_id
GROUP BY e.month, c.country ORDER BY e.month, events DESC
```

The whole integration is three steps:

```jsx
// 1. one engine for the app
<ParisProvider engine={createEngine()}>

// 2. the picked files as a store: a file is a table, a folder (a path ending in /) is one table of its files
const store = useMemo(() => files(picked), [picked]);
const orders = useParquet(store, "orders.parquet");
const events = useParquet(store, "events/");

// 3. SQL over the tables
const result = useQuery("SELECT * FROM orders LIMIT 10");
```
