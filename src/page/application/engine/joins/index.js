// The relations the page derived and holds in memory, and the key-first join of two tables.
// Other modules import from here only.

export { closeDerived, derivedHooks, isPart, joined, joinedInOrder, keyFirstJoin, keyJoinPage, moveJoined, openJoined, partLineage, registerDerived } from "./join.js";
