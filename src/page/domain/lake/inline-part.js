// One store (P11, docs/engine/one-store.md). A shared table is three things: its Iceberg files, which never
// change; its pointer, the catalog row that names the current metadata file; and its inline part, the rows written
// since the last flush and the deletes of rows that are already in files. The pointer and the inline part live in one
// transactional store, so one transaction commits both and one read sees both.
//
// This module writes down, once and as pure functions, the two rules every store and every reader follow:
// - the commit rule (`applyTableChange`): whether a change applies to a table's state, and what the state becomes.
//   Every commit that applies takes the next version of the table and is written in its log under its id, so the
//   log is the order of the table's commits, and a commit sent again (its answer lost with a connection) is
//   recognised by its id and not applied twice;
// - the read rule (`readTableRows`): the files, minus their own deletes and the inline deletes, plus the inline rows.
// The in-memory store runs the commit rule as it is; the PostgreSQL store runs the same checks in SQL, and its tests
// hold it to this one.

/**
 * A row written since the last flush: an Avro record of the table's schema `schemaId` (the Iceberg module encodes
 * and decodes it), with the id its store gave it. Ids are text so a store may count past 2^53.
 *
 * `lineageId` is the row's Iceberg row id (`_row_id`, row lineage of a format version 3 table), when it has one: a row
 * of a file an UPDATE changed keeps the id it had there, and the flush writes it into the new file. A row an INSERT
 * added has none: it gets its id when it is flushed, as any new row of a file does. A row without one has no such
 * field.
 *
 * @typedef {{ id: string, schemaId: number, record: Uint8Array, lineageId?: string }} InlineRow
 */

/**
 * A row of a data file deleted since the last flush, keyed as Iceberg keys a position delete: the file's location
 * and the row's position in it, from 0.
 *
 * @typedef {{ file: string, position: number }} InlineDelete
 */

/**
 * @typedef {{ rows: InlineRow[], deletes: InlineDelete[] }} InlinePart
 */

/**
 * What a store holds for one table: the pointer (the current metadata file's location), the inline part, the version
 * (how many commits it has taken; 0 when made) and the log, each commit's id by the version it took.
 *
 * @typedef {{ pointer: string, inline: InlinePart, version: number, log: Map<string, number> }} TableState
 */

/**
 * One transaction's change to a table.
 *
 * - `expected` is the pointer the change was made against. A change that moves the pointer or adds inline deletes
 *   must name it, and applies only while the pointer still says it. A change that only adds rows, or only removes
 *   inline rows, may leave it out: an append conflicts with nothing, and a removed row is checked by itself.
 * - `next` moves the pointer (a flush, or any commit that writes files).
 * - `removedFiles` are the data files the new pointer no longer has (a compaction, an overwrite). A flush removes none.
 * - `addRows` and `removeRows` add inline rows and remove them (deleted, or moved into files by a flush).
 * - `addDeletes` and `removeDeletes` add inline deletes and remove them (moved into delete files by a flush).
 * - `commitId` names the commit in the table's log. A change whose id is already there was applied before: it is
 *   answered with that commit's version and changes nothing. Without one, the store names it.
 *
 * @typedef {{
 *   commitId?: string,
 *   expected?: string,
 *   next?: string,
 *   removedFiles?: string[],
 *   addRows?: { schemaId: number, record: Uint8Array, lineageId?: string | null }[],
 *   removeRows?: string[],
 *   addDeletes?: InlineDelete[],
 *   removeDeletes?: InlineDelete[],
 * }} TableChange
 */

/**
 * Why a change did not apply. Each means another transaction got there first, so the writer reads the table again
 * and makes its change anew:
 * - `moved`: the pointer is no longer `expected`;
 * - `gone`: an inline row or delete the change removes is no longer there;
 * - `duplicate`: a row the change deletes is already deleted inline;
 * - `dangling`: the change removes a data file that an inline delete still points at, which would bring the deleted
 *   row back. The table's invariant is that every inline delete points at a file the table still has.
 *
 * @typedef {"moved" | "gone" | "duplicate" | "dangling"} TableChangeRefusal
 */

/**
 * `again` is set when the change was applied before, under the same id.
 *
 * @typedef {{ ok: true, state: TableState, rowIds: string[], version: number, again?: boolean } | { ok: false, reason: TableChangeRefusal, detail: string }} TableChangeOutcome
 */

/**
 * An inline row as a store keeps it: its id, and what was added (its lineage id only when it has one).
 *
 * @param {string} id
 * @param {{ schemaId: number, record: Uint8Array, lineageId?: string | null }} r
 * @returns {InlineRow}
 */
export function inlineRow(id, r) {
  return r.lineageId == null ? { id, schemaId: r.schemaId, record: r.record } : { id, schemaId: r.schemaId, record: r.record, lineageId: String(r.lineageId) };
}

/** @param {InlineDelete} d */
const inlineDeleteKey = (d) => d.position + "\u0000" + d.file;

/** An empty inline part. @returns {InlinePart} */
export function emptyInlinePart() {
  return { rows: [], deletes: [] };
}

/** A new table's state: its first pointer, nothing inline, no commit yet. @param {string} pointer @returns {TableState} */
export function newTableState(pointer) {
  return { pointer, inline: emptyInlinePart(), version: 0, log: new Map() };
}

