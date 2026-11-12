-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/union.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- union.sql:7
SELECT 1 AS two UNION SELECT 2 ORDER BY 1;

-- union.sql:9
SELECT 1 AS one UNION SELECT 1 ORDER BY 1;

-- union.sql:11
SELECT 1 AS two UNION ALL SELECT 2;

-- union.sql:13
SELECT 1 AS two UNION ALL SELECT 1;

-- union.sql:15
SELECT 1 AS three UNION SELECT 2 UNION SELECT 3 ORDER BY 1;

-- union.sql:17
SELECT 1 AS two UNION SELECT 2 UNION SELECT 2 ORDER BY 1;

-- union.sql:19
SELECT 1 AS three UNION SELECT 2 UNION ALL SELECT 2 ORDER BY 1;

-- union.sql:21
SELECT 1.1 AS two UNION SELECT 2.2 ORDER BY 1;

-- union.sql:25
SELECT 1.1 AS two UNION SELECT 2 ORDER BY 1;

-- union.sql:27
SELECT 1 AS two UNION SELECT 2.2 ORDER BY 1;

-- union.sql:29
SELECT 1 AS one UNION SELECT 1.0::float8 ORDER BY 1;

-- union.sql:31
SELECT 1.1 AS two UNION ALL SELECT 2 ORDER BY 1;

-- union.sql:33
SELECT 1.0::float8 AS two UNION ALL SELECT 1 ORDER BY 1;

-- union.sql:35
SELECT 1.1 AS three UNION SELECT 2 UNION SELECT 3 ORDER BY 1;

-- union.sql:37
SELECT 1.1::float8 AS two UNION SELECT 2 UNION SELECT 2.0::float8 ORDER BY 1;

-- union.sql:39
SELECT 1.1 AS three UNION SELECT 2 UNION ALL SELECT 2 ORDER BY 1;

-- union.sql:41
SELECT 1.1 AS two UNION (SELECT 2 UNION ALL SELECT 2) ORDER BY 1;

-- union.sql:47
SELECT f1 AS five FROM FLOAT8_TBL
UNION
SELECT f1 FROM FLOAT8_TBL
ORDER BY 1;

-- union.sql:52
SELECT f1 AS ten FROM FLOAT8_TBL
UNION ALL
SELECT f1 FROM FLOAT8_TBL;

-- union.sql:56
SELECT f1 AS nine FROM FLOAT8_TBL
UNION
SELECT f1 FROM INT4_TBL
ORDER BY 1;

-- union.sql:61
SELECT f1 AS ten FROM FLOAT8_TBL
UNION ALL
SELECT f1 FROM INT4_TBL;

-- union.sql:65
SELECT f1 AS five FROM FLOAT8_TBL
  WHERE f1 BETWEEN -1e6 AND 1e6
UNION
SELECT f1 FROM INT4_TBL
  WHERE f1 BETWEEN 0 AND 1000000
ORDER BY 1;

-- union.sql:72
SELECT CAST(f1 AS char(4)) AS three FROM VARCHAR_TBL
UNION
SELECT f1 FROM CHAR_TBL
ORDER BY 1;

-- union.sql:77
SELECT f1 AS three FROM VARCHAR_TBL
UNION
SELECT CAST(f1 AS varchar) FROM CHAR_TBL
ORDER BY 1;

-- union.sql:82
SELECT f1 AS eight FROM VARCHAR_TBL
UNION ALL
SELECT f1 FROM CHAR_TBL;

-- union.sql:86
SELECT f1 AS five FROM TEXT_TBL
UNION
SELECT f1 FROM VARCHAR_TBL
UNION
SELECT TRIM(TRAILING FROM f1) FROM CHAR_TBL
ORDER BY 1;

-- union.sql:97
SELECT q2 FROM int8_tbl INTERSECT SELECT q1 FROM int8_tbl ORDER BY 1;

-- union.sql:99
SELECT q2 FROM int8_tbl INTERSECT ALL SELECT q1 FROM int8_tbl ORDER BY 1;

-- union.sql:101
SELECT q2 FROM int8_tbl EXCEPT SELECT q1 FROM int8_tbl ORDER BY 1;

-- union.sql:103
SELECT q2 FROM int8_tbl EXCEPT ALL SELECT q1 FROM int8_tbl ORDER BY 1;

-- union.sql:105
SELECT q2 FROM int8_tbl EXCEPT ALL SELECT DISTINCT q1 FROM int8_tbl ORDER BY 1;

