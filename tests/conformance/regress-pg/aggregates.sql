-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/aggregates.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- aggregates.sql:12 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE aggtest (
	a 			int2,
	b			float4
);

-- aggregates.sql:18 (COPY of data/agg.data as INSERT)
INSERT INTO aggtest VALUES
  (56, 7.8),
  (100, 99.097),
  (0, 0.09561),
  (42, 324.78);

-- aggregates.sql:23
SELECT avg(four) AS avg_1 FROM onek;

-- aggregates.sql:25
SELECT avg(a) AS avg_32 FROM aggtest WHERE a < 100;

-- aggregates.sql:27
SELECT any_value(v) FROM (VALUES (1), (2), (3)) AS v (v);

-- aggregates.sql:28
SELECT any_value(v) FROM (VALUES (NULL)) AS v (v);

-- aggregates.sql:29
SELECT any_value(v) FROM (VALUES (NULL), (1), (2)) AS v (v);

-- aggregates.sql:30
SELECT any_value(v) FROM (VALUES (array['hello', 'world'])) AS v (v);

-- aggregates.sql:35
SELECT avg(b)::numeric(10,3) AS avg_107_943 FROM aggtest;

-- aggregates.sql:40
SELECT sum(four) AS sum_1500 FROM onek;

-- aggregates.sql:41
SELECT sum(a) AS sum_198 FROM aggtest;

-- aggregates.sql:42
SELECT sum(b) AS avg_431_773 FROM aggtest;

-- aggregates.sql:45
SELECT max(four) AS max_3 FROM onek;

-- aggregates.sql:46
SELECT max(a) AS max_100 FROM aggtest;

-- aggregates.sql:47
SELECT max(aggtest.b) AS max_324_78 FROM aggtest;

-- aggregates.sql:50
SELECT stddev_pop(b) FROM aggtest;

-- aggregates.sql:51
SELECT stddev_samp(b) FROM aggtest;

-- aggregates.sql:52
SELECT var_pop(b) FROM aggtest;

-- aggregates.sql:53
SELECT var_samp(b) FROM aggtest;

-- aggregates.sql:55
SELECT stddev_pop(b::numeric) FROM aggtest;

-- aggregates.sql:56
SELECT stddev_samp(b::numeric) FROM aggtest;

-- aggregates.sql:57
SELECT var_pop(b::numeric) FROM aggtest;

-- aggregates.sql:58
SELECT var_samp(b::numeric) FROM aggtest;

-- aggregates.sql:62
SELECT var_pop(1.0::float8), var_samp(2.0::float8);

-- aggregates.sql:63
SELECT stddev_pop(3.0::float8), stddev_samp(4.0::float8);

-- aggregates.sql:64
SELECT var_pop('inf'::float8), var_samp('inf'::float8);

-- aggregates.sql:65
SELECT stddev_pop('inf'::float8), stddev_samp('inf'::float8);

-- aggregates.sql:66
SELECT var_pop('nan'::float8), var_samp('nan'::float8);

-- aggregates.sql:67
SELECT stddev_pop('nan'::float8), stddev_samp('nan'::float8);

-- aggregates.sql:68
SELECT var_pop(1.0::float4), var_samp(2.0::float4);

-- aggregates.sql:69
SELECT stddev_pop(3.0::float4), stddev_samp(4.0::float4);

-- aggregates.sql:70
SELECT var_pop('inf'::float4), var_samp('inf'::float4);

-- aggregates.sql:71
SELECT stddev_pop('inf'::float4), stddev_samp('inf'::float4);

-- aggregates.sql:72
SELECT var_pop('nan'::float4), var_samp('nan'::float4);

-- aggregates.sql:73
SELECT stddev_pop('nan'::float4), stddev_samp('nan'::float4);

-- aggregates.sql:74
SELECT var_pop(1.0::numeric), var_samp(2.0::numeric);

-- aggregates.sql:75
SELECT stddev_pop(3.0::numeric), stddev_samp(4.0::numeric);

-- aggregates.sql:76
SELECT var_pop('inf'::numeric), var_samp('inf'::numeric);

-- aggregates.sql:77
SELECT stddev_pop('inf'::numeric), stddev_samp('inf'::numeric);

-- aggregates.sql:78
SELECT var_pop('nan'::numeric), var_samp('nan'::numeric);

-- aggregates.sql:79
SELECT stddev_pop('nan'::numeric), stddev_samp('nan'::numeric);

-- aggregates.sql:82
SELECT max(row(a,b)) FROM aggtest;

-- aggregates.sql:83
SELECT max(row(b,a)) FROM aggtest;

-- aggregates.sql:84
SELECT min(row(a,b)) FROM aggtest;

