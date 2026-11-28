// The page's sources (the Sources page, `#sources`): who the page is open to (access), what a person types to add one
// (forms), and every source as one list, its addresses, what a Test found and who may use it (sources); a dataset
// recommended, its facts and its reasons in words (recommended). Pure: no DOM, no network. Other modules import
// from here only.

export { SOURCES_CLOSED_NOTE, SourcesAccess, sourcesAccess } from "./access.js";
export { SRC_FORMS, SRC_KEY, srcCheck, srcKept, srcRestore } from "./forms.js";
export { recFactParts, recFactsOfRow, recReasonsText, recReasonText } from "./recommended.js";
export { SOURCE_DB_FIELDS, SOURCE_FILES_NAME, SOURCE_KINDS, SOURCE_SECTIONS, sourceAdvice, sourceCounts, sourceHeldText, sourceHoldsText, sourcePath, sourceRoute, sourceRows, sourceStatus, sourceWhoMay } from "./sources.js";