-- union.sql:107
SELECT q1 FROM int8_tbl EXCEPT SELECT q2 FROM int8_tbl ORDER BY 1;

-- union.sql:109
SELECT q1 FROM int8_tbl EXCEPT ALL SELECT q2 FROM int8_tbl ORDER BY 1;

-- union.sql:111
SELECT q1 FROM int8_tbl EXCEPT ALL SELECT DISTINCT q2 FROM int8_tbl ORDER BY 1;

-- union.sql:116
(SELECT 1,2,3 UNION SELECT 4,5,6) INTERSECT SELECT 4,5,6;

-- union.sql:117
(SELECT 1,2,3 UNION SELECT 4,5,6 ORDER BY 1,2) INTERSECT SELECT 4,5,6;

-- union.sql:118
(SELECT 1,2,3 UNION SELECT 4,5,6) EXCEPT SELECT 4,5,6;

-- union.sql:119
(SELECT 1,2,3 UNION SELECT 4,5,6 ORDER BY 1,2) EXCEPT SELECT 4,5,6;

-- union.sql:128
select count(*) from
  ( select unique1 from tenk1 union select fivethous from tenk1 ) ss;

-- union.sql:134
select count(*) from
  ( select unique1 from tenk1 intersect select fivethous from tenk1 ) ss;

-- union.sql:142
select unique1 from tenk1 except select unique2 from tenk1 where unique2 != 10;

-- union.sql:149
select * from int8_tbl intersect select q2, q1 from int8_tbl order by 1, 2;

-- union.sql:150
select q2, q1 from int8_tbl intersect select * from int8_tbl order by 1, 2;

-- union.sql:157
select count(*) from
  ( select unique1 from tenk1 union select fivethous from tenk1 ) ss;

-- union.sql:163
select count(*) from
  ( select unique1 from tenk1 intersect select fivethous from tenk1 ) ss;

-- union.sql:168
select unique1 from tenk1 except select unique2 from tenk1 where unique2 != 10;

-- union.sql:194
select x from (values (array[1, 2]), (array[1, 3])) _(x) union select x from (values (array[1, 2]), (array[1, 4])) _(x);

-- union.sql:197
select x from (values (array[1, 2]), (array[1, 3])) _(x) intersect select x from (values (array[1, 2]), (array[1, 4])) _(x);

-- union.sql:200
select x from (values (array[1, 2]), (array[1, 3])) _(x) except select x from (values (array[1, 2]), (array[1, 4])) _(x);

-- union.sql:205
select x from (values (array['10'::varbit]), (array['11'::varbit])) _(x) union select x from (values (array['10'::varbit]), (array['01'::varbit])) _(x);

-- union.sql:211
select x from (values (array[1, 2]), (array[1, 3])) _(x) union select x from (values (array[1, 2]), (array[1, 4])) _(x);

-- union.sql:214
select x from (values (array[1, 2]), (array[1, 3])) _(x) intersect select x from (values (array[1, 2]), (array[1, 4])) _(x);

-- union.sql:217
select x from (values (array[1, 2]), (array[1, 3])) _(x) except select x from (values (array[1, 2]), (array[1, 4])) _(x);

-- union.sql:226
select x from (values (row(1, 2)), (row(1, 3))) _(x) union select x from (values (row(1, 2)), (row(1, 4))) _(x);

-- union.sql:229
select x from (values (row(1, 2)), (row(1, 3))) _(x) intersect select x from (values (row(1, 2)), (row(1, 4))) _(x);

-- union.sql:232
select x from (values (row(1, 2)), (row(1, 3))) _(x) except select x from (values (row(1, 2)), (row(1, 4))) _(x);

-- union.sql:240
select x from (values (row('10'::varbit)), (row('11'::varbit))) _(x) union select x from (values (row('10'::varbit)), (row('01'::varbit))) _(x);

-- union.sql:254
select x from (values (row(1, 2)), (row(1, 3))) _(x) union select x from (values (row(1, 2)), (row(1, 4))) _(x);

-- union.sql:257
select x from (values (row(1, 2)), (row(1, 3))) _(x) intersect select x from (values (row(1, 2)), (row(1, 4))) _(x);

-- union.sql:260
select x from (values (row(1, 2)), (row(1, 3))) _(x) except select x from (values (row(1, 2)), (row(1, 4))) _(x);