/**
 * Checks that a change is well formed, whatever the state: a change that moves the pointer or adds inline deletes
 * names the pointer it was made against. A malformed change is the caller's mistake, not a race, so it throws.
 *
 * @param {TableChange} change
 */
export function checkTableChange(change) {
  const needsExpected = change.next !== undefined || (change.addDeletes?.length ?? 0) > 0 || (change.removeDeletes?.length ?? 0) > 0 || (change.removedFiles?.length ?? 0) > 0;
  if (needsExpected && change.expected === undefined) {
    throw new Error("a change that moves the pointer, removes files or touches inline deletes must name the pointer it was made against (expected)");
  }
  if (change.removedFiles?.length && change.next === undefined) throw new Error("a change that removes data files must move the pointer (next)");
  for (const d of change.addDeletes ?? []) {
    if (typeof d.file !== "string" || !Number.isInteger(d.position) || d.position < 0) throw new Error(`an inline delete is a file and a position from 0: ${JSON.stringify(d)}`);
  }
}

/**
 * The commit rule: applies a change to a table's state, or says why it does not apply. The state given is not
 * changed. `newRowId` gives each added row its id, in order, and `newCommitId` the commit its id when it has none.
 *
 * @param {TableState} state
 * @param {TableChange} change
 * @param {() => string} newRowId
 * @param {() => string} [newCommitId]
 * @returns {TableChangeOutcome}
 */
export function applyTableChange(state, change, newRowId, newCommitId = () => "commit-" + (state.version + 1)) {
  checkTableChange(change);
  const before = change.commitId === undefined ? undefined : state.log.get(change.commitId);
  if (before !== undefined) return { ok: true, state, rowIds: [], version: before, again: true };
  if (change.expected !== undefined && state.pointer !== change.expected) {
    return { ok: false, reason: "moved", detail: `the pointer is ${state.pointer}, not ${change.expected}` };
  }
  const removeRows = new Set(change.removeRows ?? []);
  const rowIds = new Set(state.inline.rows.map((r) => r.id));
  for (const id of removeRows) if (!rowIds.has(id)) return { ok: false, reason: "gone", detail: `inline row ${id} is no longer there` };

  const deletes = new Map(state.inline.deletes.map((d) => [inlineDeleteKey(d), d]));
  for (const d of change.removeDeletes ?? []) {
    if (!deletes.delete(inlineDeleteKey(d))) return { ok: false, reason: "gone", detail: `the inline delete of ${d.file} at ${d.position} is no longer there` };
  }
  for (const d of change.addDeletes ?? []) {
    const k = inlineDeleteKey(d);
    if (deletes.has(k)) return { ok: false, reason: "duplicate", detail: `row ${d.position} of ${d.file} is already deleted` };
    deletes.set(k, { file: d.file, position: d.position });
  }
  const removedFiles = new Set(change.removedFiles ?? []);
  for (const d of deletes.values()) {
    if (removedFiles.has(d.file)) return { ok: false, reason: "dangling", detail: `row ${d.position} of ${d.file} is deleted inline, and the change removes that file` };
  }

  const added = (change.addRows ?? []).map((r) => inlineRow(newRowId(), r));
  const version = state.version + 1;
  return {
    ok: true,
    state: {
      pointer: change.next ?? state.pointer,
      inline: { rows: [...state.inline.rows.filter((r) => !removeRows.has(r.id)), ...added], deletes: [...deletes.values()] },
      version,
      log: new Map(state.log).set(change.commitId ?? newCommitId(), version),
    },
    rowIds: added.map((r) => r.id),
    version,
  };
}

/**
 * The inline deletes of each data file, as sorted positions.
 *
 * @param {InlineDelete[]} deletes
 * @returns {Map<string, number[]>}
 */
export function inlineDeletesByFile(deletes) {
  /** @type {Map<string, Set<number>>} */
  const sets = new Map();
  for (const d of deletes) {
    let s = sets.get(d.file);
    if (!s) {
      s = new Set();
      sets.set(d.file, s);
    }
    s.add(d.position);
  }
  return new Map([...sets].map(([file, s]) => [file, [...s].sort((a, b) => a - b)]));
}

/**
 * The read rule, over rows already in hand: every row of every file that neither the file's own deletes nor an inline
 * delete removes, in file order, then the inline rows in the order they were written. The engine's reader does the
 * same with survivor bitmaps and one more part; this form is its specification and the tests' oracle.
 *
 * @template T
 * @param {{ path: string, rows: T[], deleted?: Iterable<number> }[]} files the snapshot's data files, with the
 *   positions its delete files remove
 * @param {{ rows: T[], deletes: InlineDelete[] }} inline the inline rows decoded, and the inline deletes
 * @returns {T[]}
 */
export function readTableRows(files, inline) {
  const byFile = inlineDeletesByFile(inline.deletes);
  const out = [];
  for (const f of files) {
    const gone = new Set([...(f.deleted ?? []), ...(byFile.get(f.path) ?? [])]);
    f.rows.forEach((row, position) => {
      if (!gone.has(position)) out.push(row);
    });
  }
  return out.concat(inline.rows);
}