-- aggregates.sql:85
SELECT min(row(b,a)) FROM aggtest;

-- aggregates.sql:88
select sum(null::int4) from generate_series(1,3);

-- aggregates.sql:89
select sum(null::int8) from generate_series(1,3);

-- aggregates.sql:90
select sum(null::numeric) from generate_series(1,3);

-- aggregates.sql:91
select sum(null::float8) from generate_series(1,3);

-- aggregates.sql:92
select avg(null::int4) from generate_series(1,3);

-- aggregates.sql:93
select avg(null::int8) from generate_series(1,3);

-- aggregates.sql:94
select avg(null::numeric) from generate_series(1,3);

-- aggregates.sql:95
select avg(null::float8) from generate_series(1,3);

-- aggregates.sql:96
select sum('NaN'::numeric) from generate_series(1,3);

-- aggregates.sql:97
select avg('NaN'::numeric) from generate_series(1,3);

-- aggregates.sql:100
SELECT sum(x::float8), avg(x::float8), var_pop(x::float8)
FROM (VALUES ('1'), ('infinity')) v(x);

-- aggregates.sql:102
SELECT sum(x::float8), avg(x::float8), var_pop(x::float8)
FROM (VALUES ('infinity'), ('1')) v(x);

-- aggregates.sql:104
SELECT sum(x::float8), avg(x::float8), var_pop(x::float8)
FROM (VALUES ('infinity'), ('infinity')) v(x);

-- aggregates.sql:106
SELECT sum(x::float8), avg(x::float8), var_pop(x::float8)
FROM (VALUES ('-infinity'), ('infinity')) v(x);

-- aggregates.sql:108
SELECT sum(x::float8), avg(x::float8), var_pop(x::float8)
FROM (VALUES ('-infinity'), ('-infinity')) v(x);

-- aggregates.sql:110
SELECT sum(x::numeric), avg(x::numeric), var_pop(x::numeric)
FROM (VALUES ('1'), ('infinity')) v(x);

-- aggregates.sql:112
SELECT sum(x::numeric), avg(x::numeric), var_pop(x::numeric)
FROM (VALUES ('infinity'), ('1')) v(x);

-- aggregates.sql:114
SELECT sum(x::numeric), avg(x::numeric), var_pop(x::numeric)
FROM (VALUES ('infinity'), ('infinity')) v(x);

-- aggregates.sql:116
SELECT sum(x::numeric), avg(x::numeric), var_pop(x::numeric)
FROM (VALUES ('-infinity'), ('infinity')) v(x);

-- aggregates.sql:118
SELECT sum(x::numeric), avg(x::numeric), var_pop(x::numeric)
FROM (VALUES ('-infinity'), ('-infinity')) v(x);

-- aggregates.sql:122
SELECT avg(x::float8), var_pop(x::float8)
FROM (VALUES (100000003), (100000004), (100000006), (100000007)) v(x);

-- aggregates.sql:124
SELECT avg(x::float8), var_pop(x::float8)
FROM (VALUES (7000000000005), (7000000000007)) v(x);

-- aggregates.sql:128
SELECT regr_count(b, a) FROM aggtest;

-- aggregates.sql:129
SELECT regr_sxx(b, a) FROM aggtest;

-- aggregates.sql:130
SELECT regr_syy(b, a) FROM aggtest;

-- aggregates.sql:131
SELECT regr_sxy(b, a) FROM aggtest;

-- aggregates.sql:132
SELECT regr_avgx(b, a), regr_avgy(b, a) FROM aggtest;

-- aggregates.sql:133
SELECT regr_r2(b, a) FROM aggtest;

-- aggregates.sql:134
SELECT regr_slope(b, a), regr_intercept(b, a) FROM aggtest;

-- aggregates.sql:135
SELECT covar_pop(b, a), covar_samp(b, a) FROM aggtest;

-- aggregates.sql:136
SELECT corr(b, a) FROM aggtest;

-- aggregates.sql:139
SELECT covar_pop(1::float8,2::float8), covar_samp(3::float8,4::float8);

-- aggregates.sql:140
SELECT covar_pop(1::float8,'inf'::float8), covar_samp(3::float8,'inf'::float8);

-- aggregates.sql:141
SELECT covar_pop(1::float8,'nan'::float8), covar_samp(3::float8,'nan'::float8);

-- aggregates.sql:144 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE regr_test (x float8, y float8);

-- aggregates.sql:145
INSERT INTO regr_test VALUES (10,150),(20,250),(30,350),(80,540),(100,200);

-- aggregates.sql:146
SELECT count(*), sum(x), regr_sxx(y,x), sum(y),regr_syy(y,x), regr_sxy(y,x)
FROM regr_test WHERE x IN (10,20,30,80);

