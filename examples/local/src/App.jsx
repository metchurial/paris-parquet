import { files } from "paris-parquet";
import { useParquet, useQuery } from "paris-parquet/react";
import { useMemo, useState } from "react";

export function App() {
  const [picked, setPicked] = useState([]);
  const store = useMemo(() => files(picked), [picked]);
  const add = (e) => setPicked((before) => [...before, ...e.target.files]);

  // A picked file is a table. A picked folder is one table of every file in it, and its year=2024/ folders are columns.
  const paths = [...new Set(picked.map((f) => (f.webkitRelativePath ? f.webkitRelativePath.split("/")[0] + "/" : f.name)))];

  return (
    <main>
      <h1>Query local files</h1>
      <label>Files <input type="file" multiple accept=".parquet,.csv" onChange={add} /></label>{" "}
      <label>A folder <input type="file" webkitdirectory="" onChange={add} /></label>
      {paths.map((path) => <Table key={path} store={store} path={path} />)}
      {paths.length > 0 && <Query />}
    </main>
  );
}

function Table({ store, path }) {
  const table = useParquet(store, path);
  if (table.error) return <p>{path}: {table.error.message}</p>;
  if (!table.table) return <p>{path}: reading…</p>;
  const { name, rows, files, columns } = table.table;
  return <p><b>{name}</b> · {rows} rows{files > 1 ? ` in ${files} files` : ""} · {columns.map((c) => c.name).join(", ")}</p>;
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
