-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/subselect.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- subselect.sql:5
SELECT 1 AS one WHERE 1 IN (SELECT 1);

-- subselect.sql:7
SELECT 1 AS zero WHERE 1 NOT IN (SELECT 1);

-- subselect.sql:9
SELECT 1 AS zero WHERE 1 IN (SELECT 2);

-- subselect.sql:13
SELECT * FROM (SELECT 1 AS x) ss;

-- subselect.sql:14
SELECT * FROM ((SELECT 1 AS x)) ss;

-- subselect.sql:16
SELECT * FROM ((SELECT 1 AS x)), ((SELECT * FROM ((SELECT 2 AS y))));

-- subselect.sql:18
(SELECT 2) UNION SELECT 2;

-- subselect.sql:19
((SELECT 2)) UNION SELECT 2;

-- subselect.sql:21
SELECT ((SELECT 2) UNION SELECT 2);

-- subselect.sql:22
SELECT (((SELECT 2)) UNION SELECT 2);

-- subselect.sql:24
SELECT (SELECT ARRAY[1,2,3])[1];

-- subselect.sql:25
SELECT ((SELECT ARRAY[1,2,3]))[2];

-- subselect.sql:26
SELECT (((SELECT ARRAY[1,2,3])))[3];

-- subselect.sql:30 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE SUBSELECT_TBL (
  f1 integer,
  f2 integer,
  f3 float
);

-- subselect.sql:36
INSERT INTO SUBSELECT_TBL VALUES (1, 2, 3);

-- subselect.sql:37
INSERT INTO SUBSELECT_TBL VALUES (2, 3, 4);

-- subselect.sql:38
INSERT INTO SUBSELECT_TBL VALUES (3, 4, 5);

-- subselect.sql:39
INSERT INTO SUBSELECT_TBL VALUES (1, 1, 1);

-- subselect.sql:40
INSERT INTO SUBSELECT_TBL VALUES (2, 2, 2);

-- subselect.sql:41
INSERT INTO SUBSELECT_TBL VALUES (3, 3, 3);

-- subselect.sql:42
INSERT INTO SUBSELECT_TBL VALUES (6, 7, 8);

-- subselect.sql:43
INSERT INTO SUBSELECT_TBL VALUES (8, 9, NULL);

-- subselect.sql:45
SELECT * FROM SUBSELECT_TBL;

-- subselect.sql:49
SELECT f1 AS "Constant Select" FROM SUBSELECT_TBL
  WHERE f1 IN (SELECT 1);

-- subselect.sql:52
SELECT f1 AS "Uncorrelated Field" FROM SUBSELECT_TBL
  WHERE f1 IN (SELECT f2 FROM SUBSELECT_TBL);

-- subselect.sql:55
SELECT f1 AS "Uncorrelated Field" FROM SUBSELECT_TBL
  WHERE f1 IN (SELECT f2 FROM SUBSELECT_TBL WHERE
    f2 IN (SELECT f1 FROM SUBSELECT_TBL));

-- subselect.sql:59
SELECT f1, f2
  FROM SUBSELECT_TBL
  WHERE (f1, f2) NOT IN (SELECT f2, CAST(f3 AS int4) FROM SUBSELECT_TBL
                         WHERE f3 IS NOT NULL);

-- subselect.sql:66
SELECT f1 AS "Correlated Field", f2 AS "Second Field"
  FROM SUBSELECT_TBL upper
  WHERE f1 IN (SELECT f2 FROM SUBSELECT_TBL WHERE f1 = upper.f1);

-- subselect.sql:70
SELECT f1 AS "Correlated Field", f3 AS "Second Field"
  FROM SUBSELECT_TBL upper
  WHERE f1 IN
    (SELECT f2 FROM SUBSELECT_TBL WHERE CAST(upper.f2 AS float) = f3);

-- subselect.sql:75
SELECT f1 AS "Correlated Field", f3 AS "Second Field"
  FROM SUBSELECT_TBL upper
  WHERE f3 IN (SELECT upper.f1 + f2 FROM SUBSELECT_TBL
               WHERE f2 = CAST(f3 AS integer));

-- subselect.sql:80
SELECT f1 AS "Correlated Field"
  FROM SUBSELECT_TBL
  WHERE (f1, f2) IN (SELECT f2, CAST(f3 AS int4) FROM SUBSELECT_TBL
                     WHERE f3 IS NOT NULL);

