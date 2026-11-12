-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/case.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- case.sql:6 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE CASE_TBL (
  i integer,
  f double precision
);

-- case.sql:11 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE CASE2_TBL (
  i integer,
  j integer
);

-- case.sql:16
INSERT INTO CASE_TBL VALUES (1, 10.1);

-- case.sql:17
INSERT INTO CASE_TBL VALUES (2, 20.2);

-- case.sql:18
INSERT INTO CASE_TBL VALUES (3, -30.3);

-- case.sql:19
INSERT INTO CASE_TBL VALUES (4, NULL);

-- case.sql:21
INSERT INTO CASE2_TBL VALUES (1, -1);

-- case.sql:22
INSERT INTO CASE2_TBL VALUES (2, -2);

-- case.sql:23
INSERT INTO CASE2_TBL VALUES (3, -3);

-- case.sql:24
INSERT INTO CASE2_TBL VALUES (2, -4);

-- case.sql:25
INSERT INTO CASE2_TBL VALUES (1, NULL);

-- case.sql:26
INSERT INTO CASE2_TBL VALUES (NULL, -6);

-- case.sql:32
SELECT '3' AS "One",
  CASE
    WHEN 1 < 2 THEN 3
  END AS "Simple WHEN";

-- case.sql:37
SELECT '<NULL>' AS "One",
  CASE
    WHEN 1 > 2 THEN 3
  END AS "Simple default";

-- case.sql:42
SELECT '3' AS "One",
  CASE
    WHEN 1 < 2 THEN 3
    ELSE 4
  END AS "Simple ELSE";

-- case.sql:48
SELECT '4' AS "One",
  CASE
    WHEN 1 > 2 THEN 3
    ELSE 4
  END AS "ELSE default";

-- case.sql:54
SELECT '6' AS "One",
  CASE
    WHEN 1 > 2 THEN 3
    WHEN 4 < 5 THEN 6
    ELSE 7
  END AS "Two WHEN with default";

-- case.sql:67
SELECT CASE WHEN 1=0 THEN 1/0 WHEN 1=1 THEN 1 ELSE 2/0 END;

-- case.sql:68
SELECT CASE 1 WHEN 0 THEN 1/0 WHEN 1 THEN 1 ELSE 2/0 END;

-- case.sql:72
SELECT CASE WHEN i > 100 THEN 1/0 ELSE 0 END FROM case_tbl;

-- case.sql:75
SELECT CASE 'a' WHEN 'a' THEN 1 ELSE 2 END;

-- case.sql:81
SELECT
  CASE
    WHEN i >= 3 THEN i
  END AS ">= 3 or Null"
  FROM CASE_TBL;

-- case.sql:87
SELECT
  CASE WHEN i >= 3 THEN (i + i)
       ELSE i
  END AS "Simplest Math"
  FROM CASE_TBL;

-- case.sql:93
SELECT i AS "Value",
  CASE WHEN (i < 0) THEN 'small'
       WHEN (i = 0) THEN 'zero'
       WHEN (i = 1) THEN 'one'
       WHEN (i = 2) THEN 'two'
       ELSE 'big'
  END AS "Category"
  FROM CASE_TBL;

-- case.sql:102
SELECT
  CASE WHEN ((i < 0) or (i < 0)) THEN 'small'
       WHEN ((i = 0) or (i = 0)) THEN 'zero'
       WHEN ((i = 1) or (i = 1)) THEN 'one'
       WHEN ((i = 2) or (i = 2)) THEN 'two'
       ELSE 'big'
  END AS "Category"
  FROM CASE_TBL;

-- case.sql:121
SELECT * FROM CASE_TBL WHERE COALESCE(f,i) = 4;

-- case.sql:123
SELECT * FROM CASE_TBL WHERE NULLIF(f,i) = 2;

-- case.sql:125
SELECT COALESCE(a.f, b.i, b.j)
  FROM CASE_TBL a, CASE2_TBL b;

-- case.sql:128
SELECT *
  FROM CASE_TBL a, CASE2_TBL b
  WHERE COALESCE(a.f, b.i, b.j) = 2;

-- case.sql:132
SELECT NULLIF(a.i,b.i) AS "NULLIF(a.i,b.i)",
  NULLIF(b.i, 4) AS "NULLIF(b.i,4)"
  FROM CASE_TBL a, CASE2_TBL b;

-- case.sql:136
SELECT *
  FROM CASE_TBL a, CASE2_TBL b
  WHERE COALESCE(f,b.i) = 2;

-- case.sql:159
SELECT * FROM CASE_TBL;

-- case.sql:165
SELECT * FROM CASE_TBL;

-- case.sql:173
SELECT * FROM CASE_TBL;

-- case.sql:269
DROP TABLE CASE_TBL;

-- case.sql:270
DROP TABLE CASE2_TBL;
