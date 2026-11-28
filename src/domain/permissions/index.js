// Permissions as the system database matches them (docs/architecture.md, domain): a pattern and the paths it covers.
// Pure: no DOM, no network. Other modules import from here only.

export { accessPatternMatches } from "./pattern.js";
