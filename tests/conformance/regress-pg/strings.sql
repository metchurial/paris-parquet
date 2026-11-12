-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/strings.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- strings.sql:8
SELECT 'first line'
' - next line'
	' - third line'
	AS "Three lines to one";

-- strings.sql:14
SELECT 'first line'
' - next line' /* this comment is not allowed here */
' - third line'
	AS "Illegal comment within continuation";

-- strings.sql:22
SELECT U&'d\0061t\+000061' AS U&"d\0061t\+000061";

-- strings.sql:23
SELECT U&'d!0061t\+000061' UESCAPE '!' AS U&"d*0061t\+000061" UESCAPE '*';

-- strings.sql:24
SELECT U&'a\\b' AS "a\b";

-- strings.sql:26
SELECT U&' \' UESCAPE '!' AS "tricky";

-- strings.sql:27
SELECT 'tricky' AS U&"\" UESCAPE '!';

-- strings.sql:29
SELECT U&'wrong: \061';

-- strings.sql:30
SELECT U&'wrong: \+0061';

-- strings.sql:31
SELECT U&'wrong: +0061' UESCAPE +;

-- strings.sql:32
SELECT U&'wrong: +0061' UESCAPE '+';

-- strings.sql:34
SELECT U&'wrong: \db99';

-- strings.sql:35
SELECT U&'wrong: \db99xy';

-- strings.sql:36
SELECT U&'wrong: \db99\\';

-- strings.sql:37
SELECT U&'wrong: \db99\0061';

-- strings.sql:38
SELECT U&'wrong: \+00db99\+000061';

-- strings.sql:39
SELECT U&'wrong: \+2FFFFF';

-- strings.sql:42
SELECT E'd\u0061t\U00000061' AS "data";

-- strings.sql:43
SELECT E'a\\b' AS "a\b";

-- strings.sql:44
SELECT E'wrong: \u061';

-- strings.sql:45
SELECT E'wrong: \U0061';

-- strings.sql:46
SELECT E'wrong: \udb99';

-- strings.sql:47
SELECT E'wrong: \udb99xy';

-- strings.sql:48
SELECT E'wrong: \udb99\\';

-- strings.sql:49
SELECT E'wrong: \udb99\u0061';

-- strings.sql:50
SELECT E'wrong: \U0000db99\U00000061';

-- strings.sql:51
SELECT E'wrong: \U002FFFFF';

-- strings.sql:63
SELECT U&'wrong: +0061' UESCAPE '+';

-- strings.sql:69
SELECT E'\\xDeAdBeEf'::bytea;

-- strings.sql:70
SELECT E'\\x De Ad Be Ef '::bytea;

-- strings.sql:71
SELECT E'\\xDeAdBeE'::bytea;

-- strings.sql:72
SELECT E'\\xDeAdBeEx'::bytea;

-- strings.sql:73
SELECT E'\\xDe00BeEf'::bytea;

-- strings.sql:74
SELECT E'DeAdBeEf'::bytea;

-- strings.sql:75
SELECT E'De\\000dBeEf'::bytea;

-- strings.sql:76
SELECT E'De\123dBeEf'::bytea;

-- strings.sql:77
SELECT E'De\\123dBeEf'::bytea;

-- strings.sql:78
SELECT E'De\\678dBeEf'::bytea;

-- strings.sql:80
SELECT reverse(''::bytea);

-- strings.sql:81
SELECT reverse('\xaa'::bytea);

-- strings.sql:82
SELECT reverse('\xabcd'::bytea);

-- strings.sql:85
SELECT E'\\xDeAdBeEf'::bytea;

-- strings.sql:86
SELECT E'\\x De Ad Be Ef '::bytea;

-- strings.sql:87
SELECT E'\\xDe00BeEf'::bytea;

-- strings.sql:88
SELECT E'DeAdBeEf'::bytea;

-- strings.sql:89
SELECT E'De\\000dBeEf'::bytea;

-- strings.sql:90
SELECT E'De\\123dBeEf'::bytea;

-- strings.sql:103
SELECT CAST(f1 AS text) AS "text(char)" FROM CHAR_TBL;

-- strings.sql:105
SELECT CAST(f1 AS text) AS "text(varchar)" FROM VARCHAR_TBL;

-- strings.sql:107
SELECT CAST(name 'namefield' AS text) AS "text(name)";

-- strings.sql:110
SELECT CAST(f1 AS char(10)) AS "char(text)" FROM TEXT_TBL;

-- strings.sql:113
SELECT CAST(f1 AS char(20)) AS "char(text)" FROM TEXT_TBL;

-- strings.sql:115
SELECT CAST(f1 AS char(10)) AS "char(varchar)" FROM VARCHAR_TBL;

-- strings.sql:117
SELECT CAST(name 'namefield' AS char(10)) AS "char(name)";

-- strings.sql:119
SELECT CAST(f1 AS varchar) AS "varchar(text)" FROM TEXT_TBL;

-- strings.sql:121
SELECT CAST(f1 AS varchar) AS "varchar(char)" FROM CHAR_TBL;

-- strings.sql:123
SELECT CAST(name 'namefield' AS varchar) AS "varchar(name)";

-- strings.sql:131
SELECT TRIM(BOTH FROM '  bunch o blanks  ') = 'bunch o blanks' AS "bunch o blanks";

-- strings.sql:133
SELECT TRIM(LEADING FROM '  bunch o blanks  ') = 'bunch o blanks  ' AS "bunch o blanks  ";

-- strings.sql:135
SELECT TRIM(TRAILING FROM '  bunch o blanks  ') = '  bunch o blanks' AS "  bunch o blanks";

-- strings.sql:137
SELECT TRIM(BOTH 'x' FROM 'xxxxxsome Xsxxxxx') = 'some Xs' AS "some Xs";

-- strings.sql:140
SELECT SUBSTRING('1234567890' FROM 3) = '34567890' AS "34567890";