-- subselect.sql:90
SELECT ROW(1, 2) = (SELECT f1, f2) AS eq FROM SUBSELECT_TBL;

-- subselect.sql:95
SELECT ROW(1, 2) = (SELECT 3, 4) AS eq FROM SUBSELECT_TBL;

-- subselect.sql:97
SELECT ROW(1, 2) = (SELECT f1, f2 FROM SUBSELECT_TBL);

-- subselect.sql:104
SELECT * FROM (SELECT * FROM int4_tbl), (VALUES (123456)) WHERE f1 = column1;

-- subselect.sql:132
SELECT ss.f1 AS "Correlated Field", ss.f3 AS "Second Field"
  FROM SUBSELECT_TBL ss
  WHERE f1 NOT IN (SELECT f1+1 FROM INT4_TBL
                   WHERE f1 != ss.f1 AND f1 < 2147483647);

-- subselect.sql:137
select q1, float8(count(*)) / (select count(*) from int8_tbl)
from int8_tbl group by q1 order by q1;

-- subselect.sql:153
select 1 = all (select (select 1));

-- subselect.sql:173
select count(*) from
  (select 1 from tenk1 a
   where unique1 IN (select hundred from tenk1 b)) ss;

-- subselect.sql:176
select count(distinct ss.ten) from
  (select ten from tenk1 a
   where unique1 IN (select hundred from tenk1 b)) ss;

-- subselect.sql:179
select count(*) from
  (select 1 from tenk1 a
   where unique1 IN (select distinct hundred from tenk1 b)) ss;

-- subselect.sql:182
select count(distinct ss.ten) from
  (select ten from tenk1 a
   where unique1 IN (select distinct hundred from tenk1 b)) ss;

-- subselect.sql:192
CREATE TEMP TABLE foo (id integer);

-- subselect.sql:193
CREATE TEMP TABLE bar (id1 integer, id2 integer);

-- subselect.sql:195
INSERT INTO foo VALUES (1);

-- subselect.sql:197
INSERT INTO bar VALUES (1, 1);

-- subselect.sql:198
INSERT INTO bar VALUES (2, 2);

-- subselect.sql:199
INSERT INTO bar VALUES (3, 1);

-- subselect.sql:202
SELECT * FROM foo WHERE id IN
    (SELECT id2 FROM (SELECT DISTINCT id1, id2 FROM bar) AS s);

-- subselect.sql:204
SELECT * FROM foo WHERE id IN
    (SELECT id2 FROM (SELECT id1,id2 FROM bar GROUP BY id1,id2) AS s);

-- subselect.sql:206
SELECT * FROM foo WHERE id IN
    (SELECT id2 FROM (SELECT id1, id2 FROM bar UNION
                      SELECT id1, id2 FROM bar) AS s);

-- subselect.sql:211
SELECT * FROM foo WHERE id IN
    (SELECT id2 FROM (SELECT DISTINCT ON (id2) id1, id2 FROM bar) AS s);

-- subselect.sql:213
SELECT * FROM foo WHERE id IN
    (SELECT id2 FROM (SELECT id2 FROM bar GROUP BY id2) AS s);

-- subselect.sql:215
SELECT * FROM foo WHERE id IN
    (SELECT id2 FROM (SELECT id2 FROM bar UNION
                      SELECT id2 FROM bar) AS s);

-- subselect.sql:224 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE orderstest (
    approver_ref integer,
    po_ref integer,
    ordercanceled boolean
);

-- subselect.sql:230
INSERT INTO orderstest VALUES (1, 1, false);

-- subselect.sql:231
INSERT INTO orderstest VALUES (66, 5, false);

-- subselect.sql:232
INSERT INTO orderstest VALUES (66, 6, false);

-- subselect.sql:233
INSERT INTO orderstest VALUES (66, 7, false);

-- subselect.sql:234
INSERT INTO orderstest VALUES (66, 1, true);

-- subselect.sql:235
INSERT INTO orderstest VALUES (66, 8, false);

-- subselect.sql:236
INSERT INTO orderstest VALUES (66, 1, false);

-- subselect.sql:237
INSERT INTO orderstest VALUES (77, 1, false);

-- subselect.sql:238
INSERT INTO orderstest VALUES (1, 1, false);

