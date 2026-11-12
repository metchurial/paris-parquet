// Predicate programs (the key-first memo, section 5, phase K item 1): a WHERE clause as AND / OR / NOT over leaves a
// kernel can evaluate, each carrying the engine's own per-row test. Other modules import from here only.

export { asciiLower, isAsciiText, LIKE_ANY_ONE, LIKE_ANY_RUN, likeTokens, predAnd, predCompile, predLeaf, predNot, predNullResult, predOr, predUtf8Bytes, specNumberTransform, textExact } from "./program.js";