-- strings.sql:142
SELECT SUBSTRING('1234567890' FROM 4 FOR 3) = '456' AS "456";

-- strings.sql:145
SELECT SUBSTRING('string' FROM 2 FOR 2147483646) AS "tring";

-- strings.sql:146
SELECT SUBSTRING('string' FROM -10 FOR 2147483646) AS "string";

-- strings.sql:147
SELECT SUBSTRING('string' FROM -10 FOR -2147483646) AS "error";

-- strings.sql:150
SELECT SUBSTRING('abcdefg' SIMILAR 'a#"(b_d)#"%' ESCAPE '#') AS "bcd";

-- strings.sql:152
SELECT SUBSTRING('abcdefg' FROM 'a#"(b_d)#"%' FOR '#') AS "bcd";

-- strings.sql:155
SELECT SUBSTRING('abcdefg' SIMILAR '#"(b_d)#"%' ESCAPE '#') IS NULL AS "True";

-- strings.sql:158
SELECT SUBSTRING('abcdefg' SIMILAR '%' ESCAPE NULL) IS NULL AS "True";

-- strings.sql:159
SELECT SUBSTRING(NULL SIMILAR '%' ESCAPE '#') IS NULL AS "True";

-- strings.sql:160
SELECT SUBSTRING('abcdefg' SIMILAR NULL ESCAPE '#') IS NULL AS "True";

-- strings.sql:163
SELECT SUBSTRING('abcdefg' SIMILAR 'a#"%#"g' ESCAPE '#') AS "bcdef";

-- strings.sql:164
SELECT SUBSTRING('abcdefg' SIMILAR 'a*#"%#"g*' ESCAPE '#') AS "abcdefg";

-- strings.sql:167
SELECT SUBSTRING('abcdefg' SIMILAR 'a|b#"%#"g' ESCAPE '#') AS "bcdef";

-- strings.sql:168
SELECT SUBSTRING('abcdefg' SIMILAR 'a#"%#"x|g' ESCAPE '#') AS "bcdef";

-- strings.sql:169
SELECT SUBSTRING('abcdefg' SIMILAR 'a#"%|ab#"g' ESCAPE '#') AS "bcdef";

-- strings.sql:172
SELECT SUBSTRING('abcdefg' SIMILAR 'a*#"%#"g*#"x' ESCAPE '#') AS "error";

-- strings.sql:175
SELECT SUBSTRING('abcdefg' SIMILAR 'a#"%g' ESCAPE '#') AS "bcdefg";

-- strings.sql:176
SELECT SUBSTRING('abcdefg' SIMILAR 'a%g' ESCAPE '#') AS "abcdefg";

-- strings.sql:180
SELECT SUBSTRING('abcdefg' FROM 'c.e') AS "cde";

-- strings.sql:183
SELECT SUBSTRING('abcdefg' FROM 'b(.*)f') AS "cde";

-- strings.sql:185
SELECT SUBSTRING('foo' FROM 'foo(bar)?') IS NULL AS t;

-- strings.sql:188
SELECT 'abcdefg' SIMILAR TO '_bcd%' AS true;

-- strings.sql:189
SELECT 'abcdefg' SIMILAR TO 'bcd%' AS false;

-- strings.sql:190
SELECT 'abcdefg' SIMILAR TO '_bcd#%' ESCAPE '#' AS false;

-- strings.sql:191
SELECT 'abcd%' SIMILAR TO '_bcd#%' ESCAPE '#' AS true;

-- strings.sql:193
SELECT 'abcdefg' SIMILAR TO '_bcd\%' AS false;

-- strings.sql:195
SELECT 'abcd\efg' SIMILAR TO '_bcd\%' ESCAPE '' AS true;

-- strings.sql:197
SELECT 'abcdefg' SIMILAR TO '_bcd%' ESCAPE NULL AS null;

-- strings.sql:198
SELECT 'abcdefg' SIMILAR TO '_bcd#%' ESCAPE '##' AS error;

-- strings.sql:224
SELECT regexp_replace('1112223333', E'(\\d{3})(\\d{3})(\\d{4})', E'(\\1) \\2-\\3');

-- strings.sql:225
SELECT regexp_replace('foobarrbazz', E'(.)\\1', E'X\\&Y', 'g');

-- strings.sql:226
SELECT regexp_replace('foobarrbazz', E'(.)\\1', E'X\\\\Y', 'g');

-- strings.sql:228
SELECT regexp_replace('foobarrbazz', E'(.)\\1', E'X\\Y\\1Z\\');

-- strings.sql:230
SELECT regexp_replace('AAA   BBB   CCC   ', E'\\s+', ' ', 'g');

-- strings.sql:231
SELECT regexp_replace('AAA', '^|$', 'Z', 'g');

-- strings.sql:232
SELECT regexp_replace('AAA aaa', 'A+', 'Z', 'gi');

-- strings.sql:234
SELECT regexp_replace('AAA aaa', 'A+', 'Z', 'z');

-- strings.sql:237
SELECT regexp_replace('A PostgreSQL function', 'A|e|i|o|u', 'X', 1);

-- strings.sql:238
SELECT regexp_replace('A PostgreSQL function', 'A|e|i|o|u', 'X', 1, 2);

-- strings.sql:239
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', 1, 0, 'i');

-- strings.sql:240
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', 1, 1, 'i');

-- strings.sql:241
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', 1, 2, 'i');

-- strings.sql:242
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', 1, 3, 'i');

-- strings.sql:243
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', 1, 9, 'i');

-- strings.sql:244
SELECT regexp_replace('A PostgreSQL function', 'A|e|i|o|u', 'X', 7, 0, 'i');

-- strings.sql:246
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', 1, 1, 'g');

-- strings.sql:248
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', -1, 0, 'i');

-- strings.sql:249
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', 1, -1, 'i');

-- strings.sql:251
SELECT regexp_replace('A PostgreSQL function', 'a|e|i|o|u', 'X', '1');

