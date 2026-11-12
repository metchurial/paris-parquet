// A query cut into words, pure, as every search for comments cuts it: the page's search, the backend's, and the
// system database's full-text index (the comment_search migration), so a word finds
// the same comments wherever they are kept. A word is a run of letters and digits: punctuation and spaces cut words, so
// `lake.demo.customers` is three words, `@olga` is `olga` and `#4f2a9c1` is `4f2a9c1`.

/** How many words of a query count, and how long a word may be. */
export const COMMENT_WORDS_MAX = 8;
export const COMMENT_WORD_LEN = 64;
const CS_SPLIT = /[^\p{L}\p{N}]+/u;

/**
 * Returns a text's words, lower-cased, in order.
 * @param {string} text
 * @returns {string[]}
 */
export function commentTokens(text) {
  return String(text ?? "").toLowerCase().split(CS_SPLIT).filter(Boolean);
}

/**
 * Returns a query's words: lower-cased, each once, at most COMMENT_WORDS_MAX, each cut to COMMENT_WORD_LEN.
 * @param {string} q
 * @returns {string[]}
 */
export function commentWords(q) {
  const out = [];
  for (const w of commentTokens(q)) {
    const word = w.slice(0, COMMENT_WORD_LEN);
    if (!out.includes(word)) out.push(word);
    if (out.length === COMMENT_WORDS_MAX) break;
  }
  return out;
}
