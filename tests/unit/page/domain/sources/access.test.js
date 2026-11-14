// Who the Sources page is open to (src/page/domain/sources/access.js): anyone on a page with no backend, a signed-in
// admin on a page with one, and nobody yet while the page does not know.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SOURCES_CLOSED_NOTE, SourcesAccess, sourcesAccess } from "../../../../../src/page/domain/sources/index.js";

const who = (o) => ({ known: true, backend: false, signedIn: false, admin: false, ...o });

describe("Sources, who it is open to", () => {
  it("is open to anyone on a page with no backend, signed in or not", () => {
    assert.equal(sourcesAccess(who({})), SourcesAccess.OPEN);
    assert.equal(sourcesAccess(who({ signedIn: true })), SourcesAccess.OPEN);
    assert.equal(sourcesAccess(who({ signedIn: true, admin: true })), SourcesAccess.OPEN);
  });

  it("is open on a page with a backend to a signed-in admin only", () => {
    assert.equal(sourcesAccess(who({ backend: true, signedIn: true, admin: true })), SourcesAccess.OPEN);
    assert.equal(sourcesAccess(who({ backend: true, signedIn: true })), SourcesAccess.CLOSED, "a signed-in member");
    assert.equal(sourcesAccess(who({ backend: true })), SourcesAccess.CLOSED, "signed out");
    assert.equal(sourcesAccess(who({ backend: true, admin: true })), SourcesAccess.CLOSED, "an admin's role without a session");
  });

  it("waits while the page does not know whether it has a backend or who is signed in", () => {
    for (const o of [{}, { backend: true }, { backend: true, signedIn: true, admin: true }]) assert.equal(sourcesAccess(who({ ...o, known: false })), SourcesAccess.PENDING);
  });

  it("names its answers once, frozen, and says why Home is up in one line", () => {
    assert.ok(Object.isFrozen(SourcesAccess));
    assert.deepEqual(Object.values(SourcesAccess).sort(), ["closed", "open", "pending"]);
    assert.ok(SOURCES_CLOSED_NOTE.length && !SOURCES_CLOSED_NOTE.includes("\n"));
  });
});