-- strings.sql:254
SELECT regexp_count('123123123123123', '(12)3');

-- strings.sql:255
SELECT regexp_count('123123123123', '123', 1);

-- strings.sql:256
SELECT regexp_count('123123123123', '123', 3);

-- strings.sql:257
SELECT regexp_count('123123123123', '123', 33);

-- strings.sql:258
SELECT regexp_count('ABCABCABCABC', 'Abc', 1, '');

-- strings.sql:259
SELECT regexp_count('ABCABCABCABC', 'Abc', 1, 'i');

-- strings.sql:261
SELECT regexp_count('123123123123', '123', 0);

-- strings.sql:262
SELECT regexp_count('123123123123', '123', -3);

-- strings.sql:265
SELECT regexp_like('Steven', '^Ste(v|ph)en$');

-- strings.sql:266
SELECT regexp_like('a'||CHR(10)||'d', 'a.d', 'n');

-- strings.sql:267
SELECT regexp_like('a'||CHR(10)||'d', 'a.d', 's');

-- strings.sql:268
SELECT regexp_like('abc', ' a . c ', 'x');

-- strings.sql:269
SELECT regexp_like('abc', 'a.c', 'g');

-- strings.sql:272
SELECT regexp_instr('abcdefghi', 'd.f');

-- strings.sql:273
SELECT regexp_instr('abcdefghi', 'd.q');

-- strings.sql:274
SELECT regexp_instr('abcabcabc', 'a.c');

-- strings.sql:275
SELECT regexp_instr('abcabcabc', 'a.c', 2);

-- strings.sql:276
SELECT regexp_instr('abcabcabc', 'a.c', 1, 3);

-- strings.sql:277
SELECT regexp_instr('abcabcabc', 'a.c', 1, 4);

-- strings.sql:278
SELECT regexp_instr('abcabcabc', 'A.C', 1, 2, 0, 'i');

-- strings.sql:279
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 0, 'i', 0);

-- strings.sql:280
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 0, 'i', 1);

-- strings.sql:281
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 0, 'i', 2);

-- strings.sql:282
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 0, 'i', 3);

-- strings.sql:283
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 0, 'i', 4);

-- strings.sql:284
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 0, 'i', 5);

-- strings.sql:285
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 1, 'i', 0);

-- strings.sql:286
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 1, 'i', 1);

-- strings.sql:287
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 1, 'i', 2);

-- strings.sql:288
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 1, 'i', 3);

-- strings.sql:289
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 1, 'i', 4);

-- strings.sql:290
SELECT regexp_instr('1234567890', '(123)(4(56)(78))', 1, 1, 1, 'i', 5);

-- strings.sql:292
SELECT regexp_instr('foo', 'foo(bar)?', 1, 1, 0, '', 1);

-- strings.sql:294
SELECT regexp_instr('abcabcabc', 'a.c', 0, 1);

-- strings.sql:295
SELECT regexp_instr('abcabcabc', 'a.c', 1, 0);

-- strings.sql:296
SELECT regexp_instr('abcabcabc', 'a.c', 1, 1, -1);

-- strings.sql:297
SELECT regexp_instr('abcabcabc', 'a.c', 1, 1, 2);

-- strings.sql:298
SELECT regexp_instr('abcabcabc', 'a.c', 1, 1, 0, 'g');

-- strings.sql:299
SELECT regexp_instr('abcabcabc', 'a.c', 1, 1, 0, '', -1);

-- strings.sql:302
SELECT regexp_substr('abcdefghi', 'd.f');

-- strings.sql:303
SELECT regexp_substr('abcdefghi', 'd.q') IS NULL AS t;

-- strings.sql:304
SELECT regexp_substr('abcabcabc', 'a.c');

-- strings.sql:305
SELECT regexp_substr('abcabcabc', 'a.c', 2);

-- strings.sql:306
SELECT regexp_substr('abcabcabc', 'a.c', 1, 3);

-- strings.sql:307
SELECT regexp_substr('abcabcabc', 'a.c', 1, 4) IS NULL AS t;

-- strings.sql:308
SELECT regexp_substr('abcabcabc', 'A.C', 1, 2, 'i');

-- strings.sql:309
SELECT regexp_substr('1234567890', '(123)(4(56)(78))', 1, 1, 'i', 0);

-- strings.sql:310
SELECT regexp_substr('1234567890', '(123)(4(56)(78))', 1, 1, 'i', 1);

-- strings.sql:311
SELECT regexp_substr('1234567890', '(123)(4(56)(78))', 1, 1, 'i', 2);

-- strings.sql:312
SELECT regexp_substr('1234567890', '(123)(4(56)(78))', 1, 1, 'i', 3);

-- strings.sql:313
SELECT regexp_substr('1234567890', '(123)(4(56)(78))', 1, 1, 'i', 4);

-- strings.sql:314
SELECT regexp_substr('1234567890', '(123)(4(56)(78))', 1, 1, 'i', 5) IS NULL AS t;

-- strings.sql:316
SELECT regexp_substr('foo', 'foo(bar)?', 1, 1, '', 1) IS NULL AS t;

-- strings.sql:318
SELECT regexp_substr('abcabcabc', 'a.c', 0, 1);

-- strings.sql:319
SELECT regexp_substr('abcabcabc', 'a.c', 1, 0);

-- strings.sql:320
SELECT regexp_substr('abcabcabc', 'a.c', 1, 1, 'g');

-- strings.sql:321
SELECT regexp_substr('abcabcabc', 'a.c', 1, 1, '', -1);

-- strings.sql:327
SELECT regexp_matches('foobarbequebaz', $re$(bar)(beque)$re$);

-- strings.sql:330
SELECT regexp_matches('foObARbEqUEbAz', $re$(bar)(beque)$re$, 'i');

-- strings.sql:333
SELECT regexp_matches('foobarbequebazilbarfbonk', $re$(b[^b]+)(b[^b]+)$re$, 'g');

