-- Portable core statements, PostgreSQL form: core/basics.sql rewritten statement by statement, in the same order and
-- with the same aliases, and recorded from PostgreSQL 18.6 with
-- `node tools/oracles/record-oracle.mjs --postgres tests/conformance/core-pg/basics.sql` (session time zone UTC, text ordered
-- by code point). The two tables are temporary tables with the types Spark inferred for the inline VALUES views.
--
-- Where Spark's text has no PostgreSQL spelling, the closest PostgreSQL statement asks the same question:
--   NVL, IFNULL -> COALESCE; IF, NVL2 -> CASE; <=> -> IS NOT DISTINCT FROM; 7 DIV 2 -> div(7, 2) (numeric);
--   INSTR, LOCATE -> strpos (LOCATE from a position: strpos of the substring, plus the offset); SPACE(n) -> repeat;
--   STARTSWITH -> starts_with; ENDSWITH -> right(...) = ...; SPLIT, SIZE, ELEMENT_AT -> string_to_array, cardinality,
--   a subscript; BROUND -> round of a double precision, which rounds half to even; PMOD -> mod(mod(a, n) + n, n);
--   POW -> power; LOG2(8) -> log(2, 8); COLLECT_LIST -> array_agg ordered by id; MAX(boolean) -> bool_or;
--   COUNT(DISTINCT a, b) -> COUNT(DISTINCT (a, b)), which also counts a pair with one NULL (Spark's skips it);
--   LEFT SEMI / LEFT ANTI JOIN -> EXISTS / NOT EXISTS; FROM VALUES ... AS v(x, y) -> FROM (VALUES ...) AS v(x, y);
--   YEAR, MONTH, DAY, ... -> EXTRACT (numeric in PostgreSQL); DAYOFWEEK -> EXTRACT(DOW) + 1; WEEKDAY -> ISODOW - 1;
--   SECOND -> EXTRACT(SECOND), which keeps the fraction; DATE_ADD, DATE_SUB, DATEDIFF -> date +/- integer, date - date;
--   ADD_MONTHS, LAST_DAY, TRUNC(date, unit) -> interval arithmetic and date_trunc, cast back to date; NEXT_DAY(d, 'Mon')
--   -> d + (8 - ISODOW); MONTHS_BETWEEN and DATEDIFF(MONTH, ...) -> whole months of age() (Spark's has a fraction);
--   DATE_FORMAT -> to_char with PostgreSQL's patterns; TO_DATE(s) -> to_date(s, 'YYYY-MM-DD'); TO_TIMESTAMP(s) -> a
--   cast (to_timestamp with a pattern gives timestamptz); TRY_TO_TIMESTAMP, TRY_CAST -> pg_input_is_valid (a boolean,
--   where Spark gives NULL); UNIX_TIMESTAMP, FROM_UNIXTIME, TIMESTAMP_SECONDS, UNIX_DATE -> EXTRACT(EPOCH),
--   to_timestamp (timestamptz), date - DATE '1970-01-01'; TYPEOF -> pg_typeof(...)::text; DAYNAME, MONTHNAME -> to_char.
--   "double" is a column name in PostgreSQL, so the string is written 'double'; X'41' is a bit string in PostgreSQL, so
--   the bytes are written '\x41'::bytea; the tab of 'a\tb' cannot be written in a golden, so its length is asked.
--
-- Answers that differ from Spark's for the same text: INT / INT truncates (v / 4, 7 / 2, 10 / 4); 1.5E2 is numeric;
-- CAST(numeric AS INT) rounds (Spark truncates); SUBSTRING('abcdef', -2) is the whole string; ROUND(double) rounds half
-- to even; NULL sorts last ascending and first descending; integer overflow, 1 / 0 and a bad date raise; AVG, STDDEV and
-- VARIANCE of integers are numeric; date + INTERVAL is a timestamp; ROLLUP and CUBE over no rows still make the
-- grand total (grouping-empty.sql).

CREATE TEMP TABLE t (id integer, region text, v integer, d numeric(3,2), dec numeric(10,2), dt date, ts timestamp, flag boolean);
INSERT INTO t VALUES
  (1, 'north', 10, 1.5, 10.50, DATE '2024-01-31', TIMESTAMP '2024-01-31 10:20:30.123456', true),
  (2, 'north', 20, 2.5, 20.25, DATE '2024-02-29', TIMESTAMP '2024-02-29 00:00:00', false),
  (3, 'south', 30, NULL, -3.10, DATE '2023-12-31', TIMESTAMP '2023-12-31 23:59:59.5', true),
  (4, 'south', NULL, 4.0, NULL, NULL, NULL, NULL),
  (5, NULL, 50, 5.25, 0.00, DATE '2024-03-15', TIMESTAMP '2024-03-15 12:00:00', false),
  (6, 'east', 60, -1.0, 99999999.99, DATE '2024-12-31', TIMESTAMP '2024-12-31 23:59:59.999999', true);

CREATE TEMP TABLE c (region text, owner text, rank integer);
INSERT INTO c VALUES ('north', 'Nora', 1), ('south', 'Sam', 2), ('west', 'Wes', 3);

-- projection, arithmetic and literals
SELECT id, v + 1 AS v1, v * 2 AS v2, v - id AS v3, v / 4 AS q, v % 7 AS m FROM t ORDER BY id;
SELECT 7 / 2 AS q, div(7, 2) AS d, -7 / 2 AS nq, 7 % 3 AS m, -7 % 3 AS nm, 2 * 3 + 4 AS p;
SELECT 1 + NULL AS a, NULL * 2 AS b, 'x' || NULL AS c, NULL || 'y' AS d;
SELECT dec + 1 AS a, dec * 2 AS b, dec / 3 AS c, dec - dec AS z FROM t WHERE id <= 3 ORDER BY id;
SELECT CAST(dec AS INT) AS i, CAST(d AS INT) AS di, CAST(v AS DOUBLE PRECISION) AS vd, CAST('12' AS INT) AS s, CAST('1.5' AS DOUBLE PRECISION) AS sd FROM t WHERE id IN (1, 3, 5) ORDER BY id;
SELECT CAST(dt AS TEXT) AS s, CAST(ts AS TEXT) AS ts, CAST(ts AS DATE) AS d FROM t WHERE id IN (1, 3, 6) ORDER BY id;
SELECT 1.5E2 AS e, 0.1 + 0.2 AS f, 10 / 4 AS g, CAST(2 AS DOUBLE PRECISION) / 3 AS h;

-- comparison and boolean logic with NULL
SELECT id, v > 20 AS gt, v = 20 AS eq, v <> 20 AS ne, v IS NULL AS n, v IS NOT NULL AS nn FROM t ORDER BY id;
SELECT id FROM t WHERE v > 15 AND region = 'north' OR id = 6 ORDER BY id;
SELECT id FROM t WHERE NOT (v > 15) ORDER BY id;
SELECT id FROM t WHERE NOT (v > 15 OR v IS NULL) ORDER BY id;
SELECT id FROM t WHERE v BETWEEN 20 AND 50 ORDER BY id;
SELECT id FROM t WHERE v NOT BETWEEN 20 AND 50 ORDER BY id;
SELECT id FROM t WHERE region IN ('north', 'west') ORDER BY id;
SELECT id FROM t WHERE region NOT IN ('north', 'west') ORDER BY id;
SELECT id FROM t WHERE v NOT IN (10, NULL) ORDER BY id;
SELECT id FROM t WHERE region LIKE 'n%' OR region LIKE '%th' ORDER BY id;
SELECT id FROM t WHERE region LIKE '_ast' ORDER BY id;
SELECT id FROM t WHERE flag ORDER BY id;
SELECT id FROM t WHERE NOT flag ORDER BY id;
SELECT id, flag AND v > 15 AS a, flag OR v > 15 AS o, NOT flag AS n FROM t ORDER BY id;
SELECT id FROM t WHERE v IS NOT DISTINCT FROM NULL ORDER BY id;

-- CASE, COALESCE and friends
SELECT id, CASE WHEN v > 40 THEN 'big' WHEN v > 15 THEN 'mid' ELSE 'small' END AS band FROM t ORDER BY id;
SELECT id, CASE region WHEN 'north' THEN 1 WHEN 'south' THEN 2 END AS code FROM t ORDER BY id;
SELECT id, COALESCE(v, d, 0) AS c, NULLIF(v, 20) AS n, COALESCE(region, 'none') AS r, COALESCE(d, -1) AS i FROM t ORDER BY id;
SELECT GREATEST(1, 5, 3) AS g, LEAST(1, 5, 3) AS l, GREATEST('b', 'a') AS gs, CASE WHEN 1 > 2 THEN 'yes' ELSE 'no' END AS i;
SELECT id, CASE WHEN v IS NOT NULL THEN 'has' ELSE 'none' END AS n FROM t ORDER BY id;

-- string functions
SELECT UPPER(region) AS u, LOWER('ABC') AS l, LENGTH(region) AS n, LENGTH('héllo') AS n2 FROM t WHERE id = 1;
SELECT SUBSTR('abcdef', 2, 3) AS a, SUBSTR('abcdef', 3) AS b, SUBSTRING('abcdef', -2) AS c, LEFT('abcdef', 2) AS l, RIGHT('abcdef', 2) AS r;
SELECT TRIM('  x  ') AS t, LTRIM('  x  ') AS l, RTRIM('  x  ') AS r, TRIM(BOTH 'x' FROM 'xxaxx') AS b, LENGTH(TRIM('  x  ')) AS n;
SELECT CONCAT('a', 'b', 'c') AS c, 'a' || 'b' AS p, CONCAT('a', NULL) AS n, CONCAT_WS('-', 'a', 'b', NULL) AS w;
SELECT REPLACE('banana', 'an', 'AN') AS r, LPAD('7', 3, '0') AS lp, RPAD('7', 3, '*') AS rp, REPEAT('ab', 3) AS rep, REVERSE('abc') AS rev;
SELECT STRPOS('hello world', 'o') AS i, STRPOS('hello world', 'o') AS l, STRPOS(SUBSTR('hello world', 6), 'o') + 5 AS l2, POSITION('w' IN 'hello world') AS p, STRPOS('x', 'y') AS z;
SELECT INITCAP('hello world') AS i, ASCII('A') AS a, CHR(66) AS c, REPEAT(' ', 2) || 'x' AS s, STARTS_WITH('abc', 'ab') AS sw, RIGHT('abc', 2) = 'bc' AS ew;
SELECT STRING_TO_ARRAY('a,b,c', ',') AS parts, CARDINALITY(STRING_TO_ARRAY('a,b,c', ',')) AS n, (STRING_TO_ARRAY('a,b,c', ','))[2] AS second;
SELECT 'abc' = 'abc ' AS eq, 'abc' < 'abd' AS lt, 'B' < 'a' AS caseorder;
SELECT id, region || '-' || CAST(id AS TEXT) AS tag FROM t ORDER BY id;

-- numeric functions
SELECT ROUND(2.5) AS a, ROUND(3.5) AS b, ROUND(-2.5) AS c, ROUND(2.345, 2) AS d, ROUND(2.5, 0) AS e, ROUND(1234.5678, -2) AS f;
SELECT ROUND(CAST(2.5 AS DOUBLE PRECISION)) AS a, ROUND(CAST(-2.5 AS DOUBLE PRECISION)) AS b, ROUND(CAST(0.5 AS DOUBLE PRECISION)) AS c, ROUND(CAST(3.5 AS DOUBLE PRECISION)) AS d;
SELECT FLOOR(2.7) AS f, CEIL(2.1) AS c, CEILING(-2.1) AS c2, FLOOR(-2.1) AS f2, ABS(-3) AS a, SIGN(-3) AS s, SIGN(0) AS z;
SELECT MOD(7, 3) AS m, MOD(-7, 3) AS nm, MOD(MOD(-7, 3) + 3, 3) AS pm, POWER(2, 10) AS p, POWER(2, 0.5) AS ps, SQRT(16) AS s, EXP(0) AS e;
SELECT LN(1) AS l, LOG10(1000) AS l10, LOG(2, 8) AS l2, LOG(2, 8) AS lg2, PI() AS pi;
SELECT CAST(ROUND(dec, 1) AS TEXT) AS r, FLOOR(dec) AS f, ABS(dec) AS a FROM t WHERE id IN (1, 3, 6) ORDER BY id;
SELECT CAST(1 AS DECIMAL(3,1)) + CAST(2.25 AS DECIMAL(5,2)) AS s, CAST(10 AS DECIMAL(4,0)) / CAST(3 AS DECIMAL(4,0)) AS q, CAST(1.1 AS DECIMAL(2,1)) * CAST(1.1 AS DECIMAL(2,1)) AS p;
SELECT 2147483647 + 1 AS overflow;
SELECT CAST(2147483647 AS INT) + CAST(1 AS INT) AS int_overflow;
SELECT 1 / 0 AS div0;
SELECT 9223372036854775807 AS big, 9223372036854775807 - 1 AS big1, CAST(9007199254740993 AS BIGINT) AS unsafe;

-- aggregates, GROUP BY, HAVING, DISTINCT
SELECT COUNT(*) AS n, COUNT(v) AS nv, COUNT(DISTINCT region) AS nr, SUM(v) AS s, AVG(v) AS a, MIN(v) AS mn, MAX(v) AS mx FROM t;
SELECT region, COUNT(*) AS n, SUM(v) AS s, AVG(d) AS a FROM t GROUP BY region ORDER BY region;
SELECT region, SUM(v) AS s FROM t GROUP BY region HAVING SUM(v) > 40 ORDER BY region;
SELECT region, COUNT(*) AS n FROM t GROUP BY region HAVING COUNT(*) > 1 ORDER BY n DESC, region;
SELECT DISTINCT region FROM t ORDER BY region;
SELECT DISTINCT region, flag FROM t ORDER BY region, flag;
SELECT COUNT(DISTINCT (region, flag)) AS n FROM t;
SELECT SUM(dec) AS s, AVG(dec) AS a, MIN(dec) AS mn, MAX(dec) AS mx FROM t;
SELECT STDDEV(v) AS sd, STDDEV_POP(v) AS sdp, STDDEV_SAMP(v) AS sds, VARIANCE(v) AS var, VAR_POP(v) AS vp FROM t;
SELECT MIN(dt) AS mn, MAX(ts) AS mx, MIN(region) AS mr, BOOL_OR(flag) AS mf FROM t;
SELECT SUM(v) FILTER (WHERE region = 'north') AS north, COUNT(*) FILTER (WHERE v IS NULL) AS nulls FROM t;
SELECT region, SUM(v) AS s FROM t GROUP BY ROLLUP(region) ORDER BY region;
SELECT region, flag, SUM(v) AS s FROM t GROUP BY CUBE(region, flag) ORDER BY region, flag;
SELECT id % 2 AS parity, COUNT(*) AS n FROM t GROUP BY id % 2 ORDER BY parity;
SELECT region AS r, COUNT(*) AS n FROM t GROUP BY 1 ORDER BY 1;
SELECT COUNT(*) AS n FROM t WHERE 1 = 0;
SELECT SUM(v) AS s, MAX(v) AS m, COUNT(*) AS n FROM t WHERE 1 = 0;
SELECT ARRAY_AGG(region ORDER BY id) AS l FROM t WHERE id <= 3;
SELECT ANY_VALUE(v) AS a FROM t WHERE id = 1;
SELECT BOOL_AND(flag) AS ba, BOOL_OR(flag) AS bo, EVERY(flag) AS e FROM t;

-- ORDER BY, LIMIT, OFFSET
SELECT id, v FROM t ORDER BY v DESC NULLS LAST, id;
SELECT id, v FROM t ORDER BY v ASC NULLS FIRST;
SELECT id, v FROM t ORDER BY v ASC;
SELECT id, v FROM t ORDER BY v DESC;
SELECT id, region FROM t ORDER BY region DESC, id LIMIT 3;
SELECT id FROM t ORDER BY id LIMIT 2 OFFSET 2;
SELECT id FROM t ORDER BY id OFFSET 4;
SELECT id, v FROM t ORDER BY 2 DESC, 1 LIMIT 10;
SELECT id FROM t ORDER BY id LIMIT 0;

-- set operations
SELECT region FROM t WHERE id <= 2 UNION SELECT region FROM c ORDER BY region;
SELECT region FROM t WHERE id <= 2 UNION ALL SELECT region FROM c ORDER BY region;
SELECT region FROM t INTERSECT SELECT region FROM c ORDER BY region;
SELECT region FROM t EXCEPT SELECT region FROM c ORDER BY region;
SELECT region FROM t INTERSECT ALL SELECT region FROM c ORDER BY region;
SELECT id, v FROM t WHERE id < 3 UNION ALL SELECT id, v FROM t WHERE id > 4 ORDER BY id;
SELECT 1 AS a UNION SELECT 1.5 AS a ORDER BY a;

-- joins
SELECT t.id, c.owner FROM t JOIN c ON t.region = c.region ORDER BY t.id;
SELECT t.id, c.owner FROM t INNER JOIN c ON t.region = c.region AND c.rank < 2 ORDER BY t.id;
SELECT t.id, c.owner FROM t LEFT JOIN c ON t.region = c.region ORDER BY t.id;
SELECT t.id, c.owner FROM t LEFT OUTER JOIN c ON t.region = c.region WHERE c.owner IS NULL ORDER BY t.id;
SELECT t.id, c.owner FROM t RIGHT JOIN c ON t.region = c.region ORDER BY c.owner, t.id;
SELECT t.id, c.owner FROM t FULL OUTER JOIN c ON t.region = c.region ORDER BY t.id, c.owner;
SELECT t.id, c.owner FROM t CROSS JOIN c WHERE t.id = 1 ORDER BY c.owner;
SELECT t.id, c.owner FROM t, c WHERE t.region = c.region AND t.id > 2 ORDER BY t.id;
SELECT id, owner FROM t JOIN c USING (region) ORDER BY id;
SELECT region, id, owner FROM t JOIN c USING (region) ORDER BY id;
SELECT id, owner FROM t NATURAL JOIN c ORDER BY id;
SELECT t.id FROM t WHERE EXISTS (SELECT 1 FROM c WHERE t.region = c.region) ORDER BY t.id;
SELECT t.id FROM t WHERE NOT EXISTS (SELECT 1 FROM c WHERE t.region = c.region) ORDER BY t.id;
SELECT t.id, c.owner FROM t JOIN c ON t.v > c.rank * 10 ORDER BY t.id, c.owner;
SELECT a.id, b.id AS other FROM t a JOIN t b ON a.region = b.region AND a.id < b.id ORDER BY a.id, other;
SELECT t.id, c.owner, x.region AS xr FROM t JOIN c ON t.region = c.region JOIN c x ON x.rank = c.rank ORDER BY t.id;
SELECT t.id, u.v AS uv FROM t JOIN (SELECT id, v FROM t WHERE v > 20) u ON t.id = u.id ORDER BY t.id;

-- CTEs and subqueries
WITH big AS (SELECT * FROM t WHERE v > 20) SELECT id FROM big ORDER BY id;
WITH a AS (SELECT region, SUM(v) AS s FROM t GROUP BY region), b AS (SELECT * FROM a WHERE s > 30) SELECT region, s FROM b ORDER BY region;
WITH a AS (SELECT id, v FROM t) SELECT x.id, y.id AS yid FROM a x JOIN a y ON x.v = y.v + 10 ORDER BY x.id;
WITH a (r, total) AS (SELECT region, SUM(v) FROM t GROUP BY region) SELECT r, total FROM a ORDER BY r;
WITH a AS (SELECT 1 AS x), b AS (SELECT x + 1 AS y FROM a) SELECT y FROM b;
SELECT id FROM t WHERE region IN (SELECT region FROM c) ORDER BY id;
SELECT id FROM t WHERE region NOT IN (SELECT region FROM c) ORDER BY id;
SELECT id FROM t WHERE region NOT IN (SELECT region FROM c UNION ALL SELECT NULL) ORDER BY id;
SELECT id FROM t WHERE EXISTS (SELECT 1 FROM c WHERE c.region = t.region) ORDER BY id;
SELECT id FROM t WHERE NOT EXISTS (SELECT 1 FROM c WHERE c.region = t.region) ORDER BY id;
SELECT id, (SELECT MAX(v) FROM t) AS mx FROM t WHERE id < 3 ORDER BY id;
SELECT id FROM t WHERE v > (SELECT AVG(v) FROM t) ORDER BY id;
SELECT id, (SELECT owner FROM c WHERE c.region = t.region) AS owner FROM t ORDER BY id;
SELECT s.region, s.n FROM (SELECT region, COUNT(*) AS n FROM t GROUP BY region) s WHERE s.n > 1 ORDER BY s.region;

-- window functions
SELECT id, region, ROW_NUMBER() OVER (PARTITION BY region ORDER BY v DESC) AS rn FROM t ORDER BY id;
SELECT id, v, RANK() OVER (ORDER BY region) AS r, DENSE_RANK() OVER (ORDER BY region) AS dr FROM t ORDER BY id;
SELECT id, v, SUM(v) OVER (ORDER BY id) AS running, SUM(v) OVER () AS total FROM t ORDER BY id;
SELECT id, v, LAG(v) OVER (ORDER BY id) AS prev, LEAD(v, 1, -1) OVER (ORDER BY id) AS next FROM t ORDER BY id;
SELECT id, v, AVG(v) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS ma FROM t ORDER BY id;
SELECT id, v, SUM(v) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum FROM t ORDER BY id;
SELECT id, FIRST_VALUE(v) OVER (PARTITION BY region ORDER BY id) AS fv, LAST_VALUE(v) OVER (PARTITION BY region ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS lv FROM t ORDER BY id;
SELECT id, NTILE(2) OVER (ORDER BY id) AS q, PERCENT_RANK() OVER (ORDER BY id) AS pr, CUME_DIST() OVER (ORDER BY id) AS cd FROM t ORDER BY id;
SELECT id, COUNT(*) OVER (PARTITION BY region) AS n FROM t ORDER BY id;
SELECT id, v, SUM(v) OVER (ORDER BY v RANGE BETWEEN 10 PRECEDING AND CURRENT ROW) AS rs FROM t ORDER BY id;
SELECT id, MAX(v) OVER w AS m FROM t WINDOW w AS (PARTITION BY region) ORDER BY id;

-- date and time
SELECT EXTRACT(YEAR FROM dt) AS y, EXTRACT(MONTH FROM dt) AS m, EXTRACT(DAY FROM dt) AS d, DATE_PART('day', dt) AS dm, EXTRACT(DOW FROM dt) + 1 AS dw, EXTRACT(DOY FROM dt) AS dy, EXTRACT(QUARTER FROM dt) AS q, EXTRACT(WEEK FROM dt) AS w FROM t WHERE id IN (1, 2, 3) ORDER BY id;
SELECT EXTRACT(HOUR FROM ts) AS h, EXTRACT(MINUTE FROM ts) AS mi, EXTRACT(SECOND FROM ts) AS s, EXTRACT(YEAR FROM ts) AS y, EXTRACT(DAY FROM ts) AS d, DATE_PART('month', ts) AS mo FROM t WHERE id IN (1, 3) ORDER BY id;
SELECT dt + 1 AS a, dt - 31 AS s, CAST(dt + INTERVAL '1 month' AS DATE) AS am, CAST(dt - INTERVAL '1 month' AS DATE) AS am2, CAST(DATE_TRUNC('month', dt) + INTERVAL '1 month' - INTERVAL '1 day' AS DATE) AS ld, dt + CAST(8 - EXTRACT(ISODOW FROM dt) AS INT) AS nd FROM t WHERE id IN (1, 2, 3) ORDER BY id;
SELECT DATE '2024-03-01' - dt AS dd, EXTRACT(YEAR FROM AGE(DATE '2024-03-31', dt)) * 12 + EXTRACT(MONTH FROM AGE(DATE '2024-03-31', dt)) AS mb, dt - DATE '2024-03-01' AS neg FROM t WHERE id IN (1, 2, 3) ORDER BY id;
SELECT CAST(DATE_TRUNC('month', dt) AS DATE) AS tm, CAST(DATE_TRUNC('year', dt) AS DATE) AS ty, DATE_TRUNC('hour', ts) AS th, DATE_TRUNC('day', ts) AS td FROM t WHERE id IN (1, 3) ORDER BY id;
SELECT TO_CHAR(ts, 'YYYY-MM-DD HH24:MI:SS') AS a, TO_CHAR(ts, 'DD/MM/YYYY') AS b, TO_CHAR(ts, 'FMDay, FMMonth FMDD') AS c, TO_CHAR(ts, 'HH12:MI AM') AS d, TO_CHAR(ts, 'YYYY-MM-DD HH24:MI:SS.MS') AS e FROM t WHERE id IN (1, 3) ORDER BY id;
SELECT TO_DATE('2024-02-29', 'YYYY-MM-DD') AS a, TO_DATE('29/02/2024', 'DD/MM/YYYY') AS b, CAST('2024-02-29 13:45:00' AS TIMESTAMP) AS c, TO_TIMESTAMP('29-02-2024 13:45', 'DD-MM-YYYY HH24:MI') AS d;
SELECT TO_DATE('2024-13-01', 'YYYY-MM-DD') AS bad;
SELECT pg_input_is_valid('2024-13-01', 'timestamp') AS tolerated;
SELECT dt + INTERVAL '1 day' AS d1, dt - INTERVAL '1 month' AS m1, ts + INTERVAL '90 minutes' AS t1, ts + INTERVAL '1 02:03:04' DAY TO SECOND AS t2 FROM t WHERE id IN (1, 2) ORDER BY id;
SELECT dt + 1 AS next, dt - 1 AS prev, DATE '2024-03-01' - dt AS gap FROM t WHERE id IN (1, 2) ORDER BY id;
SELECT EXTRACT(EPOCH FROM ts) AS u, TO_TIMESTAMP(0) AS z, TO_TIMESTAMP(86400) AS s, dt - DATE '1970-01-01' AS ud FROM t WHERE id IN (1, 2) ORDER BY id;
SELECT MAKE_DATE(2024, 2, 29) AS md, MAKE_TIMESTAMP(2024, 2, 29, 13, 45, 6.5) AS mt, DATE '2024-02-29' AS lit, TIMESTAMP '2024-02-29 13:45:06' AS tlit;
SELECT CAST('2024-02-29' AS DATE) AS a, CAST('2024-02-29 13:45:06.123' AS TIMESTAMP) AS b, CAST(DATE '2024-02-29' AS TIMESTAMP) AS c;
SELECT CAST('2024-02-30' AS DATE) AS bad;
SELECT pg_input_is_valid('2024-02-30', 'date') AS tolerated, pg_input_is_valid('abc', 'integer') AS i;
SELECT dt < DATE '2024-02-01' AS before, dt = DATE '2024-02-29' AS same, ts > TIMESTAMP '2024-01-01 00:00:00' AS after FROM t WHERE id IN (1, 2, 4) ORDER BY id;
SELECT id FROM t WHERE dt BETWEEN DATE '2024-01-01' AND DATE '2024-03-31' ORDER BY id;
SELECT id FROM t WHERE ts >= '2024-02-01' ORDER BY id;
SELECT DATE '2024-03-01' - DATE '2024-01-01' AS d, EXTRACT(YEAR FROM AGE(DATE '2024-03-01', DATE '2024-01-31')) * 12 + EXTRACT(MONTH FROM AGE(DATE '2024-03-01', DATE '2024-01-31')) AS m, EXTRACT(EPOCH FROM TIMESTAMP '2024-01-02 06:00:00' - TIMESTAMP '2024-01-01 00:00:00') / 3600 AS h;
SELECT TO_CHAR(DATE '2024-02-29', 'Dy') AS dn, TO_CHAR(DATE '2024-02-29', 'Mon') AS mn, EXTRACT(ISODOW FROM DATE '2024-02-29') - 1 AS wd, TO_CHAR(DATE '2024-02-29', 'Dy') AS e;
SELECT TO_DATE('2024-02-29', 'YYYY-MM-DD') = DATE '2024-02-29' AS same, DATE '2024-01-31' + INTERVAL '1 month' = DATE '2024-02-29' AS eom, CAST(DATE_TRUNC('month', DATE '2023-02-01') + INTERVAL '1 month' - INTERVAL '1 day' AS DATE) AS ld;

-- registers frozen per run: the recorder cannot freeze PostgreSQL's clock, so only the shape is checked
SELECT CURRENT_DATE = CURRENT_DATE AS same_day, EXTRACT(YEAR FROM CURRENT_TIMESTAMP) >= 2024 AS plausible, pg_typeof(NOW())::text AS t;

-- types and literals
SELECT pg_typeof(1)::text AS a, pg_typeof(CAST(1 AS BIGINT))::text AS b, pg_typeof(1.5)::text AS c, pg_typeof(CAST(1.5 AS DOUBLE PRECISION))::text AS d, pg_typeof('x')::text AS e, pg_typeof(true)::text AS f, pg_typeof(DATE '2024-01-01')::text AS g, pg_typeof(NULL)::text AS h;
SELECT pg_typeof(v)::text AS a, pg_typeof(d)::text AS b, pg_typeof(dec)::text AS c, pg_typeof(ts)::text AS d, pg_typeof(v + d)::text AS e, pg_typeof(v / 2)::text AS f, pg_typeof(dec * 2)::text AS g, pg_typeof(v + dec)::text AS h FROM t WHERE id = 1;
SELECT 'it''s' AS q, 'double' AS dq, LENGTH(E'a\tb') AS tab, '\x41'::bytea AS hex, 1e3 AS e, .5 AS half;
SELECT * FROM t WHERE id = 1;
SELECT t.* FROM t WHERE id = 2;
SELECT COUNT(*) AS n FROM t;
SELECT * FROM t WHERE id = 99;
SELECT * FROM c ORDER BY rank;
SELECT * FROM (VALUES (1, 'a'), (2, 'b')) AS v(x, y) ORDER BY x;
SELECT id, region FROM t WHERE region IS NULL;
SELECT MAX(id) AS m FROM t GROUP BY region HAVING region IS NULL;
SELECT id, v FROM t WHERE v IS NULL OR v > 55 ORDER BY id;
SELECT region, MAX(id) AS m FROM t GROUP BY region ORDER BY m DESC LIMIT 2;
