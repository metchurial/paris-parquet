// The workspace's decisions (src/page/application/use-cases/workspace.js, P14), with no page and no network: the
// three-way merge two tabs rely on, what a manifest puts back on a page that has part of it, and a session against a
// pretend backend: files sent in pieces and kept, a file over the cap not kept, tables sent when new or changed and
// not when the same, blobs let go once nothing names them, a write refused by a newer version put on that one, and a
// restore that failed part-way deleting nothing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WS_CHUNK, wsAgreed, wsBlobs, wsEmpty, wsMerge, wsNormal, wsRestorePlan, wsSession } from "../../../../../src/page/application/use-cases/workspace.js";

const buf = (key, text, name = key) => ({ key, name, text });
const file = (path, blob) => ({ path, size: 10, blob });
const table = (key, blob, rows = 1) => ({ key, kind: "temp", name: key, rows, blob, meta: {} });
const M = (o) => ({ ...wsEmpty(), ...o });

describe("wsMerge", () => {
  it("puts this tab's change on the other's manifest: adds, removals and edits by key, the rest theirs", () => {
    const base = M({ buffers: [buf("a", "1"), buf("b", "2")], files: [file("x.parquet", "X")] });
    const mine = M({ buffers: [buf("a", "1 changed"), buf("c", "new")], files: [file("x.parquet", "X")] });
    /* the other tab added d and a file, and changed b */
    const theirs = M({ buffers: [buf("a", "1"), buf("b", "2 theirs"), buf("d", "theirs")], files: [file("x.parquet", "X"), file("y.parquet", "Y")] });
    const out = wsMerge(base, mine, theirs);
    assert.deepEqual(out.buffers.map((b) => [b.key, b.text]), [["a", "1 changed"], ["d", "theirs"], ["c", "new"]]);
    assert.deepEqual(out.files.map((f) => f.path), ["x.parquet", "y.parquet"]);
  });

  it("keeps what the other tab changed when this one did not touch it, and takes a place and settings only when this tab moved them", () => {
    const base = M({ place: { kind: "file", name: "a" }, settings: { trace: "" } });
    const theirs = M({ place: { kind: "sql", name: "SQL 2" }, settings: { trace: "db" }, seq: 4 });
    assert.deepEqual(wsMerge(base, base, theirs).place, { kind: "sql", name: "SQL 2" });
    assert.equal(wsMerge(base, base, theirs).settings.trace, "db");
    const mine = M({ place: { kind: "table", name: "t" }, settings: { trace: "*" }, seq: 2 });
    const out = wsMerge(base, mine, theirs);
    assert.deepEqual(out.place, { kind: "table", name: "t" });
    assert.equal(out.settings.trace, "*");
    assert.equal(out.seq, 4);
  });

  it("never brings back what the other tab removed, and removes what this tab removed even when the other changed it", () => {
    const base = M({ tables: [table("t1", "A"), table("t2", "B")] });
    const mine = M({ tables: [table("t1", "A")] });
    const theirs = M({ tables: [table("t2", "B2")] });
    assert.deepEqual(wsMerge(base, mine, theirs).tables, []);
  });
});

describe("wsRestorePlan and wsAgreed", () => {
  const server = M({ buffers: [buf("a", "1"), buf("b", "2")], files: [file("x", "X"), file("y", "Y")], tables: [table("t", "T")], place: { kind: "none", view: "sql" }, settings: { trace: "pool" } });

  it("puts back only what the page does not have, by key", () => {
    const plan = wsRestorePlan(server, new Set(["b:a", "f:y"]));
    assert.deepEqual(plan.buffers.map((b) => b.key), ["b"]);
    assert.deepEqual(plan.files.map((f) => f.path), ["x"]);
    assert.deepEqual(plan.tables.map((t) => t.key), ["t"]);
    assert.equal(plan.settings.trace, "pool");
  });

  it("agrees on what came back and what was found gone, and nothing else", () => {
    const agreed = wsAgreed(server, new Set(["b:a", "f:x"]), new Set(["t:t"]));
    assert.deepEqual(agreed.buffers.map((b) => b.key), ["a"]);
    assert.deepEqual(agreed.files.map((f) => f.path), ["x"]);
    assert.deepEqual(agreed.tables.map((t) => t.key), ["t"]);
  });

  it("reads an empty or damaged manifest as an empty one", () => {
    assert.deepEqual(wsNormal(null), wsEmpty());
    assert.deepEqual(wsNormal({ buffers: "x", files: [null, { path: "p" }], tables: [{ key: 1 }] }).files, []);
    assert.deepEqual([...wsBlobs(server)].sort(), ["T", "X", "Y"]);
  });
});