-- strings.sql:336
SELECT regexp_matches('foobarbequebaz', $re$(bar)(.*)(beque)$re$);

-- strings.sql:338
SELECT regexp_matches('foobarbequebaz', $re$(bar)(.+)(beque)$re$);

-- strings.sql:340
SELECT regexp_matches('foobarbequebaz', $re$(bar)(.+)?(beque)$re$);

-- strings.sql:343
SELECT regexp_matches('foobarbequebaz', $re$barbeque$re$);

-- strings.sql:346
SELECT regexp_matches('foo' || chr(10) || 'bar' || chr(10) || 'bequq' || chr(10) || 'baz', '^', 'mg');

-- strings.sql:347
SELECT regexp_matches('foo' || chr(10) || 'bar' || chr(10) || 'bequq' || chr(10) || 'baz', '$', 'mg');

-- strings.sql:348
SELECT regexp_matches('1' || chr(10) || '2' || chr(10) || '3' || chr(10) || '4' || chr(10), '^.?', 'mg');

-- strings.sql:349
SELECT regexp_matches(chr(10) || '1' || chr(10) || '2' || chr(10) || '3' || chr(10) || '4' || chr(10), '.?$', 'mg');

-- strings.sql:350
SELECT regexp_matches(chr(10) || '1' || chr(10) || '2' || chr(10) || '3' || chr(10) || '4', '.?$', 'mg');

-- strings.sql:353
SELECT regexp_matches('foobarbequebaz', $re$(bar)(beque)$re$, 'gz');

