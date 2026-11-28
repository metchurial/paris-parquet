# Query files on this computer

Pick or drop Parquet and CSV files, or a whole folder, and query them with PostgreSQL's SQL. The files are read in
place, by slice, in this browser; nothing is uploaded and no server is involved but the one that serves the page.

```
cd examples/local-files
npm install
npm run dev            # http://localhost:5174
```

- **A file** is a table named after it: `orders.parquet` is `orders`.
- **A folder** is one table of every readable file under it. A Hive-partitioned folder's `year=2024/month=01/` parts
  become columns, so `SELECT month, count(*) FROM events GROUP BY month` reads each month's file.
- Large files stay responsive: the engine decodes in its own Worker and reads only the row groups a query needs.

| file | what it shows |
|---|---|
| `src/App.jsx` | `files(...)` as a store over what was picked or dropped; `useParquet` per file and per folder; `useTables` and `useQuery` |
| `check.mjs` | the built app in Chromium and WebKit, with the repository's `data/` picked: `npm run build && npm run check` |
