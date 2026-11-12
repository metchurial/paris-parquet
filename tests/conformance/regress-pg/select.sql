-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/select.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- select.sql:8
SELECT * FROM onek
   WHERE onek.unique1 < 10
   ORDER BY onek.unique1;

-- select.sql:15
SELECT onek.unique1, onek.stringu1 FROM onek
   WHERE onek.unique1 < 20
   ORDER BY unique1 using >;

-- select.sql:22
SELECT onek.unique1, onek.stringu1 FROM onek
   WHERE onek.unique1 > 980
   ORDER BY stringu1 using <;

-- select.sql:30
SELECT onek.unique1, onek.string4 FROM onek
   WHERE onek.unique1 > 980
   ORDER BY string4 using <, unique1 using >;

-- select.sql:38
SELECT onek.unique1, onek.string4 FROM onek
   WHERE onek.unique1 > 980
   ORDER BY string4 using >, unique1 using <;

-- select.sql:46
SELECT onek.unique1, onek.string4 FROM onek
   WHERE onek.unique1 < 20
   ORDER BY unique1 using >, string4 using <;

-- select.sql:54
SELECT onek.unique1, onek.string4 FROM onek
   WHERE onek.unique1 < 20
   ORDER BY unique1 using <, string4 using >;

-- select.sql:74
SELECT onek2.* FROM onek2 WHERE onek2.unique1 < 10;

-- select.sql:79
SELECT onek2.unique1, onek2.stringu1 FROM onek2
    WHERE onek2.unique1 < 20
    ORDER BY unique1 using >;

-- select.sql:86
SELECT onek2.unique1, onek2.stringu1 FROM onek2
   WHERE onek2.unique1 > 980;

-- select.sql:114
select foo from (select 1 offset 0) as foo;

-- select.sql:115
select foo from (select null offset 0) as foo;

-- select.sql:116
select foo from (select 'xyzzy',1,null offset 0) as foo;

-- select.sql:121
select * from onek, (values(147, 'RFAAAA'), (931, 'VJAAAA')) as v (i, j)
    WHERE onek.unique1 = v.i and onek.stringu1 = v.j;

-- select.sql:126
select * from onek,
  (values ((select i from
    (values(10000), (2), (389), (1000), (2000), ((select 10029))) as foo(i)
    order by i asc limit 1))) bar (i)
  where onek.unique1 = bar.i;

-- select.sql:133
select * from onek
    where (unique1,ten) in (values (1,1), (20,0), (99,9), (17,99))
    order by unique1;

-- select.sql:138
VALUES (1,2), (3,4+4), (7,77.7);

-- select.sql:140
VALUES (1,2), (3,4+4), (7,77.7)
UNION ALL
SELECT 2+2, 57
UNION ALL
TABLE int8_tbl;

-- select.sql:147
CREATE TEMP TABLE nocols();

-- select.sql:148
INSERT INTO nocols DEFAULT VALUES;

-- select.sql:155
CREATE TEMP TABLE foo (f1 int);

-- select.sql:157
INSERT INTO foo VALUES (42),(3),(10),(7),(null),(null),(1);

-- select.sql:159
SELECT * FROM foo ORDER BY f1;

-- select.sql:160
SELECT * FROM foo ORDER BY f1 ASC;

-- select.sql:161
SELECT * FROM foo ORDER BY f1 NULLS FIRST;

-- select.sql:162
SELECT * FROM foo ORDER BY f1 DESC;

-- select.sql:163
SELECT * FROM foo ORDER BY f1 DESC NULLS LAST;

-- select.sql:169
SELECT * FROM foo ORDER BY f1;

-- select.sql:170
SELECT * FROM foo ORDER BY f1 NULLS FIRST;

-- select.sql:171
SELECT * FROM foo ORDER BY f1 DESC;

-- select.sql:172
SELECT * FROM foo ORDER BY f1 DESC NULLS LAST;

-- select.sql:177
SELECT * FROM foo ORDER BY f1;

-- select.sql:178
SELECT * FROM foo ORDER BY f1 NULLS FIRST;

-- select.sql:179
SELECT * FROM foo ORDER BY f1 DESC;

-- select.sql:180
SELECT * FROM foo ORDER BY f1 DESC NULLS LAST;

-- select.sql:185
SELECT * FROM foo ORDER BY f1;

-- select.sql:186
SELECT * FROM foo ORDER BY f1 NULLS FIRST;

-- select.sql:187
SELECT * FROM foo ORDER BY f1 DESC;

-- select.sql:188
SELECT * FROM foo ORDER BY f1 DESC NULLS LAST;

-- select.sql:197
select * from onek2 where unique2 = 11 and stringu1 = 'ATAAAA';

-- select.sql:203
select unique2 from onek2 where unique2 = 11 and stringu1 = 'ATAAAA';

-- select.sql:207
select * from onek2 where unique2 = 11 and stringu1 < 'B';

-- select.sql:210
select unique2 from onek2 where unique2 = 11 and stringu1 < 'B';

-- select.sql:218
select unique2 from onek2 where unique2 = 11 and stringu1 < 'C';

-- select.sql:223
select unique2 from onek2 where unique2 = 11 and stringu1 < 'B';

-- select.sql:229
select unique1, unique2 from onek2
  where (unique2 = 11 or unique1 = 0) and stringu1 < 'B';

-- select.sql:234
select unique1, unique2 from onek2
  where (unique2 = 11 and stringu1 < 'B') or unique1 = 0;

-- select.sql:242
SELECT 1 AS x ORDER BY x;

-- select.sql:255
select * from (values (2),(null),(1)) v(k) where k = k order by k;

-- select.sql:256
select * from (values (2),(null),(1)) v(k) where k = k;
