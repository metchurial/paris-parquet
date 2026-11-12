// Generated runs that hold a table store to the read rule of one store (P11). Writers insert, delete, update,
// flush and compact one table, each reading the table and committing later, so their reads and commits interleave the
// way concurrent transactions do. A table's files are simulated: a pointer names a list of files, each with its rows and
// the positions its delete files remove. After every commit that applied, the read rule over the store's state must
// give exactly the rows of the serial order of those commits; a commit that did not apply must have lost to one that
// did, and changed nothing. The in-memory store runs it in tests/unit, PostgreSQL's in tests/live/lake.
import assert from "node:assert/strict";
import { readTableRows } from "../../src/page/domain/lake/index.js";

const enc = new TextEncoder(), dec = new TextDecoder();

/** A seeded generator, so a failing run can be replayed by its seed. */
function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One generated run on one table of a store: up to three operations in flight at once, `steps` reads or commits in
 * all. Returns how the commits went, and the trace of their outcomes in order (to hold one store to another).
 *
 * @param {{ store: any, namespace: string, table: string, seed: number, steps?: number }} o
 */
export async function generatedRun(o) {
  const { store, seed } = o;
  const ns = o.namespace, t = o.table;
  const steps = o.steps ?? 120;
  const rnd = random(seed);
  const pick = (/** @type {any[]} */ xs) => xs[Math.floor(rnd() * xs.length)];
  /** @type {Map<string, { path: string, rows: string[], deleted: Set<number> }[]>} the files each pointer names */
  const snapshots = new Map([["m0", []]]);
  await store.createTable(ns, t, "m0");
  /** @type {string[]} */
  const trace = [];
  let made = 0, files = 0, pointers = 0, version = 0;
  /** the rows of the serial order of the commits that applied */
  const model = new Set();
  const counts = { applied: 0, lost: 0, moved: 0, gone: 0, duplicate: 0, dangling: 0 };
  /** the row id (lineage id) each row an update added was given, by its value */
  const lineageOf = new Map();

  /** The table's rows by the read rule, over the store's state. */
  const visible = async () => {
    const read = /** @type {any} */ (await store.read(ns, t));
    const inlineRows = read.inline.rows.map((r) => dec.decode(r.record));
    return readTableRows(/** @type {any} */ (snapshots.get(read.pointer.metadataLocation)), { rows: inlineRows, deletes: read.inline.deletes });
  };

  /**
   * An operation reads now and returns its commit, which runs later: the change, made against what it read, and what
   * the model gains and loses if it applies.
   */
  const begin = async () => {
    const read = /** @type {any} */ (await store.read(ns, t));
    const pointer = read.pointer.metadataLocation;
    const snap = /** @type {any[]} */ (snapshots.get(pointer));
    const inline = read.inline;
    const deletedInline = new Set(inline.deletes.map((d) => d.file + "#" + d.position));
    /* every live row as it was read: where it is, and its value */
    const live = [];
    for (const f of snap) {
      f.rows.forEach((v, p) => {
        if (!f.deleted.has(p) && !deletedInline.has(f.path + "#" + p)) live.push({ file: f.path, position: p, value: v });
      });
    }
    for (const r of inline.rows) live.push({ id: r.id, value: dec.decode(r.record), lineageId: r.lineageId });
    const kind = pick(["insert", "insert", "insert", "delete", "delete", "update", "flush", "compact", "compact-unaware"]);
    const fresh = (n) => Array.from({ length: n }, () => "v" + ++made);
    const victims = () => live.filter(() => rnd() < 0.3);
    const deleting = (rows) => ({
      removeRows: rows.filter((r) => r.id).map((r) => r.id),
      addDeletes: rows.filter((r) => r.file).map((r) => ({ file: r.file, position: r.position })),
    });
    if (kind === "insert") {
      const values = fresh(1 + Math.floor(rnd() * 4));
      return { kind, change: { addRows: values.map((v) => ({ schemaId: 0, record: enc.encode(v) })) }, adds: values, removes: [] };
    }
    if (kind === "delete" || kind === "update") {
      const rows = victims();
      const values = kind === "update" ? rows.map((r) => r.value + "'") : [];
      /* an updated row keeps its row id (v3 lineage): a file row's is drawn here, an inline row's is the one it has */
      const lineage = kind === "update" ? rows.map((r) => (r.file ? String(1 + Math.floor(rnd() * 2 ** 40)) : r.lineageId)) : [];
      const addRows = values.map((v, k) => ({ schemaId: 0, record: enc.encode(v), ...(lineage[k] === undefined ? {} : { lineageId: lineage[k] }) }));
      return { kind, change: { expected: pointer, ...deleting(rows), addRows }, adds: values, removes: rows.map((r) => r.value), lineage };
    }
    if (kind === "flush") {
      /* the inline rows become a new file, the inline deletes join their files' deletes; files are only added */
      const next = "m" + ++pointers;
      const byFile = new Map(inline.deletes.map((d) => [d.file, []]));
      for (const d of inline.deletes) byFile.get(d.file).push(d.position);
      const after = snap.map((f) => ({ ...f, deleted: new Set([...f.deleted, ...(byFile.get(f.path) ?? [])]) }));
      if (inline.rows.length) after.push({ path: "f" + ++files, rows: inline.rows.map((r) => dec.decode(r.record)), deleted: new Set() });
      snapshots.set(next, after);
      return { kind, change: { expected: pointer, next, removeRows: inline.rows.map((r) => r.id), removeDeletes: inline.deletes }, adds: [], removes: [] };
    }
    /* compaction rewrites one file's live rows into a new file. Done right, it takes that file's inline deletes with
       it (they are applied, so they go); done unaware of them, the store must refuse it */
    const target = snap.find((f) => f.rows.some((_v, p) => !f.deleted.has(p))) ?? null;
    if (!target) return null;
    const unaware = kind === "compact-unaware";
    const kept = target.rows.filter((_v, p) => !target.deleted.has(p) && (unaware || !deletedInline.has(target.path + "#" + p)));
    const next = "m" + ++pointers;
    snapshots.set(next, [...snap.filter((f) => f !== target), { path: "f" + ++files, rows: kept, deleted: new Set() }]);
    const taken = unaware ? [] : inline.deletes.filter((d) => d.file === target.path);
    return { kind, change: { expected: pointer, next, removedFiles: [target.path], removeDeletes: taken }, adds: [], removes: [] };
  };

  const pending = [];
  for (let step = 0; step < steps; step++) {
    if (pending.length < 3 && (pending.length === 0 || rnd() < 0.5)) {
      const op = await begin();
      if (op) pending.push(op);
      continue;
    }
    const op = pending.splice(Math.floor(rnd() * pending.length), 1)[0];
    const before = await visible();
    const out = await store.commit(ns, t, op.change);
    trace.push(op.kind + ":" + (out.committed ? "applied " + out.version : out.reason));
    if (!out.committed) {
      counts.lost++;
      counts[out.reason]++;
      assert.deepEqual(await visible(), before, `seed ${seed}: a commit that did not apply changed the table`);
      continue;
    }
    counts.applied++;
    assert.equal(out.version, ++version, `seed ${seed}: a commit that applied took version ${out.version}, not the next one`);
    assert.equal((await store.read(ns, t)).version, version);
    for (const v of op.removes) {
      assert.ok(model.delete(v), `seed ${seed}: ${op.kind} deleted ${v}, which the serial order no longer has`);
    }
    op.adds.forEach((v, k) => {
      model.add(v);
      if (op.lineage?.[k] !== undefined) lineageOf.set(v, op.lineage[k]);
    });
    assert.equal(out.rowIds.length, op.adds.length);
    for (const r of /** @type {any} */ (await store.read(ns, t)).inline.rows) {
      assert.equal(r.lineageId, lineageOf.get(dec.decode(r.record)), `seed ${seed}: inline row ${dec.decode(r.record)} has the wrong row id`);
    }
    const got = await visible();
    assert.deepEqual([...got].sort(), [...model].sort(), `seed ${seed}: after a ${op.kind}, the read rule disagrees with the serial order`);
    assert.equal(new Set(got).size, got.length, `seed ${seed}: a row is there twice`);
  }
  return { counts, trace };
}