-- strings.sql:354
SELECT regexp_matches('foobarbequebaz', $re$(barbeque$re$);

-- strings.sql:355
SELECT regexp_matches('foobarbequebaz', $re$(bar)(beque){2,1}$re$);

-- strings.sql:358
SELECT foo, length(foo) FROM regexp_split_to_table('the quick brown fox jumps over the lazy dog', $re$\s+$re$) AS foo;

-- strings.sql:359
SELECT regexp_split_to_array('the quick brown fox jumps over the lazy dog', $re$\s+$re$);

-- strings.sql:361
SELECT foo, length(foo) FROM regexp_split_to_table('the quick brown fox jumps over the lazy dog', $re$\s*$re$) AS foo;

-- strings.sql:362
SELECT regexp_split_to_array('the quick brown fox jumps over the lazy dog', $re$\s*$re$);

-- strings.sql:363
SELECT foo, length(foo) FROM regexp_split_to_table('the quick brown fox jumps over the lazy dog', '') AS foo;

-- strings.sql:364
SELECT regexp_split_to_array('the quick brown fox jumps over the lazy dog', '');

-- strings.sql:366
SELECT foo, length(foo) FROM regexp_split_to_table('thE QUick bROWn FOx jUMPs ovEr The lazy dOG', 'e', 'i') AS foo;

-- strings.sql:367
SELECT regexp_split_to_array('thE QUick bROWn FOx jUMPs ovEr The lazy dOG', 'e', 'i');

-- strings.sql:369
SELECT foo, length(foo) FROM regexp_split_to_table('the quick brown fox jumps over the lazy dog', 'nomatch') AS foo;

-- strings.sql:370
SELECT regexp_split_to_array('the quick brown fox jumps over the lazy dog', 'nomatch');

-- strings.sql:372
SELECT regexp_split_to_array('123456','1');

-- strings.sql:373
SELECT regexp_split_to_array('123456','6');

-- strings.sql:374
SELECT regexp_split_to_array('123456','.');

-- strings.sql:375
SELECT regexp_split_to_array('123456','');

-- strings.sql:376
SELECT regexp_split_to_array('123456','(?:)');

-- strings.sql:377
SELECT regexp_split_to_array('1','');

-- strings.sql:379
SELECT foo, length(foo) FROM regexp_split_to_table('thE QUick bROWn FOx jUMPs ovEr The lazy dOG', 'e', 'zippy') AS foo;

-- strings.sql:380
SELECT regexp_split_to_array('thE QUick bROWn FOx jUMPs ovEr The lazy dOG', 'e', 'iz');

-- strings.sql:382
SELECT foo, length(foo) FROM regexp_split_to_table('thE QUick bROWn FOx jUMPs ovEr The lazy dOG', 'e', 'g') AS foo;

-- strings.sql:383
SELECT regexp_split_to_array('thE QUick bROWn FOx jUMPs ovEr The lazy dOG', 'e', 'g');

-- strings.sql:389
SELECT POSITION('4' IN '1234567890') = '4' AS "4";

-- strings.sql:391
SELECT POSITION('5' IN '1234567890') = '5' AS "5";

-- strings.sql:393
SELECT POSITION('\x11'::bytea IN ''::bytea) = 0 AS "0";

-- strings.sql:394
SELECT POSITION('\x33'::bytea IN '\x1122'::bytea) = 0 AS "0";

-- strings.sql:395
SELECT POSITION(''::bytea IN '\x1122'::bytea) = 1 AS "1";

-- strings.sql:396
SELECT POSITION('\x22'::bytea IN '\x1122'::bytea) = 2 AS "2";

-- strings.sql:397
SELECT POSITION('\x5678'::bytea IN '\x1234567890'::bytea) = 3 AS "3";

-- strings.sql:400
SELECT OVERLAY('abcdef' PLACING '45' FROM 4) AS "abc45f";

-- strings.sql:402
SELECT OVERLAY('yabadoo' PLACING 'daba' FROM 5) AS "yabadaba";

-- strings.sql:404
SELECT OVERLAY('yabadoo' PLACING 'daba' FROM 5 FOR 0) AS "yabadabadoo";

-- strings.sql:406
SELECT OVERLAY('babosa' PLACING 'ubb' FROM 2 FOR 4) AS "bubba";

-- strings.sql:415
SELECT 'hawkeye' LIKE 'h%' AS "true";

-- strings.sql:416
SELECT 'hawkeye' NOT LIKE 'h%' AS "false";

-- strings.sql:418
SELECT 'hawkeye' LIKE 'H%' AS "false";

-- strings.sql:419
SELECT 'hawkeye' NOT LIKE 'H%' AS "true";

-- strings.sql:421
SELECT 'hawkeye' LIKE 'indio%' AS "false";

-- strings.sql:422
SELECT 'hawkeye' NOT LIKE 'indio%' AS "true";

-- strings.sql:424
SELECT 'hawkeye' LIKE 'h%eye' AS "true";

-- strings.sql:425
SELECT 'hawkeye' NOT LIKE 'h%eye' AS "false";

-- strings.sql:427
SELECT 'indio' LIKE '_ndio' AS "true";

-- strings.sql:428
SELECT 'indio' NOT LIKE '_ndio' AS "false";

-- strings.sql:430
SELECT 'indio' LIKE 'in__o' AS "true";

-- strings.sql:431
SELECT 'indio' NOT LIKE 'in__o' AS "false";

-- strings.sql:433
SELECT 'indio' LIKE 'in_o' AS "false";

-- strings.sql:434
SELECT 'indio' NOT LIKE 'in_o' AS "true";

-- strings.sql:436
SELECT 'abc'::name LIKE '_b_' AS "true";

-- strings.sql:437
SELECT 'abc'::name NOT LIKE '_b_' AS "false";

-- strings.sql:439
SELECT 'abc'::bytea LIKE '_b_'::bytea AS "true";

-- strings.sql:440
SELECT 'abc'::bytea NOT LIKE '_b_'::bytea AS "false";

-- strings.sql:443
SELECT 'hawkeye' LIKE 'h%' ESCAPE '#' AS "true";

-- strings.sql:444
SELECT 'hawkeye' NOT LIKE 'h%' ESCAPE '#' AS "false";

-- strings.sql:446
SELECT 'indio' LIKE 'ind_o' ESCAPE '$' AS "true";

-- strings.sql:447
SELECT 'indio' NOT LIKE 'ind_o' ESCAPE '$' AS "false";

-- strings.sql:451
SELECT 'h%' LIKE 'h#%' ESCAPE '#' AS "true";

-- strings.sql:452
SELECT 'h%' NOT LIKE 'h#%' ESCAPE '#' AS "false";

-- strings.sql:454
SELECT 'h%wkeye' LIKE 'h#%' ESCAPE '#' AS "false";

-- strings.sql:455
SELECT 'h%wkeye' NOT LIKE 'h#%' ESCAPE '#' AS "true";

-- strings.sql:457
SELECT 'h%wkeye' LIKE 'h#%%' ESCAPE '#' AS "true";

-- strings.sql:458
SELECT 'h%wkeye' NOT LIKE 'h#%%' ESCAPE '#' AS "false";

-- strings.sql:460
SELECT 'h%awkeye' LIKE 'h#%a%k%e' ESCAPE '#' AS "true";

-- strings.sql:461
SELECT 'h%awkeye' NOT LIKE 'h#%a%k%e' ESCAPE '#' AS "false";

-- strings.sql:463
SELECT 'indio' LIKE '_ndio' ESCAPE '$' AS "true";

-- strings.sql:464
SELECT 'indio' NOT LIKE '_ndio' ESCAPE '$' AS "false";

-- strings.sql:466
SELECT 'i_dio' LIKE 'i$_d_o' ESCAPE '$' AS "true";

-- strings.sql:467
SELECT 'i_dio' NOT LIKE 'i$_d_o' ESCAPE '$' AS "false";

-- strings.sql:469
SELECT 'i_dio' LIKE 'i$_nd_o' ESCAPE '$' AS "false";

-- strings.sql:470
SELECT 'i_dio' NOT LIKE 'i$_nd_o' ESCAPE '$' AS "true";

-- strings.sql:472
SELECT 'i_dio' LIKE 'i$_d%o' ESCAPE '$' AS "true";

-- strings.sql:473
SELECT 'i_dio' NOT LIKE 'i$_d%o' ESCAPE '$' AS "false";

-- strings.sql:475
SELECT 'a_c'::bytea LIKE 'a$__'::bytea ESCAPE '$'::bytea AS "true";

-- strings.sql:476
SELECT 'a_c'::bytea NOT LIKE 'a$__'::bytea ESCAPE '$'::bytea AS "false";

-- strings.sql:479
SELECT 'maca' LIKE 'm%aca' ESCAPE '%' AS "true";

-- strings.sql:480
SELECT 'maca' NOT LIKE 'm%aca' ESCAPE '%' AS "false";

-- strings.sql:482
SELECT 'ma%a' LIKE 'm%a%%a' ESCAPE '%' AS "true";

-- strings.sql:483
SELECT 'ma%a' NOT LIKE 'm%a%%a' ESCAPE '%' AS "false";

-- strings.sql:485
SELECT 'bear' LIKE 'b_ear' ESCAPE '_' AS "true";

-- strings.sql:486
SELECT 'bear' NOT LIKE 'b_ear' ESCAPE '_' AS "false";

-- strings.sql:488
SELECT 'be_r' LIKE 'b_e__r' ESCAPE '_' AS "true";

-- strings.sql:489
SELECT 'be_r' NOT LIKE 'b_e__r' ESCAPE '_' AS "false";

-- strings.sql:491
SELECT 'be_r' LIKE '__e__r' ESCAPE '_' AS "false";

-- strings.sql:492
SELECT 'be_r' NOT LIKE '__e__r' ESCAPE '_' AS "true";

-- strings.sql:500
SELECT 'hawkeye' ILIKE 'h%' AS "true";

-- strings.sql:501
SELECT 'hawkeye' NOT ILIKE 'h%' AS "false";

-- strings.sql:503
SELECT 'hawkeye' ILIKE 'H%' AS "true";

-- strings.sql:504
SELECT 'hawkeye' NOT ILIKE 'H%' AS "false";

-- strings.sql:506
SELECT 'hawkeye' ILIKE 'H%Eye' AS "true";

-- strings.sql:507
SELECT 'hawkeye' NOT ILIKE 'H%Eye' AS "false";

-- strings.sql:509
SELECT 'Hawkeye' ILIKE 'h%' AS "true";

-- strings.sql:510
SELECT 'Hawkeye' NOT ILIKE 'h%' AS "false";

-- strings.sql:512
SELECT 'ABC'::name ILIKE '_b_' AS "true";

-- strings.sql:513
SELECT 'ABC'::name NOT ILIKE '_b_' AS "false";

-- strings.sql:519
SELECT 'foo' LIKE '_%' as t, 'f' LIKE '_%' as t, '' LIKE '_%' as f;

-- strings.sql:520
SELECT 'foo' LIKE '%_' as t, 'f' LIKE '%_' as t, '' LIKE '%_' as f;

-- strings.sql:522
SELECT 'foo' LIKE '__%' as t, 'foo' LIKE '___%' as t, 'foo' LIKE '____%' as f;

-- strings.sql:523
SELECT 'foo' LIKE '%__' as t, 'foo' LIKE '%___' as t, 'foo' LIKE '%____' as f;

-- strings.sql:525
SELECT 'jack' LIKE '%____%' AS t;

-- strings.sql:532 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE texttest (a text PRIMARY KEY, b int);

-- strings.sql:533
SELECT * FROM texttest WHERE a LIKE '%1%';

-- strings.sql:535 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE byteatest (a bytea PRIMARY KEY, b int);

-- strings.sql:536
SELECT * FROM byteatest WHERE a LIKE '%1%';

-- strings.sql:538
DROP TABLE texttest, byteatest;

-- strings.sql:546
SELECT 'unknown' || ' and unknown' AS "Concat unknown types";

-- strings.sql:548
SELECT text 'text' || ' and unknown' AS "Concat text to unknown type";

-- strings.sql:550
SELECT char(20) 'characters' || ' and text' AS "Concat char to unknown type";

-- strings.sql:552
SELECT text 'text' || char(20) ' and characters' AS "Concat text to char";

-- strings.sql:554
SELECT text 'text' || varchar ' and varchar' AS "Concat text to varchar";

-- strings.sql:559 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE toasttest(f1 text);

-- strings.sql:561
insert into toasttest values(repeat('1234567890',10000));

-- strings.sql:562
insert into toasttest values(repeat('1234567890',10000));

-- strings.sql:569
insert into toasttest values(repeat('1234567890',10000));

-- strings.sql:570
insert into toasttest values(repeat('1234567890',10000));

-- strings.sql:574
SELECT substr(f1, -1, 5) from toasttest;

-- strings.sql:577
SELECT substr(f1, 5, -1) from toasttest;

-- strings.sql:581
SELECT substr(f1, 99995) from toasttest;

-- strings.sql:585
SELECT substr(f1, 99995, 10) from toasttest;

-- strings.sql:588
INSERT INTO toasttest values (repeat('1234567890',300));

-- strings.sql:589
INSERT INTO toasttest values (repeat('1234567890',300));

-- strings.sql:590
INSERT INTO toasttest values (repeat('1234567890',300));

-- strings.sql:591
INSERT INTO toasttest values (repeat('1234567890',300));

-- strings.sql:598
INSERT INTO toasttest values (repeat('1234567890',300));

-- strings.sql:599
INSERT INTO toasttest values (repeat('1234567890',300));

-- strings.sql:600
INSERT INTO toasttest values (repeat('1234567890',300));

-- strings.sql:601
INSERT INTO toasttest values (repeat('1234567890',300));

-- strings.sql:606
DROP TABLE toasttest;

-- strings.sql:611 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE toasttest(f1 bytea);

-- strings.sql:613
insert into toasttest values(decode(repeat('1234567890',10000),'escape'));

-- strings.sql:614
insert into toasttest values(decode(repeat('1234567890',10000),'escape'));

-- strings.sql:621
insert into toasttest values(decode(repeat('1234567890',10000),'escape'));

-- strings.sql:622
insert into toasttest values(decode(repeat('1234567890',10000),'escape'));

-- strings.sql:626
SELECT substr(f1, -1, 5) from toasttest;

-- strings.sql:629
SELECT substr(f1, 5, -1) from toasttest;

-- strings.sql:633
SELECT substr(f1, 99995) from toasttest;

-- strings.sql:637
SELECT substr(f1, 99995, 10) from toasttest;

-- strings.sql:639
DROP TABLE toasttest;

-- strings.sql:648 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE toasttest (c char(4096));

-- strings.sql:649
INSERT INTO toasttest VALUES('x');

-- strings.sql:650
SELECT length(c), c::text FROM toasttest;

-- strings.sql:651
SELECT c FROM toasttest;

-- strings.sql:652
DROP TABLE toasttest;

-- strings.sql:658
SELECT length('abcdef') AS "length_6";

-- strings.sql:664
SELECT strpos('abcdef', 'cd') AS "pos_3";

-- strings.sql:666
SELECT strpos('abcdef', 'xy') AS "pos_0";

-- strings.sql:668
SELECT strpos('abcdef', '') AS "pos_1";

-- strings.sql:670
SELECT strpos('', 'xy') AS "pos_0";

-- strings.sql:672
SELECT strpos('', '') AS "pos_1";

-- strings.sql:677
SELECT replace('abcdef', 'de', '45') AS "abc45f";

-- strings.sql:679
SELECT replace('yabadabadoo', 'ba', '123') AS "ya123da123doo";

-- strings.sql:681
SELECT replace('yabadoo', 'bad', '') AS "yaoo";

-- strings.sql:686
select split_part('','@',1) AS "empty string";

-- strings.sql:688
select split_part('','@',-1) AS "empty string";

-- strings.sql:690
select split_part('joeuser@mydatabase','',1) AS "joeuser@mydatabase";

-- strings.sql:692
select split_part('joeuser@mydatabase','',2) AS "empty string";

-- strings.sql:694
select split_part('joeuser@mydatabase','',-1) AS "joeuser@mydatabase";

-- strings.sql:696
select split_part('joeuser@mydatabase','',-2) AS "empty string";

-- strings.sql:698
select split_part('joeuser@mydatabase','@',0) AS "an error";

-- strings.sql:700
select split_part('joeuser@mydatabase','@@',1) AS "joeuser@mydatabase";

-- strings.sql:702
select split_part('joeuser@mydatabase','@@',2) AS "empty string";

-- strings.sql:704
select split_part('joeuser@mydatabase','@',1) AS "joeuser";

-- strings.sql:706
select split_part('joeuser@mydatabase','@',2) AS "mydatabase";

-- strings.sql:708
select split_part('joeuser@mydatabase','@',3) AS "empty string";

-- strings.sql:710
select split_part('@joeuser@mydatabase@','@',2) AS "joeuser";

-- strings.sql:712
select split_part('joeuser@mydatabase','@',-1) AS "mydatabase";

-- strings.sql:714
select split_part('joeuser@mydatabase','@',-2) AS "joeuser";

-- strings.sql:716
select split_part('joeuser@mydatabase','@',-3) AS "empty string";

-- strings.sql:718
select split_part('@joeuser@mydatabase@','@',-2) AS "mydatabase";

-- strings.sql:723
select to_bin(-1234) AS "11111111111111111111101100101110";

-- strings.sql:724
select to_bin(-1234::bigint);

-- strings.sql:725
select to_bin(256*256*256 - 1) AS "111111111111111111111111";

-- strings.sql:726
select to_bin(256::bigint*256::bigint*256::bigint*256::bigint - 1) AS "11111111111111111111111111111111";

-- strings.sql:728
select to_oct(-1234) AS "37777775456";

-- strings.sql:729
select to_oct(-1234::bigint) AS "1777777777777777775456";

-- strings.sql:730
select to_oct(256*256*256 - 1) AS "77777777";

-- strings.sql:731
select to_oct(256::bigint*256::bigint*256::bigint*256::bigint - 1) AS "37777777777";

-- strings.sql:733
select to_hex(-1234) AS "fffffb2e";

-- strings.sql:734
select to_hex(-1234::bigint) AS "fffffffffffffb2e";

-- strings.sql:735
select to_hex(256*256*256 - 1) AS "ffffff";

-- strings.sql:736
select to_hex(256::bigint*256::bigint*256::bigint*256::bigint - 1) AS "ffffffff";

-- strings.sql:743
SELECT sha224('');

-- strings.sql:744
SELECT sha224('The quick brown fox jumps over the lazy dog.');

-- strings.sql:746
SELECT sha256('');

-- strings.sql:747
SELECT sha256('The quick brown fox jumps over the lazy dog.');

-- strings.sql:749
SELECT sha384('');

-- strings.sql:750
SELECT sha384('The quick brown fox jumps over the lazy dog.');

-- strings.sql:752
SELECT sha512('');

-- strings.sql:753
SELECT sha512('The quick brown fox jumps over the lazy dog.');

-- strings.sql:758
SELECT crc32('');

-- strings.sql:759
SELECT crc32('The quick brown fox jumps over the lazy dog.');

-- strings.sql:761
SELECT crc32c('');

-- strings.sql:762
SELECT crc32c('The quick brown fox jumps over the lazy dog.');

-- strings.sql:764
SELECT crc32c(repeat('A', 127)::bytea);

-- strings.sql:765
SELECT crc32c(repeat('A', 128)::bytea);

-- strings.sql:766
SELECT crc32c(repeat('A', 129)::bytea);

-- strings.sql:767
SELECT crc32c(repeat('A', 800)::bytea);

-- strings.sql:772
SELECT encode('\x1234567890abcdef00', 'hex');

-- strings.sql:773
SELECT decode('1234567890abcdef00', 'hex');

-- strings.sql:775
SELECT decode(encode(('\x' || repeat('1234567890abcdef0001', 7))::bytea,
                     'base64'), 'base64');

-- strings.sql:777
SELECT encode('\x1234567890abcdef00', 'escape');

-- strings.sql:778
SELECT decode(encode('\x1234567890abcdef00', 'escape'), 'escape');

-- strings.sql:783
SELECT get_bit('\x1234567890abcdef00'::bytea, 43);

-- strings.sql:784
SELECT get_bit('\x1234567890abcdef00'::bytea, 99);

-- strings.sql:785
SELECT set_bit('\x1234567890abcdef00'::bytea, 43, 0);

-- strings.sql:786
SELECT set_bit('\x1234567890abcdef00'::bytea, 99, 0);

-- strings.sql:787
SELECT get_byte('\x1234567890abcdef00'::bytea, 3);

-- strings.sql:788
SELECT get_byte('\x1234567890abcdef00'::bytea, 99);

-- strings.sql:789
SELECT set_byte('\x1234567890abcdef00'::bytea, 7, 11);

-- strings.sql:790
SELECT set_byte('\x1234567890abcdef00'::bytea, 99, 11);

-- strings.sql:795
SELECT 0x1234::int2::bytea AS "\x1234", (-0x1234)::int2::bytea AS "\xedcc";

-- strings.sql:796
SELECT 0x12345678::int4::bytea AS "\x12345678", (-0x12345678)::int4::bytea AS "\xedcba988";

-- strings.sql:797
SELECT 0x1122334455667788::int8::bytea AS "\x1122334455667788",
       (-0x1122334455667788)::int8::bytea AS "\xeeddccbbaa998878";

-- strings.sql:800
SELECT ''::bytea::int2 AS "0";

-- strings.sql:801
SELECT '\x12'::bytea::int2 AS "18";

-- strings.sql:802
SELECT '\x1234'::bytea::int2 AS "4460";

-- strings.sql:803
SELECT '\x123456'::bytea::int2;

-- strings.sql:805
SELECT ''::bytea::int4 AS "0";

-- strings.sql:806
SELECT '\x12'::bytea::int4 AS "18";

-- strings.sql:807
SELECT '\x12345678'::bytea::int4 AS "305419896";

-- strings.sql:808
SELECT '\x123456789A'::bytea::int4;

-- strings.sql:810
SELECT ''::bytea::int8 AS "0";

-- strings.sql:811
SELECT '\x12'::bytea::int8 AS "18";

-- strings.sql:812
SELECT '\x1122334455667788'::bytea::int8 AS "1234605616436508552";

-- strings.sql:813
SELECT '\x112233445566778899'::bytea::int8;

-- strings.sql:816
SELECT '\x8000'::bytea::int2 AS "-32768", '\x7FFF'::bytea::int2 AS "32767";

-- strings.sql:817
SELECT '\x80000000'::bytea::int4 AS "-2147483648", '\x7FFFFFFF'::bytea::int4 AS "2147483647";

-- strings.sql:818
SELECT '\x8000000000000000'::bytea::int8 AS "-9223372036854775808",
       '\x7FFFFFFFFFFFFFFF'::bytea::int8 AS "9223372036854775807";

-- strings.sql:836
select 'a\bcd' as f1, 'a\b''cd' as f2, 'a\b''''cd' as f3, 'abcd\'   as f4, 'ab\''cd' as f5, '\\' as f6;

-- strings.sql:845
select 'a\bcd' as f1, 'a\b''cd' as f2, 'a\b''''cd' as f3, 'abcd\'   as f4, 'ab\''cd' as f5, '\\' as f6;

-- strings.sql:859
SELECT initcap('hi THOMAS');

-- strings.sql:861
SELECT lpad('hi', 5, 'xy');

-- strings.sql:862
SELECT lpad('hi', 5);

-- strings.sql:863
SELECT lpad('hi', -5, 'xy');

-- strings.sql:864
SELECT lpad('hello', 2);

-- strings.sql:865
SELECT lpad('hi', 5, '');

-- strings.sql:867
SELECT rpad('hi', 5, 'xy');

-- strings.sql:868
SELECT rpad('hi', 5);

-- strings.sql:869
SELECT rpad('hi', -5, 'xy');

-- strings.sql:870
SELECT rpad('hello', 2);

-- strings.sql:871
SELECT rpad('hi', 5, '');

-- strings.sql:873
SELECT ltrim('zzzytrim', 'xyz');

-- strings.sql:875
SELECT translate('', '14', 'ax');

-- strings.sql:876
SELECT translate('12345', '14', 'ax');

-- strings.sql:877
SELECT translate('12345', '134', 'a');

-- strings.sql:879
SELECT ascii('x');

-- strings.sql:880
SELECT ascii('');

-- strings.sql:882
SELECT chr(65);

-- strings.sql:883
SELECT chr(0);

-- strings.sql:885
SELECT repeat('Pg', 4);

-- strings.sql:886
SELECT repeat('Pg', -4);

-- strings.sql:888
SELECT SUBSTRING('1234567890'::bytea FROM 3) "34567890";

-- strings.sql:889
SELECT SUBSTRING('1234567890'::bytea FROM 4 FOR 3) AS "456";

-- strings.sql:890
SELECT SUBSTRING('string'::bytea FROM 2 FOR 2147483646) AS "tring";

-- strings.sql:891
SELECT SUBSTRING('string'::bytea FROM -10 FOR 2147483646) AS "string";

-- strings.sql:892
SELECT SUBSTRING('string'::bytea FROM -10 FOR -2147483646) AS "error";

-- strings.sql:894
SELECT trim(E'\\000'::bytea from E'\\000Tom\\000'::bytea);

-- strings.sql:895
SELECT trim(leading E'\\000'::bytea from E'\\000Tom\\000'::bytea);

-- strings.sql:896
SELECT trim(trailing E'\\000'::bytea from E'\\000Tom\\000'::bytea);

-- strings.sql:897
SELECT btrim(E'\\000trim\\000'::bytea, E'\\000'::bytea);

-- strings.sql:898
SELECT btrim(''::bytea, E'\\000'::bytea);

-- strings.sql:899
SELECT btrim(E'\\000trim\\000'::bytea, ''::bytea);

-- strings.sql:900
SELECT encode(overlay(E'Th\\000omas'::bytea placing E'Th\\001omas'::bytea from 2),'escape');

-- strings.sql:901
SELECT encode(overlay(E'Th\\000omas'::bytea placing E'\\002\\003'::bytea from 8),'escape');

-- strings.sql:902
SELECT encode(overlay(E'Th\\000omas'::bytea placing E'\\002\\003'::bytea from 5 for 3),'escape');

-- strings.sql:904
SELECT bit_count('\x1234567890'::bytea);

-- strings.sql:906
SELECT unistr('\0064at\+0000610');

-- strings.sql:907
SELECT unistr('d\u0061t\U000000610');

-- strings.sql:908
SELECT unistr('a\\b');

-- strings.sql:910
SELECT unistr('wrong: \db99');

-- strings.sql:911
SELECT unistr('wrong: \db99\0061');

-- strings.sql:912
SELECT unistr('wrong: \+00db99\+000061');

-- strings.sql:913
SELECT unistr('wrong: \+2FFFFF');

-- strings.sql:914
SELECT unistr('wrong: \udb99\u0061');

-- strings.sql:915
SELECT unistr('wrong: \U0000db99\U00000061');

-- strings.sql:916
SELECT unistr('wrong: \U002FFFFF');

-- strings.sql:917
SELECT unistr('wrong: \xyz');
