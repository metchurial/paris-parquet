// Text (docs/architecture.md, domain): the small edits between two texts, applying them, and where a position goes
// across them; and how a count, a byte size or a string reads in a message. Pure: no DOM, no network. Other modules import from here only.

export { applyEdits, mapPosition, textEdits } from "./edits.js";
export { bytesHuman, esc, num } from "./format.js";