-- aggregates.sql:148
SELECT count(*), sum(x), regr_sxx(y,x), sum(y),regr_syy(y,x), regr_sxy(y,x)
FROM regr_test;

-- aggregates.sql:150
SELECT float8_accum('{4,140,2900}'::float8[], 100);

-- aggregates.sql:151
SELECT float8_regr_accum('{4,140,2900,1290,83075,15050}'::float8[], 200, 100);

-- aggregates.sql:152
SELECT count(*), sum(x), regr_sxx(y,x), sum(y),regr_syy(y,x), regr_sxy(y,x)
FROM regr_test WHERE x IN (10,20,30);

-- aggregates.sql:154
SELECT count(*), sum(x), regr_sxx(y,x), sum(y),regr_syy(y,x), regr_sxy(y,x)
FROM regr_test WHERE x IN (80,100);

-- aggregates.sql:156
SELECT float8_combine('{3,60,200}'::float8[], '{0,0,0}'::float8[]);

-- aggregates.sql:157
SELECT float8_combine('{0,0,0}'::float8[], '{2,180,200}'::float8[]);

-- aggregates.sql:158
SELECT float8_combine('{3,60,200}'::float8[], '{2,180,200}'::float8[]);

-- aggregates.sql:159
SELECT float8_regr_combine('{3,60,200,750,20000,2000}'::float8[],
                           '{0,0,0,0,0,0}'::float8[]);

-- aggregates.sql:161
SELECT float8_regr_combine('{0,0,0,0,0,0}'::float8[],
                           '{2,180,200,740,57800,-3400}'::float8[]);

-- aggregates.sql:163
SELECT float8_regr_combine('{3,60,200,750,20000,2000}'::float8[],
                           '{2,180,200,740,57800,-3400}'::float8[]);

-- aggregates.sql:165
DROP TABLE regr_test;

-- aggregates.sql:168
SELECT count(four) AS cnt_1000 FROM onek;

-- aggregates.sql:169
SELECT count(DISTINCT four) AS cnt_4 FROM onek;

-- aggregates.sql:171
select ten, count(*), sum(four) from onek
group by ten order by ten;

-- aggregates.sql:174
select ten, count(four), sum(DISTINCT four) from onek
group by ten order by ten;

-- aggregates.sql:188
select ten, sum(distinct four) from onek a
group by ten
having exists (select 1 from onek b where sum(distinct a.four) = b.four);

-- aggregates.sql:193
select ten, sum(distinct four) from onek a
group by ten
having exists (select 1 from onek b
               where sum(distinct a.four + b.four) = b.four);

-- aggregates.sql:200
select
  (select max((select i.unique2 from tenk1 i where i.unique1 = o.unique1)))
from tenk1 o;

-- aggregates.sql:212
select s1, s2, sm
from generate_series(1, 3) s1,
     lateral (select s2, sum(s1 + s2) sm
              from generate_series(1, 3) s2 group by s2) ss
order by 1, 2;

-- aggregates.sql:222
select array(select sum(x+y) s
            from generate_series(1,3) y group by y order by s)
  from generate_series(1,3) x;

-- aggregates.sql:229
CREATE TEMPORARY TABLE bitwise_test(
  i2 INT2,
  i4 INT4,
  i8 INT8,
  i INTEGER,
  x INT2,
  y BIT(4)
);

-- aggregates.sql:239
SELECT
  BIT_AND(i2) AS "?",
  BIT_OR(i4)  AS "?",
  BIT_XOR(i8) AS "?"
FROM bitwise_test;

-- aggregates.sql:245 (inline COPY data as INSERT)
INSERT INTO bitwise_test VALUES
  (1, 1, 1, 1, 1, 'B0101'),
  (3, 3, 3, NULL, 2, 'B0100'),
  (7, 7, 7, 3, 4, 'B1100');

-- aggregates.sql:251
SELECT
  BIT_AND(i2) AS "1",
  BIT_AND(i4) AS "1",
  BIT_AND(i8) AS "1",
  BIT_AND(i)  AS "?",
  BIT_AND(x)  AS "0",
  BIT_AND(y)  AS "0100",

  BIT_OR(i2)  AS "7",
  BIT_OR(i4)  AS "7",
  BIT_OR(i8)  AS "7",
  BIT_OR(i)   AS "?",
  BIT_OR(x)   AS "7",
  BIT_OR(y)   AS "1101",

  BIT_XOR(i2) AS "5",
  BIT_XOR(i4) AS "5",
  BIT_XOR(i8) AS "5",
  BIT_XOR(i)  AS "?",
  BIT_XOR(x)  AS "7",
  BIT_XOR(y)  AS "1101"
