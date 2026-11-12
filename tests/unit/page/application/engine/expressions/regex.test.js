// PostgreSQL's regular expressions and SIMILAR TO read as JavaScript RegExps (src/page/application/engine/expressions/
// regex.js). Every expected value is PostgreSQL 18.6's, in a UTF8 database with the builtin C.UTF-8 locale (metchurial-pg18);
// tests/conformance/core-pg/patterns.sql records the same through the whole engine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pgMatcher, pgRegExp, RegexInvalid, RegexUnsupported, rxOptions, similarToAre, similarToRegExp } from "../../../../../../src/page/application/engine/expressions/regex.js";

const re = (s, p, i = false) => pgRegExp(p, i).test(s);
const sim = (s, p, e) => similarToRegExp(p, e).test(s);

test("an ARE's classes: \\w is a letter, an ASCII digit or _, \\d an ASCII digit, \\s Unicode's white space; the POSIX classes", () => {
  const cases = [
    ["é", "^\\w$", true], ["٣", "^\\w$", false], ["Ⅻ", "^\\w$", true], ["²", "^\\w$", false], ["_", "^\\w$", true],
    ["٣", "^\\d$", false], ["\u00a0", "^\\s$", true], ["\u0085", "^\\s$", true], ["\ufeff", "^\\s$", false],
    ["é", "^[[:alpha:]]$", true], ["٣", "^[[:alnum:]]$", false], ["Ǆ", "^[[:upper:]]$", true], ["ª", "^[[:lower:]]$", true],
    ["Ⅻ", "^[[:upper:]]$", true], ["a", "^[[:xdigit:]]$", true], ["é", "^[[:xdigit:]]$", false], ["\t", "^[[:blank:]]$", true],
    ["\u3000", "^[[:blank:]]$", false], ["a-b", "^[a\\-]+-b$", true], ["]", "^[]a]$", true], ["x", "^[^\\d]$", true], ["a", "[\\D]", true],
  ];
  for (const [s, p, want] of cases) assert.equal(re(s, p), want, `${JSON.stringify(s)} ~ ${p}`);
});

test("case folds one character at a time; `.` and a negated bracket match a newline; ^ and $ hold at the ends only", () => {
  assert.equal(re("É", "^é$", true), true);
  assert.equal(re("ß", "^SS$", true), false);
  assert.equal(re("Ǆ", "ǆ", true), true);
  assert.equal(re("a\nb", "a.b"), true);
  assert.equal(re("a\nb", "^b"), false);
  assert.equal(re("a\nb", "[^x]b"), true);
  assert.equal(re("ab", "(?i)AB"), true);
  assert.equal(re("AB", "(?c)ab", true), false);
});

test("PostgreSQL's own escapes: \\y \\Y \\m \\M and [[:<:]] are word boundaries, \\b a backspace, \\B a backslash, \\A \\Z the ends", () => {
  assert.equal(re("ab", "a\\yb"), false);
  assert.equal(re("a b", "a\\y"), true);
  assert.equal(re("ab", "a\\Yb"), true);
  assert.equal(re("word here", "\\mhere\\M"), true);
  assert.equal(re("é ", "\\mé\\M"), true);
  assert.equal(re("x", "[[:<:]]x[[:>:]]"), true);
  assert.equal(re("a\bb", "a\\bb"), true);
  assert.equal(re("a\\b", "a\\Bb"), true);
  assert.equal(re("abc", "\\Aabc\\Z"), true);
  assert.equal(re("aé", "a\\u00e9"), true);
  assert.equal(re("aé", "a\\xe9"), true);
  assert.equal(re("aa", "^(a)\\1$"), true);
});

test("the directors ***= and ***:, lookaround, bounds, and the errors PostgreSQL raises", () => {
  assert.equal(re("a.b", "***=."), true);
  assert.equal(re("axb", "***=."), false);
  assert.equal(re("ab", "***:a.?b"), true);
  assert.equal(re("foobar", "foo(?=bar)"), true);
  assert.equal(re("foobaz", "foo(?!bar)"), true);
  assert.equal(re("abc", "^a{1,2}b"), true);
  for (const p of ["a\\qb", "(a", "a{2,1}", "*a", "[a", "a\\"]) assert.throws(() => pgRegExp(p), RegexInvalid, p);
});

test("a construct the two languages read differently is refused by name", () => {
  for (const [p, construct] of [["[[:punct:]]", "[[:punct:]]"], ["(?b)a", "embedded option (?b)"], ["[[.a.]]", "[[. .]] collating element"], ["a(?#c)", "(?# group"], ["[\\W]", "\\W in a bracket expression"]]) {
    assert.throws(() => pgRegExp(p), (e) => e instanceof RegexUnsupported && e.construct === construct, p);
  }
});

test("SIMILAR TO is PostgreSQL's translation: % and _, a group, `.` `^` `$` as themselves, the escape, the whole string", () => {
  const cases = [
    ["abc", "a%", true], ["abc", "%(b|x)%", true], ["a.c", "a.c", true], ["abc", "a.c", false], ["a^c", "a^c", true],
    ["abc", "a[b-c]+", true], ["abcdefg", "_bcd%", true], ["abcdefg", "bcd%", false], ["abc", "b", false], ["", "%", true],
  ];
  for (const [s, p, want] of cases) assert.equal(sim(s, p), want, `${s} SIMILAR TO ${p}`);
  assert.equal(sim("abcd%", "_bcd#%", "#"), true);
  assert.equal(sim("abcdefg", "_bcd#%", "#"), false);
  assert.equal(sim("abcd\\efg", "_bcd\\%", ""), true);
  assert.equal(sim("a\\c", "a\\c", ""), true);
  /* an escape that ends the pattern is dropped: 'a' SIMILAR TO 'a#' ESCAPE '#' is true, 'a#' is not */
  assert.equal(sim("a", "a#", "#"), true);
  assert.equal(sim("a#", "a#", "#"), false);
});

