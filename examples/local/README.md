# Query local files

Pick Parquet or CSV files and query them with SQL, right in the browser. Nothing is uploaded.

```
npm install
npm run dev
```

Pick `orders.parquet` from the repository's `data/` folder and run `SELECT * FROM orders LIMIT 10`.

The whole integration is three steps:

```jsx
// 1. one engine for the app
<ParisProvider engine={createEngine()}>

// 2. the picked files as a store, each file a table named after it
const store = useMemo(() => files(picked), [picked]);
const table = useParquet(store, "orders.parquet");

// 3. SQL over the tables
const result = useQuery("SELECT * FROM orders LIMIT 10");
```
