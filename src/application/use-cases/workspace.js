/**
 * A person's workspace on the backend (P14): what the page had (its SQL, the files it opened, the tables it made,
 * where it was, its trace switch) written to the backend as one manifest, so that a reload, another browser or another
 * machine signed in as the same person finds it again. This module decides; it holds no page and no network:
 *
 * - **The manifest** is plain JSON. Files and tables are named by the blob that holds their bytes on the backend; a
 *   file is listed once its bytes are all there, so a manifest never names something that cannot come back.
 * - **Saving** is debounced: a change is written once the changes that go together have happened, and changes that
 *   keep coming are written every few seconds. Nothing is written when nothing changed.
 * - **Two tabs** each write from the version they last saw. The backend refuses a write from an older version and
 *   answers the newer manifest; the change this tab made since its last write (`wsMerge`) is put on that one and
 *   written again, so neither tab's change is lost and neither undoes the other's.
 * - **Files** are sent in the background after they open, a piece at a time, one file after another. One over the
 *   backend's cap stays on the page and is not kept.
 * - **Tables** are encoded (as parquet, by the page) and sent when they are new or changed, at the next save.
 * - **Blobs** no longer named after a save (a file or table closed, a table changed) are deleted.
 */

import { traceFor } from "../ports/index.js";

export const WS_VERSION = 1;
/** A file's bytes go to the backend this many at a time: each piece is one request, well inside its timeout. */
export const WS_CHUNK = 8 * 1024 * 1024;
/** A save waits this long for the changes that go together, and never longer than WS_SAVE_MAX after the first. */
export const WS_SAVE_DELAY = 700;
export const WS_SAVE_MAX = 4000;

const wsTrace = traceFor("backend");
const wsSame = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A manifest with nothing in it. */
export function wsEmpty() {
  return { v: WS_VERSION, seq: 0, buffers: [], active: null, files: [], tables: [], place: null, settings: {} };
}

/** A manifest as the page may read it: every list a list, whatever an older or damaged one held. */
export function wsNormal(manifest) {
  const m = manifest && typeof manifest === "object" ? manifest : {};
  const list = (x, ok) => (Array.isArray(x) ? x.filter((i) => i && typeof i === "object" && ok(i)) : []);
  return {
    v: WS_VERSION,
    seq: Number.isFinite(m.seq) ? m.seq : 0,
    buffers: list(m.buffers, (b) => typeof b.key === "string" && typeof b.name === "string"),
    active: typeof m.active === "string" ? m.active : null,
    files: list(m.files, (f) => typeof f.path === "string" && typeof f.blob === "string"),
    tables: list(m.tables, (t) => typeof t.key === "string" && typeof t.blob === "string"),
    place: m.place && typeof m.place === "object" ? m.place : null,
    settings: m.settings && typeof m.settings === "object" && !Array.isArray(m.settings) ? m.settings : {},
  };
}

const KEYS = { buffers: (b) => b.key, files: (f) => f.path, tables: (t) => t.key };

/**
 * The change from `base` to `mine` put on `theirs`, item by item: what this tab added is added, what it removed is
 * removed, what it changed is its version, and everything else is theirs, so another tab's own changes stay. A field
 * that is one value (where the page is, its settings one by one) is this tab's when this tab changed it.
 *
 * @param {object} base the manifest this tab last wrote (or found and put on the page)
 * @param {object} mine the manifest of the page as it is now
 * @param {object} theirs the manifest the backend holds
 */
export function wsMerge(base, mine, theirs) {
  const b = wsNormal(base), m = wsNormal(mine), t = wsNormal(theirs);
  const out = { ...t };
  for (const [name, keyOf] of Object.entries(KEYS)) {
    const was = new Map(b[name].map((i) => [keyOf(i), i])), now = new Map(m[name].map((i) => [keyOf(i), i]));
    const list = [];
    const placed = new Set();
    for (const item of t[name]) {
      const k = keyOf(item);
      if (placed.has(k)) continue;
      if (was.has(k) && !now.has(k)) continue;
      const mineNow = now.get(k);
      list.push(mineNow && !wsSame(mineNow, was.get(k)) ? mineNow : item);
      placed.add(k);
    }
    for (const item of m[name]) if (!placed.has(keyOf(item)) && !was.has(keyOf(item))) { list.push(item); placed.add(keyOf(item)); }
    out[name] = list;
  }
  for (const name of ["place", "active"]) out[name] = wsSame(m[name], b[name]) ? t[name] : m[name];
  out.settings = { ...t.settings };
  for (const k of new Set([...Object.keys(m.settings), ...Object.keys(b.settings)])) {
    if (wsSame(m.settings[k], b.settings[k])) continue;
    if (m.settings[k] === undefined) delete out.settings[k];
    else out.settings[k] = m.settings[k];
  }
  out.seq = Math.max(m.seq, t.seq);
  return out;
}

