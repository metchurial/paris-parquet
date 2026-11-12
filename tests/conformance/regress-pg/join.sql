-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/join.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- join.sql:6 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE J1_TBL (
  i integer,
  j integer,
  t text
);

-- join.sql:12 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE J2_TBL (
  i integer,
  k integer
);

-- join.sql:18
INSERT INTO J1_TBL VALUES (1, 4, 'one');

-- join.sql:19
INSERT INTO J1_TBL VALUES (2, 3, 'two');

-- join.sql:20
INSERT INTO J1_TBL VALUES (3, 2, 'three');

-- join.sql:21
INSERT INTO J1_TBL VALUES (4, 1, 'four');

-- join.sql:22
INSERT INTO J1_TBL VALUES (5, 0, 'five');

-- join.sql:23
INSERT INTO J1_TBL VALUES (6, 6, 'six');

-- join.sql:24
INSERT INTO J1_TBL VALUES (7, 7, 'seven');

-- join.sql:25
INSERT INTO J1_TBL VALUES (8, 8, 'eight');

-- join.sql:26
INSERT INTO J1_TBL VALUES (0, NULL, 'zero');

-- join.sql:27
INSERT INTO J1_TBL VALUES (NULL, NULL, 'null');

-- join.sql:28
INSERT INTO J1_TBL VALUES (NULL, 0, 'zero');

-- join.sql:30
INSERT INTO J2_TBL VALUES (1, -1);

-- join.sql:31
INSERT INTO J2_TBL VALUES (2, 2);

-- join.sql:32
INSERT INTO J2_TBL VALUES (3, -3);

-- join.sql:33
INSERT INTO J2_TBL VALUES (2, 4);

-- join.sql:34
INSERT INTO J2_TBL VALUES (5, -5);

-- join.sql:35
INSERT INTO J2_TBL VALUES (5, -5);

-- join.sql:36
INSERT INTO J2_TBL VALUES (0, NULL);

-- join.sql:37
INSERT INTO J2_TBL VALUES (NULL, NULL);

-- join.sql:38
INSERT INTO J2_TBL VALUES (NULL, 0);

-- join.sql:41
create temp table onerow();

-- join.sql:42
insert into onerow default values;

-- join.sql:52
SELECT *
  FROM J1_TBL AS tx;

-- join.sql:55
SELECT *
  FROM J1_TBL tx;

-- join.sql:58
SELECT *
  FROM J1_TBL AS t1 (a, b, c);

-- join.sql:61
SELECT *
  FROM J1_TBL t1 (a, b, c);

-- join.sql:64
SELECT *
  FROM J1_TBL t1 (a, b, c), J2_TBL t2 (d, e);

-- join.sql:67
SELECT t1.a, t2.e
  FROM J1_TBL t1 (a, b, c), J2_TBL t2 (d, e)
  WHERE t1.a = t2.d;

-- join.sql:78
SELECT *
  FROM J1_TBL CROSS JOIN J2_TBL;

-- join.sql:82
SELECT i, k, t
  FROM J1_TBL CROSS JOIN J2_TBL;

-- join.sql:86
SELECT t1.i, k, t
  FROM J1_TBL t1 CROSS JOIN J2_TBL t2;

-- join.sql:89
SELECT ii, tt, kk
  FROM (J1_TBL CROSS JOIN J2_TBL)
    AS tx (ii, jj, tt, ii2, kk);

-- join.sql:93
SELECT tx.ii, tx.jj, tx.kk
  FROM (J1_TBL t1 (a, b, c) CROSS JOIN J2_TBL t2 (d, e))
    AS tx (ii, jj, tt, ii2, kk);

-- join.sql:97
SELECT *
  FROM J1_TBL CROSS JOIN J2_TBL a CROSS JOIN J2_TBL b;

-- join.sql:114
SELECT *
  FROM J1_TBL INNER JOIN J2_TBL USING (i);

-- join.sql:118
SELECT *
  FROM J1_TBL JOIN J2_TBL USING (i);

-- join.sql:121
SELECT *
  FROM J1_TBL t1 (a, b, c) JOIN J2_TBL t2 (a, d) USING (a)
  ORDER BY a, d;

-- join.sql:125
SELECT *
  FROM J1_TBL t1 (a, b, c) JOIN J2_TBL t2 (a, b) USING (b)
  ORDER BY b, t1.a;

-- join.sql:130
SELECT * FROM J1_TBL JOIN J2_TBL USING (i) WHERE J1_TBL.t = 'one';

-- join.sql:131
SELECT * FROM J1_TBL JOIN J2_TBL USING (i) AS x WHERE J1_TBL.t = 'one';

-- join.sql:132
SELECT * FROM (J1_TBL JOIN J2_TBL USING (i)) AS x WHERE J1_TBL.t = 'one';

-- join.sql:133
SELECT * FROM J1_TBL JOIN J2_TBL USING (i) AS x WHERE x.i = 1;

-- join.sql:134
SELECT * FROM J1_TBL JOIN J2_TBL USING (i) AS x WHERE x.t = 'one';

-- join.sql:135
SELECT * FROM (J1_TBL JOIN J2_TBL USING (i) AS x) AS xx WHERE x.i = 1;

-- join.sql:136
SELECT * FROM J1_TBL a1 JOIN J2_TBL a2 USING (i) AS a1;

-- join.sql:137
SELECT x.* FROM J1_TBL JOIN J2_TBL USING (i) AS x WHERE J1_TBL.t = 'one';

-- join.sql:138
SELECT ROW(x.*) FROM J1_TBL JOIN J2_TBL USING (i) AS x WHERE J1_TBL.t = 'one';

-- join.sql:139
SELECT row_to_json(x.*) FROM J1_TBL JOIN J2_TBL USING (i) AS x WHERE J1_TBL.t = 'one';

-- join.sql:146
SELECT *
  FROM J1_TBL NATURAL JOIN J2_TBL;

-- join.sql:149
SELECT *
  FROM J1_TBL t1 (a, b, c) NATURAL JOIN J2_TBL t2 (a, d);

-- join.sql:152
SELECT *
  FROM J1_TBL t1 (a, b, c) NATURAL JOIN J2_TBL t2 (d, a);

-- join.sql:157
SELECT *
  FROM J1_TBL t1 (a, b) NATURAL JOIN J2_TBL t2 (a);

-- join.sql:165
SELECT *
  FROM J1_TBL JOIN J2_TBL ON (J1_TBL.i = J2_TBL.i);

-- join.sql:168
SELECT *
  FROM J1_TBL JOIN J2_TBL ON (J1_TBL.i = J2_TBL.k);

-- join.sql:176
SELECT *
  FROM J1_TBL JOIN J2_TBL ON (J1_TBL.i <= J2_TBL.k);

-- join.sql:185
SELECT *
  FROM J1_TBL LEFT OUTER JOIN J2_TBL USING (i)
  ORDER BY i, k, t;

-- join.sql:189
SELECT *
  FROM J1_TBL LEFT JOIN J2_TBL USING (i)
  ORDER BY i, k, t;

-- join.sql:193
SELECT *
  FROM J1_TBL RIGHT OUTER JOIN J2_TBL USING (i);

-- join.sql:196
SELECT *
  FROM J1_TBL RIGHT JOIN J2_TBL USING (i);

-- join.sql:199
SELECT *
  FROM J1_TBL FULL OUTER JOIN J2_TBL USING (i)
  ORDER BY i, k, t;

-- join.sql:203
SELECT *
  FROM J1_TBL FULL JOIN J2_TBL USING (i)
  ORDER BY i, k, t;

-- join.sql:207
SELECT *
  FROM J1_TBL LEFT JOIN J2_TBL USING (i) WHERE (k = 1);

