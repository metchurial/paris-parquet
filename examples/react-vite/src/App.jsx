// The example: a store, its listing, the tables opened from it, and SQL over them. Each panel is one hook:
// useStoreList (the listing), useParquet (a table), useTables (what is open), useDiagnostics (the text as it is
// typed), useQuery (the answer, and what it read).
import { useDiagnostics, useParquet, useQuery, useStoreList, useTables } from "paris-parquet/react";
import { useMemo, useState } from "react";
import { AUTH_FIELDS, KINDS, makeStore } from "./stores.js";

const FIRST_SQL = `SELECT c.country, o.status, count(*) AS orders, sum(o.amount) AS amount
FROM orders o
JOIN customers c ON c.customer_id = o.customer_id
GROUP BY c.country, o.status
ORDER BY amount DESC
LIMIT 10`;

const kb = (n) => (n == null ? "" : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const nameOf = (path) => (path.replace(/\/+$/, "").split("/").pop() || "t").replace(/\.(parquet|pq|csv|tsv)$/i, "").replace(/[^A-Za-z0-9_]/g, "_");

export function App() {
  const [kind, setKind] = useState("sample");
  const [form, setForm] = useState({ auth: "anonymous" });
  const [picked, setPicked] = useState(null);
  const [connected, setConnected] = useState({ kind: "sample", form: {}, picked: null });
  const store = useMemo(() => makeStore(connected.kind, connected.form, connected.picked), [connected]);
  const [opened, setOpened] = useState([{ path: "orders.parquet", as: "orders" }, { path: "customers.parquet", as: "customers" }]);

  const open = (path) => setOpened((o) => (o.some((t) => t.path === path) ? o : [...o, { path, as: nameOf(path) }]));
  const connect = () => {
    setConnected({ kind, form, picked });
    setOpened([]);
  };

  return (
    <main>
      <h1>paris-parquet in React</h1>
      <p className="lede">Tables read in this browser by HTTP range, footers first; PostgreSQL's SQL over them in the engine's Worker.</p>
      <section className="grid">
        <div>
          <StoreForm kind={kind} setKind={setKind} form={form} setForm={setForm} setPicked={setPicked} onConnect={connect} />
          {store && <Listing store={store} onOpen={open} />}
        </div>
        <div>
          <h2>Tables</h2>
          {store && opened.map((t) => <Table key={`${connected.kind}:${t.path}`} store={store} path={t.path} as={t.as} onClose={() => setOpened((o) => o.filter((x) => x !== t))} />)}
          {!opened.length && <p className="muted">Open an object or a folder from the listing.</p>}
          <OpenTables />
        </div>
      </section>
      <Sql />
    </main>
  );
}

function StoreForm({ kind, setKind, form, setForm, setPicked, onConnect }) {
  const k = KINDS[kind];
  const set = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));
  return (
    <form className="card" onSubmit={(e) => (e.preventDefault(), onConnect())}>
      <h2>Store</h2>
      <label>Where <select value={kind} onChange={(e) => setKind(e.target.value)}>{Object.entries(KINDS).map(([id, v]) => <option key={id} value={id}>{v.label}</option>)}</select></label>
      {kind === "files" && <label>Files <input type="file" multiple accept=".parquet,.csv,.tsv" onChange={(e) => setPicked([...e.target.files])} /></label>}
      {k.fields.map((f) => <label key={f}>{f} <input value={form[f] ?? ""} onChange={set(f)} placeholder={f === "endpoint" ? "optional" : ""} /></label>)}
      {k.auths?.length > 0 && <label>Auth <select value={form.auth} onChange={set("auth")}>{k.auths.map((a) => <option key={a}>{a}</option>)}</select></label>}
      {k.auths?.includes(form.auth) && AUTH_FIELDS[form.auth].map((f) => <label key={f}>{f} <input value={form[f] ?? ""} onChange={set(f)} type={/secret|bearer|sas/i.test(f) ? "password" : "text"} /></label>)}
      <button type="submit">Connect</button>
    </form>
  );
}

