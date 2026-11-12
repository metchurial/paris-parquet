-- Set-returning functions in the select list as PostgreSQL runs them (#2): several side by side, the row repeated as
-- often as the one with the most values gives and the shorter ones NULL; one after GROUP BY, aggregates and window
-- functions; one a GROUP BY names, computed before grouping; then PostgreSQL's errors for one in CASE, COALESCE, an
-- aggregate's or a window function's arguments.
SELECT generate_series(1, 2) AS a, generate_series(1, 3) AS b;
SELECT generate_series(1, 3) AS a, generate_series(1, 2) AS b, generate_series(5, 5) AS c;
SELECT generate_series(1, 2) AS a, generate_series(1, 0) AS none;
SELECT generate_series(1, 0) AS a, generate_series(1, 0) AS b;
SELECT unnest(ARRAY[1, 2]) AS n, unnest(ARRAY['a', 'b', 'c']) AS s;
SELECT unnest(ARRAY[1, NULL, 3]) AS n, unnest(ARRAY['x']) AS s;
SELECT a, generate_series(1, a) AS x, generate_series(a, 3) AS y FROM (VALUES (1), (2), (4)) AS t(a) ORDER BY a, x, y;
SELECT a, generate_series(1, a) * 10 + generate_series(1, 2) AS mixed FROM (VALUES (1), (3)) AS t(a) ORDER BY a, mixed;
SELECT a, unnest(b) AS e, generate_series(1, 2) AS g FROM (VALUES (1, ARRAY['p', 'q', 'r']), (2, NULL)) AS t(a, b) ORDER BY a, g, e;
SELECT DISTINCT generate_series(1, 3) % 2 AS x, generate_series(1, 2) AS y ORDER BY 1, 2;
SELECT generate_series(1, 3) AS a, generate_series(1, 3) AS b ORDER BY a DESC LIMIT 2;
SELECT count(*), generate_series(1, 2) AS beside_aggregate FROM (VALUES (1)) AS t(a);
SELECT count(*) AS n, generate_series(1, 2) AS g FROM (VALUES (1)) AS t(a) WHERE false;
SELECT max(a) AS m, generate_series(1, 3) AS g FROM (VALUES (1), (5)) AS t(a) ORDER BY g DESC;
SELECT a, count(*) AS n, generate_series(1, count(*)::int) AS g FROM (VALUES (1), (1), (2)) AS t(a) GROUP BY a ORDER BY a, g;
SELECT a, sum(b) AS s, unnest(array_agg(b ORDER BY b)) AS e FROM (VALUES (1, 10), (1, 20), (2, 30)) AS t(a, b) GROUP BY a ORDER BY a, e;
SELECT a % 2 AS k, generate_series(1, 2) AS g, generate_series(1, max(a)) AS h FROM (VALUES (1), (2), (3)) AS t(a) GROUP BY a % 2 ORDER BY k, g, h;
SELECT a, generate_series(1, 2) AS g FROM (VALUES (1), (2), (2)) AS t(a) GROUP BY a HAVING count(*) > 1 ORDER BY a, g;
SELECT a, row_number() OVER (ORDER BY a) AS rn, generate_series(1, a) AS g FROM (VALUES (1), (2)) AS t(a) ORDER BY a, g;
SELECT a, sum(a) OVER () AS total, generate_series(a, 2) AS g FROM (VALUES (1), (2)) AS t(a) ORDER BY a, g;
SELECT g, count(*) AS n FROM (VALUES (1), (2)) AS t(a), generate_series(1, a) AS g GROUP BY g ORDER BY g;
SELECT generate_series(1, a) AS g, count(*) AS n FROM (VALUES (1), (2), (3)) AS t(a) GROUP BY 1 ORDER BY 1;
SELECT generate_series(1, a) AS g, count(*) AS n FROM (VALUES (1), (2), (3)) AS t(a) GROUP BY g HAVING count(*) > 1 ORDER BY g;
SELECT * FROM (SELECT generate_series(1, a) AS g, count(*) AS n FROM (VALUES (1), (2), (3)) AS t(a) GROUP BY 1) AS ss WHERE ss.g = 1;
SELECT sum(generate_series(1, 2)) AS inside_aggregate;
SELECT count(*) FILTER (WHERE generate_series(1, 2) > 1) AS inside_filter;
SELECT row_number() OVER () + 0 * sum(generate_series(1, 2)) OVER () AS inside_window;
SELECT CASE WHEN true THEN generate_series(1, 2) END AS inside_case;
SELECT COALESCE(generate_series(1, 2), 0) AS inside_coalesce;