/** The blob ids a manifest names. */
export function wsBlobs(manifest) {
  const m = wsNormal(manifest);
  return new Set([...m.files.map((f) => f.blob), ...m.tables.map((t) => t.blob)]);
}

/**
 * What of a manifest the page does not have yet: its buffers, files and tables by key, each once, and where it was and
 * its settings. `present` holds the keys the page has: `b:` a buffer's, `f:` a file's path, `t:` a table's.
 */
export function wsRestorePlan(manifest, present) {
  const m = wsNormal(manifest);
  const has = (k) => present.has(k);
  return {
    buffers: m.buffers.filter((b) => !has("b:" + b.key)),
    active: m.active,
    seq: m.seq,
    files: m.files.filter((f) => !has("f:" + f.path)),
    tables: m.tables.filter((t) => !has("t:" + t.key)),
    place: m.place,
    settings: m.settings,
  };
}

/**
 * What the page agreed with the backend on once it put a manifest back: the items of `server` it has now (`present`,
 * keys as in wsRestorePlan) and those it found gone (their blob is no longer there), which the next save then removes.
 * Items it did not take stay the backend's alone, so a restore that failed part-way never deletes them.
 */
export function wsAgreed(server, present, gone) {
  const m = wsNormal(server);
  const keep = (prefix, keyOf) => (i) => present.has(prefix + keyOf(i)) || gone.has(prefix + keyOf(i));
  return { ...m, buffers: m.buffers.filter(keep("b:", KEYS.buffers)), files: m.files.filter(keep("f:", KEYS.files)), tables: m.tables.filter(keep("t:", KEYS.tables)) };
}

/**
 * @typedef {{
 *   load(): Promise<{ version: number, manifest: object | null, limits: { fileBytes: number, userBytes: number, usedBytes: number } } | null>,
 *   save(version: number, manifest: object, options?: { keepalive?: boolean }): Promise<{ ok: true, version: number } | { ok: false, version: number, manifest: object | null }>,
 *   createBlob(size: number): Promise<{ id: string } | { refused: string, why: string }>,
 *   putBlob(id: string, offset: number, bytes: Uint8Array): Promise<{ size: number, complete: boolean, conflict?: boolean }>,
 *   deleteBlob(id: string): Promise<void>
 * }} WsClient
 * @typedef {{ path: string, size: number, src: { read(start: number, end: number): Promise<Uint8Array> } }} WsFile
 * @typedef {{ key: string, kind: string, name: string, rows: number, stamp: string, meta: object, encode(): Promise<{ bytes?: Uint8Array, why?: string }> }} WsTable
 * @typedef {{
 *   snapshot(): { seq: number, buffers: object[], active: string | null, files: WsFile[], tables: WsTable[], place: object | null, settings: object },
 *   files(): WsFile[],
 *   apply(plan: ReturnType<typeof wsRestorePlan>, first: boolean): Promise<{ present: Set<string>, gone: Set<string> }>,
 *   present(): Set<string>,
 *   fileNote(path: string, note: { state: string, sent?: number, size?: number, why?: string } | null): void
 * }} WsPage
 */

/**
 * The workspace of one signed-in page: `start` reads the manifest and puts on the page what it lacks, `changed` says
 * the page changed, `flush` writes now (`keepalive` when the page is going away: no encoding, no waiting), `stop` ends
 * it (signed out). `state` is for tests and the trace.
 *
 * @param {{ client: WsClient, page: WsPage, timers?: { set: typeof setTimeout, clear: typeof clearTimeout, now: () => number },
 *   onProblem?: (text: string) => void }} deps
 */
