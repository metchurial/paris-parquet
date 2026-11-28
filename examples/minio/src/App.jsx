import { broker, s3 } from "paris-parquet";
import { useParquet, useQuery } from "paris-parquet/react";
import { useState } from "react";

// the bucket, with each request signed by the app's server (server.mjs)
const lake = s3({
  bucket: "lake",
  endpoint: import.meta.env.VITE_MINIO_URL ?? "http://127.0.0.1:9000",
  auth: broker("/sign"),
});

export function App() {
  const orders = useParquet(lake, "orders.parquet");
  const events = useParquet(lake, "events/", { as: "events" }); // a folder is one table

  return (
    <main>
      <h1>Query a MinIO bucket</h1>
      <Table table={orders} />
      <Table table={events} />
      <Query />
    </main>
  );
}

function Table({ table }) {
  if (table.error) return <p>{table.error.message}</p>;
  if (!table.table) return <p>reading…</p>;
  return <p><b>{table.table.name}</b> · {table.table.rows} rows in {table.table.files} file(s)</p>;
}

function Query() {
  const [sql, setSql] = useState("SELECT event, count(*) AS n FROM events GROUP BY event ORDER BY n DESC");
  const [run, setRun] = useState(null);
  const result = useQuery(run, { enabled: !!run });

  return (
    <section>
      <textarea rows={5} cols={80} value={sql} onChange={(e) => setSql(e.target.value)} />
      <br />
      <button onClick={() => setRun(sql)}>Run</button>
      {result.refused && <p>Not answered: {result.refused.why}</p>}
      {result.error && <p>{result.error.message}</p>}
      {result.data && <Rows data={result.data} />}
    </section>
  );
}

function Rows({ data }) {
  return (
    <table>
      <thead>
        <tr>{data.columns.map((c) => <th key={c.name}>{c.name}</th>)}</tr>
      </thead>
      <tbody>
        {data.rows.map((row, i) => (
          <tr key={i}>{data.columns.map((c) => <td key={c.name}>{String(row[c.name])}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}
