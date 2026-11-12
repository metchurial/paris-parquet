// Edits of a text (docs/architecture.md, domain): the small edits between two texts, applying them, and where a
// position goes across them. Pure: no DOM, no network. Other modules import from here only.

export { applyEdits, mapPosition, textEdits } from "./edits.js";