FROM bitwise_test;

-- aggregates.sql:279
SELECT
  -- boolean and transitions
  -- null because strict
  booland_statefunc(NULL, NULL)  IS NULL AS "t",
  booland_statefunc(TRUE, NULL)  IS NULL AS "t",
  booland_statefunc(FALSE, NULL) IS NULL AS "t",
  booland_statefunc(NULL, TRUE)  IS NULL AS "t",
  booland_statefunc(NULL, FALSE) IS NULL AS "t",
  -- and actual computations
  booland_statefunc(TRUE, TRUE) AS "t",
  NOT booland_statefunc(TRUE, FALSE) AS "t",
  NOT booland_statefunc(FALSE, TRUE) AS "t",
  NOT booland_statefunc(FALSE, FALSE) AS "t";

-- aggregates.sql:293
SELECT
  -- boolean or transitions
  -- null because strict
  boolor_statefunc(NULL, NULL)  IS NULL AS "t",
  boolor_statefunc(TRUE, NULL)  IS NULL AS "t",
  boolor_statefunc(FALSE, NULL) IS NULL AS "t",
  boolor_statefunc(NULL, TRUE)  IS NULL AS "t",
  boolor_statefunc(NULL, FALSE) IS NULL AS "t",
  -- actual computations
  boolor_statefunc(TRUE, TRUE) AS "t",
  boolor_statefunc(TRUE, FALSE) AS "t",
  boolor_statefunc(FALSE, TRUE) AS "t",
  NOT boolor_statefunc(FALSE, FALSE) AS "t";

-- aggregates.sql:307
CREATE TEMPORARY TABLE bool_test(
  b1 BOOL,
  b2 BOOL,
  b3 BOOL,
  b4 BOOL);

-- aggregates.sql:314
SELECT
  BOOL_AND(b1)   AS "n",
  BOOL_OR(b3)    AS "n"
FROM bool_test;

-- aggregates.sql:319 (inline COPY data as INSERT)
INSERT INTO bool_test VALUES
  ('TRUE', NULL, 'FALSE', NULL),
  ('FALSE', 'TRUE', NULL, NULL),
  (NULL, 'TRUE', 'FALSE', NULL);

-- aggregates.sql:325
SELECT
  BOOL_AND(b1)     AS "f",
  BOOL_AND(b2)     AS "t",
  BOOL_AND(b3)     AS "f",
  BOOL_AND(b4)     AS "n",
  BOOL_AND(NOT b2) AS "f",
  BOOL_AND(NOT b3) AS "t"
FROM bool_test;

-- aggregates.sql:334
SELECT
  EVERY(b1)     AS "f",
  EVERY(b2)     AS "t",
  EVERY(b3)     AS "f",
  EVERY(b4)     AS "n",
  EVERY(NOT b2) AS "f",
  EVERY(NOT b3) AS "t"
FROM bool_test;

-- aggregates.sql:343
SELECT
  BOOL_OR(b1)      AS "t",
  BOOL_OR(b2)      AS "t",
  BOOL_OR(b3)      AS "f",
  BOOL_OR(b4)      AS "n",
  BOOL_OR(NOT b2)  AS "f",
  BOOL_OR(NOT b3)  AS "t"
FROM bool_test;

-- aggregates.sql:360
select min(unique1) from tenk1;

-- aggregates.sql:363
select max(unique1) from tenk1;

-- aggregates.sql:366
select max(unique1) from tenk1 where unique1 < 42;

-- aggregates.sql:369
select max(unique1) from tenk1 where unique1 > 42;

-- aggregates.sql:379
select max(unique1) from tenk1 where unique1 > 42000;

-- aggregates.sql:385
select max(tenthous) from tenk1 where thousand = 33;

-- aggregates.sql:388
select min(tenthous) from tenk1 where thousand = 33;

-- aggregates.sql:394
select f1, (select min(unique1) from tenk1 where unique1 > f1) AS gt
  from int4_tbl;

-- aggregates.sql:400
select distinct max(unique2) from tenk1;

-- aggregates.sql:403
select max(unique2) from tenk1 order by 1;

-- aggregates.sql:406
select max(unique2) from tenk1 order by max(unique2);

-- aggregates.sql:409
select max(unique2) from tenk1 order by max(unique2)+1;

-- aggregates.sql:412
select max(unique2), generate_series(1,3) as g from tenk1 order by g desc;

-- aggregates.sql:417
select max(100) from tenk1;

-- aggregates.sql:420 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE minmaxtest(f1 int);

-- aggregates.sql:429
insert into minmaxtest values(11), (12);

-- aggregates.sql:436
select min(f1), max(f1) from minmaxtest;