-- join.sql:210
SELECT *
  FROM J1_TBL LEFT JOIN J2_TBL USING (i) WHERE (i = 1);

-- join.sql:231 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE t1 (name TEXT, n INTEGER);

-- join.sql:232 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE t2 (name TEXT, n INTEGER);

-- join.sql:233 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE t3 (name TEXT, n INTEGER);

-- join.sql:235
INSERT INTO t1 VALUES ( 'bb', 11 );

-- join.sql:236
INSERT INTO t2 VALUES ( 'bb', 12 );

-- join.sql:237
INSERT INTO t2 VALUES ( 'cc', 22 );

-- join.sql:238
INSERT INTO t2 VALUES ( 'ee', 42 );

-- join.sql:239
INSERT INTO t3 VALUES ( 'bb', 13 );

-- join.sql:240
INSERT INTO t3 VALUES ( 'cc', 23 );

-- join.sql:241
INSERT INTO t3 VALUES ( 'dd', 33 );

-- join.sql:243
SELECT * FROM t1 FULL JOIN t2 USING (name) FULL JOIN t3 USING (name);

-- join.sql:250
SELECT * FROM
(SELECT * FROM t2) as s2
INNER JOIN
(SELECT * FROM t3) s3
USING (name);

-- join.sql:256
SELECT * FROM
(SELECT * FROM t2) as s2
LEFT JOIN
(SELECT * FROM t3) s3
USING (name);

-- join.sql:262
SELECT * FROM
(SELECT * FROM t2) as s2
FULL JOIN
(SELECT * FROM t3) s3
USING (name);

-- join.sql:270
SELECT * FROM
(SELECT name, n as s2_n, 2 as s2_2 FROM t2) as s2
NATURAL INNER JOIN
(SELECT name, n as s3_n, 3 as s3_2 FROM t3) s3;

-- join.sql:275
SELECT * FROM
(SELECT name, n as s2_n, 2 as s2_2 FROM t2) as s2
NATURAL LEFT JOIN
(SELECT name, n as s3_n, 3 as s3_2 FROM t3) s3;

-- join.sql:280
SELECT * FROM
(SELECT name, n as s2_n, 2 as s2_2 FROM t2) as s2
NATURAL FULL JOIN
(SELECT name, n as s3_n, 3 as s3_2 FROM t3) s3;

-- join.sql:285
SELECT * FROM
(SELECT name, n as s1_n, 1 as s1_1 FROM t1) as s1
NATURAL INNER JOIN
(SELECT name, n as s2_n, 2 as s2_2 FROM t2) as s2
NATURAL INNER JOIN
(SELECT name, n as s3_n, 3 as s3_2 FROM t3) s3;

-- join.sql:292
SELECT * FROM
(SELECT name, n as s1_n, 1 as s1_1 FROM t1) as s1
NATURAL FULL JOIN
(SELECT name, n as s2_n, 2 as s2_2 FROM t2) as s2
NATURAL FULL JOIN
(SELECT name, n as s3_n, 3 as s3_2 FROM t3) s3;

-- join.sql:299
SELECT * FROM
(SELECT name, n as s1_n FROM t1) as s1
NATURAL FULL JOIN
  (SELECT * FROM
    (SELECT name, n as s2_n FROM t2) as s2
    NATURAL FULL JOIN
    (SELECT name, n as s3_n FROM t3) as s3
  ) ss2;

-- join.sql:308
SELECT * FROM
(SELECT name, n as s1_n FROM t1) as s1
NATURAL FULL JOIN
  (SELECT * FROM
    (SELECT name, n as s2_n, 2 as s2_2 FROM t2) as s2
    NATURAL FULL JOIN
    (SELECT name, n as s3_n FROM t3) as s3
  ) ss2;

-- join.sql:318
SELECT * FROM
  (SELECT name, n as s1_n FROM t1) as s1
FULL JOIN
  (SELECT name, 2 as s2_n FROM t2) as s2
ON (s1_n = s2_n);

-- join.sql:327
create temp table x (x1 int, x2 int);

-- join.sql:328
insert into x values (1,11);

-- join.sql:329
insert into x values (2,22);

-- join.sql:330
insert into x values (3,null);

-- join.sql:331
insert into x values (4,44);

-- join.sql:332
insert into x values (5,null);

-- join.sql:334
create temp table y (y1 int, y2 int);

-- join.sql:335
insert into y values (1,111);

-- join.sql:336
insert into y values (2,222);

-- join.sql:337
insert into y values (3,333);

-- join.sql:338
insert into y values (4,null);

-- join.sql:340
select * from x;

-- join.sql:341
select * from y;

-- join.sql:343
select * from x left join y on (x1 = y1 and x2 is not null);

-- join.sql:344
select * from x left join y on (x1 = y1 and y2 is not null);

-- join.sql:346
select * from (x left join y on (x1 = y1)) left join x xx(xx1,xx2)
on (x1 = xx1);

-- join.sql:348
select * from (x left join y on (x1 = y1)) left join x xx(xx1,xx2)
on (x1 = xx1 and x2 is not null);

-- join.sql:350
select * from (x left join y on (x1 = y1)) left join x xx(xx1,xx2)
on (x1 = xx1 and y2 is not null);

-- join.sql:352
select * from (x left join y on (x1 = y1)) left join x xx(xx1,xx2)
on (x1 = xx1 and xx2 is not null);

-- join.sql:355
select * from (x left join y on (x1 = y1)) left join x xx(xx1,xx2)
on (x1 = xx1) where (x2 is not null);

-- join.sql:357
select * from (x left join y on (x1 = y1)) left join x xx(xx1,xx2)
on (x1 = xx1) where (y2 is not null);

-- join.sql:359
select * from (x left join y on (x1 = y1)) left join x xx(xx1,xx2)
on (x1 = xx1) where (xx2 is not null);

-- join.sql:366
select count(*) from tenk1 a where unique1 in
  (select unique1 from tenk1 b join tenk1 c using (unique1)
   where b.unique2 = 42);

-- join.sql:374
select count(*) from tenk1 x where
  x.unique1 in (select a.f1 from int4_tbl a,float8_tbl b where a.f1=b.f1) and
  x.unique1 = 0 and
  x.unique1 in (select aa.f1 from int4_tbl aa,float8_tbl bb where aa.f1=bb.f1);

-- join.sql:383
select count(*) from tenk1 x where
  x.unique1 in (select a.f1 from int4_tbl a,float8_tbl b where a.f1=b.f1) and
  x.unique1 = 0 and
  x.unique1 in (select aa.f1 from int4_tbl aa,float8_tbl bb where aa.f1=bb.f1);

-- join.sql:409
select * from int8_tbl i1 left join (int8_tbl i2 join
  (select 123 as x) ss on i2.q1 = x) on i1.q2 = i2.q2
order by 1, 2;

-- join.sql:417
select count(*)
from
  (select t3.tenthous as x1, coalesce(t1.stringu1, t2.stringu1) as x2
   from tenk1 t1
   left join tenk1 t2 on t1.unique1 = t2.unique1
   join tenk1 t3 on t1.unique2 = t3.unique2) ss,
  tenk1 t4,
  tenk1 t5
where t4.thousand = t5.unique1 and ss.x1 = t4.tenthous and ss.x2 = t5.stringu1;

-- join.sql:438
select a.f1, b.f1, t.thousand, t.tenthous from
  tenk1 t,
  (select sum(f1)+1 as f1 from int4_tbl i4a) a,
  (select sum(f1) as f1 from int4_tbl i4b) b
where b.f1 = t.thousand and a.f1 = b.f1 and (a.f1+b.f1+999) = t.tenthous;

-- join.sql:458
select t1.unique1,t2.unique1 from tenk1 t1
inner join tenk1 t2 on t1.two = t2.two
  and t1.unique1 = (select min(unique1) from tenk1
                    where t2.unique1=unique1)
