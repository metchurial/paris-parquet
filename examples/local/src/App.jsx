import { files } from "paris-parquet";
import { useParquet, useQuery } from "paris-parquet/react";
import { useMemo, useState } from "react";

export function App() {
  const [picked, setPicked] = useState([]);
  const store = useMemo(() => files(picked), [picked]);

  return (
    <main>
      <h1>Query local files</h1>
      <input type="file" multiple accept=".parquet,.csv" onChange={(e) => setPicked([...e.target.files])} />
      {picked.map((file) => <Table key={file.name} store={store} file={file.name} />)}
      {picked.length > 0 && <Query />}
    </main>
  );
}

function Table({ store, file }) {
  const table = useParquet(store, file);
  if (table.error) return <p>{file}: {table.error.message}</p>;
  if (!table.table) return <p>{file}: reading…</p>;
  return <p><b>{table.table.name}</b> · {table.table.rows} rows · {table.table.columns.map((c) => c.name).join(", ")}</p>;
}

function Query() {
  const [sql, setSql] = useState("SELECT * FROM orders LIMIT 10");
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