-- subselect.sql:239
INSERT INTO orderstest VALUES (66, 1, false);

-- subselect.sql:240
INSERT INTO orderstest VALUES (1, 1, false);

-- subselect.sql:281
DROP TABLE orderstest cascade;

-- subselect.sql:288
create temp table parts (
    partnum     text,
    cost        float8
);

-- subselect.sql:293
create temp table shipped (
    ttype       char(2),
    ordnum      int4,
    partnum     text,
    value       float8
);

-- subselect.sql:306
insert into parts (partnum, cost) values (1, 1234.56);

-- subselect.sql:324
select f1, ss1 as relabel from
    (select *, (select sum(f1) from int4_tbl b where f1 >= a.f1) as ss1
     from int4_tbl a) ss;

-- subselect.sql:333
select * from (
  select max(unique1) from tenk1 as a
  where exists (select 1 from tenk1 as b where b.thousand = a.unique2)
) ss;

-- subselect.sql:338
select * from (
  select min(unique1) from tenk1 as a
  where not exists (select 1 from tenk1 as b where b.unique2 = 10000)
) ss;

-- subselect.sql:350
SELECT (array[1,2])[(SELECT g.i)] FROM generate_series(1, 1) g(i);

-- subselect.sql:351
SELECT (array[1,2])[(SELECT g.i):(SELECT g.i + 1)] FROM generate_series(1, 1) g(i);

-- subselect.sql:363
create temp table numeric_table (num_col numeric);

-- subselect.sql:364
insert into numeric_table values (1), (1.000000000000000000001), (2), (3);

-- subselect.sql:366
create temp table float_table (float_col float8);

-- subselect.sql:367
insert into float_table values (1), (2), (3);

-- subselect.sql:369
select * from float_table
  where float_col in (select num_col from numeric_table);

-- subselect.sql:372
select * from numeric_table
  where num_col in (select float_col from float_table);

-- subselect.sql:379
create temp table ta (id int primary key, val int);

-- subselect.sql:381
insert into ta values(1,1);

-- subselect.sql:382
insert into ta values(2,2);

-- subselect.sql:384
create temp table tb (id int primary key, aval int);

-- subselect.sql:386
insert into tb values(1,1);

-- subselect.sql:387
insert into tb values(2,1);

-- subselect.sql:388
insert into tb values(3,2);

-- subselect.sql:389
insert into tb values(4,2);

-- subselect.sql:391
create temp table tc (id int primary key, aid int);

-- subselect.sql:393
insert into tc values(1,1);

-- subselect.sql:394
insert into tc values(2,2);

-- subselect.sql:396
select
  ( select min(tb.id) from tb
    where tb.aval = (select ta.val from ta where ta.id = tc.aid) ) as min_tb_id
from tc;

-- subselect.sql:405
create temp table t1 (f1 numeric(14,0), f2 varchar(30));

-- subselect.sql:407
select * from
  (select distinct f1, f2, (select f2 from t1 x where x.f1 = up.f1) as fs
   from t1 up) ss
group by f1,f2,fs;

-- subselect.sql:416
create temp table table_a(id integer);

-- subselect.sql:417
insert into table_a values (42);

-- subselect.sql:433
select (1 = any(array_agg(f1))) = any (select false) from int4_tbl;

-- subselect.sql:440
select q from (select max(f1) from int4_tbl group by f1 order by f1) q;

-- subselect.sql:441
with q as (select max(f1) from int4_tbl group by f1 order by f1)
  select q from q;

-- subselect.sql:466
select
  (select sq1) as qq1
from
  (select exists(select 1 from int4_tbl where f1 = q2) as sq1, 42 as dummy
   from int8_tbl) sq0
  join
  int4_tbl i4 on dummy = i4.f1;

-- subselect.sql:477
create temp table upsert(key int4 primary key, val text);

-- subselect.sql:478
insert into upsert values(1, 'val') on conflict (key) do update set val = 'not seen';

-- subselect.sql:479
insert into upsert values(1, 'val') on conflict (key) do update set val = 'seen with subselect ' || (select f1 from int4_tbl where f1 != 0 limit 1)::text;

-- subselect.sql:481
select * from upsert;

-- subselect.sql:492
create temp table outer_7597 (f1 int4, f2 int4);

-- subselect.sql:493
insert into outer_7597 values (0, 0);

