// SQL rules that depend on nothing else: PostgreSQL's semantic profile, the layout Tidy writes, and what the SQL event
// log keeps of a statement: its literal-masked template, its structural facts and their fingerprints.
// Other modules import from here only.

export { sqlClauseBigrams, sqlClauseSequence } from "./clauses.js";
export { formatSql, layoutSql, mapCaret } from "./diff.js";
export { SQL_EVENT_KINDS, SQL_FACTS_MAX, SQL_TEMPLATE_MAX, sqlEventOf, sqlLocalTime, sqlStatementOf } from "./event.js";
export { sqlFactsOf } from "./facts.js";
export { sqlLineageOf, sqlName, sqlNameFolded, sqlNameKey, sqlNamesOf, sqlNamesOfText, sqlPlanOf, sqlPlanTree, sqlTablesOf, sqlTablesOfText } from "./lineage.js";
export { sqlLexTokens, sqlMask } from "./mask.js";
export { SqlPlanFrom, sqlPlanPartLineage, sqlPlanParts, sqlPlanSource, sqlPlanSpans } from "./plan.js";
export { foldName, PROFILE_POSTGRES } from "./profile.js";
export { sqlFingerprint, sqlSha256Hex } from "./sha256.js";
