// Joins by keys (the key-first memo, phase K item 4 and phase P items 2 to 4): row ids grouped by key, the output
// kept factorized and paged, the predicate transfer plan, and slices of hash buckets. Pure: the kernels number the
// keys and the engine reads the rows. Other modules import from here only.

export { BitRank, FACTOR_NULL_ROW, FACTOR_RANGED_ROW, FactorizedJoin, FactorRefusal } from "./factorized.js";
export { KeyRows } from "./key-rows.js";
export { packBuckets } from "./slices.js";
export { LIP_FIRST_ROWS, LIP_PASS_LIMIT, transferPays, transferPlan } from "./transfer.js";