-- union.sql:274
SELECT f1 FROM float8_tbl INTERSECT SELECT f1 FROM int4_tbl ORDER BY 1;

-- union.sql:276
SELECT f1 FROM float8_tbl EXCEPT SELECT f1 FROM int4_tbl ORDER BY 1;

-- union.sql:282
SELECT q1 FROM int8_tbl INTERSECT SELECT q2 FROM int8_tbl UNION ALL SELECT q2 FROM int8_tbl  ORDER BY 1;

-- union.sql:284
SELECT q1 FROM int8_tbl INTERSECT (((SELECT q2 FROM int8_tbl UNION ALL SELECT q2 FROM int8_tbl))) ORDER BY 1;

-- union.sql:286
(((SELECT q1 FROM int8_tbl INTERSECT SELECT q2 FROM int8_tbl ORDER BY 1))) UNION ALL SELECT q2 FROM int8_tbl;

-- union.sql:288
SELECT q1 FROM int8_tbl UNION ALL SELECT q2 FROM int8_tbl EXCEPT SELECT q1 FROM int8_tbl ORDER BY 1;

-- union.sql:290
SELECT q1 FROM int8_tbl UNION ALL (((SELECT q2 FROM int8_tbl EXCEPT SELECT q1 FROM int8_tbl ORDER BY 1)));

-- union.sql:292
(((SELECT q1 FROM int8_tbl UNION ALL SELECT q2 FROM int8_tbl))) EXCEPT SELECT q1 FROM int8_tbl ORDER BY 1;

-- union.sql:299
SELECT q1,q2 FROM int8_tbl EXCEPT SELECT q2,q1 FROM int8_tbl
ORDER BY q2,q1;

-- union.sql:303
SELECT q1 FROM int8_tbl EXCEPT SELECT q2 FROM int8_tbl ORDER BY q2 LIMIT 1;

-- union.sql:306
SELECT q1 FROM int8_tbl EXCEPT (((SELECT q2 FROM int8_tbl ORDER BY q2 LIMIT 1))) ORDER BY 1;

-- union.sql:312
(((((select * from int8_tbl)))));

-- union.sql:374
SELECT a.f1 FROM (SELECT 'test' AS f1 FROM varchar_tbl) a
UNION
SELECT b.f1 FROM (SELECT f1 FROM varchar_tbl) b
ORDER BY 1;

-- union.sql:380
SELECT '3.4'::numeric UNION SELECT 'foo';

-- union.sql:387
CREATE TEMP TABLE t1 (a text, b text);

-- union.sql:389
CREATE TEMP TABLE t2 (ab text primary key);

-- union.sql:390
INSERT INTO t1 VALUES ('a', 'b'), ('x', 'y');

-- union.sql:391
INSERT INTO t2 VALUES ('ab'), ('xy');

-- union.sql:417
CREATE TEMP TABLE t1c (b text, a text);

-- union.sql:420
INSERT INTO t1c VALUES ('v', 'w'), ('c', 'd'), ('m', 'n'), ('e', 'f');

-- union.sql:434
SELECT * FROM
  (SELECT a || b AS ab FROM t1
   UNION ALL
   SELECT ab FROM t2) t
  ORDER BY 1 LIMIT 8;

-- union.sql:447 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE events (event_id int primary key);

-- union.sql:448 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE other_events (event_id int primary key);

-- union.sql:479
SELECT * FROM
  (SELECT 1 AS t, 2 AS x
   UNION
   SELECT 2 AS t, 4 AS x) ss
WHERE x < 4
ORDER BY x;

-- union.sql:494
SELECT * FROM
  (SELECT 1 AS t, generate_series(1,10) AS x
   UNION
   SELECT 2 AS t, 4 AS x) ss
WHERE x < 4
ORDER BY x;

-- union.sql:525
select distinct q1 from
  (select distinct * from int8_tbl i81
   union all
   select distinct * from int8_tbl i82) ss
where q2 = q2;

-- union.sql:538
select distinct q1 from
  (select distinct * from int8_tbl i81
   union all
   select distinct * from int8_tbl i82) ss
where -q1 = q2;

-- union.sql:550
create temp table t3 as select generate_series(-1000,1000) as x;

-- union.sql:562
drop table t3;

-- union.sql:572
select * from
  (select *, 0 as x from int8_tbl a
   union all
   select *, 1 as x from int8_tbl b) ss
where (x = 0) or (q1 >= q2 and q1 <= q2);
