-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/select_distinct.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- select_distinct.sql:8
SELECT DISTINCT two FROM onek ORDER BY 1;

-- select_distinct.sql:13
SELECT DISTINCT ten FROM onek ORDER BY 1;

-- select_distinct.sql:18
SELECT DISTINCT string4 FROM onek ORDER BY 1;

-- select_distinct.sql:24
SELECT DISTINCT two, string4, ten
   FROM onek
   ORDER BY two using <, string4 using <, ten using <;

-- select_distinct.sql:45
SELECT count(*) FROM
  (SELECT DISTINCT two, four, two FROM tenk1) ss;

-- select_distinct.sql:64 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE distinct_group_1 AS
SELECT DISTINCT g%1000 FROM generate_series(0,9999) g;

-- select_distinct.sql:69 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE distinct_group_2 AS
SELECT DISTINCT (g%1000)::text FROM generate_series(0,9999) g;

-- select_distinct.sql:91 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE distinct_hash_1 AS
SELECT DISTINCT g%1000 FROM generate_series(0,9999) g;

-- select_distinct.sql:96 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE distinct_hash_2 AS
SELECT DISTINCT (g%1000)::text FROM generate_series(0,9999) g;

-- select_distinct.sql:105
(SELECT * FROM distinct_hash_1 EXCEPT SELECT * FROM distinct_group_1)
  UNION ALL
(SELECT * FROM distinct_group_1 EXCEPT SELECT * FROM distinct_hash_1);

-- select_distinct.sql:109
(SELECT * FROM distinct_hash_1 EXCEPT SELECT * FROM distinct_group_1)
  UNION ALL
(SELECT * FROM distinct_group_1 EXCEPT SELECT * FROM distinct_hash_1);

-- select_distinct.sql:113
DROP TABLE distinct_hash_1;

-- select_distinct.sql:114
DROP TABLE distinct_hash_2;

-- select_distinct.sql:115
DROP TABLE distinct_group_1;

-- select_distinct.sql:116
DROP TABLE distinct_group_2;

-- select_distinct.sql:129
SELECT DISTINCT four FROM tenk1;

-- select_distinct.sql:167
SELECT DISTINCT four FROM tenk1 WHERE four = 0;

-- select_distinct.sql:174
SELECT DISTINCT four FROM tenk1 WHERE four = 0 AND two <> 0;

-- select_distinct.sql:181
SELECT DISTINCT four,1,2,3 FROM tenk1 WHERE four = 0;

-- select_distinct.sql:201
CREATE TEMP TABLE disttable (f1 integer);

-- select_distinct.sql:202
INSERT INTO DISTTABLE VALUES(1);

-- select_distinct.sql:203
INSERT INTO DISTTABLE VALUES(2);

-- select_distinct.sql:204
INSERT INTO DISTTABLE VALUES(3);

-- select_distinct.sql:205
INSERT INTO DISTTABLE VALUES(NULL);

-- select_distinct.sql:208
SELECT f1, f1 IS DISTINCT FROM 2 as "not 2" FROM disttable;

-- select_distinct.sql:209
SELECT f1, f1 IS DISTINCT FROM NULL as "not null" FROM disttable;

-- select_distinct.sql:210
SELECT f1, f1 IS DISTINCT FROM f1 as "false" FROM disttable;

-- select_distinct.sql:211
SELECT f1, f1 IS DISTINCT FROM f1+1 as "not null" FROM disttable;

-- select_distinct.sql:214
SELECT 1 IS DISTINCT FROM 2 as "yes";

-- select_distinct.sql:215
SELECT 2 IS DISTINCT FROM 2 as "no";

-- select_distinct.sql:216
SELECT 2 IS DISTINCT FROM null as "yes";

-- select_distinct.sql:217
SELECT null IS DISTINCT FROM null as "no";

-- select_distinct.sql:220
SELECT 1 IS NOT DISTINCT FROM 2 as "no";

-- select_distinct.sql:221
SELECT 2 IS NOT DISTINCT FROM 2 as "yes";

-- select_distinct.sql:222
SELECT 2 IS NOT DISTINCT FROM null as "no";

-- select_distinct.sql:223
SELECT null IS NOT DISTINCT FROM null as "yes";

-- select_distinct.sql:230 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE distinct_tbl (x int, y int);

-- select_distinct.sql:231
INSERT INTO distinct_tbl SELECT i%10, i%10 FROM generate_series(1, 1000) AS i;

-- select_distinct.sql:242
SELECT DISTINCT y, x FROM distinct_tbl;

-- select_distinct.sql:248
SELECT DISTINCT y, x FROM (SELECT * FROM distinct_tbl ORDER BY x) s;

-- select_distinct.sql:260
SELECT DISTINCT y, x FROM distinct_tbl limit 10;

-- select_distinct.sql:272
SELECT DISTINCT y, x FROM distinct_tbl ORDER BY y;

-- select_distinct.sql:276
DROP TABLE distinct_tbl;
