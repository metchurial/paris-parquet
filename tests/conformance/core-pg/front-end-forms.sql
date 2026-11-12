-- The PostgreSQL forms the front-end models, as PostgreSQL's grammar writes them: GROUP BY
-- () (the empty grouping set) and (a, b) at the top of GROUP BY, SUBSTRING(s FOR n), the year-month interval '1-2', the
-- typed literal type '..' (a cast of the string, with time and timestamp precision rounding), row values compared,
-- in IN lists and IS NULL, and LIMIT a, b, which PostgreSQL refuses. A row as a value of its own is refused by name.
-- Then one-dimensional arrays: ARRAY[..], subscripts and slices, array_length and cardinality, comparison and order
-- (array_cmp), percentiles at an array of fractions; an array of arrays is refused by name.
SELECT count(*) AS n FROM (VALUES (1), (2)) AS t(a) WHERE a > 5 GROUP BY ();
SELECT count(*) AS n, sum(a) AS s FROM (VALUES (1), (2)) AS t(a) GROUP BY ();
SELECT a, count(*) AS n FROM (VALUES (1), (1), (2)) AS t(a) GROUP BY a, () ORDER BY a;
SELECT a, b, count(*) AS n FROM (VALUES (1, 'x'), (1, 'x'), (2, 'y')) AS t(a, b) GROUP BY (a, b) ORDER BY a;
SELECT a, count(*) AS n FROM (VALUES (1), (2), (2)) AS t(a) GROUP BY ROLLUP (a), () ORDER BY a;
SELECT substring('abcdef' FOR 3) AS a, substring('abcdef' FOR 2 FROM 3) AS b, substring('abcdef' FOR '2') AS c, substring('abcdef' FOR 0) AS d;
SELECT substring(s FOR n) AS p FROM (VALUES ('hello', 2), (NULL, 1), ('x', NULL)) AS t(s, n);
SELECT substring('abcdef' FOR -1);
SELECT interval '1-2' AS a, interval '-1-2' AS b, interval '-0-1' AS c, interval '+3-11' AS d, interval '3 days 1-2 04:05' AS e;
SELECT DATE '2020-01-31' + interval '1-1' AS a, '1-2'::interval * 2 AS b;
SELECT timestamptz '2026-01-02 03:04:05+02' AS a, timestamp with time zone '2026-01-02' AS b, int '1' + 1 AS c, numeric '1.50' AS d;
SELECT varchar(3) 'abcd' AS a, text 'x' || 'y' AS b, bool 't' AS c, double precision '1.5' AS d, int8 '9007199254740993' AS e;
SELECT timestamp(0) '2020-01-01 01:02:03.5' AS a, '01:02:03.66'::time(1) AS b, '1960-01-01 01:02:03.125'::timestamp(2) AS c, '2020-01-01 01:02:03.123456'::timestamptz(3) AS d;
SELECT int '1.5';
SELECT (1, 2) = (1, 2) AS eq, (1, 2) <> (1, 3) AS ne, (1, 2) < (1, 3) AS lt, (1, 2) <= (1, 2) AS le, (2, 1) > (1, 9) AS gt, (1, 1) >= (1, 2) AS ge;
SELECT (1, NULL) = (2, NULL) AS a, (1, NULL) = (1, NULL) AS b, (1, NULL) <> (2, NULL) AS c, (1, NULL) <> (1, NULL) AS d, (NULL, 1) < (2, 1) AS e, (1, NULL) < (2, 1) AS f;
SELECT (1, NULL) IS DISTINCT FROM (1, NULL) AS a, (1, 2) IS NOT DISTINCT FROM (1, NULL) AS b, ROW(1, 'a') = ROW(1, 'a') AS c, (1, 'a') < (1, 'b') AS d;
SELECT (1, 2) IN ((1, 2), (3, 4)) AS a, (1, NULL) IN ((1, 2)) AS b, (1, NULL) IN ((2, 2)) AS c, (1, 2) NOT IN ((3, NULL)) AS d, (1, 2) NOT IN ((1, NULL)) AS e;
SELECT (1, 2) IS NULL AS a, (NULL, NULL) IS NULL AS b, (1, NULL) IS NOT NULL AS c, (1, 2) IS NOT NULL AS d;
SELECT a, b FROM (VALUES (1, 2), (1, 3), (2, 0), (NULL, 1), (1, NULL)) AS t(a, b) WHERE (a, b) > (1, 2) ORDER BY a, b;
SELECT a, b FROM (VALUES (1, 'x'), (2, 'y'), (3, 'z')) AS t(a, b) WHERE (a, b) IN ((1, 'x'), (3, 'q')) ORDER BY a;
SELECT (1, 2) = (1, 2, 3);
SELECT (1, 2) = 1;
SELECT (1, 'a') = (1, 2);
SELECT ROW(1, 'a') AS r;
SELECT a FROM (VALUES (1), (2), (3)) AS t(a) ORDER BY a LIMIT 1, 2;
SELECT ARRAY[1, 2.5] AS a, ARRAY['a', NULL] AS b, ARRAY[1, '2'] AS c, ARRAY[NULL] AS d, ARRAY[]::int[] AS e, ARRAY[true, NULL] AS f, ARRAY[DATE '2020-01-01'] AS g;
SELECT ARRAY['a b', '', 'NULL', 'x"y', 'p\q'] AS a;
SELECT (ARRAY[1, 2, 3])[2] AS a, (ARRAY[1, 2, 3])[5] AS b, (ARRAY[1, 2, 3])[0] AS c, (ARRAY[1, 2, 3])[NULL] AS d, (ARRAY[1, 2])[1.5] AS e, (ARRAY[1, 2])['1'] AS f;
SELECT (ARRAY[1, 2, 3])[2:3] AS a, (ARRAY[1, 2, 3])[:2] AS b, (ARRAY[1, 2, 3])[2:] AS c, (ARRAY[1, 2, 3])[0:1] AS d, (ARRAY[1, 2, 3])[3:2] AS e, (ARRAY[1, 2, 3])[NULL:2] AS f;
SELECT a[1] AS first, a[2:2] AS tail, array_length(a, 1) AS len, cardinality(a) AS n FROM (SELECT ARRAY[3, 4] AS a) AS s;
SELECT array_length(ARRAY[]::int[], 1) AS a, array_length(ARRAY[1], 2) AS b, cardinality(ARRAY[]::int[]) AS c;
SELECT ARRAY[a, b * 2] AS x FROM (VALUES (1, 2), (NULL, 3)) AS t(a, b);
SELECT ARRAY[1, NULL] = ARRAY[1, NULL] AS a, ARRAY[1, 2] < ARRAY[1, 2, 0] AS b, ARRAY[NULL]::int[] > ARRAY[5] AS c, ARRAY[1.0] = ARRAY[1.00] AS d, ARRAY[2] > ARRAY[10] AS e, ARRAY['b'] > ARRAY['a', 'z'] AS f;
SELECT a FROM (VALUES (ARRAY[2]), (ARRAY[10]), (ARRAY[NULL::int]), (ARRAY[2, 1])) AS t(a) ORDER BY a;
SELECT a, count(*) AS n FROM (VALUES (ARRAY[1.0]), (ARRAY[1.00]), (ARRAY[2.0])) AS t(a) GROUP BY a ORDER BY a;
SELECT max(a) AS hi, min(a) AS lo FROM (VALUES (ARRAY[2]), (ARRAY[10])) AS t(a);
SELECT ARRAY[1, 2, 3] AS arr WHERE 2 = ANY (ARRAY[1, 2, 3]);
SELECT ARRAY[1, 'x'];
SELECT ARRAY[];
SELECT (1)[1];
SELECT ARRAY[1] = ARRAY[1.0];
SELECT ARRAY[ARRAY[1, 2], ARRAY[3, 4]] AS m;
SELECT percentile_disc(ARRAY[0, 0.1, 0.25, 0.5, 1]) WITHIN GROUP (ORDER BY x) AS d, percentile_cont(ARRAY[0, 0.25, NULL, 1]) WITHIN GROUP (ORDER BY x) AS c FROM generate_series(1, 10) AS g(x);
SELECT percentile_cont(ARRAY[2]) WITHIN GROUP (ORDER BY x) FROM generate_series(1, 10) AS g(x);