-- aggregates.sql:441
select distinct min(f1), max(f1) from minmaxtest;

-- aggregates.sql:443
drop table minmaxtest cascade;

-- aggregates.sql:451
select f1, (select distinct min(t1.f1) from int4_tbl t1 where t1.f1 = t0.f1)
from int4_tbl t0;

-- aggregates.sql:456
select max(min(unique1)) from tenk1;

-- aggregates.sql:457
select (select max(min(unique1)) from int8_tbl) from tenk1;

-- aggregates.sql:458
select avg((select avg(a1.col1 order by (select avg(a2.col2) from tenk1 a3))
            from tenk1 a1(col1)))
from tenk1 a2(col2);

-- aggregates.sql:466
create temp table t1 (a int, b int, c int, d int, primary key (a, b));

-- aggregates.sql:467
create temp table t2 (x int, y int, z int, primary key (x, y));

-- aggregates.sql:468
create temp table t3 (a int, b int, c int, primary key(a, b) deferrable);

-- aggregates.sql:542
drop table t1 cascade;

-- aggregates.sql:543
drop table t2;

-- aggregates.sql:544
drop table t3;

-- aggregates.sql:598
create temp table t1(f1 int, f2 int);

-- aggregates.sql:599
create temp table t2(f1 bigint, f2 oid);

-- aggregates.sql:601
select f1 from t1 left join t2 using (f1) group by f1;

-- aggregates.sql:602
select f1 from t1 left join t2 using (f1) group by t1.f1;

-- aggregates.sql:603
select t1.f1 from t1 left join t2 using (f1) group by t1.f1;

-- aggregates.sql:605
select t1.f1 from t1 left join t2 using (f1) group by f1;

-- aggregates.sql:608
select f1, count(*) from
t1 x(x0,x1) left join (t1 left join t2 using(f1)) on (x0 = 0)
group by f1;

-- aggregates.sql:613
select f2, count(*) from
t1 x(x0,x1) left join (t1 left join t2 using(f2)) on (x0 = 0)
group by f2;

-- aggregates.sql:623
drop table t1, t2;

-- aggregates.sql:680
select array_agg(distinct val)
from (select null as val from generate_series(1, 2));

-- aggregates.sql:712
select array_agg(a order by b)
  from (values (1,4),(2,3),(3,1),(4,2)) v(a,b);

-- aggregates.sql:714
select array_agg(a order by a)
  from (values (1,4),(2,3),(3,1),(4,2)) v(a,b);

-- aggregates.sql:716
select array_agg(a order by a desc)
  from (values (1,4),(2,3),(3,1),(4,2)) v(a,b);

-- aggregates.sql:718
select array_agg(b order by a desc)
  from (values (1,4),(2,3),(3,1),(4,2)) v(a,b);

-- aggregates.sql:721
select array_agg(distinct a)
  from (values (1),(2),(1),(3),(null),(2)) v(a);

-- aggregates.sql:723
select array_agg(distinct a order by a)
  from (values (1),(2),(1),(3),(null),(2)) v(a);

-- aggregates.sql:725
select array_agg(distinct a order by a desc)
  from (values (1),(2),(1),(3),(null),(2)) v(a);

-- aggregates.sql:727
select array_agg(distinct a order by a desc nulls last)
  from (values (1),(2),(1),(3),(null),(2)) v(a);

-- aggregates.sql:767
select
    string_agg(distinct 'a', ','),
    sum((
        select sum(1)
        from (values(1)) b(id)
        where a.id = b.id
)) from unnest(array[1]) a(id);

-- aggregates.sql:843
select string_agg(a,',') from (values('aaaa'),('bbbb'),('cccc')) g(a);

-- aggregates.sql:844
select string_agg(a,',') from (values('aaaa'),(null),('bbbb'),('cccc')) g(a);

-- aggregates.sql:845
select string_agg(a,'AB') from (values(null),(null),('bbbb'),('cccc')) g(a);

-- aggregates.sql:846
select string_agg(a,',') from (values(null),(null)) g(a);

-- aggregates.sql:849
select string_agg(distinct f1, ',' order by f1) from varchar_tbl;

-- aggregates.sql:850
select string_agg(distinct f1::text, ',' order by f1) from varchar_tbl;

-- aggregates.sql:851
select string_agg(distinct f1, ',' order by f1::text) from varchar_tbl;

-- aggregates.sql:852
select string_agg(distinct f1::text, ',' order by f1::text) from varchar_tbl;

-- aggregates.sql:855 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE bytea_test_table(v bytea);

-- aggregates.sql:857
select string_agg(v, '') from bytea_test_table;

-- aggregates.sql:859
insert into bytea_test_table values(decode('ff','hex'));