/* regexp_match as the matcher answers it: the subexpressions' texts (null for one that took no part), or the whole match */
const match = (s, p, options) => {
  const m = pgMatcher(p, options);
  const r = m.exec(s, 0, true);
  if (!r) return null;
  return m.groups ? r.caps.slice(1).map((c) => (c ? m.slice(c[0], c[1]) : null)) : [m.slice(r.start, r.end)];
};

test("a match is the leftmost, then the longest or the shortest by the pattern's first quantifier; alternatives are greedy", () => {
  assert.deepEqual(match("ab", "a|ab"), ["ab"]);
  assert.deepEqual(match("abc", "b*?c|abc"), ["abc"]);
  assert.deepEqual(match("XY1234Z", "Y*([0-9]{1,3})"), ["123"]);
  assert.deepEqual(match("XY1234Z", "Y*?([0-9]{1,3})"), ["1"]);
  assert.deepEqual(match("foobar", "(?:f)(o+?)(.*)"), ["o", ""]);
  assert.equal(match("abc", "x"), null);
});

test("a sequence is split from the left, each part by its own preference; a run that changes preference is cut there", () => {
  assert.deepEqual(match("abcd", "(a|ab)(c|bcd)(d*)"), ["ab", "c", "d"]);
  assert.deepEqual(match("aabaa", "(a*)b(a*?)(a*)$"), ["aa", "", "aa"]);
  assert.deepEqual(match("xabbb", "x(a*?b*)(b*)$"), ["a", "bbb"]);
  assert.deepEqual(match("aab", "a*(?:ab)?(b*)"), [""]);
  assert.deepEqual(match("ababb", "[ab]*?[ab]{1,2}(.{1,2}?b*)$"), ["abb"]);
  assert.deepEqual(match("ab", "(a)(b)?|(ab)"), ["a", "b", null]);
});

test("a repeated capture reports its last repeat: x+ is x{0,} then x, x* repeats longest first, empty repeats by preference", () => {
  assert.deepEqual(match("aaa", "(a*)+"), [""]);
  assert.deepEqual(match("aaaa", "(a|aa)+"), ["a"]);
  assert.deepEqual(match("aaaa", "(a|aa)*"), ["aa"]);
  assert.deepEqual(match("aaaa", "(a+?)*?$"), ["a"]);
  assert.deepEqual(match("aaaa", "(a|aa)+?$"), ["aa"]);
  assert.deepEqual(match("b", "(a*)*"), [""]);
  assert.deepEqual(match("b", "(a)*"), [null]);
  assert.deepEqual(match("bba", ".(.*?)*?"), [null]);
  assert.deepEqual(match("abab", "(?:(a)|b)*"), [null]);
});

test("options: newline-sensitive (n, p, w), expanded (x), literal (q), case; parentheses in a lookaround capture nothing", () => {
  const like = (s, p, flags) => { const o = {}; rxOptions(o, flags); return pgMatcher(p, o).exec(s, 0, false) !== null; };
  assert.equal(like("a\nb", "a.b", "n"), false);
  assert.equal(like("a\nb", "a\\Db", "n"), true);
  assert.equal(like("a\nb", "a[^x]b", "n"), false);
  assert.equal(like("a\nb", "^b", "p"), false);
  assert.equal(like("a\nb", "^b", "w"), true);
  assert.equal(like("a\rb", "^b", "n"), false);
  assert.equal(like("a\nb", "a.b", "ns"), true);
  assert.equal(like("ab", "a b # c", "x"), true);
  assert.equal(like("a b", "a\\ b", "x"), true);
  assert.equal(like("aa", "a{ 2}", "x"), true);
  assert.equal(like("a.c", "a.c", "q"), true);
  assert.equal(like("abc", "a.c", "q"), false);
  assert.equal(rxOptions({}, "iz"), "z");
  assert.deepEqual(match("ab", "(?=(a))(a)b"), ["a"]);
  assert.throws(() => pgMatcher("a * ?", { expanded: true }), RegexInvalid);
});

test("SIMILAR TO's #\" separators: the middle part captured, the first as short as it can be and the middle as long", () => {
  const sub = (s, p) => { const m = pgMatcher(similarToAre(p, "#")); const r = m.exec(s, 0, true); return r ? m.slice(...(m.groups ? r.caps[1] : [r.start, r.end])) : null; };
  assert.equal(sub("aaa", '%#"a*#"%'), "aaa");
  assert.equal(sub("abcdefg", 'a#"%#"g'), "bcdef");
  assert.equal(sub("aXbXc", '%X#"%#"'), "bXc");
  assert.equal(sub("abcbc", '#"%b#"%'), "abcb");
  assert.throws(() => similarToAre('a#"b#"c#"', "#"), (e) => e instanceof RegexInvalid && e.whole);
});