function Listing({ store, onOpen }) {
  const [prefix, setPrefix] = useState("");
  const list = useStoreList(store, prefix);
  const up = prefix.replace(/[^/]+\/$/, "");
  return (
    <div className="card">
      <h2>{store.name}<span className="muted">/{prefix}</span></h2>
      {list.status === "error" && <p role="alert">{list.error.message}</p>}
      <ul className="listing">
        {prefix && <li><button type="button" className="link" onClick={() => setPrefix(up)}>..</button></li>}
        {list.prefixes.map((p) => (
          <li key={p}>
            <button type="button" className="link" onClick={() => setPrefix(p)}>{p.slice(prefix.length)}</button>
            <button type="button" onClick={() => onOpen(p)}>open folder as a table</button>
          </li>
        ))}
        {list.entries.map((e) => (
          <li key={e.key}>
            <span>{e.key.slice(prefix.length)} <span className="muted">{kb(e.size)}</span></span>
            <button type="button" onClick={() => onOpen(e.key)}>open</button>
          </li>
        ))}
      </ul>
      {list.hasMore && <button type="button" onClick={list.more}>more</button>}
    </div>
  );
}

function Table({ store, path, as, onClose }) {
  const t = useParquet(store, path, { as });
  return (
    <div className="card table">
      <div className="row">
        <strong>{as}</strong>
        <span className="muted">{path}</span>
        <button type="button" onClick={onClose} aria-label={`close ${as}`}>×</button>
      </div>
      {t.status === "loading" && <p className="muted">Reading its footer…</p>}
      {t.status === "error" && <p role="alert">{t.error.message}</p>}
      {t.table && (
        <p className="muted">
          {t.table.rows?.toLocaleString()} rows · {t.table.rowGroups} row groups · {t.table.files} file{t.table.files === 1 ? "" : "s"} · {kb(t.table.size)}
          <br />
          {t.table.columns.map((c) => `${c.name} ${c.type}`).join(", ")}
        </p>
      )}
    </div>
  );
}

function OpenTables() {
  const tables = useTables();
  return <p className="muted">Open: {tables.map((t) => `${t.name} (${t.status})`).join(", ") || "none"}</p>;
}

function Sql() {
  const [text, setText] = useState(FIRST_SQL);
  const [asked, setAsked] = useState(null);
  /* errors and warnings; the front end's notes on portability to other dialects are left out here */
  const diagnostics = useDiagnostics(text).diagnostics.filter((d) => d.severity === "error" || d.severity === "warning");
  const q = useQuery(asked, { enabled: !!asked, limit: 1000 });
  const run = () => (asked === text ? q.refetch() : setAsked(text));
  return (
    <section className="card">
      <h2>SQL <span className="muted">PostgreSQL</span></h2>
      <textarea aria-label="SQL" value={text} rows={8} spellCheck={false} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => ((e.metaKey || e.ctrlKey) && e.key === "Enter" ? (e.preventDefault(), run()) : null)} />
      {diagnostics.length > 0 && <ul className="diagnostics">{diagnostics.map((d, i) => <li key={i} className={d.severity}>{d.message}</li>)}</ul>}
      <div className="row">
        <button type="button" onClick={run} disabled={q.status === "loading"}>{q.status === "loading" ? "Running…" : "Run (Ctrl/Cmd+Enter)"}</button>
        {q.status === "loading" && <button type="button" onClick={q.cancel}>Cancel</button>}
      </div>
      {q.status === "refused" && <p role="alert" className="refused">Not answered: <strong>{q.refused.construct}</strong>. {q.refused.why}</p>}
      {q.status === "error" && <p role="alert">{q.error.message}</p>}
      {q.data && <Result data={q.data} report={q.report} stale={q.isStale} />}
    </section>
  );
}

function Result({ data, report, stale }) {
  const shown = data.rows.slice(0, 200);
  return (
    <div className={stale ? "stale" : ""}>
      <table id="result">
        <thead><tr>{data.columns.map((c) => <th key={c.name}>{c.name} <small>{c.type}</small></th>)}</tr></thead>
        <tbody>{shown.map((row, i) => <tr key={i}>{data.columns.map((c) => <td key={c.name}>{row[c.name] === null ? <em>null</em> : String(row[c.name])}</td>)}</tr>)}</tbody>
      </table>
      <p className="muted" id="report">
        {data.numRows.toLocaleString()} rows{data.truncated ? " (cut at the limit)" : ""} in {report.ms} ms · {report.steps.map((s) => `${s.op} ${s.rows}`).join(" → ")}
        <br />
        {report.sources.filter((s) => s.requests).map((s) => `${s.key}: ${s.requests} range request${s.requests === 1 ? "" : "s"}, ${kb(s.bytesFetched)}`).join(" · ") || "nothing read: the footers in hand answered"}
      </p>
    </div>
  );
}
