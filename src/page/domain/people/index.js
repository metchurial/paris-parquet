// People as a text names them (docs/architecture.md, domain): a person's initials, and the @mentions in a text. Pure:
// no DOM, no network. Other modules import from here only.

export { mentionParts, personInitials } from "./names.js";