where t1.unique1 < 10 and t2.unique1 < 10
order by t1.unique1;

-- join.sql:475
select t1.f1
from int4_tbl t1, int4_tbl t2
  left join int4_tbl t3 on t3.f1 > 0
  left join int4_tbl t4 on t3.f1 > 1
where t4.f1 is null;

-- join.sql:584
select * from
  j1_tbl full join
  (select * from j2_tbl order by j2_tbl.i desc, j2_tbl.k asc) j2_tbl
  on j1_tbl.i = j2_tbl.i and j1_tbl.i = j2_tbl.k;

-- join.sql:599
select count(*) from
  (select * from tenk1 x order by x.thousand, x.twothousand, x.fivethous) x
  left join
  (select * from tenk1 y order by y.unique2) y
  on x.thousand = y.unique2 and x.twothousand = y.hundred and x.fivethous = y.unique2;

-- join.sql:628
DROP TABLE t1;

-- join.sql:629
DROP TABLE t2;

-- join.sql:630
DROP TABLE t3;

-- join.sql:632
DROP TABLE J1_TBL;

-- join.sql:633
DROP TABLE J2_TBL;

-- join.sql:638
CREATE TEMP TABLE t1 (a int, b int);

-- join.sql:639
CREATE TEMP TABLE t2 (a int, b int);

-- join.sql:640
CREATE TEMP TABLE t3 (x int, y int);

-- join.sql:642
INSERT INTO t1 VALUES (5, 10);

-- join.sql:643
INSERT INTO t1 VALUES (15, 20);

-- join.sql:644
INSERT INTO t1 VALUES (100, 100);

-- join.sql:645
INSERT INTO t1 VALUES (200, 1000);

-- join.sql:646
INSERT INTO t2 VALUES (200, 2000);

-- join.sql:647
INSERT INTO t3 VALUES (5, 20);

-- join.sql:648
INSERT INTO t3 VALUES (6, 7);

-- join.sql:649
INSERT INTO t3 VALUES (7, 8);

-- join.sql:650
INSERT INTO t3 VALUES (500, 100);

-- join.sql:653
SELECT * FROM t3;

-- join.sql:655
SELECT * FROM t3;

-- join.sql:657
SELECT * FROM t3;

-- join.sql:665
select * from t1 left join t2 on (t1.a = t2.a);

-- join.sql:669
select t1.x from t1 join t3 on (t1.a = t3.x);

-- join.sql:697
CREATE TEMP TABLE tt1 ( tt1_id int4, joincol int4 );

-- join.sql:698
INSERT INTO tt1 VALUES (1, 11);

-- join.sql:699
INSERT INTO tt1 VALUES (2, NULL);

-- join.sql:701
CREATE TEMP TABLE tt2 ( tt2_id int4, joincol int4 );

-- join.sql:702
INSERT INTO tt2 VALUES (21, 11);

-- join.sql:703
INSERT INTO tt2 VALUES (22, 11);

-- join.sql:710
select tt1.*, tt2.* from tt1 left join tt2 on tt1.joincol = tt2.joincol;

-- join.sql:712
select tt1.*, tt2.* from tt2 right join tt1 on tt1.joincol = tt2.joincol;

-- join.sql:721
create temp table tbl_ra(a int unique, b int);

-- join.sql:722
insert into tbl_ra select i, i%100 from generate_series(1,1000)i;

-- join.sql:735
select * from tbl_ra t1
where not exists (select 1 from tbl_ra t2 where t2.b = t1.a) and t1.b < 2;

-- join.sql:745
create temp table tbl_rs(a int, b int);

-- join.sql:746
insert into tbl_rs select i, i from generate_series(1,10)i;

-- join.sql:757
select * from tbl_rs t1 join
  lateral (select * from tbl_rs t2 where t2.a in
            (select t1.a+t3.a from tbl_rs t3) and t2.a < 5)
  on true;

-- join.sql:793
select count(*) from tenk1 a, tenk1 b
  where a.hundred = b.thousand and (b.fivethous % 10) < 10;

-- join.sql:804
create temp table tt3(f1 int, f2 text);

-- join.sql:805
insert into tt3 select x, repeat('xyzzy', 100) from generate_series(1,10000) x;

-- join.sql:808
create temp table tt4(f1 int);

-- join.sql:809
insert into tt4 values (0),(1),(9999);

-- join.sql:825
SELECT a.f1
FROM tt4 a
LEFT JOIN (
        SELECT b.f1
        FROM tt3 b LEFT JOIN tt3 c ON (b.f1 = c.f1)
        WHERE COALESCE(c.f1, 0) = 0
) AS d ON (a.f1 = d.f1)
WHERE COALESCE(d.f1, 0) = 0
ORDER BY 1;

-- join.sql:881
create temp table tt4x(c1 int, c2 int, c3 int);

-- join.sql:898
create temp table tt5(f1 int, f2 int);

-- join.sql:899
create temp table tt6(f1 int, f2 int);

-- join.sql:901
insert into tt5 values(1, 10);

-- join.sql:902
insert into tt5 values(1, 11);

-- join.sql:904
insert into tt6 values(1, 9);

-- join.sql:905
insert into tt6 values(1, 2);

-- join.sql:906
insert into tt6 values(2, 9);

-- join.sql:908
select * from tt5,tt6 where tt5.f1 = tt6.f1 and tt5.f1 = tt5.f2 - tt6.f2;

-- join.sql:914
create temp table xx (pkxx int);

-- join.sql:915
create temp table yy (pkyy int, pkxx int);

-- join.sql:917
insert into xx values (1);

-- join.sql:918
insert into xx values (2);

-- join.sql:919
insert into xx values (3);

-- join.sql:921
insert into yy values (101, 1);

-- join.sql:922
insert into yy values (201, 2);

-- join.sql:923
insert into yy values (301, NULL);

-- join.sql:925
select yy.pkyy as yy_pkyy, yy.pkxx as yy_pkxx, yya.pkyy as yya_pkyy,
       xxa.pkxx as xxa_pkxx, xxb.pkxx as xxb_pkxx
from yy
     left join (SELECT * FROM yy where pkyy = 101) as yya ON yy.pkyy = yya.pkyy
     left join xx xxa on yya.pkxx = xxa.pkxx
     left join xx xxb on coalesce (xxa.pkxx, 1) = xxb.pkxx;

-- join.sql:937
create temp table zt1 (f1 int primary key);

-- join.sql:938
create temp table zt2 (f2 int primary key);

-- join.sql:939
create temp table zt3 (f3 int primary key);

-- join.sql:940
insert into zt1 values(53);

-- join.sql:941
insert into zt2 values(53);

-- join.sql:943
select * from
  zt2 left join zt3 on (f2 = f3)
      left join zt1 on (f3 = f1)
where f2 = 53;

-- join.sql:960
select a.unique2, a.ten, b.tenthous, b.unique2, b.hundred
from tenk1 a left join tenk1 b on a.unique2 = b.tenthous
where a.unique1 = 42 and
      ((b.unique2 is null and a.ten = 2) or b.hundred = 3);

-- join.sql:985
create temp table a (i integer);

-- join.sql:986
create temp table b (x integer, y integer);

-- join.sql:988
select * from a left join b on i = x and i = y and x = i;

-- join.sql:990 (the ROLLBACK here undid CREATE TABLE a)
DROP TABLE IF EXISTS a;

-- join.sql:990 (the ROLLBACK here undid CREATE TABLE b)
DROP TABLE IF EXISTS b;

-- join.sql:1011 (the ROLLBACK here undid CREATE TABLE tidv)
DROP TABLE IF EXISTS tidv;

