/**
 * Who the Sources page is open to: a page with no backend keeps it for anyone, as it is the page's own; a page with a
 * backend opens it to a signed-in admin only. Settings' way to it, the search's commands, Home's card, every link to it
 * and its address all ask this one rule. Pure: no DOM, no network.
 */

/**
 * What the rule says of the person now: the page is open to them, closed to them, or not known yet (the page's
 * `/paris.json` or its sign-in still being read).
 * @enum {string}
 */
export const SourcesAccess = Object.freeze({
  OPEN: "open",
  CLOSED: "closed",
  PENDING: "pending",
});

/**
 * Returns whether the Sources page is open to the person: with no backend, to anyone; with one, to a signed-in admin
 * only. While the page does not know yet whether it has a backend, or who is signed in to it, the answer waits.
 *
 * @param {{ known: boolean, backend: boolean, signedIn: boolean, admin: boolean }} who `known`: `/paris.json` is read
 *   and, with a backend, the sign-in is settled
 * @returns {SourcesAccess}
 */
export function sourcesAccess({ known, backend, signedIn, admin }) {
  if (!known) return SourcesAccess.PENDING;
  if (!backend) return SourcesAccess.OPEN;
  return signedIn && admin ? SourcesAccess.OPEN : SourcesAccess.CLOSED;
}

/** The line Home shows a person the Sources page is closed to, when they were on their way to it. */
export const SOURCES_CLOSED_NOTE = "Sources is for this server's admins: ask one to add a source.";
