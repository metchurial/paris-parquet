-- PostgreSQL's functions that return a match of a regular expression: regexp_replace, regexp_match, regexp_count,
-- regexp_instr, regexp_substr, regexp_like, regexp_split_to_array, regexp_split_to_table in FROM, and substring by a
-- pattern, run by src/page/application/engine/expressions/regex.js's matcher. A match's text depends on which match
-- PostgreSQL prefers: the leftmost, the longest or the shortest by the pattern's first quantifier, each part of a
-- sequence by its own preference, a repeat's capture the last repeat. Each line is one such rule or one argument form,
-- then the flags, the errors PostgreSQL raises, regexp_matches (a set of rows, #2), and what the engine refuses by
-- name (a subexpression read beside a back reference).
SELECT regexp_replace('abcabc', 'b', 'X') AS first, regexp_replace('abcabc', 'b', 'X', 'g') AS every, regexp_replace('ABC', 'b', 'x', 'i') AS folded;
SELECT regexp_replace('abcabcabc', 'b', 'X', 2) AS from2, regexp_replace('abcabcabc', 'b', 'X', 2, 2) AS second, regexp_replace('abcabcabc', 'b', 'X', 1, 0) AS all_n, regexp_replace('abcabcabc', 'B', 'X', 1, 2, 'i') AS second_i;
SELECT regexp_replace('abcabc', '(b)(c)', '[\2\1\&\\\0\3\x]', 'g') AS refs, regexp_replace('abc', 'x*', '-', 'g') AS empties, regexp_replace('abc', 'b*', '-', 'g') AS after_match;
SELECT regexp_replace('héllo wörld', '(\w+)', '<\1>', 'g') AS words, regexp_replace('a.c', '.', 'x', 'q') AS quoted, regexp_replace('abc', '', 'X', 'g') AS gaps;
SELECT regexp_replace(NULL, 'b', 'X') AS n1, regexp_replace('abc', NULL, 'X') AS n2, regexp_replace('abc', 'b', 'X', 5) AS past_end;
SELECT regexp_match('abcd', '(a|ab)(c|bcd)(d*)') AS alternatives, regexp_match('aabaa', '(a*)b(a*?)(a*)$') AS mixed, regexp_match('xabbb', 'x(a*?b*)(b*)$') AS group_pref;
SELECT regexp_match('XY1234Z', 'Y*([0-9]{1,3})') AS greedy, regexp_match('XY1234Z', 'Y*?([0-9]{1,3})') AS lazy, regexp_match('foobar', '(?:f)(o+?)(.*)') AS shortest;
SELECT regexp_match('aaaa', '(a|aa)*') AS star_repeat, regexp_match('aaaa', '(a|aa)+') AS plus_repeat, regexp_match('aaa', '(a*)+') AS empty_last, regexp_match('aaaa', '(a+?)*?$') AS lazy_repeat;
SELECT regexp_match('b', '(a*)*') AS empty_repeat, regexp_match('b', '(a)*') AS no_repeat, regexp_match('bba', '.(.*?)*?') AS lazy_none, regexp_match('xyz', '(x)?(q)?') AS optional;
SELECT regexp_match('ababb', '[ab]*?[ab]{1,2}(.{1,2}?b*)$') AS pref_change, regexp_match('aab', 'a*(?:ab)?(b*)') AS one_run, regexp_match('abab', '(?:(a)|b)*') AS unset_last;
SELECT regexp_match('abc', 'b.') AS whole, regexp_match('abc', 'x') AS none, regexp_match('ÀB', 'àb', 'i') AS folded, regexp_match('ABC', 'b', 'ic') AS last_flag;
SELECT s, regexp_match(s, '(\d+)-(\d+)?') AS parts FROM (VALUES ('10-20'), ('7-'), ('x'), (NULL)) AS t(s) ORDER BY s;
SELECT substring('abc' from 'b.') AS whole, substring('foobar' from 'o(.)') AS first_group, substring('abc' from '(x)?b') AS unset, substring('abc' from 'x') AS none;
SELECT substring('abcdefg' from 'a#"%#"g' for '#') AS middle, substring('aXbXc' from '%X#"%#"' for '#') AS last_part, substring('abcbc' from '#"%b#"%' for '#') AS longest, substring('abc' from '#"b#"' for '#') AS no_match;
SELECT regexp_count('abcabc', 'b') AS n, regexp_count('abcabc', 'b', 3) AS from3, regexp_count('aaa', 'a*') AS with_empty, regexp_count('abc', '') AS empties, regexp_count('ab', 'b', 4) AS past_end;
SELECT regexp_instr('abcabc', 'b', 1, 2) AS second, regexp_instr('abcabc', 'b(c)', 1, 1, 1) AS after, regexp_instr('abcabc', 'b(c)', 1, 1, 0, '', 1) AS sub, regexp_instr('abcabc', 'b(c)', 1, 1, 0, '', 2) AS no_sub, regexp_instr('abc', 'x') AS none;
SELECT regexp_substr('abcabc', 'b(c)', 1, 2, '', 1) AS sub, regexp_substr('abcabc', 'b', 5) AS from5, regexp_substr('abcabc', 'b', 10) AS past_end, regexp_substr('aXbXc', '[a-c]', 1, 3) AS third;
SELECT regexp_like('ABC', 'b', 'i') AS folded, regexp_like('abc', '^b') AS anchored, regexp_like(E'a\nb', 'a.b', 'n') AS newline, regexp_like('ab', 'a b', 'x') AS expanded, regexp_like(E'a\nb', '^b', 'w') AS lines;
SELECT regexp_split_to_array('a,b,,c', ',') AS commas, regexp_split_to_array('abc', '') AS chars, regexp_split_to_array('XaXb', 'X') AS leading, regexp_split_to_array('', ',') AS empty;
SELECT foo, length(foo) AS n FROM regexp_split_to_table('the quick  brown fox', '\s+') AS t(foo);
SELECT * FROM regexp_split_to_table('a1b22c', '\d+') WITH ORDINALITY;
SELECT regexp_replace('abc', 'b', 'X', 'z');
SELECT regexp_match('abc', 'b', 'g');
SELECT regexp_count('abc', 'b', 0);
SELECT regexp_instr('abc', 'b', 1, 0);
SELECT regexp_match('abc', '(b');
SELECT substring('abc' from 'a#"b#"c#"' for '#');
SELECT regexp_matches('abcabc', '(b)(c)', 'g');
SELECT regexp_replace('foobarrbazz', '(.)\1', '<\1>', 'g');
