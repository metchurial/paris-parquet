/**
 * The SQL editor's document port (docs/architecture.md, tiers): the text the SQL box edits, kept by a text model the
 * editor does not know. The editor reads the document's text, applies what is typed to it as edits, listens for the
 * edits others make to it, and maps its caret across them (domain/text has the edits). The Community page keeps the
 * text in the page alone (`localSqlDocument`); live co-editing keeps a shared SQL's text in the shared text and sends
 * each edit to the hub, and lends that document through the page's SQL document slot (`Slot.SQL_DOCUMENT`).
 */
import { applyEdits, mapPosition } from "../../domain/text/index.js";

/**
 * Who made a change of a document: the editor, through `apply`, or someone else (another page, an undo, the text
 * catching up with the hub).
 * @readonly
 * @enum {string}
 */
export const DocumentOrigin = Object.freeze({
  /** The editor applied it. */
  LOCAL: "local",
  /** It came from elsewhere: the editor shows it, its caret mapped across it. */
  REMOTE: "remote",
});

/**
 * An edit of a document's text: `remove` UTF-16 units at `at`, then `insert` typed there (domain/text).
 * @typedef {{ at: number, remove?: number, insert?: string }} DocumentEdit
 */

/**
 * A change of a document: its edits, in order, each at an index of the text the ones before it left; or null when the
 * document cannot say them, and the editor finds them by comparing the texts.
 * @typedef {{ edits: DocumentEdit[] | null, origin: DocumentOrigin }} DocumentChange
 */

/**
 * The port: what the editor needs of a document.
 * - `text()` the text now;
 * - `apply(edits)` applies the editor's edits and says whether the document took them (a shared SQL this person may
 *   not edit, or whose text has not caught up, takes none);
 * - `listen(listener)` tells `listener` of every change, and returns what stops it;
 * - `mapPosition(position, edits, bias)` where a position goes across a change's edits.
 * @typedef {{
 *   text: () => string,
 *   apply: (edits: DocumentEdit[]) => boolean,
 *   listen: (listener: (change: DocumentChange) => void) => () => void,
 *   mapPosition: (position: number, edits: DocumentEdit[], bias?: "before" | "after") => number,
 * }} SqlDocument
 */

/** The members every document has, each a function. */
export const SQL_DOCUMENT_MEMBERS = Object.freeze(["text", "apply", "listen", "mapPosition"]);

/**
 * Makes listeners of a document's changes: `listen` adds one and returns what removes it, `tell` tells each in turn.
 * A listener that throws does not keep the others from hearing.
 *
 * @returns {{ listen: (listener: (change: DocumentChange) => void) => () => void, tell: (change: DocumentChange) => void }}
 */
export function documentListeners() {
  /** @type {Set<(change: DocumentChange) => void>} */
  const listeners = new Set();
  return {
    listen(listener) {
      const own = (/** @type {DocumentChange} */ change) => listener(change);
      listeners.add(own);
      return () => {
        listeners.delete(own);
      };
    },
    tell(change) {
      let failed = null;
      for (const l of [...listeners]) {
        try {
          l(change);
        } catch (e) {
          failed = failed || e;
        }
      }
      if (failed) throw failed;
    },
  };
}

/**
 * Makes the Community page's document: a text kept in the page alone, which takes every edit and hears no one else.
 *
 * @param {string} [text] the text it starts with
 * @returns {SqlDocument}
 */
export function localSqlDocument(text = "") {
  let now = String(text);
  const heard = documentListeners();
  return {
    text: () => now,
    apply(edits) {
      if (!edits.length) return true;
      now = applyEdits(now, edits);
      heard.tell({ edits, origin: DocumentOrigin.LOCAL });
      return true;
    },
    listen: heard.listen,
    mapPosition,
  };
}