-- join.sql:1016
select t1.q2, count(t2.*)
from int8_tbl t1 left join int8_tbl t2 on (t1.q2 = t2.q1)
group by t1.q2 order by 1;

-- join.sql:1020
select t1.q2, count(t2.*)
from int8_tbl t1 left join (select * from int8_tbl) t2 on (t1.q2 = t2.q1)
group by t1.q2 order by 1;

-- join.sql:1024
select t1.q2, count(t2.*)
from int8_tbl t1 left join (select * from int8_tbl offset 0) t2 on (t1.q2 = t2.q1)
group by t1.q2 order by 1;

-- join.sql:1028
select t1.q2, count(t2.*)
from int8_tbl t1 left join
  (select q1, case when q2=1 then 1 else q2 end as q2 from int8_tbl) t2
  on (t1.q2 = t2.q1)
group by t1.q2 order by 1;

-- join.sql:1039
create temp table a (
     code char not null,
     constraint a_pk primary key (code)
);

-- join.sql:1043
create temp table b (
     a char not null,
     num integer not null,
     constraint b_pk primary key (a, num)
);

-- join.sql:1048
create temp table c (
     name char not null,
     a char,
     constraint c_pk primary key (name)
);

-- join.sql:1054
insert into a (code) values ('p');

-- join.sql:1055
insert into a (code) values ('q');

-- join.sql:1056
insert into b (a, num) values ('p', 1);

-- join.sql:1057
insert into b (a, num) values ('p', 2);

-- join.sql:1058
insert into c (name, a) values ('A', 'p');

-- join.sql:1059
insert into c (name, a) values ('B', 'q');

-- join.sql:1060
insert into c (name, a) values ('C', null);

-- join.sql:1062
select c.name, ss.code, ss.b_cnt, ss.const
from c left join
  (select a.code, coalesce(b_grp.cnt, 0) as b_cnt, -1 as const
   from a left join
     (select count(1) as cnt, b.a from b group by b.a) as b_grp
     on a.code = b_grp.a
  ) as ss
  on (c.a = ss.code)
order by c.name;

-- join.sql:1072 (the ROLLBACK here undid CREATE TABLE a)
DROP TABLE IF EXISTS a;

-- join.sql:1072 (the ROLLBACK here undid CREATE TABLE b)
DROP TABLE IF EXISTS b;

-- join.sql:1072 (the ROLLBACK here undid CREATE TABLE c)
DROP TABLE IF EXISTS c;

-- join.sql:1078
SELECT * FROM
( SELECT 1 as key1 ) sub1
LEFT JOIN
( SELECT sub3.key3, sub4.value2, COALESCE(sub4.value2, 66) as value3 FROM
    ( SELECT 1 as key3 ) sub3
    LEFT JOIN
    ( SELECT sub5.key5, COALESCE(sub6.value1, 1) as value2 FROM
        ( SELECT 1 as key5 ) sub5
        LEFT JOIN
        ( SELECT 2 as key6, 42 as value1 ) sub6
        ON sub5.key5 = sub6.key6
    ) sub4
    ON sub4.key5 = sub3.key3
) sub2
ON sub1.key1 = sub2.key3;

-- join.sql:1095
SELECT * FROM
( SELECT 1 as key1 ) sub1
LEFT JOIN
( SELECT sub3.key3, value2, COALESCE(value2, 66) as value3 FROM
    ( SELECT 1 as key3 ) sub3
    LEFT JOIN
    ( SELECT sub5.key5, COALESCE(sub6.value1, 1) as value2 FROM
        ( SELECT 1 as key5 ) sub5
        LEFT JOIN
        ( SELECT 2 as key6, 42 as value1 ) sub6
        ON sub5.key5 = sub6.key6
    ) sub4
    ON sub4.key5 = sub3.key3
) sub2
ON sub1.key1 = sub2.key3;

-- join.sql:1124
SELECT qq, unique1
  FROM
  ( SELECT COALESCE(q1, 0) AS qq FROM int8_tbl a ) AS ss1
  FULL OUTER JOIN
  ( SELECT COALESCE(q2, -1) AS qq FROM int8_tbl b ) AS ss2
  USING (qq)
  INNER JOIN tenk1 c ON qq = unique2;

-- join.sql:1136
create temp table nt1 (
  id int primary key,
  a1 boolean,
  a2 boolean
);

-- join.sql:1141
create temp table nt2 (
  id int primary key,
  nt1_id int,
  b1 boolean,
  b2 boolean,
  foreign key (nt1_id) references nt1(id)
);

-- join.sql:1148
create temp table nt3 (
  id int primary key,
  nt2_id int,
  c1 boolean,
  foreign key (nt2_id) references nt2(id)
);

-- join.sql:1155
insert into nt1 values (1,true,true);

-- join.sql:1156
insert into nt1 values (2,true,false);

-- join.sql:1157
insert into nt1 values (3,false,false);

-- join.sql:1158
insert into nt2 values (1,1,true,true);

-- join.sql:1159
insert into nt2 values (2,2,true,false);

-- join.sql:1160
insert into nt2 values (3,3,false,false);

-- join.sql:1161
insert into nt3 values (1,1,true);

-- join.sql:1162
insert into nt3 values (2,2,false);

-- join.sql:1163
insert into nt3 values (3,3,true);

-- join.sql:1178
select nt3.id
from nt3 as nt3
  left join
    (select nt2.*, (nt2.b1 and ss1.a3) AS b3
     from nt2 as nt2
       left join
         (select nt1.*, (nt1.id is not null) as a3 from nt1) as ss1
         on ss1.id = nt2.nt1_id
    ) as ss2
    on ss2.id = nt3.nt2_id
where nt3.id = 1 and ss2.b3;

-- join.sql:1203
select * from
  int8_tbl t1 left join
  (select q1 as x, 42 as y from int8_tbl t2) ss
  on t1.q2 = ss.x
where
  1 = (select 1 from int8_tbl t3 where ss.y is not null limit 1)
order by 1,2;

-- join.sql:1227
select * from
  int4_tbl as i41,
  lateral
    (select 1 as x from
      (select i41.f1 as lat,
              i42.f1 as loc from
         int8_tbl as i81, int4_tbl as i42) as ss1
      right join int4_tbl as i43 on (i43.f1 > 1)
      where ss1.loc = ss1.lat) as ss2
where i41.f1 > 0;

-- join.sql:1241
select * from int4_tbl a full join int4_tbl b on true;

-- join.sql:1242
select * from int4_tbl a full join int4_tbl b on false;

-- join.sql:1248
create temp table q1 as select 1 as q1;

-- join.sql:1249
create temp table q2 as select 0 as q2;

-- join.sql:1292
select t1.unique2, t1.stringu1, t2.unique1, t2.stringu2 from
  tenk1 t1
  inner join int4_tbl i1
    left join (select v1.x2, v2.y1, 11 AS d1
               from (select 1,0 from onerow) v1(x1,x2)
               left join (select 3,1 from onerow) v2(y1,y2)
               on v1.x1 = v2.y2) subq1
    on (i1.f1 = subq1.x2)
  on (t1.unique2 = subq1.d1)
  left join tenk1 t2
  on (subq1.y1 = t2.unique1)
where t1.unique2 < 42 and t1.stringu1 > t2.stringu2;

-- join.sql:1356
select t1.unique2, t1.stringu1, t2.unique1, t2.stringu2 from
  tenk1 t1
  inner join int4_tbl i1
    left join (select v1.x2, v2.y1, 11 AS d1
               from (values(1,0)) v1(x1,x2)
               left join (values(3,1)) v2(y1,y2)
               on v1.x1 = v2.y2) subq1
    on (i1.f1 = subq1.x2)
  on (t1.unique2 = subq1.d1)
  left join tenk1 t2
  on (subq1.y1 = t2.unique1)
