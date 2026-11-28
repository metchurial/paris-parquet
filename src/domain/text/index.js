// Text (docs/architecture.md, domain): how a count, a byte size or a string reads in a message. Pure: no DOM, no network. Other modules import from here only.

export { bytesHuman, esc, num } from "./format.js";
