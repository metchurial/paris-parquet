// Search over what the page knows: fuzzy matching, as fzf scores it, and a query cut into words as the search
// for comments cuts it. Other modules import from here only.

export { FZ_TYPO_MIN, fuzzyEntry, fuzzyFrecency, fuzzyOneEdit, fuzzyScore, fuzzySearch, fuzzyWords } from "./fuzzy.js";
export { COMMENT_WORD_LEN, COMMENT_WORDS_MAX, commentTokens, commentWords } from "./words.js";
