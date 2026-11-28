// A MinIO bucket read from the browser two ways, neither of which gives the page MinIO's own keys:
// - temporary keys: the app's server asks MinIO's STS for keys that last 15 minutes (GET /api/credentials), and the
//   page signs each range read with them itself (SigV4, sts());
// - broker: the page asks the app's server to sign each request (POST /api/sign, broker()) and holds no key at all.
import { broker, s3, sts } from "paris-parquet";
import { useParquet, useQuery, useStoreList } from "paris-parquet/react";
import { useEffect, useMemo, useState } from "react";

const FIRST_SQL = `SELECT e.event, count(*) AS events, count(DISTINCT e.customer_id) AS customers, round(avg(e.seconds)::numeric, 1) AS avg_seconds
FROM events e
GROUP BY e.event
ORDER BY events DESC`;

export function App() {
  const [config, setConfig] = useState(null);
  const [mode, setMode] = useState("sts");
  useEffect(() => {
    fetch("/api/config").then((r) => r.json()).then(setConfig, () => setConfig({ error: "the app's server does not answer: npm run server" }));
  }, []);
  /* a store per mode: the same bucket, signed two ways */
  const store = useMemo(() => {
    if (!config?.endpoint) return null;
    const auth = mode === "sts" ? sts(() => fetch("/api/credentials").then((r) => r.json())) : broker("/api/sign");
    return s3({ bucket: config.bucket, endpoint: config.endpoint, region: config.region, auth, name: `${config.bucket} (${mode})` });
  }, [config, mode]);
  if (config?.error) return <main><p role="alert">{config.error}</p></main>;
  return (
    <main>
      <h1>Query a MinIO bucket</h1>
      <p className="lede">{config ? `${config.endpoint}/${config.bucket}` : "…"}, read by range from this browser.</p>
      <div className="modes" role="radiogroup" aria-label="How requests are signed">
        <label><input type="radio" name="mode" checked={mode === "sts"} onChange={() => setMode("sts")} /> temporary keys from MinIO's STS, signed here</label>
        <label><input type="radio" name="mode" checked={mode === "broker"} onChange={() => setMode("broker")} /> the app's server signs each request</label>
      </div>
      {store && (
        <>
          <Listing store={store} />
          <section className="tables">
            <Table store={store} path="events/" as="events" />
            <Table store={store} path="orders.parquet" as="orders" />
            <Table store={store} path="customers.parquet" as="customers" />
          </section>
          <Sql />
        </>
      )}
    </main>
  );
}

function Listing({ store }) {
  const [prefix, setPrefix] = useState("");
  const list = useStoreList(store, prefix);
  return (
    <div className="card">
      <strong>{store.name}</strong> <span className="muted">/{prefix}</span>
      {list.status === "error" && <p role="alert">{list.error.message}</p>}
      <ul className="listing" aria-label="listing">
        {prefix && <li><button type="button" className="link" onClick={() => setPrefix(prefix.replace(/[^/]+\/$/, ""))}>..</button></li>}
        {list.prefixes.map((p) => <li key={p}><button type="button" className="link" onClick={() => setPrefix(p)}>{p.slice(prefix.length)}</button></li>)}
        {list.entries.map((e) => <li key={e.key}><span>{e.key.slice(prefix.length)}</span><span className="muted">{Math.max(1, Math.round(e.size / 1024))} KB</span></li>)}
      </ul>
    </div>
  );
}

function Table({ store, path, as }) {
  const t = useParquet(store, path, { as });
  return (
    <div className="card">
      <strong>{as}</strong> <span className="muted">{path}</span>
      {t.status === "loading" && <p className="muted">Reading its footer…</p>}
      {t.status === "error" && <p role="alert">{t.error.message}</p>}
      {t.table && <p className="muted">{t.table.rows?.toLocaleString()} rows in {t.table.files} file{t.table.files === 1 ? "" : "s"}</p>}
    </div>
  );
}

function Sql() {
  const [text, setText] = useState(FIRST_SQL);
  const [asked, setAsked] = useState(null);
  const q = useQuery(asked, { enabled: !!asked });
  const run = () => (asked === text ? q.refetch() : setAsked(text));
  return (
    <section className="card">
      <h2>SQL <span className="muted">PostgreSQL, over events, orders and customers</span></h2>
      <textarea aria-label="SQL" rows={6} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)}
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
          <p className="muted" id="report">
            {q.data.numRows} rows in {q.report.ms} ms ·{" "}
            {q.report.sources.filter((s) => s.requests).map((s) => `${s.key}: ${s.requests} range request${s.requests === 1 ? "" : "s"}`).join(" · ") || "the footers in hand answered"}
          </p>
        </>
      )}
    </section>
  );
}
