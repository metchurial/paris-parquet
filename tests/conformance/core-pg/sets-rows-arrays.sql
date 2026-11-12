-- What PostgreSQL runs and the page runs as it does (#2): set-returning functions in the select list
-- and in FROM (generate_series, unnest, regexp_matches, regexp_split_to_table; a function's one column named after its
-- alias), a row as a value of its own (ROW(..), a table's whole row, DISTINCT, min / max and UNION over rows), the
-- array operators || @> <@ &&, an array written as text, ANY / ALL over an array value, numeric NaN and Infinity in
-- div, mod, gcd, lcm, width_bucket and the variances, numerics of 131072 digits, a LATERAL item inside a parenthesized
-- join reading the items before it, LATERAL (VALUES ..) and SUBSTRING(s SIMILAR p ESCAPE e); then PostgreSQL's errors
-- for them, and what the page still refuses by name (two set-returning functions side by side, one beside an aggregate).
SELECT g FROM generate_series(1, 3) g ORDER BY g;
SELECT g, ordinality FROM generate_series(10, 30, 10) WITH ORDINALITY g ORDER BY g;
SELECT x, y FROM generate_series(1, 2) x, generate_series(x, 2) y ORDER BY x, y;
SELECT t FROM generate_series('2024-01-31'::timestamp, '2024-04-30', '1 month') t ORDER BY t;
SELECT generate_series(1, 3) AS n;
SELECT a, generate_series(1, a) AS n FROM (VALUES (1), (3), (0)) AS v(a) ORDER BY a, n;
SELECT a, generate_series(1, a) * 10 AS n FROM (VALUES (2)) AS v(a) ORDER BY n;
SELECT a, generate_series(1, a)::text AS t FROM (VALUES (2)) AS v(a) ORDER BY t;
SELECT a, s FROM (VALUES (1), (2)) AS v(a), LATERAL generate_series(a, 2) s ORDER BY a, s;
SELECT regexp_matches('abcabc', '(b)(c)', 'g') AS m;
SELECT regexp_matches('foobarbequebaz', '(bar)(beque)') AS m;
SELECT regexp_matches('abc', 'x') AS none;
SELECT s, regexp_matches(s, '\d+', 'g') AS n FROM (VALUES ('a1b22'), ('c'), ('333')) AS t(s) ORDER BY s, n;
SELECT m, n FROM regexp_matches('a1b22c333', '(\d)(\d*)', 'g') WITH ORDINALITY AS r(m, n) ORDER BY n;
SELECT u, n FROM unnest(ARRAY['b', NULL, 'a']) WITH ORDINALITY AS t(u, n) ORDER BY n;
SELECT unnest(ARRAY[3, 1, 2]) AS u ORDER BY u;
SELECT x FROM unnest('{fred,"jim bob",NULL}'::text[]) AS x ORDER BY x;
SELECT regexp_split_to_table('a,b,,c', ',') AS part;
SELECT l FROM lower('ABC') AS l;
SELECT ROW(1, 'a') AS r, ROW(1, NULL, 'x y', true, '', 2.50, 'q"t') AS quoted, ROW() AS empty;
SELECT t FROM (SELECT 1 AS a, 'x' AS b) AS t;
SELECT t, t IS NULL AS all_null, t IS NOT NULL AS none_null FROM (VALUES (1, NULL), (NULL, NULL), (2, 3)) AS t(a, b) ORDER BY a;
SELECT count(DISTINCT (a, b)) AS n FROM (VALUES (1, 2), (1, 2), (1, 3), (NULL, NULL), (NULL, NULL)) AS t(a, b);
SELECT max(ROW(a, b)) AS hi, min(ROW(b, a)) AS lo FROM (VALUES (1, 2), (2, 1), (2, 0)) AS t(a, b);
SELECT x FROM (VALUES (ROW(1, 2)), (ROW(1, 3))) AS u(x) UNION SELECT x FROM (VALUES (ROW(1, 2)), (ROW(1, 4))) AS w(x) ORDER BY 1;
SELECT ROW(1, 2) < ROW(1, 3) AS lt, ROW(1, NULL) = ROW(1, NULL) AS unknown_eq;
SELECT ARRAY[1, 2] || ARRAY[3] AS cat, ARRAY[1] || 2 AS app, 0 || ARRAY[1] AS pre, ARRAY[1, 2] || NULL AS null_array, NULL::int[] || 3 AS onto_null, ARRAY[1] || NULL::int AS null_elem;
SELECT ARRAY[1.5] || 2 AS widened, ARRAY['a'] || '{b,c}' AS literal, ARRAY[1] || 2::bigint AS big;
SELECT ARRAY[1, NULL] @> ARRAY[1] AS has, ARRAY[1, NULL] @> ARRAY[NULL::int] AS has_null, ARRAY[1, 2] <@ ARRAY[2, 1, 3] AS within, ARRAY[1, 2] && ARRAY[2] AS overlap, ARRAY[1] && ARRAY[2] AS apart, '{}'::int[] @> '{}' AS empties;
SELECT '{1, 2 ,NULL}'::int[] AS ints, '{"a b",c\,d, null ,"NULL"}'::text[] AS texts, '{}'::int[] AS empty, ARRAY[1, 2]::text[] AS as_text;
SELECT ARRAY[1, 2] = '{1,2}' AS eq, ARRAY[1, 2] < '{1,3}' AS lt;
SELECT NULL::int = ANY ('{}'::int[]) AS any_empty, NULL::int = ALL ('{}'::int[]) AS all_empty, 1 = ANY (NULL::int[]) AS null_array, 1 = ANY ('{2,NULL}'::int[]) AS unknown, 1 = ANY ('{1,2}') AS found;
SELECT 1 = ANY (array_agg(f1)) AS found, 5 > ALL (array_agg(f1)) AS above FROM (VALUES (1), (2)) AS t(f1);
SELECT div('inf'::numeric, 2) AS d1, div(2, 'inf'::numeric) AS d2, div('inf'::numeric, 'inf') AS d3, div('nan'::numeric, 1) AS d4;
SELECT mod('inf'::numeric, 2) AS m1, mod(5::numeric, '-inf') AS m2, mod('nan'::numeric, 2) AS m3, gcd('nan'::numeric, 1) AS g, lcm(1::numeric, 'inf') AS l;
SELECT width_bucket('inf'::numeric, 1, 10, 10) AS above, width_bucket('-inf'::numeric, 1, 10, 10) AS below, width_bucket('inf'::numeric, 10, 1, 10) AS down;
SELECT width_bucket(10.5::float8, -1.797e+308::float8, 1.797e+308::float8, 3) AS huge, width_bucket(0::float8, 1.797e+308::float8, -1.797e+308::float8, 4) AS huge_down;
SELECT var_pop(x) AS vp, var_samp(x) AS vs, stddev_pop(x) AS sp, stddev_samp(x) AS ss FROM (VALUES (1::numeric), ('inf')) AS t(x);
SELECT var_samp(x) AS one, var_pop(x) AS pop FROM (VALUES ('nan'::numeric)) AS t(x);
SELECT length((9e131071 + 1)::text) AS digits, (9e131071 - 9e131071) AS zero;
SELECT x, y, s FROM (VALUES (1), (2)) AS a(x) CROSS JOIN (generate_series(10, 10) AS b(y) CROSS JOIN LATERAL (SELECT a.x + b.y AS s) AS ss) ORDER BY x;
SELECT a.x, v.y FROM (VALUES (1), (2)) AS a(x), LATERAL (VALUES (a.x * 10), (a.x * 100)) AS v(y) ORDER BY 1, 2;
SELECT substring('abc' SIMILAR 'a#"b#"c' ESCAPE '#') AS sim, substring('abcdef' SIMILAR '%#"c_e#"%' ESCAPE '#') AS mid;
SELECT p FROM (VALUES (1)) AS t(x) CROSS JOIN LATERAL (SELECT 1 AS p) AS x LIMIT 0;
SELECT * FROM (VALUES (1)) AS x(a) CROSS JOIN (generate_series(2, 2) AS x(b) CROSS JOIN LATERAL (SELECT x.b) AS ss);
SELECT '{1'::int[] AS broken;
SELECT ARRAY[1]::int[] @> ARRAY[1::bigint] AS mixed;
SELECT width_bucket('NaN', 3.0, 4.0, 888) AS nan_operand;
SELECT width_bucket(0.0::numeric, 'Infinity'::numeric, 5, 10) AS inf_bound;
SELECT variance(a) FROM (VALUES (9e131071), (-9e131071)) AS t(a);
SELECT percentile_cont(0.5 ORDER BY 1) WITHIN GROUP (ORDER BY x) FROM generate_series(1, 5) x;
SELECT sum(generate_series(1, 2)) AS inside_aggregate;
SELECT count(*), generate_series(1, 2) AS beside_aggregate FROM (VALUES (1)) AS t(a);
SELECT generate_series(1, 2) AS a, generate_series(1, 3) AS b;
SELECT (1, 2) IN (SELECT 1, 2) AS row_in_subquery;
SELECT ARRAY[ARRAY[1, 2], ARRAY[3, 4]] AS two_dimensions;
