// Files on this computer, queried where they are: pick or drop parquet and CSV files, or a whole folder. Each file
// is a table named after it; a folder is one table of every file under it (a Hive-partitioned folder's year=2024/
// becomes a column). Files are read in place, by slice, and nothing leaves the browser.
import { files } from "paris-parquet";
import { useParquet, useQuery, useTables } from "paris-parquet/react";
import { useMemo, useState } from "react";

const READABLE = /\.(parquet|pq|csv|tsv|psv)(\.gz)?$/i;
const tableName = (path) => (path.replace(/\/+$/, "").split("/").pop() || "t").replace(READABLE, "").replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1");

/** What the person gave: single files, each a table, and folders, each one table. */
function groupsOf(list) {
  const single = [], folders = new Map();
  for (const f of list) {
    const rel = f.webkitRelativePath || "";
    if (!READABLE.test(f.name)) continue;
    if (rel.includes("/")) {
      const top = rel.split("/")[0];
      if (!folders.has(top)) folders.set(top, []);
      folders.get(top).push(f);
    } else single.push(f);
  }
  return { single, folders: [...folders] };
}

export function App() {
  const [given, setGiven] = useState([]);
  const take = (list) => setGiven((g) => [...g, ...[...list].filter((f) => READABLE.test(f.name))]);
  /* one store over every file given: a file's key is its folder path, so a folder is a prefix */
  const store = useMemo(() => (given.length ? files(given, { name: "this computer" }) : null), [given]);
  const { single, folders } = groupsOf(given);

  return (
    <main>
      <h1>Query files on this computer</h1>
      <p className="lede">Parquet and CSV files, read in place by this browser. Nothing is uploaded.</p>
      <Drop onFiles={take} />
      {store && (
        <section className="tables">
          {single.map((f) => <Table key={f.name} store={store} path={f.name} />)}
          {folders.map(([top, list]) => <Table key={top} store={store} path={`${top}/`} count={list.length} />)}
        </section>
      )}
      <Sql />
    </main>
  );
}

function Drop({ onFiles }) {
  const [over, setOver] = useState(false);
  return (
    <div className={`drop ${over ? "over" : ""}`} onDragOver={(e) => (e.preventDefault(), setOver(true))} onDragLeave={() => setOver(false)}
      onDrop={(e) => (e.preventDefault(), setOver(false), onFiles(e.dataTransfer.files))}>
      <p>Drop parquet or CSV files here, or</p>
      <label className="button">choose files<input type="file" multiple accept=".parquet,.pq,.csv,.tsv,.psv,.gz" onChange={(e) => onFiles(e.target.files)} hidden data-testid="files" /></label>
      <label className="button">choose a folder<input type="file" webkitdirectory="" multiple onChange={(e) => onFiles(e.target.files)} hidden data-testid="folder" /></label>
    </div>
  );
}

function Table({ store, path, count }) {
  const name = tableName(path);
  const t = useParquet(store, path, { as: name });
  return (
    <div className="card">
      <strong>{name}</strong> <span className="muted">{path}{count ? `, ${count} files` : ""}</span>
      {t.status === "loading" && <p className="muted">Reading its footer…</p>}
      {t.status === "error" && <p role="alert">{t.error.message}</p>}
      {t.table && (
        <p className="muted">
          {t.table.rows?.toLocaleString()} rows · {t.table.columns.map((c) => `${c.name} ${c.type}`).join(", ")}
        </p>
      )}
    </div>
  );
}

function Sql() {
  const tables = useTables().filter((t) => t.status === "ready");
  const [text, setText] = useState("");
  const [asked, setAsked] = useState(null);
  const q = useQuery(asked, { enabled: !!asked, limit: 500 });
  const sql = text || (tables[0] ? `SELECT *\nFROM ${tables[0].name}\nLIMIT 20` : "");
  if (!tables.length) return null;
  const run = () => (asked === sql ? q.refetch() : setAsked(sql));
  return (
    <section className="card">
      <h2>SQL <span className="muted">PostgreSQL, over {tables.map((t) => t.name).join(", ")}</span></h2>
      <textarea aria-label="SQL" rows={6} spellCheck={false} value={sql} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => ((e.metaKey || e.ctrlKey) && e.key === "Enter" ? (e.preventDefault(), run()) : null)} />
      <button type="button" onClick={run}>{q.status === "loading" ? "Running…" : "Run (Ctrl/Cmd+Enter)"}</button>
      {q.status === "refused" && <p role="alert" className="refused">Not answered: {q.refused.why}</p>}
      {q.status === "error" && <p role="alert">{q.error.message}</p>}
      {q.data && (
        <>
          <table id="result">
            <thead><tr>{q.data.columns.map((c) => <th key={c.name}>{c.name}</th>)}</tr></thead>
            <tbody>{q.data.rows.map((r, i) => <tr key={i}>{q.data.columns.map((c) => <td key={c.name}>{r[c.name] === null ? <em>null</em> : String(r[c.name])}</td>)}</tr>)}</tbody>
          </table>
          <p className="muted" id="report">{q.data.numRows.toLocaleString()} rows in {q.report.ms} ms · {q.report.steps.map((s) => s.op).join(" → ")}</p>
        </>
      )}
    </section>
  );
}