where t1.unique2 < 42 and t1.stringu1 > t2.stringu2;

-- join.sql:1375
select * from
  (select 1 as x) ss1 left join (select 2 as y) ss2 on (true),
  lateral (select ss2.y as z limit 1) ss3;

-- join.sql:1385
select * from (values (1),(2)) v(x)
  left join (select q from (select 7 as q from (select where false) ss1) ss2
             left join (select 8 as z) ss3 on true) ss4 on true;

-- join.sql:1403
create temp table t(i int primary key);

-- join.sql:1422 (the ROLLBACK here undid CREATE TABLE t)
DROP TABLE IF EXISTS t;

-- join.sql:1459
select * from
  (select 0 as z) as t1
  left join
  (select true as a) as t2
  on true,
  lateral (select true as b
           union all
           select a as b) as t3
where b;

-- join.sql:1475
with ctetable as not materialized ( select 1 as f1 )
select * from ctetable c1
where f1 in ( select c3.f1 from ctetable c2 full join ctetable c3 on true );

-- join.sql:1497
create temp table t_append (a int not null, b int);

-- join.sql:1498
insert into t_append values (1, 1);

-- join.sql:1499
insert into t_append values (2, 3);

-- join.sql:1509
select t1.a, s.a from t_append t1
  left join t_append t2 on t1.a = t2.b
  join lateral (
    select t1.a as a union all select t2.a as a
  ) s on true
where s.a is not null;

-- join.sql:1516 (the ROLLBACK here undid CREATE TABLE t_append)
DROP TABLE IF EXISTS t_append;

-- join.sql:1653
select count(*) from
  tenk1 a join tenk1 b on a.unique1 = b.unique2
  left join tenk1 c on a.unique2 = b.unique1 and c.thousand = a.thousand
  join int4_tbl on b.thousand = f1;

-- join.sql:1666
select b.unique1 from
  tenk1 a join tenk1 b on a.unique1 = b.unique2
  left join tenk1 c on b.unique1 = 42 and c.thousand = a.thousand
  join int4_tbl i1 on b.thousand = f1
  right join int4_tbl i2 on i2.f1 = b.tenthous
  order by 1;

-- join.sql:1682
select * from
(
  select unique1, q1, coalesce(unique1, -1) + q1 as fault
  from int8_tbl left join tenk1 on (q2 = unique2)
) ss
where fault = 122
order by fault;

-- join.sql:1696
select * from
(values (1, array[10,20]), (2, array[20,30])) as v1(v1x,v1ys)
left join (values (1, 10), (2, 20)) as v2(v2x,v2y) on v2x = v1x
left join unnest(v1ys) as u1(u1y) on u1y = v2y;

-- join.sql:1710
select q1, unique2, thousand, hundred
  from int8_tbl a left join tenk1 b on q1 = unique2
  where coalesce(thousand,123) = q1 and q1 = coalesce(hundred,123);

-- join.sql:1719
select f1, unique2, case when unique2 is null then f1 else 0 end
  from int4_tbl a left join tenk1 b on f1 = unique2
  where (case when unique2 is null then f1 else 0 end) = 0;

-- join.sql:1732
select a.unique1, b.unique1, c.unique1, coalesce(b.twothousand, a.twothousand)
  from tenk1 a left join tenk1 b on b.thousand = a.unique1                        left join tenk1 c on c.unique2 = coalesce(b.twothousand, a.twothousand)
  where a.unique2 < 10 and coalesce(b.twothousand, a.twothousand) = 44;

-- join.sql:1742
select * from int8_tbl t1 left join int8_tbl t2 on t1.q2 = t2.q1,
  lateral (select * from int8_tbl t3 where t2.q1 = t2.q2) ss;

-- join.sql:1763
select foo1.join_key as foo1_id, foo3.join_key AS foo3_id, bug_field from
  (values (0),(1)) foo1(join_key)
left join
  (select join_key, bug_field from
    (select ss1.join_key, ss1.bug_field from
      (select f1 as join_key, 666 as bug_field from int4_tbl i1) ss1
    ) foo2
   left join
    (select unique2 as join_key from tenk1 i2) ss2
   using (join_key)
  ) foo3
using (join_key);

-- join.sql:1790
select * from
int4_tbl i0 left join
( (select *, 123 as x from int4_tbl i1) ss1
  left join
  (select *, q2 as x from int8_tbl i2) ss2
  using (x)
) ss0
on (i0.f1 = ss0.f1)
order by i0.f1, x;

-- join.sql:1816
select t1.* from
  text_tbl t1
  left join (select *, '***'::text as d1 from int8_tbl i8b1) b1
    left join int8_tbl i8
      left join (select *, null::int as d2 from int8_tbl i8b2) b2
      on (i8.q1 = b2.q1)
    on (b2.d2 = b1.q2)
  on (t1.f1 = b1.d1)
  left join int4_tbl i4
  on (i8.q2 = i4.f1);

-- join.sql:1839
select t1.* from
  text_tbl t1
  left join (select *, '***'::text as d1 from int8_tbl i8b1) b1
    left join int8_tbl i8
      left join (select *, null::int as d2 from int8_tbl i8b2, int4_tbl i4b2) b2
      on (i8.q1 = b2.q1)
    on (b2.d2 = b1.q2)
  on (t1.f1 = b1.d1)
  left join int4_tbl i4
  on (i8.q2 = i4.f1);

-- join.sql:1863
select t1.* from
  text_tbl t1
  left join (select *, '***'::text as d1 from int8_tbl i8b1) b1
    left join int8_tbl i8
      left join (select *, null::int as d2 from int8_tbl i8b2, int4_tbl i4b2
                 where q1 = f1) b2
      on (i8.q1 = b2.q1)
    on (b2.d2 = b1.q2)
  on (t1.f1 = b1.d1)
  left join int4_tbl i4
  on (i8.q2 = i4.f1);

-- join.sql:1885
select * from
  text_tbl t1
  inner join int8_tbl i8
  on i8.q2 = 456
  right join text_tbl t2
  on t1.f1 = 'doh!'
  left join int4_tbl i4
  on i8.q1 = i4.f1;

-- join.sql:1927
select * from
  text_tbl t1
  left join int8_tbl i8
  on i8.q2 = 123,
  lateral (select i8.q1, t2.f1 from text_tbl t2 limit 1) as ss
where t1.f1 = ss.f1;

-- join.sql:1943
select * from
  text_tbl t1
  left join int8_tbl i8
  on i8.q2 = 123,
  lateral (select i8.q1, t2.f1 from text_tbl t2 limit 1) as ss1,
  lateral (select ss1.* from text_tbl t3 limit 1) as ss2
where t1.f1 = ss2.f1;

-- join.sql:1960
select 1 from
  text_tbl as tt1
  inner join text_tbl as tt2 on (tt1.f1 = 'foo')
  left join text_tbl as tt3 on (tt3.f1 = 'foo')
  left join text_tbl as tt4 on (tt3.f1 = tt4.f1),
  lateral (select tt4.f1 as c0 from text_tbl as tt5 limit 1) as ss1
where tt1.f1 = ss1.c0;

-- join.sql:1977
select 1 from
  int4_tbl as i4
  inner join
    ((select 42 as n from int4_tbl x1 left join int8_tbl x2 on f1 = q1) as ss1
     right join (select 1 as z) as ss2 on true)
  on false,
  lateral (select i4.f1, ss1.n from int8_tbl as i8 limit 1) as ss3;

-- join.sql:1991
create temp table t (a int unique);

-- join.sql:2005 (the ROLLBACK here undid CREATE TABLE t)
DROP TABLE IF EXISTS t;