-- aggregates.sql:861
select string_agg(v, '') from bytea_test_table;

-- aggregates.sql:863
insert into bytea_test_table values(decode('aa','hex'));

-- aggregates.sql:865
select string_agg(v, '') from bytea_test_table;

-- aggregates.sql:866
select string_agg(v, NULL) from bytea_test_table;

-- aggregates.sql:867
select string_agg(v, decode('ee', 'hex')) from bytea_test_table;

-- aggregates.sql:869
select min(v) from bytea_test_table;

-- aggregates.sql:870
select max(v) from bytea_test_table;

-- aggregates.sql:872
insert into bytea_test_table values(decode('ffff','hex'));

-- aggregates.sql:873
insert into bytea_test_table values(decode('aaaa','hex'));

-- aggregates.sql:875
select min(v) from bytea_test_table;

-- aggregates.sql:876
select max(v) from bytea_test_table;

-- aggregates.sql:878
drop table bytea_test_table;

-- aggregates.sql:950
select min(unique1) filter (where unique1 > 100) from tenk1;

-- aggregates.sql:952
select sum(1/ten) filter (where ten > 0) from tenk1;

-- aggregates.sql:954
select ten, sum(distinct four) filter (where four::text ~ '123') from onek a
group by ten;

-- aggregates.sql:957
select ten, sum(distinct four) filter (where four > 10) from onek a
group by ten
having exists (select 1 from onek b where sum(distinct a.four) = b.four);

-- aggregates.sql:961
select max(foo COLLATE "C") filter (where (bar collate "POSIX") > '0')
from (values ('a', 'b')) AS v(foo,bar);

-- aggregates.sql:964
select any_value(v) filter (where v > 2) from (values (1), (2), (3)) as v (v);

-- aggregates.sql:967
select (select count(*)
        from (values (1)) t0(inner_c))
from (values (2),(3)) t1(outer_c);

-- aggregates.sql:970
select (select count(*) filter (where outer_c <> 0)
        from (values (1)) t0(inner_c))
from (values (2),(3)) t1(outer_c);

-- aggregates.sql:973
select (select count(inner_c) filter (where outer_c <> 0)
        from (values (1)) t0(inner_c))
from (values (2),(3)) t1(outer_c);

-- aggregates.sql:976
select
  (select max((select i.unique2 from tenk1 i where i.unique1 = o.unique1))
     filter (where o.unique1 < 10))
from tenk1 o;

-- aggregates.sql:982
select sum(unique1) FILTER (WHERE
  unique1 IN (SELECT unique1 FROM onek where unique1 < 100)) FROM tenk1;

-- aggregates.sql:991
select max(0) filter (where b1) from bool_test;

-- aggregates.sql:992
select (select max(0) filter (where b1)) from bool_test;

-- aggregates.sql:995
select max(unique1) filter (where sum(ten) > 0) from tenk1;

-- aggregates.sql:996
select (select max(unique1) filter (where sum(ten) > 0) from int8_tbl) from tenk1;

-- aggregates.sql:997
select max(unique1) filter (where bool_or(ten > 0)) from tenk1;

-- aggregates.sql:998
select (select max(unique1) filter (where bool_or(ten > 0)) from int8_tbl) from tenk1;

-- aggregates.sql:1003
select p, percentile_cont(p) within group (order by x::float8)
from generate_series(1,5) x,
     (values (0::float8),(0.1),(0.25),(0.4),(0.5),(0.6),(0.75),(0.9),(1)) v(p)
group by p order by p;

-- aggregates.sql:1008
select p, percentile_cont(p order by p) within group (order by x)  -- error
from generate_series(1,5) x,
     (values (0::float8),(0.1),(0.25),(0.4),(0.5),(0.6),(0.75),(0.9),(1)) v(p)
group by p order by p;

-- aggregates.sql:1013
select p, sum() within group (order by x::float8)  -- error
from generate_series(1,5) x,
     (values (0::float8),(0.1),(0.25),(0.4),(0.5),(0.6),(0.75),(0.9),(1)) v(p)
group by p order by p;

-- aggregates.sql:1018
select p, percentile_cont(p,p)  -- error
from generate_series(1,5) x,
     (values (0::float8),(0.1),(0.25),(0.4),(0.5),(0.6),(0.75),(0.9),(1)) v(p)
group by p order by p;

-- aggregates.sql:1023
select percentile_cont(0.5) within group (order by b) from aggtest;

-- aggregates.sql:1024
select percentile_cont(0.5) within group (order by b), sum(b) from aggtest;

-- aggregates.sql:1025
select percentile_cont(0.5) within group (order by thousand) from tenk1;

-- aggregates.sql:1026
select percentile_disc(0.5) within group (order by thousand) from tenk1;