export function wsSession(deps) {
  const client = deps.client, page = deps.page;
  const timers = deps.timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t), now: () => Date.now() };
  const problem = deps.onProblem || (() => {});
  const s = {
    phase: "off", version: 0, server: wsEmpty(), base: wsEmpty(), limits: null, timer: null, since: null,
    saving: null, again: false, saves: 0, conflicts: 0, last: null,
    /** path -> { size, src, state: waiting | sending | kept | refused | failed, blob, sent, why } */
    uploads: new Map(), sending: null,
    /** table key -> { stamp, blob } */
    tables: new Map(), tableNotes: new Map(),
    /** blobs to delete once a save no longer names them */
    retired: new Set(),
  };

  const note = (path) => {
    const u = s.uploads.get(path);
    page.fileNote(path, u ? { state: u.state, sent: u.sent, size: u.size, why: u.why } : null);
  };

  /** The uploads follow the files the page has: a new one waits its turn, one closed is let go (its blob deleted). */
  function syncUploads(files) {
    const now = new Set(files.map((f) => f.path));
    for (const [path, u] of s.uploads) {
      if (now.has(path)) continue;
      s.uploads.delete(path);
      u.cancelled = true;
      if (u.blob && u.state !== "kept") s.retired.add(u.blob);
      page.fileNote(path, null);
    }
    for (const f of files) {
      if (s.uploads.has(f.path)) continue;
      /* a file that came back from the workspace is kept already, in the blob it is read from */
      const u = f.blob ? { size: f.size, src: null, state: "kept", blob: f.blob, sent: f.size, why: "" } : { size: f.size, src: f.src, state: "waiting", blob: null, sent: 0, why: "" };
      if (!f.blob && s.limits && f.size > s.limits.fileBytes) Object.assign(u, { state: "refused", why: "file" });
      s.uploads.set(f.path, u);
      note(f.path);
    }
    pump();
  }

  /** Sends the files waiting, one at a time. */
  function pump() {
    if (s.sending || s.phase !== "on") return;
    const next = [...s.uploads.entries()].find(([, u]) => u.state === "waiting");
    if (!next) return;
    s.sending = upload(next[0], next[1]).finally(() => {
      s.sending = null;
      pump();
    });
  }

  async function upload(path, u) {
    u.state = "sending";
    note(path);
    try {
      if (!u.blob) {
        const made = await client.createBlob(u.size);
        if ("refused" in made) {
          Object.assign(u, { state: "refused", why: made.refused });
          note(path);
          return;
        }
        u.blob = made.id;
      }
      let at = u.sent;
      while (at < u.size) {
        if (u.cancelled || s.phase !== "on") throw Object.assign(new Error("stopped"), { stopped: true });
        const bytes = await u.src.read(at, Math.min(u.size, at + WS_CHUNK));
        /* the backend answers how much it holds: after a piece it had already, or one lost on the way, that is where to go on */
        at = (await client.putBlob(u.blob, at, bytes)).size;
        u.sent = at;
        note(path);
      }
      if (u.cancelled) throw Object.assign(new Error("closed"), { stopped: true });
      u.state = "kept";
      u.src = null;
      wsTrace.on && wsTrace.info("workspace: " + path + " kept (" + u.size + " bytes, blob " + u.blob + ")");
      note(path);
      changed();
    } catch (e) {
      if (u.cancelled && u.blob) {
        await client.deleteBlob(u.blob).catch(() => {});
        return;
      }
      if (e && e.stopped) {
        u.state = "waiting";
        return;
      }
      Object.assign(u, { state: "failed", why: e && e.message ? e.message : String(e) });
      wsTrace.warn("workspace: " + path + " was not kept: " + u.why);
      note(path);
    }
  }

  /** A table's blob for what it holds now: the one it has when it did not change, else its bytes encoded and sent. */
  async function tableBlob(t) {
    const had = s.tables.get(t.key);
    if (had && had.stamp === t.stamp) return had.blob;
    let made;
    try {
      made = await t.encode();
    } catch (e) {
      made = { why: e && e.message ? e.message : String(e) };
    }
    if (had) s.retired.add(had.blob);
    s.tables.delete(t.key);
    if (!made.bytes) {
      s.tableNotes.set(t.key, made.why || "it could not be written as parquet");
      return null;
    }
    const blob = await client.createBlob(made.bytes.length);
    if ("refused" in blob) {
      s.tableNotes.set(t.key, blob.why);
      return null;
    }
    for (let at = 0; at < made.bytes.length;) at = (await client.putBlob(blob.id, at, made.bytes.subarray(at, Math.min(made.bytes.length, at + WS_CHUNK)))).size;
    s.tableNotes.delete(t.key);
    s.tables.set(t.key, { stamp: t.stamp, blob: blob.id });
    return blob.id;
  }

  /** The manifest of the page as it is: with `keepalive`, tables keep the blob they last had and nothing is sent. */
  async function manifestNow(keepalive) {
    const snap = page.snapshot();
    syncUploads(snap.files);
    const tables = [];
    for (const t of snap.tables) {
      const blob = keepalive ? s.tables.get(t.key)?.blob : await tableBlob(t);
      if (blob) tables.push({ key: t.key, kind: t.kind, name: t.name, rows: t.rows, blob, meta: t.meta });
    }
    const files = [];
    for (const f of snap.files) {
      const u = s.uploads.get(f.path);
      if (u && u.state === "kept") files.push({ path: f.path, size: f.size, blob: u.blob });
    }
    return { v: WS_VERSION, seq: snap.seq, buffers: snap.buffers, active: snap.active, files, tables, place: snap.place, settings: snap.settings };
  }

  async function saveOnce(keepalive) {
    const mine = await manifestNow(keepalive);
    if (s.phase !== "on") return;
    if (wsSame(mine, s.base) && !s.retired.size) return;
    let target = wsMerge(s.base, mine, s.server);
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await client.save(s.version, target, { keepalive });
      if (r.ok) {
        const named = wsBlobs(target);
        const dropped = [...wsBlobs(s.base), ...s.retired].filter((id) => !named.has(id) && !wsBlobs(mine).has(id));
        Object.assign(s, { version: r.version, server: target, base: mine, saves: s.saves + 1, last: timers.now() });
        s.retired.clear();
        wsTrace.on && wsTrace.info("workspace: version " + r.version + " saved (" + mine.buffers.length + " SQL, " + mine.files.length + " files, " + mine.tables.length + " tables)" + (dropped.length ? ", " + dropped.length + " blob(s) let go" : ""));
        for (const id of new Set(dropped)) await client.deleteBlob(id).catch(() => {});
        return;
      }
      if (keepalive) return;
      s.conflicts++;
      wsTrace.on && wsTrace.info("workspace: another page saved version " + r.version + " first; this page's change is put on it");
      s.server = wsNormal(r.manifest);
      s.version = r.version;
      target = wsMerge(s.base, mine, s.server);
    }
    throw new Error("the workspace kept changing under this page; its last change was not saved");
  }

  /** Writes now. One save at a time; a change during one is written after it. */
  function flush(options = {}) {
    timers.clear(s.timer);
    s.timer = null;
    s.since = null;
    if (s.phase !== "on") return Promise.resolve();
    if (options.keepalive) return saveOnce(true).catch(() => {});
    if (s.saving) {
      s.again = true;
      return s.saving;
    }
    s.saving = saveOnce(false).catch((e) => {
      const text = "Your workspace was not saved: " + (e && e.message ? e.message : e);
      wsTrace.warn(text);
      problem(text);
    }).finally(() => {
      s.saving = null;
      if (s.again) {
        s.again = false;
        changed();
      }
    });
    return s.saving;
  }

  /** Something the workspace keeps may have changed: saved once the changes that go together have happened. */
  function changed() {
    if (s.phase !== "on") return;
    syncUploads(page.files());
    const now = timers.now();
    if (s.since === null) s.since = now;
    timers.clear(s.timer);
    s.timer = timers.set(() => { flush(); }, now - s.since > WS_SAVE_MAX ? 0 : WS_SAVE_DELAY);
  }

  /**
   * Reads the manifest and puts on the page what it does not have. `first` is the page's first start this load: only
   * then does where it was come back (a sign-in again later leaves the page where it is). Resolves to whether the
   * backend has a workspace.
   */
  async function start(first) {
    s.phase = "starting";
    const got = await client.load();
    if (!got) {
      s.phase = "off";
      return false;
    }
    s.limits = got.limits || null;
    s.server = wsNormal(got.manifest);
    s.version = got.version;
    const plan = wsRestorePlan(s.server, page.present());
    const { present, gone } = await page.apply(plan, first);
    /* what came back is kept already: its blob is the one the manifest names */
    for (const f of s.server.files) if (present.has("f:" + f.path)) s.uploads.set(f.path, { size: f.size, src: null, state: "kept", blob: f.blob, sent: f.size, why: "" });
    s.base = wsAgreed(s.server, present, gone);
    const snap = page.snapshot();
    for (const t of snap.tables) {
      const m = s.server.tables.find((x) => x.key === t.key);
      if (m && present.has("t:" + t.key)) s.tables.set(t.key, { stamp: t.stamp, blob: m.blob });
    }
    s.phase = "on";
    wsTrace.on && wsTrace.info("workspace: version " + s.version + " read (" + plan.buffers.length + " SQL, " + plan.files.length + " files, " + plan.tables.length + " tables to put back" + (gone.size ? ", " + gone.size + " gone" : "") + ")");
    syncUploads(snap.files);
    changed();
    return true;
  }

  /** Signed out: nothing more is sent; what is on the page stays there. */
  function stop() {
    timers.clear(s.timer);
    s.timer = null;
    s.phase = "off";
  }

  return {
    start,
    changed,
    flush,
    stop,
    /** The file's upload as it stands, for its row on the left. */
    upload: (path) => s.uploads.get(path) || null,
    state: () => ({
      phase: s.phase, version: s.version, saves: s.saves, conflicts: s.conflicts, saving: !!s.saving || !!s.timer, sending: !!s.sending,
      limits: s.limits,
      uploads: [...s.uploads].map(([path, u]) => ({ path, state: u.state, sent: u.sent, size: u.size, why: u.why })),
      tableNotes: [...s.tableNotes],
    }),
    /** Settles once nothing is waiting: no save due, no file being sent. For tests, and before the page signs out. */
    async settled() {
      for (let i = 0; i < 600; i++) {
        if (s.phase !== "on") return;
        if (s.timer) await flush();
        else if (s.saving) await s.saving;
        else if (s.sending) await s.sending;
        else return;
      }
    },
  };
}