/** A backend in memory, with the same answers as src/server/workspace. */
function fakeBackend({ fileBytes = 1000, userBytes = 1e9 } = {}) {
  const b = { version: 0, manifest: null, blobs: new Map(), puts: 0, deleted: [], saves: [], ids: 0 };
  b.client = {
    async load() {
      return { version: b.version, manifest: b.manifest && JSON.parse(JSON.stringify(b.manifest)), limits: { fileBytes, userBytes, usedBytes: 0 } };
    },
    async save(version, manifest) {
      if (version !== b.version) return { ok: false, version: b.version, manifest: JSON.parse(JSON.stringify(b.manifest)) };
      b.version++;
      b.manifest = JSON.parse(JSON.stringify(manifest));
      b.saves.push(b.manifest);
      return { ok: true, version: b.version };
    },
    async createBlob(size) {
      if (size > fileBytes) return { refused: "file", why: "too big" };
      const id = "blob-" + ++b.ids;
      b.blobs.set(id, { size, held: 0 });
      return { id };
    },
    async putBlob(id, offset, bytes) {
      const x = b.blobs.get(id);
      if (offset !== x.held) return { size: x.held, complete: false, conflict: true };
      x.held += bytes.length;
      b.puts++;
      return { size: x.held, complete: x.held === x.size };
    },
    async deleteBlob(id) {
      b.deleted.push(id);
      b.blobs.delete(id);
    },
  };
  return b;
}

/** A page in memory: its buffers, files and tables as the session reads them. */
function fakePage() {
  const p = { seq: 0, buffers: [], files: [], tables: [], place: null, trace: "", applied: [], notes: new Map(), encodes: 0 };
  p.port = {
    snapshot: () => ({ seq: p.seq, buffers: p.buffers.map((x) => ({ ...x })), active: null, files: p.files, tables: p.tables.map((t) => ({ ...t, encode: async () => { p.encodes++; return t.bytes ? { bytes: t.bytes } : { why: "nested" }; } })), place: p.place, settings: { trace: p.trace } }),
    files: () => p.files,
    present: () => new Set([...p.buffers.map((x) => "b:" + x.key), ...p.files.map((f) => "f:" + f.path), ...p.tables.map((t) => "t:" + t.key)]),
    async apply(plan) {
      p.applied.push(plan);
      p.seq = Math.max(p.seq, plan.seq);
      p.buffers.push(...plan.buffers.map((x) => ({ key: x.key, name: x.name, text: x.text })));
      p.files.push(...plan.files.map((f) => ({ path: f.path, size: f.size, src: null, blob: f.blob })));
      for (const t of plan.tables) p.tables.push({ key: t.key, kind: t.kind, name: t.name, rows: t.rows, meta: t.meta, stamp: "s-" + t.key, bytes: new Uint8Array(3) });
      if (plan.settings.trace !== undefined) p.trace = plan.settings.trace;
      return { present: p.port.present(), gone: new Set() };
    },
    fileNote: (path, note) => p.notes.set(path, note),
  };
  return p;
}

/** Timers that run only when told. */
function fakeTimers() {
  let now = 0;
  const due = new Set();
  return { set: (fn, ms) => { const t = { fn, at: now + ms }; due.add(t); return t; }, clear: (t) => due.delete(t), now: () => now, advance(ms) { now += ms; for (const t of [...due]) if (t.at <= now) { due.delete(t); t.fn(); } } };
}
const bytesSource = (n) => ({ async read(a, b) { return Uint8Array.from({ length: Math.min(n, b) - a }, (_v, i) => (a + i) & 255); } });