-- subselect.sql:494
insert into outer_7597 values (1, 0);

-- subselect.sql:495
insert into outer_7597 values (0, null);

-- subselect.sql:496
insert into outer_7597 values (1, null);

-- subselect.sql:498
create temp table inner_7597(c1 int8, c2 int8);

-- subselect.sql:499
insert into inner_7597 values(0, null);

-- subselect.sql:501
select * from outer_7597 where (f1, f2) not in (select * from inner_7597);

-- subselect.sql:509
create temp table outer_text (f1 text, f2 text);

-- subselect.sql:510
insert into outer_text values ('a', 'a');

-- subselect.sql:511
insert into outer_text values ('b', 'a');

-- subselect.sql:512
insert into outer_text values ('a', null);

-- subselect.sql:513
insert into outer_text values ('b', null);

-- subselect.sql:515
create temp table inner_text (c1 text, c2 text);

-- subselect.sql:516
insert into inner_text values ('a', null);

-- subselect.sql:517
insert into inner_text values ('123', '456');

-- subselect.sql:519
select * from outer_text where (f1, f2) not in (select * from inner_text);

-- subselect.sql:529
select 'foo'::text in (select 'bar'::name union all select 'bar'::name);

-- subselect.sql:539
select row(row(row(1))) = any (select row(row(1)));

-- subselect.sql:545
select '1'::text in (select '1'::name union all select '1'::name);

-- subselect.sql:593
select count(*) from tenk1 t
where (exists(select 1 from tenk1 k where k.unique1 = t.unique2) or ten < 0);

-- subselect.sql:600
select count(*) from tenk1 t
where (exists(select 1 from tenk1 k where k.unique1 = t.unique2) or ten < 0)
  and thousand = 1;

-- subselect.sql:619
select a.thousand from tenk1 a, tenk1 b
where a.thousand = b.thousand
  and exists ( select 1 from tenk1 c where b.hundred = c.hundred
                   and not exists ( select 1 from tenk1 d
                                    where a.thousand = d.thousand ) );

-- subselect.sql:675
select count(*) from
  onek o cross join lateral (
    select * from onek i1 where i1.unique1 = o.unique1
    except
    select * from onek i2 where i2.unique1 = o.unique2
  ) ss
where o.ten = 1;

-- subselect.sql:700
select count(*) from
  onek o cross join lateral (
    select * from onek i1 where i1.unique1 = o.unique1
    except
    select * from onek i2 where i2.unique1 = o.unique2
  ) ss
where o.ten = 1;

-- subselect.sql:725
select sum(o.four), sum(ss.a) from
  onek o cross join lateral (
    with recursive x(a) as
      (select o.four as a
       union
       select a + 1 from x
       where a < 10)
    select * from x
  ) ss
where o.ten = 1;

-- subselect.sql:739
create temp table notinouter (a int);

-- subselect.sql:740
create temp table notininner (b int not null);

-- subselect.sql:741
insert into notinouter values (null), (1);

-- subselect.sql:743
select * from notinouter where a not in (select b from notininner);

-- subselect.sql:748
create temp table nocolumns();

-- subselect.sql:749
select exists(select * from nocolumns);

-- subselect.sql:754
select val.x
  from generate_series(1,10) as s(i),
  lateral (
    values ((select s.i + 1)), (s.i + 101)
  ) as val(x)
where s.i < 10 and (select val.x) < 110;

-- subselect.sql:769
select * from
(values
  (3 not in (select * from (values (1), (2)) ss1)),
  (false)
) ss;

-- subselect.sql:782
select * from int4_tbl where
  (case when f1 in (select unique1 from tenk1 a) then f1 else null end) in
  (select ten from tenk1 b);

-- subselect.sql:792
select * from int4_tbl o where (f1, f1) in
  (select f1, generate_series(1,50) / 10 g from int4_tbl i group by f1);

-- subselect.sql:798
select (select q from
         (select 1,2,3 where f1 > 0
          union all
          select 4,5,6.0 where f1 <= 0
         ) q )
from int4_tbl;

-- subselect.sql:895
select * from
  (select generate_series(1, ten) as g, count(*) from tenk1 group by 1) ss
  where ss.g = 1;

-- subselect.sql:1031 (the ROLLBACK here undid CREATE TABLE pdt)
DROP TABLE IF EXISTS pdt;