-- join.sql:2022
select ss2.* from
  int4_tbl i41
  left join int8_tbl i8
    join (select i42.f1 as c1, i43.f1 as c2, 42 as c3
          from int4_tbl i42, int4_tbl i43) ss1
    on i8.q1 = ss1.c2
  on i41.f1 = ss1.c1,
  lateral (select i41.*, i8.*, ss1.* from text_tbl limit 1) ss2
where ss1.c2 = 0;

-- join.sql:2043
select * from
  (select 1 as id) as xx
  left join
    (tenk1 as a1 full join (select 1 as id) as yy on (a1.unique1 = yy.id))
  on (xx.id = coalesce(yy.id));

-- join.sql:2072
select a.q2, b.q1
  from int8_tbl a left join int8_tbl b on a.q2 = coalesce(b.q1, 1)
  where coalesce(b.q1, 1) > 0;

-- join.sql:2101
select a.unique1, b.unique2
  from onek a full join onek b on a.unique1 = b.unique2
  where a.unique1 = 42;

-- join.sql:2110
select a.unique1, b.unique2
  from onek a full join onek b on a.unique1 = b.unique2
  where b.unique2 = 43;

-- join.sql:2119
select a.unique1, b.unique2
  from onek a full join onek b on a.unique1 = b.unique2
  where a.unique1 = 42 and b.unique2 = 42;

-- join.sql:2134
select * from
  (select * from int8_tbl i81 join (values(123,2)) v(v1,v2) on q2=v1) ss1
full join
  (select * from (values(456,2)) w(v1,v2) join int8_tbl i82 on q2=v1) ss2
on true;

-- join.sql:2146
CREATE TEMP TABLE a (id int PRIMARY KEY, b_id int);

-- join.sql:2147
CREATE TEMP TABLE b (id int PRIMARY KEY, c_id int);

-- join.sql:2148
CREATE TEMP TABLE c (id int PRIMARY KEY);

-- join.sql:2149
CREATE TEMP TABLE d (a int, b int);

-- join.sql:2150
CREATE TEMP TABLE e (id1 int, id2 int, PRIMARY KEY(id1, id2));

-- join.sql:2151
INSERT INTO a VALUES (0, 0), (1, NULL);

-- join.sql:2152
INSERT INTO b VALUES (0, 0), (1, NULL);

-- join.sql:2153
INSERT INTO c VALUES (0), (1);

-- join.sql:2154
INSERT INTO d VALUES (1,3), (2,2), (3,1);

-- join.sql:2155
INSERT INTO e VALUES (0,0), (2,2), (3,1);

-- join.sql:2374 (the ROLLBACK here undid CREATE TABLE a)
DROP TABLE IF EXISTS a;

-- join.sql:2374 (the ROLLBACK here undid CREATE TABLE b)
DROP TABLE IF EXISTS b;

-- join.sql:2374 (the ROLLBACK here undid CREATE TABLE c)
DROP TABLE IF EXISTS c;

-- join.sql:2374 (the ROLLBACK here undid CREATE TABLE d)
DROP TABLE IF EXISTS d;

-- join.sql:2374 (the ROLLBACK here undid CREATE TABLE e)
DROP TABLE IF EXISTS e;

-- join.sql:2376
create temp table parent (k int primary key, pd int);

-- join.sql:2377
create temp table child (k int unique, cd int);

-- join.sql:2378
insert into parent values (1, 10), (2, 20), (3, 30);

-- join.sql:2379
insert into child values (1, 100), (4, 400);

-- join.sql:2382
select p.* from parent p left join child c on (p.k = c.k);

-- join.sql:2387
select p.*, linked from parent p
  left join (select c.*, true as linked from child c) as ss
  on (p.k = ss.k);

-- join.sql:2396
select p.* from
  parent p left join child c on (p.k = c.k)
  where p.k = 1 and p.k = 2;

-- join.sql:2404
select p.* from
  (parent p left join child c on (p.k = c.k)) join parent x on p.k = x.k
  where p.k = 1 and p.k = 2;

-- join.sql:2415
CREATE TEMP TABLE a (id int PRIMARY KEY);

-- join.sql:2416
CREATE TEMP TABLE b (id int PRIMARY KEY, a_id int);

-- join.sql:2417
INSERT INTO a VALUES (0), (1);

-- join.sql:2418
INSERT INTO b VALUES (0, 0), (1, NULL);

-- join.sql:2420
SELECT * FROM b LEFT JOIN a ON (b.a_id = a.id) WHERE (a.id IS NULL OR a.id > 0);

-- join.sql:2421
SELECT b.* FROM b LEFT JOIN a ON (b.a_id = a.id) WHERE (a.id IS NULL OR a.id > 0);

-- join.sql:2423 (the ROLLBACK here undid CREATE TABLE a)
DROP TABLE IF EXISTS a;

-- join.sql:2423 (the ROLLBACK here undid CREATE TABLE b)
DROP TABLE IF EXISTS b;

-- join.sql:2428
create temp table innertab (id int8 primary key, dat1 int8);

-- join.sql:2429
insert into innertab values(123, 42);

-- join.sql:2431
SELECT * FROM
    (SELECT 1 AS x) ss1
  LEFT JOIN
    (SELECT q1, q2, COALESCE(dat1, q1) AS y
     FROM int8_tbl LEFT JOIN innertab ON q2 = id) ss2
  ON true;

-- join.sql:2461 (the ROLLBACK here undid CREATE TABLE innertab)
DROP TABLE IF EXISTS innertab;

-- join.sql:2466
create temp table uniquetbl (f1 text unique);

-- join.sql:2489
select t0.*
from
 text_tbl t0
 left join
   (select case t1.ten when 0 then 'doh!'::text else null::text end as case1,
           t1.stringu2
     from tenk1 t1
     join int4_tbl i4 ON i4.f1 = t1.unique2
     left join uniquetbl u1 ON u1.f1 = t1.string4) ss
  on t0.f1 = ss.case1
where ss.stringu2 !~* ss.case1;

-- join.sql:2501 (the ROLLBACK here undid CREATE TABLE uniquetbl)
DROP TABLE IF EXISTS uniquetbl;

-- join.sql:2506
create temp table t (a int unique);

-- join.sql:2507
insert into t values (1);

-- join.sql:2517
select 1
from t t1
  left join (select 2 as c
             from t t2 left join t t3 on t2.a = t3.a) s
    on true
where t1.a = s.c;

-- join.sql:2524 (the ROLLBACK here undid CREATE TABLE t)
DROP TABLE IF EXISTS t;

-- join.sql:2530
create temp table t (a int unique, b int);

-- join.sql:2531
insert into t values (1, 2);

-- join.sql:2542
select t1.a from t t1
  left join t t2 on t1.a = t2.a
       join t t3 on true
where exists (select 1 from t t4
                join t t5 on t4.b = t5.b
                join t t6 on t5.b = t6.b
              where t1.a = t4.a and t3.a = t5.a and t4.a = 1);

-- join.sql:2550 (the ROLLBACK here undid CREATE TABLE t)
DROP TABLE IF EXISTS t;

-- join.sql:2556
create temp table t (a int, b int);

-- join.sql:2557
insert into t values (1, 2);

-- join.sql:2563
select * from t t1, t t2 where exists
  (select 1 from t t3 where t1.a = t3.a and t2.b = t3.b and t3.a = 1 and t3.b = 2);

-- join.sql:2566 (the ROLLBACK here undid CREATE TABLE t)
DROP TABLE IF EXISTS t;

-- join.sql:2592
create temp table t (a int unique, b int);

-- join.sql:2593
insert into t values (1,1), (2,2);

-- join.sql:2613
select t1.a, s.*
from t t1
  left join lateral (select t2.a, coalesce(t1.a, 1) as c
                     from t t2 left join t t3 on t2.a = t3.a) s
  on true
  left join t t4 on true
where s.a < s.c;

