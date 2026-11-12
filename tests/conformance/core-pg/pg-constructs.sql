-- PostgreSQL constructs, each with PostgreSQL 18.6's answer, all of which the engine runs: DISTINCT
-- ON, FETCH ... WITH TIES, quoted names matched exactly, numeric NaN and Infinity, to_char of a number, numeric exp / ln /
-- log / power, the regexp_ functions and substring by pattern, LATERAL, window frames with EXCLUDE or GROUPS, arrays, and
-- the forms the front-end models. What is still refused by name around them is listed in #2.
SELECT DISTINCT ON (a) a, b FROM (VALUES (1, 'x'), (1, 'y'), (2, 'z'), (NULL, 'n')) AS t(a, b) ORDER BY a, b DESC;
SELECT DISTINCT ON (a) a, b FROM (VALUES (2, 'x'), (1, 'y'), (2, 'a'), (1, 'b')) AS t(a, b) ORDER BY a DESC, b;
SELECT DISTINCT ON (1, 2) a, b, c FROM (VALUES (1, 1, 'p'), (1, 1, 'q'), (1, 2, 'r')) AS t(a, b, c) ORDER BY 2, 1, c;
SELECT DISTINCT ON (a % 2) a FROM (VALUES (1), (2), (3), (4)) AS t(a) ORDER BY a % 2, a DESC;
SELECT DISTINCT ON (k) k, count(*) AS n FROM (VALUES ('a', 1), ('a', 2), ('b', 3)) AS t(k, v) GROUP BY k, v ORDER BY k, count(*) DESC LIMIT 5;
SELECT DISTINCT ON (a) a, b FROM (VALUES (1, 'x'), (2, 'y'), (3, 'z')) AS t(a, b) ORDER BY a LIMIT 1 OFFSET 1;
SELECT DISTINCT ON (b) a, b FROM (VALUES (1, 'x'), (1, 'y')) AS t(a, b) ORDER BY a;
SELECT a FROM (VALUES (1), (1), (2), (3)) AS t(a) ORDER BY a FETCH FIRST 1 ROW WITH TIES;
SELECT a, b FROM (VALUES (3, 'c'), (1, 'a'), (2, 'b'), (2, 'bb'), (1, 'aa')) AS t(a, b) ORDER BY a DESC FETCH FIRST 2 ROWS WITH TIES;
SELECT a FROM (VALUES (1), (1), (2), (2), (3)) AS t(a) ORDER BY a OFFSET 1 ROWS FETCH FIRST 1 ROW WITH TIES;
SELECT a FROM (VALUES (1), (NULL), (NULL), (3)) AS t(a) ORDER BY a DESC FETCH FIRST 1 ROW WITH TIES;
SELECT a FROM (VALUES (1), (1), (2)) AS t(a) ORDER BY a FETCH FIRST 0 ROWS WITH TIES;
SELECT a FROM (VALUES (1), (1), (2)) AS t(a) FETCH FIRST 1 ROW WITH TIES;
SELECT a FROM (VALUES (1), (1), (2)) AS t(a) UNION ALL SELECT 1 ORDER BY 1 FETCH FIRST 1 ROW WITH TIES;
CREATE TEMP TABLE "Mixed" ("Id" int, plain int);
INSERT INTO "Mixed" VALUES (1, 10);
SELECT "Id", plain FROM "Mixed";
SELECT id FROM "Mixed";
SELECT "Id" FROM mixed;
SELECT * FROM "MIXED";
CREATE TEMP TABLE lower_t (v int);
SELECT v FROM LOWER_T;
SELECT v FROM "lower_t";
SELECT v FROM "LOWER_T";
SELECT 'NaN'::numeric;
SELECT 'Infinity'::numeric + 1;
SELECT to_char(1234.5, '9G999D99');
SELECT exp(1.0::numeric);
SELECT ln(2.0::numeric);
SELECT log(100.0::numeric);
SELECT log(2.0, 8.0);
SELECT power(2.0::numeric, 10);
SELECT regexp_replace('abc', 'b', 'x');
SELECT regexp_match('abc', 'b.');
SELECT substring('abc' from 'b.');
SELECT a, x FROM (VALUES (1), (2)) AS t(a), LATERAL (SELECT a * 2 AS x) s ORDER BY a;
SELECT a, sum(a) OVER (ORDER BY a ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE CURRENT ROW) AS s FROM (VALUES (1), (2), (3)) AS t(a) ORDER BY a;
SELECT a, sum(a) OVER (ORDER BY a GROUPS BETWEEN 1 PRECEDING AND CURRENT ROW) AS s FROM (VALUES (1), (2), (2), (3)) AS t(a) ORDER BY a;
SELECT ARRAY[1, 2, 3] AS arr;
SELECT count(*) AS n FROM (VALUES (1)) AS t(a) GROUP BY ();
SELECT substring('abcdef' for 3);
SELECT interval '1-2';
SELECT timestamptz '2026-01-02 03:04:05+02';
SELECT (1, 2) < (1, 3) AS lt;
