// What the SQL box's suggestions decide on their own, with nothing but values: what a statement names and where
// its caret is, a column's values for prefix lookup, and what a column is for. Other modules import from here only.

export { nameJaccard, nameKeyLike, namePattern, nameStem, nameWords } from "./names.js";
export { DATE_PATTERNS } from "./patterns.js";
export { clearlyAhead, historyWords, SLOT_FACTORS, SLOT_LEVELS, slotCounts, slotRank } from "./rank.js";
export { assistClauseAt, assistLiterals, assistScopeConditions, assistSelectItems, assistStatementAt, assistTableRefs, assistTokens } from "./refs.js";
export { aggregateSlot, columnRole, operatorOrder, rankByRole } from "./roles.js";
export { assistFold, newValueIndex, VI_KEEP, valueIndexBytes, valueIndexMerge, valueLookup } from "./values.js";