-- subselect.sql:1031 (the ROLLBACK here undid CREATE TABLE u1)
DROP TABLE IF EXISTS u1;

-- subselect.sql:1031 (the ROLLBACK here undid CREATE TABLE u2)
DROP TABLE IF EXISTS u2;

-- subselect.sql:1039 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE sq_limit (pk int primary key, c1 int, c2 int);

-- subselect.sql:1040
insert into sq_limit values
    (1, 1, 1),
    (2, 2, 2),
    (3, 3, 3),
    (4, 4, 4),
    (5, 1, 1),
    (6, 2, 2),
    (7, 3, 3),
    (8, 4, 4);

-- subselect.sql:1066
select * from (select pk,c2 from sq_limit order by c1,pk) as x limit 3;

-- subselect.sql:1070
drop table sq_limit;

-- subselect.sql:1095
create temp table json_tab (a int);

-- subselect.sql:1096
insert into json_tab values (1);

-- subselect.sql:1101
select * from json_tab t1 left join (select json_array(1, a) from json_tab t2) s on false;

-- subselect.sql:1103 (the ROLLBACK here undid CREATE TABLE json_tab)
DROP TABLE IF EXISTS json_tab;

-- subselect.sql:1132
select t1.ten, sum(x) from
  tenk1 t1 left join lateral (
    select t1.ten + t2.ten as x, t2.fivethous from tenk1 t2
  ) ss on t1.unique1 = ss.fivethous
group by t1.ten
order by t1.ten;

-- subselect.sql:1147
select t1.q1, x from
  int8_tbl t1 left join
  (int8_tbl t2 left join
   lateral (select t2.q1+t3.q1 as x, * from int8_tbl t3) t3 on t2.q2 = t3.q2)
  on t1.q2 = t2.q2
order by 1, 2;

-- subselect.sql:1164
select t1.q1, x from
  int8_tbl t1 left join
  (int8_tbl t2 inner join
   lateral (select t2.q1+1 as x, * from int8_tbl t3) t3 on t2.q2 = t3.q2)
  on t1.q2 = t2.q2
order by 1, 2;

-- subselect.sql:1180
select t1.q1, x from
  int8_tbl t1 left join
  (int8_tbl t2 left join
   lateral (select t2.q1+1 as x, * from int8_tbl t3) t3 on t2.q2 = t3.q2)
  on t1.q2 = t2.q2
order by 1, 2;

-- subselect.sql:1197
select t1.q1, x from
  int8_tbl t1 left join
  (int8_tbl t2 inner join
   lateral (select t2.q2 as x, * from int8_tbl t3) ss on t2.q2 = ss.q1)
  on t1.q1 = t2.q1
order by 1, 2;

-- subselect.sql:1213
select t1.q1, x from
  int8_tbl t1 left join
  (int8_tbl t2 left join
   lateral (select t2.q2 as x, * from int8_tbl t3) ss on t2.q2 = ss.q1)
  on t1.q1 = t2.q1
order by 1, 2;

-- subselect.sql:1231
select ss2.* from
  int8_tbl t1 left join
  (int8_tbl t2 left join
   (select coalesce(q1) as x, * from int8_tbl t3) ss1 on t2.q1 = ss1.q2 inner join
   lateral (select ss1.x as y, * from int8_tbl t4) ss2 on t2.q2 = ss2.q1)
  on t1.q2 = ss2.q1
order by 1, 2, 3;

-- subselect.sql:1249
select ss2.* from
  int8_tbl t1 left join
  (int8_tbl t2 left join
   (select coalesce(q1) as x, * from int8_tbl t3) ss1 on t2.q1 = ss1.q2 left join
   lateral (select ss1.x as y, * from int8_tbl t4) ss2 on t2.q2 = ss2.q1)
  on t1.q2 = ss2.q1
order by 1, 2, 3;

-- subselect.sql:1305
with recursive x(a) as
  ((values ('a'), ('b'))
   union all
   (with z as not materialized (select * from x)
    select z.a || z1.a as a from z cross join z as z1
    where length(z.a || z1.a) < 5))
select * from x;

-- subselect.sql:1322
with recursive x(a) as
  ((values ('a'), ('b'))
   union all
   (with z as not materialized (select * from x)
    select z.a || z.a as a from z
    where length(z.a || z.a) < 5))
select * from x;
