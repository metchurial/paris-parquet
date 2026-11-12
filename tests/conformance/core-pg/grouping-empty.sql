-- ROLLUP, CUBE and GROUPING SETS over no rows, PostgreSQL form of core/grouping-empty.sql (found by the page's TPC-DS
-- example, query 18). The inline tables are written FROM (VALUES ...) AS t(a). The answer differs from Spark's for the
-- same question: PostgreSQL makes the grouping set () over no rows as one row (the grand total, COUNT 0), as Db2 does,
-- where Spark makes no groups at all unless () is the only set.
SELECT a, count(*) AS n FROM (VALUES (1), (2)) AS t(a) WHERE a > 5 GROUP BY ROLLUP(a);
SELECT a, count(*) AS n FROM (VALUES (1), (2)) AS t(a) WHERE a > 5 GROUP BY CUBE(a);
SELECT a, count(*) AS n FROM (VALUES (1), (2)) AS t(a) WHERE a > 5 GROUP BY GROUPING SETS ((a), ());
SELECT count(*) AS n, sum(a) AS s FROM (VALUES (1), (2)) AS t(a) WHERE a > 5 GROUP BY GROUPING SETS (());
SELECT a, avg(a) AS m FROM (VALUES (1), (2)) AS t(a) WHERE a > 5 GROUP BY ROLLUP(a) ORDER BY a;
SELECT a, count(*) AS n FROM (VALUES (1), (2), (2)) AS t(a) GROUP BY ROLLUP(a) ORDER BY a;