-- join.sql:2621 (the ROLLBACK here undid CREATE TABLE t)
DROP TABLE IF EXISTS t;

-- join.sql:2632
select i8.*, ss.v, t.unique2
  from int8_tbl i8
    left join int4_tbl i4 on i4.f1 = 1
    left join lateral (select i4.f1 + 1 as v) as ss on true
    left join tenk1 t on t.unique2 = ss.v
where q2 = 456;

-- join.sql:2657
select * from
  int8_tbl x join (int4_tbl x cross join int4_tbl y) j on q1 = f1;

-- join.sql:2659
select * from
  int8_tbl x join (int4_tbl x cross join int4_tbl y) j on q1 = y.f1;

-- join.sql:2661
select * from
  int8_tbl x join (int4_tbl x cross join int4_tbl y(ff)) j on q1 = f1;

-- join.sql:2672 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE sj (a int unique, b int, c int unique);

-- join.sql:2673
insert into sj values (1, null, 2), (null, 2, null), (2, 1, 1);

-- join.sql:2679
select p.* from sj p, sj q where q.a = p.a and q.b = q.a - 1;

-- join.sql:2687
select * from sj p
where exists (select * from sj q
              where q.a = p.a and q.b < 10);

-- join.sql:2798
INSERT INTO sj VALUES (3, 1, 3);

-- join.sql:2804
SELECT * FROM sj j1, sj j2 WHERE j1.b = j2.b AND j1.a = 2 AND j2.a = 3;

-- join.sql:2810
SELECT * FROM sj j1, sj j2 WHERE j1.b = j2.b AND j1.a = 2 AND j2.a = 2;

-- join.sql:2828
SELECT * FROM sj j1, sj j2 WHERE j1.b = j2.b AND j1.a = 1 AND j2.a = 1;

-- join.sql:2834
SELECT * FROM sj j1, sj j2 WHERE j1.b = j2.b AND 1 = j1.a AND j2.a = 1;

-- join.sql:2842
SELECT t4.*
FROM (SELECT t1.*, t2.a AS a1 FROM sj t1, sj t2 WHERE t1.b = t2.b) AS t3
JOIN sj t4 ON (t4.a = t3.a) WHERE t3.a1 = 42;

-- join.sql:2912 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE tab_with_flag ( id INT PRIMARY KEY, is_flag SMALLINT);

-- join.sql:2920
DROP TABLE tab_with_flag;

-- join.sql:2951 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE sk (a int, b int);

-- join.sql:2965 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE emp1 (id SERIAL PRIMARY KEY NOT NULL, code int);

-- join.sql:3026 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE tbl_phv(x int, y int PRIMARY KEY);

-- join.sql:3028
INSERT INTO tbl_phv (x, y)
  SELECT gs, gs FROM generate_series(1,100) AS gs;

-- join.sql:3037
DROP TABLE IF EXISTS tbl_phv;

-- join.sql:3057
INSERT INTO emp1 VALUES (1, 1), (2, 1);

-- join.sql:3083
select 1 from emp1 full join
    (select * from emp1 t1 join
        emp1 t2 join emp1 t3 on t2.id = t3.id
        on true
    where false) s on true
where false;

-- join.sql:3096
select * from emp1 t1 where exists (select * from emp1 t2
                                    where t2.id = t1.code and t2.code > 0);

-- join.sql:3102 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE sl(a int, b int, c int);

-- join.sql:3142 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE sj_t1 (id serial, a int);

-- join.sql:3143 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE sj_t2 (id serial, a int);

-- join.sql:3144 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE sj_t3 (id serial, a int);

-- join.sql:3145 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE sj_t4 (id serial, a int);

-- join.sql:3184
select t1.uunique1 from
  tenk1 t1 join tenk2 t2 on t1.two = t2.two;

-- join.sql:3186
select t2.uunique1 from
  tenk1 t1 join tenk2 t2 on t1.two = t2.two;

-- join.sql:3188
select uunique1 from
  tenk1 t1 join tenk2 t2 on t1.two = t2.two;

-- join.sql:3213
select unique2, x.*
from tenk1 a, lateral (select * from int4_tbl b where f1 = a.unique1) x;

-- join.sql:3218
select unique2, x.*
from int4_tbl x, lateral (select unique2 from tenk1 where f1 = unique1) ss;

-- join.sql:3226
select unique2, x.*
from int4_tbl x left join lateral (select unique1, unique2 from tenk1 where f1 = unique1) ss on true;

-- join.sql:3234
select *, (select r from (select q1 as q2) x, (select q2 as r) y) from int8_tbl;

-- join.sql:3235
select *, (select r from (select q1 as q2) x, lateral (select q2 as r) y) from int8_tbl;

-- join.sql:3238
select count(*) from tenk1 a, lateral generate_series(1,two) g;

-- join.sql:3252
select * from generate_series(100,200) g,
  lateral (select * from int8_tbl a where g = q1 union all
           select * from int8_tbl b where g = q2) ss;

-- join.sql:3260
select count(*) from tenk1 a,
  tenk1 b join lateral (values(a.unique1)) ss(x) on b.unique2 = ss.x;

-- join.sql:3267
select count(*) from tenk1 a,
  tenk1 b join lateral (values(a.unique1),(-1)) ss(x) on b.unique2 = ss.x;

-- join.sql:3276
select * from int8_tbl a,
  int8_tbl x left join lateral (select a.q1 from int4_tbl y) ss(z)
    on x.q2 = ss.z
  order by a.q1, a.q2, x.q1, x.q2, ss.z;

-- join.sql:3282
select * from (select f1/2 as x from int4_tbl) ss1 join int4_tbl i4 on x = f1,
  lateral (select x) ss2(y);

-- join.sql:3284
select * from (select f1 as x from int4_tbl) ss1 join int4_tbl i4 on x = f1,
  lateral (values(x)) ss2(y);

-- join.sql:3286
select * from ((select f1/2 as x from int4_tbl) ss1 join int4_tbl i4 on x = f1) j,
  lateral (select x) ss2(y);

-- join.sql:3290
select * from (values(1)) x(lb),
  lateral generate_series(lb,4) x4;

-- join.sql:3292
select * from (select f1/1000000000 from int4_tbl) x(lb),
  lateral generate_series(lb,4) x4;

-- join.sql:3294
select * from (values(1)) x(lb),
  lateral (values(lb)) y(lbcopy);

-- join.sql:3296
select * from (values(1)) x(lb),
  lateral (select lb from int4_tbl) y(lbcopy);

-- join.sql:3298
select * from
  int8_tbl x left join (select q1,coalesce(q2,0) q2 from int8_tbl) y on x.q2 = y.q1,
  lateral (values(x.q1,y.q1,y.q2)) v(xq1,yq1,yq2);

-- join.sql:3301
select * from
  int8_tbl x left join (select q1,coalesce(q2,0) q2 from int8_tbl) y on x.q2 = y.q1,
  lateral (select x.q1,y.q1,y.q2) v(xq1,yq1,yq2);

-- join.sql:3304
select x.* from
  int8_tbl x left join (select q1,coalesce(q2,0) q2 from int8_tbl) y on x.q2 = y.q1,
  lateral (select x.q1,y.q1,y.q2) v(xq1,yq1,yq2);

-- join.sql:3307
select v.* from
  (int8_tbl x left join (select q1,coalesce(q2,0) q2 from int8_tbl) y on x.q2 = y.q1)
  left join int4_tbl z on z.f1 = x.q2,
  lateral (select x.q1,y.q1 union all select x.q2,y.q2) v(vx,vy);

-- join.sql:3311
select v.* from
  (int8_tbl x left join (select q1,(select coalesce(q2,0)) q2 from int8_tbl) y on x.q2 = y.q1)
  left join int4_tbl z on z.f1 = x.q2,
  lateral (select x.q1,y.q1 union all select x.q2,y.q2) v(vx,vy);

