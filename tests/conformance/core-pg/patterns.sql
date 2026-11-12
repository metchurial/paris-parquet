-- PostgreSQL's pattern matches beyond LIKE: the regular expression operators ~ ~* !~ !~* and SIMILAR TO,
-- which the engine reads as PostgreSQL does and runs as JavaScript's RegExp (src/page/application/engine/expressions/
-- regex.js). Each line is one behaviour: an ARE's own escapes and classes, case folding one character at a time, a
-- newline that `.` matches, the word boundaries, the directors and embedded options, SIMILAR TO's translation and its
-- escape, the errors PostgreSQL raises, and a construct the engine refuses by name ([[:punct:]]).
SELECT s, s ~ 'b.d' AS re, s ~* 'B.D' AS rei, s !~ '^a' AS nre, s !~* '^A' AS nrei FROM (VALUES ('abcd'), ('ABCD'), ('xbzd'), (NULL)) AS t(s) ORDER BY s;
SELECT 'é' ~ '^\w$' AS w, '٣' ~ '^\d$' AS d, 'Ⅻ' ~ '^[[:alnum:]]$' AS alnum, U&'\00A0' ~ '^\s$' AS s, 'ª' ~ '^[[:lower:]]$' AS lower, E'\t' ~ '^[[:blank:]]$' AS blank;
SELECT 'É' ~* '^é$' AS fold, 'ß' ~* '^SS$' AS sharp, E'a\nb' ~ 'a.b' AS dot, E'a\nb' ~ '^b' AS caret, E'a\nb' ~ '[^x]b' AS negated;
SELECT 'ab' ~ 'a\yb' AS y, 'a b' ~ 'a\y' AS y2, 'word here' ~ '\mhere\M' AS mm, 'x' ~ '[[:<:]]x' AS lt, 'ab' ~ 'a\Yb' AS yy;
SELECT 'ab' ~ '(?i)AB' AS opt, 'a.b' ~ '***=.' AS lit, 'axb' ~ '***=.' AS lit2, 'a\b' ~ 'a\Bb' AS backslash, 'aa' ~ '^(a)\1$' AS backref;
SELECT 'foobar' ~ 'foo(?=bar)' AS ahead, 'foobaz' ~ 'foo(?!bar)' AS ahead_not, 'abc' ~ '^a{1,2}b' AS bound, 'ac' ~ '^ab?c$' AS opt_b, 'a-b' ~ '^[a\-]+-b$' AS bracket_escape;
SELECT 1 FROM (VALUES (1)) AS t(a) WHERE 'ab' ~ 'a\qb';
SELECT 1 FROM (VALUES (1)) AS t(a) WHERE 'ab' ~ '(a';
SELECT 1 FROM (VALUES (1)) AS t(a) WHERE a ~ '1';
SELECT s, s SIMILAR TO 'a%' AS starts, s SIMILAR TO '%(b|x)%' AS has, s NOT SIMILAR TO '_b_d' AS nsim, s SIMILAR TO 'a[b-c]+d?' AS bracket FROM (VALUES ('abcd'), ('abc'), ('xbyd'), (NULL)) AS t(s) ORDER BY s;
SELECT 'a.c' SIMILAR TO 'a.c' AS dot, 'abc' SIMILAR TO 'a.c' AS dot2, 'a^c' SIMILAR TO 'a^c' AS caret, 'a_c' SIMILAR TO 'a#_c' ESCAPE '#' AS esc, 'a\c' SIMILAR TO 'a\c' ESCAPE '' AS noesc;
SELECT 'abc' SIMILAR TO 'abc' ESCAPE '##' AS bad;
SELECT 'a!' ~ '^a[[:punct:]]$' AS punct;