describe("wsSession", () => {
  it("sends a new file in pieces, lists it once it is all there, and saves the SQL and the trace's switch", async () => {
    const backend = fakeBackend({ fileBytes: 3 * WS_CHUNK }), page = fakePage(), timers = fakeTimers();
    const session = wsSession({ client: backend.client, page: page.port, timers });
    assert.equal(await session.start(true), true);
    page.buffers.push(buf("k1", "SELECT 1", "SQL 1"));
    page.trace = "db";
    page.files.push({ path: "orders.parquet", size: WS_CHUNK + 5, src: bytesSource(WS_CHUNK + 5) });
    session.changed();
    await session.settled();
    const m = backend.manifest;
    assert.deepEqual(m.buffers, [buf("k1", "SELECT 1", "SQL 1")]);
    assert.equal(m.settings.trace, "db");
    assert.equal(m.files.length, 1);
    assert.equal(backend.blobs.get(m.files[0].blob).held, WS_CHUNK + 5);
    assert.equal(backend.puts, 2, "two pieces");
    assert.equal(page.notes.get("orders.parquet").state, "kept");
  });

  it("does not keep a file over the cap, and says so on its row", async () => {
    const backend = fakeBackend({ fileBytes: 100 }), page = fakePage(), timers = fakeTimers();
    const session = wsSession({ client: backend.client, page: page.port, timers });
    await session.start(true);
    page.files.push({ path: "big.parquet", size: 101, src: bytesSource(101) });
    session.changed();
    await session.settled();
    assert.deepEqual(page.notes.get("big.parquet"), { state: "refused", sent: 0, size: 101, why: "file" });
    assert.equal(backend.blobs.size, 0);
    assert.deepEqual(backend.manifest.files, []);
  });

  it("sends a table when it is new or changed, not when it is the same, and lets the old blob go", async () => {
    const backend = fakeBackend(), page = fakePage(), timers = fakeTimers();
    const session = wsSession({ client: backend.client, page: page.port, timers });
    await session.start(true);
    page.tables.push({ key: "temp:t", kind: "temp", name: "t", rows: 2, meta: { types: [] }, stamp: "1", bytes: new Uint8Array([1, 2, 3]) });
    session.changed();
    await session.settled();
    const first = backend.manifest.tables[0].blob;
    assert.ok(backend.blobs.has(first));
    /* the same rows, another save: nothing sent */
    page.buffers.push(buf("k", "x"));
    session.changed();
    await session.settled();
    assert.equal(page.encodes, 1);
    /* new rows: sent again, the old blob deleted once the manifest names the new one */
    page.tables[0].stamp = "2";
    session.changed();
    await session.settled();
    assert.equal(page.encodes, 2);
    assert.notEqual(backend.manifest.tables[0].blob, first);
    assert.deepEqual(backend.deleted, [first]);
    /* closed: out of the manifest, and its blob gone */
    const last = backend.manifest.tables[0].blob;
    page.tables.length = 0;
    session.changed();
    await session.settled();
    assert.deepEqual(backend.manifest.tables, []);
    assert.ok(backend.deleted.includes(last));
  });

  it("leaves a table out, with why, when it cannot be written", async () => {
    const backend = fakeBackend(), page = fakePage(), timers = fakeTimers();
    const session = wsSession({ client: backend.client, page: page.port, timers });
    await session.start(true);
    page.tables.push({ key: "script:x", kind: "derived", name: "derived_1", rows: 1, meta: {}, stamp: "1", bytes: null });
    session.changed();
    await session.settled();
    assert.deepEqual(backend.manifest.tables, []);
    assert.deepEqual(session.state().tableNotes, [["script:x", "nested"]]);
  });

  it("waits for the changes that go together, and never more than a few seconds", async () => {
    const backend = fakeBackend(), page = fakePage(), timers = fakeTimers();
    const session = wsSession({ client: backend.client, page: page.port, timers });
    await session.start(true);
    const saves = () => backend.saves.length;
    const before = saves();
    for (let i = 0; i < 10; i++) {
      page.buffers[0] = buf("k", "typing " + i);
      session.changed();
      timers.advance(500);
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(saves() > before && saves() < before + 4, "a few saves while typing, not one a keystroke: " + (saves() - before));
  });

  it("puts a change on a newer manifest another tab wrote, and loses neither", async () => {
    const backend = fakeBackend(), timers = fakeTimers();
    const pageA = fakePage(), pageB = fakePage();
    const a = wsSession({ client: backend.client, page: pageA.port, timers });
    const b = wsSession({ client: backend.client, page: pageB.port, timers });
    await a.start(true);
    await b.start(true);
    pageA.buffers.push(buf("a1", "from A"));
    a.changed();
    await a.settled();
    pageB.buffers.push(buf("b1", "from B"));
    b.changed();
    await b.settled();
    assert.equal(b.state().conflicts, 1);
    assert.deepEqual(backend.manifest.buffers.map((x) => x.key), ["a1", "b1"]);
    /* A changes its own again: B's stays */
    pageA.buffers[0].text = "from A, again";
    a.changed();
    await a.settled();
    assert.deepEqual(backend.manifest.buffers.map((x) => [x.key, x.text]), [["a1", "from A, again"], ["b1", "from B"]]);
  });

  it("puts back what the page lacks, and a later start (signed in again) adds nothing twice", async () => {
    const backend = fakeBackend(), timers = fakeTimers();
    backend.version = 3;
    backend.manifest = M({ buffers: [buf("k", "kept")], files: [file("orders.parquet", "B1")], tables: [table("temp:t", "B2")], settings: { trace: "pool,db" } });
    backend.blobs.set("B1", { size: 10, held: 10 });
    const page = fakePage();
    const session = wsSession({ client: backend.client, page: page.port, timers });
    await session.start(true);
    assert.equal(page.trace, "pool,db");
    assert.deepEqual(page.buffers.map((x) => x.text), ["kept"]);
    assert.equal(session.state().uploads[0].state, "kept", "a file that came back is not sent again");
    session.stop();
    await session.start(false);
    assert.equal(page.buffers.length, 1);
    assert.equal(page.applied[1].buffers.length, 0);
    /* nothing changed: nothing written */
    session.changed();
    await session.settled();
    assert.equal(backend.version, 3);
  });

  it("never deletes what a restore did not put back", async () => {
    const backend = fakeBackend(), timers = fakeTimers();
    backend.version = 1;
    backend.manifest = M({ buffers: [buf("k", "kept")], tables: [table("temp:t", "B2")] });
    const page = fakePage();
    /* a page that put nothing back (its restore failed part-way) */
    page.port.apply = async () => ({ present: new Set(), gone: new Set() });
    const session = wsSession({ client: backend.client, page: page.port, timers });
    await session.start(true);
    page.buffers.push(buf("new", "made here"));
    session.changed();
    await session.settled();
    assert.deepEqual(backend.manifest.buffers.map((x) => x.key), ["k", "new"]);
    assert.equal(backend.manifest.tables.length, 1);
  });
});