-- join.sql:3315
select v.* from
  (int8_tbl x left join (select q1,(select coalesce(q2,0)) q2 from int8_tbl) y on x.q2 = y.q1)
  left join int4_tbl z on z.f1 = x.q2,
  lateral (select x.q1,y.q1 from onerow union all select x.q2,y.q2 from onerow) v(vx,vy);

-- join.sql:3324
select * from
  int8_tbl a left join
  lateral (select *, a.q2 as x from int8_tbl b) ss on a.q2 = ss.q1;

-- join.sql:3331
select * from
  int8_tbl a left join
  lateral (select *, coalesce(a.q2, 42) as x from int8_tbl b) ss on a.q2 = ss.q1;

-- join.sql:3340
select * from int4_tbl i left join
  lateral (select * from int2_tbl j where i.f1 = j.f1) k on true;

-- join.sql:3345
select * from int4_tbl i left join
  lateral (select coalesce(i) from int2_tbl j where i.f1 = j.f1) k on true;

-- join.sql:3352
select * from int4_tbl a,
  lateral (
    select * from int4_tbl b left join int8_tbl c on (b.f1 = q1 and a.f1 = q2)
  ) ss;

-- join.sql:3364
select * from
  int8_tbl a left join lateral
  (select b.q1 as bq1, c.q1 as cq1, least(a.q1,b.q1,c.q1) from
   int8_tbl b cross join int8_tbl c) ss
  on a.q2 = ss.bq1;

-- join.sql:3388
select * from
  (select 0 as val0) as ss0
  left join (select 1 as val) as ss1 on true
  left join lateral (select ss1.val as val_filtered where false) as ss2 on true;

-- join.sql:3429
select * from
  ((select 2 as v) union all (select 3 as v)) as q1
  cross join lateral
  ((select * from
      ((select 4 as v) union all (select 5 as v)) as q3)
   union all
   (select q1.v)
  ) as q2;

-- join.sql:3439
SELECT * FROM (int8_tbl i cross join int4_tbl j) ss(a,b,c,d);

-- join.sql:3448
select * from
  (values (0,9998), (1,1000)) v(id,x),
  lateral (select f1 from int4_tbl
           where f1 = any (select unique1 from tenk1
                           where unique2 = v.x offset 0)) ss;

-- join.sql:3476
select f1,g from int4_tbl a, (select f1 as g) ss;

-- join.sql:3477
select f1,g from int4_tbl a, (select a.f1 as g) ss;

-- join.sql:3478
select f1,g from int4_tbl a cross join (select f1 as g) ss;

-- join.sql:3479
select f1,g from int4_tbl a cross join (select a.f1 as g) ss;

-- join.sql:3481
select f1,g from int4_tbl a right join lateral generate_series(0, a.f1) g on true;

-- join.sql:3482
select f1,g from int4_tbl a full join lateral generate_series(0, a.f1) g on true;

-- join.sql:3484
select * from
  int8_tbl x cross join (int4_tbl x cross join lateral (select x.f1) ss);

-- join.sql:3487
select 1 from tenk1 a, lateral (select max(a.unique1) from int4_tbl b) ss;

-- join.sql:3491
create temp table xx1 as select f1 as x1, -f1 as x2 from int4_tbl;

-- join.sql:3515 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE join_ut1 (a int, b int, c varchar);

-- join.sql:3516
insert into join_ut1 values (101, 101, 'y'), (2, 2, 'z');

-- join.sql:3528
drop table join_ut1;

-- join.sql:3536 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE fkest (x integer, x10 integer, x10b integer, x100 integer);

-- join.sql:3537
insert into fkest select x, x/10, x/10, x/100 from generate_series(1,1000) x;

-- join.sql:3556 (the ROLLBACK here undid CREATE TABLE fkest)
DROP TABLE IF EXISTS fkest;

-- join.sql:3564 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE fkest (a int, b int, c int unique, primary key(a,b));

-- join.sql:3565 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE fkest1 (a int, b int, primary key(a,b));

-- join.sql:3567
insert into fkest select x/10, x%10, x from generate_series(1,1000) x;

-- join.sql:3568
insert into fkest1 select x/10, x%10 from generate_series(1,1000) x;

-- join.sql:3584 (the ROLLBACK here undid CREATE TABLE fkest)
DROP TABLE IF EXISTS fkest;

-- join.sql:3584 (the ROLLBACK here undid CREATE TABLE fkest1)
DROP TABLE IF EXISTS fkest1;

-- join.sql:3590 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE j1 (id int primary key);

-- join.sql:3591 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE j2 (id int primary key);

-- join.sql:3592 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE j3 (id int);

-- join.sql:3594
insert into j1 values(1),(2),(3);

-- join.sql:3595
insert into j2 values(1),(2),(3);

-- join.sql:3596
insert into j3 values(1),(1);

-- join.sql:3644
drop table j1;

-- join.sql:3645
drop table j2;

-- join.sql:3646
drop table j3;

-- join.sql:3650 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE j1 (id1 int, id2 int, primary key(id1,id2));

-- join.sql:3651 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE j2 (id1 int, id2 int, primary key(id1,id2));

-- join.sql:3652 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE j3 (id1 int, id2 int, primary key(id1,id2));

-- join.sql:3654
insert into j1 values(1,1),(1,2);

-- join.sql:3655
insert into j2 values(1,1);

-- join.sql:3656
insert into j3 values(1,1);

-- join.sql:3705
insert into j2 values(1,2);

-- join.sql:3712
select * from j1
inner join j2 on j1.id1 = j2.id1 and j1.id2 = j2.id2
where j1.id1 % 1000 = 1 and j2.id1 % 1000 = 1;

-- join.sql:3721
select * from j1
inner join j2 on j1.id1 = j2.id1 and j1.id2 = j2.id2
where j1.id1 % 1000 = 1 and j2.id1 % 1000 = 1 and j2.id1 = any (array[1]);

-- join.sql:3730
select * from j1
inner join j2 on j1.id1 = j2.id1 and j1.id2 = j2.id2
where j1.id1 % 1000 = 1 and j2.id1 % 1000 = 1 and j2.id1 >= any (array[1,5]);

-- join.sql:3738
drop table j1;

-- join.sql:3739
drop table j2;

-- join.sql:3740
drop table j3;

-- join.sql:3751 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE j3 as select unique1, tenthous from onek;

-- join.sql:3762
drop table j3;

-- join.sql:3791
CREATE TEMP TABLE rescan_bhs (a INT);

-- join.sql:3792
INSERT INTO rescan_bhs VALUES (1), (2);

-- join.sql:3798
SELECT * FROM rescan_bhs t1 LEFT JOIN rescan_bhs t2 ON t1.a IN
  (SELECT a FROM rescan_bhs t3 WHERE t2.a > 1);

-- join.sql:3805 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE group_tbl (a INT, b INT);

-- join.sql:3806
INSERT INTO group_tbl SELECT 1, 1;

-- join.sql:3815
DROP TABLE group_tbl;

-- join.sql:3823
SELECT t1.unique1 FROM tenk1 t1 LEFT JOIN
  (SELECT *, 42 AS phv FROM tenk1 t2) ss ON t1.unique2 = ss.unique2
WHERE ss.unique1 = ss.phv AND t1.unique1 < 100;

-- join.sql:3835
SELECT COUNT(*) FROM tenk1 t1, tenk1 t2
WHERE t2.thousand = t1.tenthous OR t2.thousand = t1.unique1 OR t2.thousand = t1.unique2;

-- join.sql:3841
SELECT COUNT(*) FROM onek t1 LEFT JOIN tenk1 t2
    ON (t2.thousand = t1.tenthous OR t2.thousand = t1.thousand);
