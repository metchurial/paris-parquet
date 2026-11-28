// One store (P11): the inline part of a shared table, the commit and read rules every store and reader follow, and
// how long a table's commit log keeps its entries. Pure. Other modules import from here only.

export { COMMIT_LOG_WINDOW_MS, commitLogExpired } from "./commit-log.js";
export { applyTableChange, checkTableChange, emptyInlinePart, inlineDeletesByFile, inlineRow, newTableState, readTableRows } from "./inline-part.js";