-- aggregates.sql:1027
select rank(3) within group (order by x)
from (values (1),(1),(2),(2),(3),(3),(4)) v(x);

-- aggregates.sql:1029
select cume_dist(3) within group (order by x)
from (values (1),(1),(2),(2),(3),(3),(4)) v(x);

-- aggregates.sql:1031
select percent_rank(3) within group (order by x)
from (values (1),(1),(2),(2),(3),(3),(4),(5)) v(x);

-- aggregates.sql:1033
select dense_rank(3) within group (order by x)
from (values (1),(1),(2),(2),(3),(3),(4)) v(x);

-- aggregates.sql:1036
select percentile_disc(array[0,0.1,0.25,0.5,0.75,0.9,1]) within group (order by thousand)
from tenk1;

-- aggregates.sql:1038
select percentile_cont(array[0,0.25,0.5,0.75,1]) within group (order by thousand)
from tenk1;

-- aggregates.sql:1040
select percentile_disc(array[[null,1,0.5],[0.75,0.25,null]]) within group (order by thousand)
from tenk1;

-- aggregates.sql:1042
select percentile_cont(array[0,1,0.25,0.75,0.5,1,0.3,0.32,0.35,0.38,0.4]) within group (order by x)
from generate_series(1,6) x;

-- aggregates.sql:1045
select ten, mode() within group (order by string4) from tenk1 group by ten;

-- aggregates.sql:1047
select percentile_disc(array[0.25,0.5,0.75]) within group (order by x)
from unnest('{fred,jim,fred,jack,jill,fred,jill,jim,jim,sheila,jim,sheila}'::text[]) u(x);

-- aggregates.sql:1060
select rank(x) within group (order by x) from generate_series(1,5) x;

-- aggregates.sql:1063
select array(select percentile_disc(a) within group (order by x)
               from (values (0.3),(0.7)) v(a) group by a)
  from generate_series(1,5) g(x);

-- aggregates.sql:1068
select rank(sum(x)) within group (order by x) from generate_series(1,5) x;

-- aggregates.sql:1071
select rank(3) within group (order by x) from (values ('fred'),('jim')) v(x);

-- aggregates.sql:1072
select rank(3) within group (order by stringu1,stringu2) from tenk1;

-- aggregates.sql:1073
select rank('fred') within group (order by x) from generate_series(1,5) x;

-- aggregates.sql:1074
select rank('adam'::text collate "C") within group (order by x collate "POSIX")
  from (values ('fred'),('jim')) v(x);

-- aggregates.sql:1077
select rank('adam'::varchar) within group (order by x) from (values ('fred'),('jim')) v(x);

-- aggregates.sql:1078
select rank('3') within group (order by x) from generate_series(1,5) x;

-- aggregates.sql:1081
select percent_rank(0) within group (order by x) from generate_series(1,0) x;

-- aggregates.sql:1187
select
  percentile_cont(0.5) within group (order by a),
  percentile_disc(0.5) within group (order by a)
from (values(1::float8),(3),(5),(7)) t(a);

-- aggregates.sql:1192
select
  percentile_cont(0.25) within group (order by a),
  percentile_disc(0.5) within group (order by a)
from (values(1::float8),(3),(5),(7)) t(a);

-- aggregates.sql:1198
select
  rank(4) within group (order by a),
  dense_rank(4) within group (order by a)
from (values(1),(3),(5),(7)) t(a);

-- aggregates.sql:1319 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE btg AS SELECT
  i % 10 AS x,
  i % 10 AS y,
  'abc' || i % 10 AS z,
  i AS w
FROM generate_series(1, 100) AS i;

-- aggregates.sql:1371 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE group_agg_pk AS SELECT
  i % 10 AS x,
  i % 2 AS y,
  i % 2 AS z,
  2 AS w,
  i % 10 AS f
FROM generate_series(1,100) AS i;

-- aggregates.sql:1386
SELECT avg(c1.f ORDER BY c1.x, c1.y)
FROM group_agg_pk c1 JOIN group_agg_pk c2 ON c1.x = c2.x
GROUP BY c1.w, c1.z;

-- aggregates.sql:1406
DROP TABLE group_agg_pk;

-- aggregates.sql:1410 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE agg_sort_order (c1 int PRIMARY KEY, c2 int);

-- aggregates.sql:1412
INSERT INTO agg_sort_order SELECT i, i FROM generate_series(1,100)i;

-- aggregates.sql:1419
DROP TABLE agg_sort_order CASCADE;

-- aggregates.sql:1421
DROP TABLE btg;

