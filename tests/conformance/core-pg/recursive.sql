-- Recursive CTEs, PostgreSQL form of core/recursive.sql. The two views are temporary tables with the types Spark
-- inferred; CAST(name AS STRING) is CAST(name AS TEXT) and date_add(d, 1) is d + 1. One answer differs from Spark's
-- for the same text: PostgreSQL has no limit on recursion, so the count over the endless CTE runs until
-- statement_timeout cancels it (recorded with --timeout 5), where Spark stops at its recursion limit; both raise.
CREATE TEMP TABLE emp (id integer, name text, mgr integer, sal numeric(5,2));
INSERT INTO emp VALUES (1, 'Ada', NULL, 900.00), (2, 'Bo', 1, 500.00), (3, 'Cy', 1, 450.00), (4, 'Di', 2, 300.00), (5, 'Ed', 2, 320.50), (6, 'Fa', 4, 200.00), (7, 'Gu', 3, 210.00), (8, 'Hy', NULL, 800.00), (9, 'Io', 8, 400.00);
CREATE TEMP TABLE bom (part text, sub text, qty integer);
INSERT INTO bom VALUES ('bike', 'wheel', 2), ('bike', 'frame', 1), ('wheel', 'spoke', 32), ('wheel', 'rim', 1), ('frame', 'tube', 3), ('tube', 'bolt', 2), ('rim', 'bolt', 4);
WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 10) SELECT n FROM r ORDER BY n;
WITH RECURSIVE t(id, name, lvl) AS (SELECT id, name, 0 FROM emp WHERE mgr IS NULL UNION ALL SELECT e.id, e.name, t.lvl + 1 FROM emp e JOIN t ON e.mgr = t.id) SELECT id, name, lvl FROM t ORDER BY id;
WITH RECURSIVE t(root, id) AS (SELECT id, id FROM emp UNION ALL SELECT t.root, e.id FROM emp e JOIN t ON e.mgr = t.id) SELECT m.name, COUNT(*) - 1 AS reports, SUM(e.sal) AS team_sal FROM t JOIN emp m ON m.id = t.root JOIN emp e ON e.id = t.id GROUP BY m.name ORDER BY m.name;
WITH RECURSIVE x(sub, qty) AS (SELECT sub, qty FROM bom WHERE part = 'bike' UNION ALL SELECT b.sub, x.qty * b.qty FROM bom b JOIN x ON b.part = x.sub) SELECT sub, SUM(qty) AS total FROM x GROUP BY sub ORDER BY sub;
WITH RECURSIVE t(id, path) AS (SELECT id, CAST(name AS TEXT) FROM emp WHERE mgr IS NULL UNION ALL SELECT e.id, concat(t.path, '/', e.name) FROM emp e JOIN t ON e.mgr = t.id) SELECT id, path FROM t ORDER BY path;
WITH RECURSIVE r(n) AS (SELECT 1 UNION SELECT n + 1 FROM r WHERE n < 3) SELECT n FROM r ORDER BY n;
WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT n FROM r LIMIT 5;
WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT count(*) FROM r;
WITH RECURSIVE r(d) AS (SELECT DATE'2024-01-29' UNION ALL SELECT d + 1 FROM r WHERE d < DATE'2024-03-02') SELECT d FROM r ORDER BY d;
