-- Window frames counted in peer groups (GROUPS) and frames with EXCLUDE CURRENT ROW, GROUP, TIES or NO OTHERS, with
-- ties, NULLs in the ORDER BY, partitions, the aggregates and first_value / last_value / nth_value, and PostgreSQL's
-- errors for them; then LATERAL: subqueries and functions in FROM that read the items before them, in comma lists,
-- CROSS, INNER and LEFT joins (an empty run with LEFT JOIN ... ON true), aggregates and ORDER BY ... LIMIT per row,
-- two tables read at once, and the RIGHT / FULL join PostgreSQL refuses. The inline tables are FROM (VALUES ...).
SELECT o, sum(v) OVER (ORDER BY o GROUPS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS s FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30), (3, 31), (NULL, 5), (NULL, 6)) AS t(o, v) ORDER BY o, v;
SELECT o, v, count(*) OVER (ORDER BY o DESC NULLS FIRST GROUPS BETWEEN CURRENT ROW AND 1 FOLLOWING) AS n FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30), (NULL, 5)) AS t(o, v) ORDER BY o, v;
SELECT o, v, sum(v) OVER (ORDER BY o GROUPS BETWEEN 1 FOLLOWING AND 2 FOLLOWING) AS s FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30), (4, 40)) AS t(o, v) ORDER BY o, v;
SELECT o, v, sum(v) OVER (ORDER BY o GROUPS BETWEEN 2 PRECEDING AND 1 PRECEDING) AS s FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30), (4, 40)) AS t(o, v) ORDER BY o, v;
SELECT p, o, v, sum(v) OVER (PARTITION BY p ORDER BY o GROUPS 1 PRECEDING) AS s FROM (VALUES ('a', 1, 1), ('a', 1, 2), ('a', 2, 3), ('b', 1, 4), ('b', 5, 5), ('b', 6, 6)) AS t(p, o, v) ORDER BY p, o, v;
SELECT o, q, v, sum(v) OVER (ORDER BY o, q GROUPS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS s FROM (VALUES (1, 1, 1), (1, 1, 2), (1, 2, 3), (2, 1, 4)) AS t(o, q, v) ORDER BY o, q, v;
SELECT o, v, avg(v) OVER (ORDER BY o GROUPS BETWEEN 1 PRECEDING AND UNBOUNDED FOLLOWING) AS a FROM (VALUES (1, 1.5), (2, 2.5), (2, 3.0), (3, 4.25)) AS t(o, v) ORDER BY o, v;
SELECT o, v, sum(v) OVER (ORDER BY o GROUPS BETWEEN 5 FOLLOWING AND 6 FOLLOWING) AS s FROM (VALUES (1, 10), (2, 20)) AS t(o, v) ORDER BY o;
SELECT o, v, sum(v) OVER (ORDER BY o RANGE UNBOUNDED PRECEDING EXCLUDE CURRENT ROW) AS s FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30)) AS t(o, v) ORDER BY o, v;
SELECT o, v, sum(v) OVER (ORDER BY o, v ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE GROUP) AS s FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30)) AS t(o, v) ORDER BY o, v;
SELECT o, v, sum(v) OVER (ORDER BY o ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE GROUP) AS s FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30)) AS t(o, v) ORDER BY o, v;
SELECT o, v, sum(v) OVER (ORDER BY o RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING EXCLUDE TIES) AS s FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30), (3, 31)) AS t(o, v) ORDER BY o, v;
SELECT o, v, sum(v) OVER (ORDER BY o ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE NO OTHERS) AS s FROM (VALUES (1, 10), (1, 11), (2, 20)) AS t(o, v) ORDER BY o, v;
SELECT o, v, count(*) OVER (ORDER BY o GROUPS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE GROUP) AS n FROM (VALUES (1, 10), (1, 11), (2, 20), (3, 30), (NULL, 1)) AS t(o, v) ORDER BY o, v;
SELECT o, v, sum(v) OVER (ORDER BY o RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE TIES) AS s FROM (VALUES (1, 10), (1, 11), (2, 20), (4, 40), (4, 41)) AS t(o, v) ORDER BY o, v;
SELECT o, v, first_value(v) OVER w AS f, last_value(v) OVER w AS l, nth_value(v, 2) OVER w AS n2 FROM (VALUES (1, 10), (2, 20), (2, 21), (3, 30)) AS t(o, v) WINDOW w AS (ORDER BY o, v ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING EXCLUDE CURRENT ROW) ORDER BY o, v;
SELECT o, v, first_value(v) OVER w AS f, last_value(v) OVER w AS l FROM (VALUES (1, 10), (2, 20), (2, 21), (3, 30)) AS t(o, v) WINDOW w AS (ORDER BY o GROUPS BETWEEN CURRENT ROW AND 1 FOLLOWING EXCLUDE TIES) ORDER BY o, v;
SELECT o, string_agg(v, ',' ) OVER (ORDER BY o ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING EXCLUDE GROUP) AS s FROM (VALUES (1, 'a'), (2, 'b'), (2, 'c'), (3, 'd')) AS t(o, v) ORDER BY o, s;
SELECT o, max(v) OVER (ORDER BY o ROWS CURRENT ROW EXCLUDE CURRENT ROW) AS m FROM (VALUES (1, 10), (2, 20)) AS t(o, v) ORDER BY o;
SELECT o, sum(v) OVER (ORDER BY o ROWS 1.5 PRECEDING) AS s FROM (VALUES (1, 1), (2, 2), (3, 3), (4, 4)) AS t(o, v) ORDER BY o;
SELECT o, sum(v) OVER (ORDER BY o GROUPS '1' PRECEDING) AS s FROM (VALUES (1, 1), (2, 2), (3, 3)) AS t(o, v) ORDER BY o;
SELECT o, sum(v) OVER (GROUPS BETWEEN 1 PRECEDING AND CURRENT ROW) AS s FROM (VALUES (1, 1), (2, 2)) AS t(o, v);
SELECT o, sum(v) OVER (ORDER BY o GROUPS BETWEEN -1 PRECEDING AND CURRENT ROW) AS s FROM (VALUES (1, 1), (2, 2)) AS t(o, v);
SELECT o, sum(v) OVER (ORDER BY o GROUPS BETWEEN CURRENT ROW AND NULL FOLLOWING) AS s FROM (VALUES (1, 1), (2, 2)) AS t(o, v);
SELECT o, sum(v) OVER (ORDER BY o GROUPS BETWEEN o PRECEDING AND CURRENT ROW) AS s FROM (VALUES (1, 1), (2, 2)) AS t(o, v);
SELECT o, sum(v) OVER (ORDER BY o GROUPS BETWEEN 1 FOLLOWING AND CURRENT ROW) AS s FROM (VALUES (1, 1), (2, 2)) AS t(o, v);
SELECT t.a, s.x FROM (VALUES (1), (2), (2)) AS t(a), LATERAL (SELECT t.a * 10 AS x) AS s ORDER BY t.a;
SELECT t.a, g.n FROM (VALUES (1), (3), (0)) AS t(a), generate_series(1, t.a) AS g(n) ORDER BY t.a, g.n;
SELECT t.a, g.n, g.ordinality FROM (VALUES (2), (3)) AS t(a) CROSS JOIN LATERAL generate_series(t.a, 4) WITH ORDINALITY AS g(n, ordinality) ORDER BY 1, 2;
SELECT t.a, s.b FROM (VALUES (1), (2), (NULL)) AS t(a) LEFT JOIN LATERAL (SELECT b FROM (VALUES (1, 'x'), (1, 'y'), (2, 'z')) AS u(k, b) WHERE u.k = t.a) AS s ON true ORDER BY 1, 2;
SELECT t.a, s.b FROM (VALUES (1), (2), (NULL)) AS t(a) JOIN LATERAL (SELECT b FROM (VALUES (1, 'x'), (1, 'y'), (2, 'z')) AS u(k, b) WHERE u.k = t.a) AS s ON true ORDER BY 1, 2;
SELECT t.a, s.n, s.total FROM (VALUES (0), (1), (2)) AS t(a) CROSS JOIN LATERAL (SELECT count(*) AS n, sum(k) + t.a AS total FROM (VALUES (1), (2)) AS u(k) WHERE u.k <= t.a) AS s ORDER BY 1;
SELECT t.g, s.v FROM (VALUES ('a'), ('b'), ('c')) AS t(g), LATERAL (SELECT v FROM (VALUES ('a', 3), ('a', 1), ('a', 2), ('b', 5)) AS u(g, v) WHERE u.g = t.g ORDER BY v DESC LIMIT 2) AS s ORDER BY 1, 2;
SELECT a.x, b.y, s.z FROM (VALUES (1), (2)) AS a(x), (VALUES (10), (20)) AS b(y), LATERAL (SELECT a.x + b.y AS z) AS s ORDER BY 3;
SELECT t.a, s.x FROM (VALUES (1), (2), (3)) AS t(a) JOIN LATERAL (SELECT k AS x FROM (VALUES (1), (2), (3)) AS u(k)) AS s ON s.x > t.a ORDER BY 1, 2;
SELECT t.a, s.x FROM (VALUES (1), (2), (3)) AS t(a) LEFT JOIN LATERAL (SELECT k AS x FROM (VALUES (1), (2), (3)) AS u(k) WHERE k > t.a) AS s ON s.x <> 3 ORDER BY 1, 2;
SELECT * FROM (VALUES (1.0), (1.00), (NULL)) AS t(a), LATERAL (SELECT t.a AS b, t.a IS NULL AS missing) AS s ORDER BY 2, 1;
SELECT t.a, s.m FROM (VALUES (1), (3)) AS t(a), LATERAL (SELECT (SELECT max(k) FROM (VALUES (1), (2), (3)) AS u(k) WHERE k < t.a) AS m) AS s ORDER BY 1;
SELECT t.a, s.b FROM (VALUES (1), (2)) AS t(a), LATERAL (SELECT x AS b FROM (VALUES (5)) AS q(x) WHERE EXISTS (SELECT 1 WHERE t.a = 2)) AS s;
SELECT t.a, s.c FROM (VALUES (1), (2)) AS t(a), LATERAL (SELECT 'k' AS c) AS s ORDER BY 1;
SELECT t.a, s.x FROM (VALUES (4), (5)) AS t(a), LATERAL (SELECT t.a / (t.a - 5) AS x) AS s;
SELECT * FROM (VALUES (1)) AS t(a) RIGHT JOIN LATERAL (SELECT t.a AS b) AS s ON true;
SELECT * FROM (VALUES (1)) AS t(a) FULL JOIN LATERAL (SELECT 2 AS b) AS s ON true;
SELECT count(*) AS n, sum(h.j) AS s FROM generate_series(1, 300) AS g(i), generate_series(1, g.i) AS h(j);
SELECT d, count(*) OVER (ORDER BY d RANGE BETWEEN 1 PRECEDING AND CURRENT ROW) AS n FROM (VALUES (DATE '2024-01-01')) AS t(d);
SELECT x, sum(x) OVER (ORDER BY x RANGE BETWEEN -1 PRECEDING AND CURRENT ROW EXCLUDE TIES) AS s FROM (VALUES (1)) AS t(x);
SELECT x, sum(x) OVER (ORDER BY x RANGE BETWEEN -1 PRECEDING AND CURRENT ROW) AS s FROM (VALUES (1)) AS t(x) WHERE x > 5;
SELECT 1 AS one FROM (VALUES (1)) AS a(x), LATERAL (SELECT max(a.x) AS m FROM (VALUES (2)) AS b(y)) AS ss;
SELECT * FROM (VALUES (1, 'a'), (2, 'b')) AS t(x, y), LATERAL (SELECT t.*, t.x * 2 AS z) AS s ORDER BY 1;