-- aggregates.sql:1520
SELECT variance(unique1::int4), sum(unique1::int8), regr_count(unique1::float8, unique1::float8)
FROM (SELECT * FROM tenk1
      UNION ALL SELECT * FROM tenk1
      UNION ALL SELECT * FROM tenk1
      UNION ALL SELECT * FROM tenk1) u;

-- aggregates.sql:1535
SELECT variance(unique1::int8), avg(unique1::numeric)
FROM (SELECT * FROM tenk1
      UNION ALL SELECT * FROM tenk1
      UNION ALL SELECT * FROM tenk1
      UNION ALL SELECT * FROM tenk1) u;

-- aggregates.sql:1544
SELECT dense_rank(x) WITHIN GROUP (ORDER BY x) FROM (VALUES (1),(1),(2),(2),(3),(3)) v(x) GROUP BY (x) ORDER BY 1;

-- aggregates.sql:1550
SELECT min(x ORDER BY y) FROM (VALUES(1, NULL)) AS d(x,y);

-- aggregates.sql:1551
SELECT min(x ORDER BY y) FROM (VALUES(1, 2)) AS d(x,y);

-- aggregates.sql:1554
select v||'a', case v||'a' when 'aa' then 1 else 0 end, count(*)
  from unnest(array['a','b']) u(v)
 group by v||'a' order by 1;

-- aggregates.sql:1557
select v||'a', case when v||'a' = 'aa' then 1 else 0 end, count(*)
  from unnest(array['a','b']) u(v)
 group by v||'a' order by 1;

-- aggregates.sql:1568
select unique1, count(*), sum(twothousand) from tenk1
group by unique1
having sum(fivethous) > 4975
order by sum(twothousand);

-- aggregates.sql:1583 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_data_2k as
select g from generate_series(0, 1999) g;

-- aggregates.sql:1587 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_data_20k as
select g from generate_series(0, 19999) g;

-- aggregates.sql:1601 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_group_1 as
select g%10000 as c1, sum(g::numeric) as c2, count(*) as c3
  from agg_data_20k group by g%10000;

-- aggregates.sql:1605 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_group_2 as
select * from
  (values (100), (300), (500)) as r(a),
  lateral (
    select (g/2)::numeric as c1,
           array_agg(g::numeric) as c2,
	   count(*) as c3
    from agg_data_2k
    where g < r.a
    group by g/2) as s;

-- aggregates.sql:1618 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_group_3 as
select (g/2)::numeric as c1, sum(7::int4) as c2, count(*) as c3
  from agg_data_2k group by g/2;

-- aggregates.sql:1622 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_group_4 as
select (g/2)::numeric as c1, array_agg(g::numeric) as c2, count(*) as c3
  from agg_data_2k group by g/2;

-- aggregates.sql:1637 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_hash_1 as
select g%10000 as c1, sum(g::numeric) as c2, count(*) as c3
  from agg_data_20k group by g%10000;

-- aggregates.sql:1641 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_hash_2 as
select * from
  (values (100), (300), (500)) as r(a),
  lateral (
    select (g/2)::numeric as c1,
           array_agg(g::numeric) as c2,
	   count(*) as c3
    from agg_data_2k
    where g < r.a
    group by g/2) as s;

-- aggregates.sql:1654 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_hash_3 as
select (g/2)::numeric as c1, sum(7::int4) as c2, count(*) as c3
  from agg_data_2k group by g/2;

-- aggregates.sql:1658 (CREATE TABLE as CREATE TEMP TABLE)
create TEMP TABLE agg_hash_4 as
select (g/2)::numeric as c1, array_agg(g::numeric) as c2, count(*) as c3
  from agg_data_2k group by g/2;

-- aggregates.sql:1667
(select * from agg_hash_1 except select * from agg_group_1)
  union all
(select * from agg_group_1 except select * from agg_hash_1);

-- aggregates.sql:1671
(select * from agg_hash_2 except select * from agg_group_2)
  union all
(select * from agg_group_2 except select * from agg_hash_2);

-- aggregates.sql:1675
(select * from agg_hash_3 except select * from agg_group_3)
  union all
(select * from agg_group_3 except select * from agg_hash_3);

-- aggregates.sql:1679
(select * from agg_hash_4 except select * from agg_group_4)
  union all
(select * from agg_group_4 except select * from agg_hash_4);

-- aggregates.sql:1683
drop table agg_group_1;

-- aggregates.sql:1684
drop table agg_group_2;

-- aggregates.sql:1685
drop table agg_group_3;

-- aggregates.sql:1686
drop table agg_group_4;

-- aggregates.sql:1687
drop table agg_hash_1;

-- aggregates.sql:1688
drop table agg_hash_2;

-- aggregates.sql:1689
drop table agg_hash_3;

-- aggregates.sql:1690
drop table agg_hash_4;
