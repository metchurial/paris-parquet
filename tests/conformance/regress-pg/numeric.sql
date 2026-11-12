-- Ported from PostgreSQL REL_18_6's src/test/regress/sql/numeric.sql by tools/oracles/regress-pg.mjs (see README.md and NOTICE):
-- the statements that read data, with the tables they need; each is preceded by its line in the upstream file.
--IMPORT setup/tables.sql.inc

-- numeric.sql:5 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_data (id int4, val numeric(210,10));

-- numeric.sql:6 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_exp_add (id1 int4, id2 int4, expected numeric(210,10));

-- numeric.sql:7 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_exp_sub (id1 int4, id2 int4, expected numeric(210,10));

-- numeric.sql:8 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_exp_div (id1 int4, id2 int4, expected numeric(210,10));

-- numeric.sql:9 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_exp_mul (id1 int4, id2 int4, expected numeric(210,10));

-- numeric.sql:10 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_exp_sqrt (id int4, expected numeric(210,10));

-- numeric.sql:11 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_exp_ln (id int4, expected numeric(210,10));

-- numeric.sql:12 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_exp_log10 (id int4, expected numeric(210,10));

-- numeric.sql:13 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_exp_power_10_ln (id int4, expected numeric(210,10));

-- numeric.sql:15 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_result (id1 int4, id2 int4, result numeric(210,10));

-- numeric.sql:24
INSERT INTO num_exp_add VALUES (0,0,'0');

-- numeric.sql:25
INSERT INTO num_exp_sub VALUES (0,0,'0');

-- numeric.sql:26
INSERT INTO num_exp_mul VALUES (0,0,'0');

-- numeric.sql:27
INSERT INTO num_exp_div VALUES (0,0,'NaN');

-- numeric.sql:28
INSERT INTO num_exp_add VALUES (0,1,'0');

-- numeric.sql:29
INSERT INTO num_exp_sub VALUES (0,1,'0');

-- numeric.sql:30
INSERT INTO num_exp_mul VALUES (0,1,'0');

-- numeric.sql:31
INSERT INTO num_exp_div VALUES (0,1,'NaN');

-- numeric.sql:32
INSERT INTO num_exp_add VALUES (0,2,'-34338492.215397047');

-- numeric.sql:33
INSERT INTO num_exp_sub VALUES (0,2,'34338492.215397047');

-- numeric.sql:34
INSERT INTO num_exp_mul VALUES (0,2,'0');

-- numeric.sql:35
INSERT INTO num_exp_div VALUES (0,2,'0');

-- numeric.sql:36
INSERT INTO num_exp_add VALUES (0,3,'4.31');

-- numeric.sql:37
INSERT INTO num_exp_sub VALUES (0,3,'-4.31');

-- numeric.sql:38
INSERT INTO num_exp_mul VALUES (0,3,'0');

-- numeric.sql:39
INSERT INTO num_exp_div VALUES (0,3,'0');

-- numeric.sql:40
INSERT INTO num_exp_add VALUES (0,4,'7799461.4119');

-- numeric.sql:41
INSERT INTO num_exp_sub VALUES (0,4,'-7799461.4119');

-- numeric.sql:42
INSERT INTO num_exp_mul VALUES (0,4,'0');

-- numeric.sql:43
INSERT INTO num_exp_div VALUES (0,4,'0');

-- numeric.sql:44
INSERT INTO num_exp_add VALUES (0,5,'16397.038491');

-- numeric.sql:45
INSERT INTO num_exp_sub VALUES (0,5,'-16397.038491');

-- numeric.sql:46
INSERT INTO num_exp_mul VALUES (0,5,'0');

-- numeric.sql:47
INSERT INTO num_exp_div VALUES (0,5,'0');

-- numeric.sql:48
INSERT INTO num_exp_add VALUES (0,6,'93901.57763026');

-- numeric.sql:49
INSERT INTO num_exp_sub VALUES (0,6,'-93901.57763026');

-- numeric.sql:50
INSERT INTO num_exp_mul VALUES (0,6,'0');

-- numeric.sql:51
INSERT INTO num_exp_div VALUES (0,6,'0');

-- numeric.sql:52
INSERT INTO num_exp_add VALUES (0,7,'-83028485');

-- numeric.sql:53
INSERT INTO num_exp_sub VALUES (0,7,'83028485');

-- numeric.sql:54
INSERT INTO num_exp_mul VALUES (0,7,'0');

-- numeric.sql:55
INSERT INTO num_exp_div VALUES (0,7,'0');

-- numeric.sql:56
INSERT INTO num_exp_add VALUES (0,8,'74881');

-- numeric.sql:57
INSERT INTO num_exp_sub VALUES (0,8,'-74881');

-- numeric.sql:58
INSERT INTO num_exp_mul VALUES (0,8,'0');

-- numeric.sql:59
INSERT INTO num_exp_div VALUES (0,8,'0');

-- numeric.sql:60
INSERT INTO num_exp_add VALUES (0,9,'-24926804.045047420');

-- numeric.sql:61
INSERT INTO num_exp_sub VALUES (0,9,'24926804.045047420');

-- numeric.sql:62
INSERT INTO num_exp_mul VALUES (0,9,'0');

-- numeric.sql:63
INSERT INTO num_exp_div VALUES (0,9,'0');

-- numeric.sql:64
INSERT INTO num_exp_add VALUES (1,0,'0');

-- numeric.sql:65
INSERT INTO num_exp_sub VALUES (1,0,'0');

-- numeric.sql:66
INSERT INTO num_exp_mul VALUES (1,0,'0');

-- numeric.sql:67
INSERT INTO num_exp_div VALUES (1,0,'NaN');

-- numeric.sql:68
INSERT INTO num_exp_add VALUES (1,1,'0');

-- numeric.sql:69
INSERT INTO num_exp_sub VALUES (1,1,'0');

-- numeric.sql:70
INSERT INTO num_exp_mul VALUES (1,1,'0');

-- numeric.sql:71
INSERT INTO num_exp_div VALUES (1,1,'NaN');

-- numeric.sql:72
INSERT INTO num_exp_add VALUES (1,2,'-34338492.215397047');

-- numeric.sql:73
INSERT INTO num_exp_sub VALUES (1,2,'34338492.215397047');

-- numeric.sql:74
INSERT INTO num_exp_mul VALUES (1,2,'0');

-- numeric.sql:75
INSERT INTO num_exp_div VALUES (1,2,'0');

-- numeric.sql:76
INSERT INTO num_exp_add VALUES (1,3,'4.31');

-- numeric.sql:77
INSERT INTO num_exp_sub VALUES (1,3,'-4.31');

-- numeric.sql:78
INSERT INTO num_exp_mul VALUES (1,3,'0');

-- numeric.sql:79
INSERT INTO num_exp_div VALUES (1,3,'0');

-- numeric.sql:80
INSERT INTO num_exp_add VALUES (1,4,'7799461.4119');

-- numeric.sql:81
INSERT INTO num_exp_sub VALUES (1,4,'-7799461.4119');

-- numeric.sql:82
INSERT INTO num_exp_mul VALUES (1,4,'0');

-- numeric.sql:83
INSERT INTO num_exp_div VALUES (1,4,'0');

-- numeric.sql:84
INSERT INTO num_exp_add VALUES (1,5,'16397.038491');

-- numeric.sql:85
INSERT INTO num_exp_sub VALUES (1,5,'-16397.038491');

-- numeric.sql:86
INSERT INTO num_exp_mul VALUES (1,5,'0');

-- numeric.sql:87
INSERT INTO num_exp_div VALUES (1,5,'0');

-- numeric.sql:88
INSERT INTO num_exp_add VALUES (1,6,'93901.57763026');

-- numeric.sql:89
INSERT INTO num_exp_sub VALUES (1,6,'-93901.57763026');

-- numeric.sql:90
INSERT INTO num_exp_mul VALUES (1,6,'0');

-- numeric.sql:91
INSERT INTO num_exp_div VALUES (1,6,'0');

-- numeric.sql:92
INSERT INTO num_exp_add VALUES (1,7,'-83028485');

-- numeric.sql:93
INSERT INTO num_exp_sub VALUES (1,7,'83028485');

-- numeric.sql:94
INSERT INTO num_exp_mul VALUES (1,7,'0');

-- numeric.sql:95
INSERT INTO num_exp_div VALUES (1,7,'0');

-- numeric.sql:96
INSERT INTO num_exp_add VALUES (1,8,'74881');

-- numeric.sql:97
INSERT INTO num_exp_sub VALUES (1,8,'-74881');

-- numeric.sql:98
INSERT INTO num_exp_mul VALUES (1,8,'0');

-- numeric.sql:99
INSERT INTO num_exp_div VALUES (1,8,'0');

-- numeric.sql:100
INSERT INTO num_exp_add VALUES (1,9,'-24926804.045047420');

-- numeric.sql:101
INSERT INTO num_exp_sub VALUES (1,9,'24926804.045047420');

-- numeric.sql:102
INSERT INTO num_exp_mul VALUES (1,9,'0');

-- numeric.sql:103
INSERT INTO num_exp_div VALUES (1,9,'0');

-- numeric.sql:104
INSERT INTO num_exp_add VALUES (2,0,'-34338492.215397047');

-- numeric.sql:105
INSERT INTO num_exp_sub VALUES (2,0,'-34338492.215397047');

-- numeric.sql:106
INSERT INTO num_exp_mul VALUES (2,0,'0');

-- numeric.sql:107
INSERT INTO num_exp_div VALUES (2,0,'NaN');

-- numeric.sql:108
INSERT INTO num_exp_add VALUES (2,1,'-34338492.215397047');

-- numeric.sql:109
INSERT INTO num_exp_sub VALUES (2,1,'-34338492.215397047');

-- numeric.sql:110
INSERT INTO num_exp_mul VALUES (2,1,'0');

-- numeric.sql:111
INSERT INTO num_exp_div VALUES (2,1,'NaN');

-- numeric.sql:112
INSERT INTO num_exp_add VALUES (2,2,'-68676984.430794094');

-- numeric.sql:113
INSERT INTO num_exp_sub VALUES (2,2,'0');

-- numeric.sql:114
INSERT INTO num_exp_mul VALUES (2,2,'1179132047626883.596862135856320209');

-- numeric.sql:115
INSERT INTO num_exp_div VALUES (2,2,'1.00000000000000000000');

-- numeric.sql:116
INSERT INTO num_exp_add VALUES (2,3,'-34338487.905397047');

-- numeric.sql:117
INSERT INTO num_exp_sub VALUES (2,3,'-34338496.525397047');

-- numeric.sql:118
INSERT INTO num_exp_mul VALUES (2,3,'-147998901.44836127257');

-- numeric.sql:119
INSERT INTO num_exp_div VALUES (2,3,'-7967167.56737750510440835266');

-- numeric.sql:120
INSERT INTO num_exp_add VALUES (2,4,'-26539030.803497047');

-- numeric.sql:121
INSERT INTO num_exp_sub VALUES (2,4,'-42137953.627297047');

-- numeric.sql:122
INSERT INTO num_exp_mul VALUES (2,4,'-267821744976817.8111137106593');

-- numeric.sql:123
INSERT INTO num_exp_div VALUES (2,4,'-4.40267480046830116685');

-- numeric.sql:124
INSERT INTO num_exp_add VALUES (2,5,'-34322095.176906047');

-- numeric.sql:125
INSERT INTO num_exp_sub VALUES (2,5,'-34354889.253888047');

-- numeric.sql:126
INSERT INTO num_exp_mul VALUES (2,5,'-563049578578.769242506736077');

-- numeric.sql:127
INSERT INTO num_exp_div VALUES (2,5,'-2094.18866914563535496429');

-- numeric.sql:128
INSERT INTO num_exp_add VALUES (2,6,'-34244590.637766787');

-- numeric.sql:129
INSERT INTO num_exp_sub VALUES (2,6,'-34432393.793027307');

-- numeric.sql:130
INSERT INTO num_exp_mul VALUES (2,6,'-3224438592470.18449811926184222');

-- numeric.sql:131
INSERT INTO num_exp_div VALUES (2,6,'-365.68599891479766440940');

-- numeric.sql:132
INSERT INTO num_exp_add VALUES (2,7,'-117366977.215397047');

-- numeric.sql:133
INSERT INTO num_exp_sub VALUES (2,7,'48689992.784602953');

-- numeric.sql:134
INSERT INTO num_exp_mul VALUES (2,7,'2851072985828710.485883795');

-- numeric.sql:135
INSERT INTO num_exp_div VALUES (2,7,'.41357483778485235518');

-- numeric.sql:136
INSERT INTO num_exp_add VALUES (2,8,'-34263611.215397047');

-- numeric.sql:137
INSERT INTO num_exp_sub VALUES (2,8,'-34413373.215397047');

-- numeric.sql:138
INSERT INTO num_exp_mul VALUES (2,8,'-2571300635581.146276407');

-- numeric.sql:139
INSERT INTO num_exp_div VALUES (2,8,'-458.57416721727870888476');

-- numeric.sql:140
INSERT INTO num_exp_add VALUES (2,9,'-59265296.260444467');

-- numeric.sql:141
INSERT INTO num_exp_sub VALUES (2,9,'-9411688.170349627');

-- numeric.sql:142
INSERT INTO num_exp_mul VALUES (2,9,'855948866655588.453741509242968740');

-- numeric.sql:143
INSERT INTO num_exp_div VALUES (2,9,'1.37757299946438931811');

-- numeric.sql:144
INSERT INTO num_exp_add VALUES (3,0,'4.31');

-- numeric.sql:145
INSERT INTO num_exp_sub VALUES (3,0,'4.31');

-- numeric.sql:146
INSERT INTO num_exp_mul VALUES (3,0,'0');

-- numeric.sql:147
INSERT INTO num_exp_div VALUES (3,0,'NaN');

-- numeric.sql:148
INSERT INTO num_exp_add VALUES (3,1,'4.31');

-- numeric.sql:149
INSERT INTO num_exp_sub VALUES (3,1,'4.31');

-- numeric.sql:150
INSERT INTO num_exp_mul VALUES (3,1,'0');

-- numeric.sql:151
INSERT INTO num_exp_div VALUES (3,1,'NaN');

-- numeric.sql:152
INSERT INTO num_exp_add VALUES (3,2,'-34338487.905397047');

-- numeric.sql:153
INSERT INTO num_exp_sub VALUES (3,2,'34338496.525397047');

-- numeric.sql:154
INSERT INTO num_exp_mul VALUES (3,2,'-147998901.44836127257');

-- numeric.sql:155
INSERT INTO num_exp_div VALUES (3,2,'-.00000012551512084352');

-- numeric.sql:156
INSERT INTO num_exp_add VALUES (3,3,'8.62');

-- numeric.sql:157
INSERT INTO num_exp_sub VALUES (3,3,'0');

-- numeric.sql:158
INSERT INTO num_exp_mul VALUES (3,3,'18.5761');

-- numeric.sql:159
INSERT INTO num_exp_div VALUES (3,3,'1.00000000000000000000');

-- numeric.sql:160
INSERT INTO num_exp_add VALUES (3,4,'7799465.7219');

-- numeric.sql:161
INSERT INTO num_exp_sub VALUES (3,4,'-7799457.1019');

-- numeric.sql:162
INSERT INTO num_exp_mul VALUES (3,4,'33615678.685289');

-- numeric.sql:163
INSERT INTO num_exp_div VALUES (3,4,'.00000055260225961552');

-- numeric.sql:164
INSERT INTO num_exp_add VALUES (3,5,'16401.348491');

-- numeric.sql:165
INSERT INTO num_exp_sub VALUES (3,5,'-16392.728491');

-- numeric.sql:166
INSERT INTO num_exp_mul VALUES (3,5,'70671.23589621');

-- numeric.sql:167
INSERT INTO num_exp_div VALUES (3,5,'.00026285234387695504');

-- numeric.sql:168
INSERT INTO num_exp_add VALUES (3,6,'93905.88763026');

-- numeric.sql:169
INSERT INTO num_exp_sub VALUES (3,6,'-93897.26763026');

-- numeric.sql:170
INSERT INTO num_exp_mul VALUES (3,6,'404715.7995864206');

-- numeric.sql:171
INSERT INTO num_exp_div VALUES (3,6,'.00004589912234457595');

-- numeric.sql:172
INSERT INTO num_exp_add VALUES (3,7,'-83028480.69');

-- numeric.sql:173
INSERT INTO num_exp_sub VALUES (3,7,'83028489.31');

-- numeric.sql:174
INSERT INTO num_exp_mul VALUES (3,7,'-357852770.35');

-- numeric.sql:175
INSERT INTO num_exp_div VALUES (3,7,'-.00000005190989574240');

-- numeric.sql:176
INSERT INTO num_exp_add VALUES (3,8,'74885.31');

-- numeric.sql:177
INSERT INTO num_exp_sub VALUES (3,8,'-74876.69');

-- numeric.sql:178
INSERT INTO num_exp_mul VALUES (3,8,'322737.11');

-- numeric.sql:179
INSERT INTO num_exp_div VALUES (3,8,'.00005755799201399553');

-- numeric.sql:180
INSERT INTO num_exp_add VALUES (3,9,'-24926799.735047420');

-- numeric.sql:181
INSERT INTO num_exp_sub VALUES (3,9,'24926808.355047420');

-- numeric.sql:182
INSERT INTO num_exp_mul VALUES (3,9,'-107434525.43415438020');

-- numeric.sql:183
INSERT INTO num_exp_div VALUES (3,9,'-.00000017290624149854');

-- numeric.sql:184
INSERT INTO num_exp_add VALUES (4,0,'7799461.4119');

-- numeric.sql:185
INSERT INTO num_exp_sub VALUES (4,0,'7799461.4119');

-- numeric.sql:186
INSERT INTO num_exp_mul VALUES (4,0,'0');

-- numeric.sql:187
INSERT INTO num_exp_div VALUES (4,0,'NaN');

-- numeric.sql:188
INSERT INTO num_exp_add VALUES (4,1,'7799461.4119');

-- numeric.sql:189
INSERT INTO num_exp_sub VALUES (4,1,'7799461.4119');

-- numeric.sql:190
INSERT INTO num_exp_mul VALUES (4,1,'0');

-- numeric.sql:191
INSERT INTO num_exp_div VALUES (4,1,'NaN');

-- numeric.sql:192
INSERT INTO num_exp_add VALUES (4,2,'-26539030.803497047');

-- numeric.sql:193
INSERT INTO num_exp_sub VALUES (4,2,'42137953.627297047');

-- numeric.sql:194
INSERT INTO num_exp_mul VALUES (4,2,'-267821744976817.8111137106593');

-- numeric.sql:195
INSERT INTO num_exp_div VALUES (4,2,'-.22713465002993920385');

-- numeric.sql:196
INSERT INTO num_exp_add VALUES (4,3,'7799465.7219');

-- numeric.sql:197
INSERT INTO num_exp_sub VALUES (4,3,'7799457.1019');

-- numeric.sql:198
INSERT INTO num_exp_mul VALUES (4,3,'33615678.685289');

-- numeric.sql:199
INSERT INTO num_exp_div VALUES (4,3,'1809619.81714617169373549883');

-- numeric.sql:200
INSERT INTO num_exp_add VALUES (4,4,'15598922.8238');

-- numeric.sql:201
INSERT INTO num_exp_sub VALUES (4,4,'0');

-- numeric.sql:202
INSERT INTO num_exp_mul VALUES (4,4,'60831598315717.14146161');

-- numeric.sql:203
INSERT INTO num_exp_div VALUES (4,4,'1.00000000000000000000');

-- numeric.sql:204
INSERT INTO num_exp_add VALUES (4,5,'7815858.450391');

-- numeric.sql:205
INSERT INTO num_exp_sub VALUES (4,5,'7783064.373409');

-- numeric.sql:206
INSERT INTO num_exp_mul VALUES (4,5,'127888068979.9935054429');

-- numeric.sql:207
INSERT INTO num_exp_div VALUES (4,5,'475.66281046305802686061');

-- numeric.sql:208
INSERT INTO num_exp_add VALUES (4,6,'7893362.98953026');

-- numeric.sql:209
INSERT INTO num_exp_sub VALUES (4,6,'7705559.83426974');

-- numeric.sql:210
INSERT INTO num_exp_mul VALUES (4,6,'732381731243.745115764094');

-- numeric.sql:211
INSERT INTO num_exp_div VALUES (4,6,'83.05996138436129499606');

-- numeric.sql:212
INSERT INTO num_exp_add VALUES (4,7,'-75229023.5881');

-- numeric.sql:213
INSERT INTO num_exp_sub VALUES (4,7,'90827946.4119');

-- numeric.sql:214
INSERT INTO num_exp_mul VALUES (4,7,'-647577464846017.9715');

-- numeric.sql:215
INSERT INTO num_exp_div VALUES (4,7,'-.09393717604145131637');

-- numeric.sql:216
INSERT INTO num_exp_add VALUES (4,8,'7874342.4119');

-- numeric.sql:217
INSERT INTO num_exp_sub VALUES (4,8,'7724580.4119');

-- numeric.sql:218
INSERT INTO num_exp_mul VALUES (4,8,'584031469984.4839');

-- numeric.sql:219
INSERT INTO num_exp_div VALUES (4,8,'104.15808298366741897143');

-- numeric.sql:220
INSERT INTO num_exp_add VALUES (4,9,'-17127342.633147420');

-- numeric.sql:221
INSERT INTO num_exp_sub VALUES (4,9,'32726265.456947420');

-- numeric.sql:222
INSERT INTO num_exp_mul VALUES (4,9,'-194415646271340.1815956522980');

-- numeric.sql:223
INSERT INTO num_exp_div VALUES (4,9,'-.31289456112403769409');

-- numeric.sql:224
INSERT INTO num_exp_add VALUES (5,0,'16397.038491');

-- numeric.sql:225
INSERT INTO num_exp_sub VALUES (5,0,'16397.038491');

-- numeric.sql:226
INSERT INTO num_exp_mul VALUES (5,0,'0');

-- numeric.sql:227
INSERT INTO num_exp_div VALUES (5,0,'NaN');

-- numeric.sql:228
INSERT INTO num_exp_add VALUES (5,1,'16397.038491');

-- numeric.sql:229
INSERT INTO num_exp_sub VALUES (5,1,'16397.038491');

-- numeric.sql:230
INSERT INTO num_exp_mul VALUES (5,1,'0');

-- numeric.sql:231
INSERT INTO num_exp_div VALUES (5,1,'NaN');

-- numeric.sql:232
INSERT INTO num_exp_add VALUES (5,2,'-34322095.176906047');

-- numeric.sql:233
INSERT INTO num_exp_sub VALUES (5,2,'34354889.253888047');

-- numeric.sql:234
INSERT INTO num_exp_mul VALUES (5,2,'-563049578578.769242506736077');

-- numeric.sql:235
INSERT INTO num_exp_div VALUES (5,2,'-.00047751189505192446');

-- numeric.sql:236
INSERT INTO num_exp_add VALUES (5,3,'16401.348491');

-- numeric.sql:237
INSERT INTO num_exp_sub VALUES (5,3,'16392.728491');

-- numeric.sql:238
INSERT INTO num_exp_mul VALUES (5,3,'70671.23589621');

-- numeric.sql:239
INSERT INTO num_exp_div VALUES (5,3,'3804.41728329466357308584');

-- numeric.sql:240
INSERT INTO num_exp_add VALUES (5,4,'7815858.450391');

-- numeric.sql:241
INSERT INTO num_exp_sub VALUES (5,4,'-7783064.373409');

-- numeric.sql:242
INSERT INTO num_exp_mul VALUES (5,4,'127888068979.9935054429');

-- numeric.sql:243
INSERT INTO num_exp_div VALUES (5,4,'.00210232958726897192');

-- numeric.sql:244
INSERT INTO num_exp_add VALUES (5,5,'32794.076982');

-- numeric.sql:245
INSERT INTO num_exp_sub VALUES (5,5,'0');

-- numeric.sql:246
INSERT INTO num_exp_mul VALUES (5,5,'268862871.275335557081');

-- numeric.sql:247
INSERT INTO num_exp_div VALUES (5,5,'1.00000000000000000000');

-- numeric.sql:248
INSERT INTO num_exp_add VALUES (5,6,'110298.61612126');

-- numeric.sql:249
INSERT INTO num_exp_sub VALUES (5,6,'-77504.53913926');

-- numeric.sql:250
INSERT INTO num_exp_mul VALUES (5,6,'1539707782.76899778633766');

-- numeric.sql:251
INSERT INTO num_exp_div VALUES (5,6,'.17461941433576102689');

-- numeric.sql:252
INSERT INTO num_exp_add VALUES (5,7,'-83012087.961509');

-- numeric.sql:253
INSERT INTO num_exp_sub VALUES (5,7,'83044882.038491');

-- numeric.sql:254
INSERT INTO num_exp_mul VALUES (5,7,'-1361421264394.416135');

-- numeric.sql:255
INSERT INTO num_exp_div VALUES (5,7,'-.00019748690453643710');

-- numeric.sql:256
INSERT INTO num_exp_add VALUES (5,8,'91278.038491');

-- numeric.sql:257
INSERT INTO num_exp_sub VALUES (5,8,'-58483.961509');

-- numeric.sql:258
INSERT INTO num_exp_mul VALUES (5,8,'1227826639.244571');

-- numeric.sql:259
INSERT INTO num_exp_div VALUES (5,8,'.21897461960978085228');

-- numeric.sql:260
INSERT INTO num_exp_add VALUES (5,9,'-24910407.006556420');

-- numeric.sql:261
INSERT INTO num_exp_sub VALUES (5,9,'24943201.083538420');

-- numeric.sql:262
INSERT INTO num_exp_mul VALUES (5,9,'-408725765384.257043660243220');

-- numeric.sql:263
INSERT INTO num_exp_div VALUES (5,9,'-.00065780749354660427');

-- numeric.sql:264
INSERT INTO num_exp_add VALUES (6,0,'93901.57763026');

-- numeric.sql:265
INSERT INTO num_exp_sub VALUES (6,0,'93901.57763026');

-- numeric.sql:266
INSERT INTO num_exp_mul VALUES (6,0,'0');

-- numeric.sql:267
INSERT INTO num_exp_div VALUES (6,0,'NaN');

-- numeric.sql:268
INSERT INTO num_exp_add VALUES (6,1,'93901.57763026');

-- numeric.sql:269
INSERT INTO num_exp_sub VALUES (6,1,'93901.57763026');

-- numeric.sql:270
INSERT INTO num_exp_mul VALUES (6,1,'0');

-- numeric.sql:271
INSERT INTO num_exp_div VALUES (6,1,'NaN');

-- numeric.sql:272
INSERT INTO num_exp_add VALUES (6,2,'-34244590.637766787');

-- numeric.sql:273
INSERT INTO num_exp_sub VALUES (6,2,'34432393.793027307');

-- numeric.sql:274
INSERT INTO num_exp_mul VALUES (6,2,'-3224438592470.18449811926184222');

-- numeric.sql:275
INSERT INTO num_exp_div VALUES (6,2,'-.00273458651128995823');

-- numeric.sql:276
INSERT INTO num_exp_add VALUES (6,3,'93905.88763026');

-- numeric.sql:277
INSERT INTO num_exp_sub VALUES (6,3,'93897.26763026');

-- numeric.sql:278
INSERT INTO num_exp_mul VALUES (6,3,'404715.7995864206');

-- numeric.sql:279
INSERT INTO num_exp_div VALUES (6,3,'21786.90896293735498839907');

-- numeric.sql:280
INSERT INTO num_exp_add VALUES (6,4,'7893362.98953026');

-- numeric.sql:281
INSERT INTO num_exp_sub VALUES (6,4,'-7705559.83426974');

-- numeric.sql:282
INSERT INTO num_exp_mul VALUES (6,4,'732381731243.745115764094');

-- numeric.sql:283
INSERT INTO num_exp_div VALUES (6,4,'.01203949512295682469');

-- numeric.sql:284
INSERT INTO num_exp_add VALUES (6,5,'110298.61612126');

-- numeric.sql:285
INSERT INTO num_exp_sub VALUES (6,5,'77504.53913926');

-- numeric.sql:286
INSERT INTO num_exp_mul VALUES (6,5,'1539707782.76899778633766');

-- numeric.sql:287
INSERT INTO num_exp_div VALUES (6,5,'5.72674008674192359679');

-- numeric.sql:288
INSERT INTO num_exp_add VALUES (6,6,'187803.15526052');

-- numeric.sql:289
INSERT INTO num_exp_sub VALUES (6,6,'0');

-- numeric.sql:290
INSERT INTO num_exp_mul VALUES (6,6,'8817506281.4517452372676676');

-- numeric.sql:291
INSERT INTO num_exp_div VALUES (6,6,'1.00000000000000000000');

-- numeric.sql:292
INSERT INTO num_exp_add VALUES (6,7,'-82934583.42236974');

-- numeric.sql:293
INSERT INTO num_exp_sub VALUES (6,7,'83122386.57763026');

-- numeric.sql:294
INSERT INTO num_exp_mul VALUES (6,7,'-7796505729750.37795610');

-- numeric.sql:295
INSERT INTO num_exp_div VALUES (6,7,'-.00113095617281538980');

-- numeric.sql:296
INSERT INTO num_exp_add VALUES (6,8,'168782.57763026');

-- numeric.sql:297
INSERT INTO num_exp_sub VALUES (6,8,'19020.57763026');

-- numeric.sql:298
INSERT INTO num_exp_mul VALUES (6,8,'7031444034.53149906');

-- numeric.sql:299
INSERT INTO num_exp_div VALUES (6,8,'1.25401073209839612184');

-- numeric.sql:300
INSERT INTO num_exp_add VALUES (6,9,'-24832902.467417160');

-- numeric.sql:301
INSERT INTO num_exp_sub VALUES (6,9,'25020705.622677680');

-- numeric.sql:302
INSERT INTO num_exp_mul VALUES (6,9,'-2340666225110.29929521292692920');

-- numeric.sql:303
INSERT INTO num_exp_div VALUES (6,9,'-.00376709254265256789');

-- numeric.sql:304
INSERT INTO num_exp_add VALUES (7,0,'-83028485');

-- numeric.sql:305
INSERT INTO num_exp_sub VALUES (7,0,'-83028485');

-- numeric.sql:306
INSERT INTO num_exp_mul VALUES (7,0,'0');

-- numeric.sql:307
INSERT INTO num_exp_div VALUES (7,0,'NaN');

-- numeric.sql:308
INSERT INTO num_exp_add VALUES (7,1,'-83028485');

-- numeric.sql:309
INSERT INTO num_exp_sub VALUES (7,1,'-83028485');

-- numeric.sql:310
INSERT INTO num_exp_mul VALUES (7,1,'0');

-- numeric.sql:311
INSERT INTO num_exp_div VALUES (7,1,'NaN');

-- numeric.sql:312
INSERT INTO num_exp_add VALUES (7,2,'-117366977.215397047');

-- numeric.sql:313
INSERT INTO num_exp_sub VALUES (7,2,'-48689992.784602953');

-- numeric.sql:314
INSERT INTO num_exp_mul VALUES (7,2,'2851072985828710.485883795');

-- numeric.sql:315
INSERT INTO num_exp_div VALUES (7,2,'2.41794207151503385700');

-- numeric.sql:316
INSERT INTO num_exp_add VALUES (7,3,'-83028480.69');

-- numeric.sql:317
INSERT INTO num_exp_sub VALUES (7,3,'-83028489.31');

-- numeric.sql:318
INSERT INTO num_exp_mul VALUES (7,3,'-357852770.35');

-- numeric.sql:319
INSERT INTO num_exp_div VALUES (7,3,'-19264149.65197215777262180974');

-- numeric.sql:320
INSERT INTO num_exp_add VALUES (7,4,'-75229023.5881');

-- numeric.sql:321
INSERT INTO num_exp_sub VALUES (7,4,'-90827946.4119');

-- numeric.sql:322
INSERT INTO num_exp_mul VALUES (7,4,'-647577464846017.9715');

-- numeric.sql:323
INSERT INTO num_exp_div VALUES (7,4,'-10.64541262725136247686');

-- numeric.sql:324
INSERT INTO num_exp_add VALUES (7,5,'-83012087.961509');

-- numeric.sql:325
INSERT INTO num_exp_sub VALUES (7,5,'-83044882.038491');

-- numeric.sql:326
INSERT INTO num_exp_mul VALUES (7,5,'-1361421264394.416135');

-- numeric.sql:327
INSERT INTO num_exp_div VALUES (7,5,'-5063.62688881730941836574');

-- numeric.sql:328
INSERT INTO num_exp_add VALUES (7,6,'-82934583.42236974');

-- numeric.sql:329
INSERT INTO num_exp_sub VALUES (7,6,'-83122386.57763026');

-- numeric.sql:330
INSERT INTO num_exp_mul VALUES (7,6,'-7796505729750.37795610');

-- numeric.sql:331
INSERT INTO num_exp_div VALUES (7,6,'-884.20756174009028770294');

-- numeric.sql:332
INSERT INTO num_exp_add VALUES (7,7,'-166056970');

-- numeric.sql:333
INSERT INTO num_exp_sub VALUES (7,7,'0');

-- numeric.sql:334
INSERT INTO num_exp_mul VALUES (7,7,'6893729321395225');

-- numeric.sql:335
INSERT INTO num_exp_div VALUES (7,7,'1.00000000000000000000');

-- numeric.sql:336
INSERT INTO num_exp_add VALUES (7,8,'-82953604');

-- numeric.sql:337
INSERT INTO num_exp_sub VALUES (7,8,'-83103366');

-- numeric.sql:338
INSERT INTO num_exp_mul VALUES (7,8,'-6217255985285');

-- numeric.sql:339
INSERT INTO num_exp_div VALUES (7,8,'-1108.80577182462841041118');

-- numeric.sql:340
INSERT INTO num_exp_add VALUES (7,9,'-107955289.045047420');

-- numeric.sql:341
INSERT INTO num_exp_sub VALUES (7,9,'-58101680.954952580');

-- numeric.sql:342
INSERT INTO num_exp_mul VALUES (7,9,'2069634775752159.035758700');

-- numeric.sql:343
INSERT INTO num_exp_div VALUES (7,9,'3.33089171198810413382');

-- numeric.sql:344
INSERT INTO num_exp_add VALUES (8,0,'74881');

-- numeric.sql:345
INSERT INTO num_exp_sub VALUES (8,0,'74881');

-- numeric.sql:346
INSERT INTO num_exp_mul VALUES (8,0,'0');

-- numeric.sql:347
INSERT INTO num_exp_div VALUES (8,0,'NaN');

-- numeric.sql:348
INSERT INTO num_exp_add VALUES (8,1,'74881');

-- numeric.sql:349
INSERT INTO num_exp_sub VALUES (8,1,'74881');

-- numeric.sql:350
INSERT INTO num_exp_mul VALUES (8,1,'0');

-- numeric.sql:351
INSERT INTO num_exp_div VALUES (8,1,'NaN');

-- numeric.sql:352
INSERT INTO num_exp_add VALUES (8,2,'-34263611.215397047');

-- numeric.sql:353
INSERT INTO num_exp_sub VALUES (8,2,'34413373.215397047');

-- numeric.sql:354
INSERT INTO num_exp_mul VALUES (8,2,'-2571300635581.146276407');

-- numeric.sql:355
INSERT INTO num_exp_div VALUES (8,2,'-.00218067233500788615');

-- numeric.sql:356
INSERT INTO num_exp_add VALUES (8,3,'74885.31');

-- numeric.sql:357
INSERT INTO num_exp_sub VALUES (8,3,'74876.69');

-- numeric.sql:358
INSERT INTO num_exp_mul VALUES (8,3,'322737.11');

-- numeric.sql:359
INSERT INTO num_exp_div VALUES (8,3,'17373.78190255220417633410');

-- numeric.sql:360
INSERT INTO num_exp_add VALUES (8,4,'7874342.4119');

-- numeric.sql:361
INSERT INTO num_exp_sub VALUES (8,4,'-7724580.4119');

-- numeric.sql:362
INSERT INTO num_exp_mul VALUES (8,4,'584031469984.4839');

-- numeric.sql:363
INSERT INTO num_exp_div VALUES (8,4,'.00960079113741758956');

-- numeric.sql:364
INSERT INTO num_exp_add VALUES (8,5,'91278.038491');

-- numeric.sql:365
INSERT INTO num_exp_sub VALUES (8,5,'58483.961509');

-- numeric.sql:366
INSERT INTO num_exp_mul VALUES (8,5,'1227826639.244571');

-- numeric.sql:367
INSERT INTO num_exp_div VALUES (8,5,'4.56673929509287019456');

-- numeric.sql:368
INSERT INTO num_exp_add VALUES (8,6,'168782.57763026');

-- numeric.sql:369
INSERT INTO num_exp_sub VALUES (8,6,'-19020.57763026');

-- numeric.sql:370
INSERT INTO num_exp_mul VALUES (8,6,'7031444034.53149906');

-- numeric.sql:371
INSERT INTO num_exp_div VALUES (8,6,'.79744134113322314424');

-- numeric.sql:372
INSERT INTO num_exp_add VALUES (8,7,'-82953604');

-- numeric.sql:373
INSERT INTO num_exp_sub VALUES (8,7,'83103366');

-- numeric.sql:374
INSERT INTO num_exp_mul VALUES (8,7,'-6217255985285');

-- numeric.sql:375
INSERT INTO num_exp_div VALUES (8,7,'-.00090187120721280172');

-- numeric.sql:376
INSERT INTO num_exp_add VALUES (8,8,'149762');

-- numeric.sql:377
INSERT INTO num_exp_sub VALUES (8,8,'0');

-- numeric.sql:378
INSERT INTO num_exp_mul VALUES (8,8,'5607164161');

-- numeric.sql:379
INSERT INTO num_exp_div VALUES (8,8,'1.00000000000000000000');

-- numeric.sql:380
INSERT INTO num_exp_add VALUES (8,9,'-24851923.045047420');

-- numeric.sql:381
INSERT INTO num_exp_sub VALUES (8,9,'25001685.045047420');

-- numeric.sql:382
INSERT INTO num_exp_mul VALUES (8,9,'-1866544013697.195857020');

-- numeric.sql:383
INSERT INTO num_exp_div VALUES (8,9,'-.00300403532938582735');

-- numeric.sql:384
INSERT INTO num_exp_add VALUES (9,0,'-24926804.045047420');

-- numeric.sql:385
INSERT INTO num_exp_sub VALUES (9,0,'-24926804.045047420');

-- numeric.sql:386
INSERT INTO num_exp_mul VALUES (9,0,'0');

-- numeric.sql:387
INSERT INTO num_exp_div VALUES (9,0,'NaN');

-- numeric.sql:388
INSERT INTO num_exp_add VALUES (9,1,'-24926804.045047420');

-- numeric.sql:389
INSERT INTO num_exp_sub VALUES (9,1,'-24926804.045047420');

-- numeric.sql:390
INSERT INTO num_exp_mul VALUES (9,1,'0');

-- numeric.sql:391
INSERT INTO num_exp_div VALUES (9,1,'NaN');

-- numeric.sql:392
INSERT INTO num_exp_add VALUES (9,2,'-59265296.260444467');

-- numeric.sql:393
INSERT INTO num_exp_sub VALUES (9,2,'9411688.170349627');

-- numeric.sql:394
INSERT INTO num_exp_mul VALUES (9,2,'855948866655588.453741509242968740');

-- numeric.sql:395
INSERT INTO num_exp_div VALUES (9,2,'.72591434384152961526');

-- numeric.sql:396
INSERT INTO num_exp_add VALUES (9,3,'-24926799.735047420');

-- numeric.sql:397
INSERT INTO num_exp_sub VALUES (9,3,'-24926808.355047420');

-- numeric.sql:398
INSERT INTO num_exp_mul VALUES (9,3,'-107434525.43415438020');

-- numeric.sql:399
INSERT INTO num_exp_div VALUES (9,3,'-5783481.21694835730858468677');

-- numeric.sql:400
INSERT INTO num_exp_add VALUES (9,4,'-17127342.633147420');

-- numeric.sql:401
INSERT INTO num_exp_sub VALUES (9,4,'-32726265.456947420');

-- numeric.sql:402
INSERT INTO num_exp_mul VALUES (9,4,'-194415646271340.1815956522980');

-- numeric.sql:403
INSERT INTO num_exp_div VALUES (9,4,'-3.19596478892958416484');

-- numeric.sql:404
INSERT INTO num_exp_add VALUES (9,5,'-24910407.006556420');

-- numeric.sql:405
INSERT INTO num_exp_sub VALUES (9,5,'-24943201.083538420');

-- numeric.sql:406
INSERT INTO num_exp_mul VALUES (9,5,'-408725765384.257043660243220');

-- numeric.sql:407
INSERT INTO num_exp_div VALUES (9,5,'-1520.20159364322004505807');

-- numeric.sql:408
INSERT INTO num_exp_add VALUES (9,6,'-24832902.467417160');

-- numeric.sql:409
INSERT INTO num_exp_sub VALUES (9,6,'-25020705.622677680');

-- numeric.sql:410
INSERT INTO num_exp_mul VALUES (9,6,'-2340666225110.29929521292692920');

-- numeric.sql:411
INSERT INTO num_exp_div VALUES (9,6,'-265.45671195426965751280');

-- numeric.sql:412
INSERT INTO num_exp_add VALUES (9,7,'-107955289.045047420');

-- numeric.sql:413
INSERT INTO num_exp_sub VALUES (9,7,'58101680.954952580');

-- numeric.sql:414
INSERT INTO num_exp_mul VALUES (9,7,'2069634775752159.035758700');

-- numeric.sql:415
INSERT INTO num_exp_div VALUES (9,7,'.30021990699995814689');

-- numeric.sql:416
INSERT INTO num_exp_add VALUES (9,8,'-24851923.045047420');

-- numeric.sql:417
INSERT INTO num_exp_sub VALUES (9,8,'-25001685.045047420');

-- numeric.sql:418
INSERT INTO num_exp_mul VALUES (9,8,'-1866544013697.195857020');

-- numeric.sql:419
INSERT INTO num_exp_div VALUES (9,8,'-332.88556569820675471748');

-- numeric.sql:420
INSERT INTO num_exp_add VALUES (9,9,'-49853608.090094840');

-- numeric.sql:421
INSERT INTO num_exp_sub VALUES (9,9,'0');

-- numeric.sql:422
INSERT INTO num_exp_mul VALUES (9,9,'621345559900192.420120630048656400');

-- numeric.sql:423
INSERT INTO num_exp_div VALUES (9,9,'1.00000000000000000000');

-- numeric.sql:426
INSERT INTO num_exp_sqrt VALUES (0,'0');

-- numeric.sql:427
INSERT INTO num_exp_sqrt VALUES (1,'0');

-- numeric.sql:428
INSERT INTO num_exp_sqrt VALUES (2,'5859.90547836712524903505');

-- numeric.sql:429
INSERT INTO num_exp_sqrt VALUES (3,'2.07605394920266944396');

-- numeric.sql:430
INSERT INTO num_exp_sqrt VALUES (4,'2792.75158435189147418923');

-- numeric.sql:431
INSERT INTO num_exp_sqrt VALUES (5,'128.05092147657509145473');

-- numeric.sql:432
INSERT INTO num_exp_sqrt VALUES (6,'306.43364311096782703406');

-- numeric.sql:433
INSERT INTO num_exp_sqrt VALUES (7,'9111.99676251039939975230');

-- numeric.sql:434
INSERT INTO num_exp_sqrt VALUES (8,'273.64392922189960397542');

-- numeric.sql:435
INSERT INTO num_exp_sqrt VALUES (9,'4992.67503899937593364766');

-- numeric.sql:438
INSERT INTO num_exp_ln VALUES (0,'NaN');

-- numeric.sql:439
INSERT INTO num_exp_ln VALUES (1,'NaN');

-- numeric.sql:440
INSERT INTO num_exp_ln VALUES (2,'17.35177750493897715514');

-- numeric.sql:441
INSERT INTO num_exp_ln VALUES (3,'1.46093790411565641971');

-- numeric.sql:442
INSERT INTO num_exp_ln VALUES (4,'15.86956523951936572464');

-- numeric.sql:443
INSERT INTO num_exp_ln VALUES (5,'9.70485601768871834038');

-- numeric.sql:444
INSERT INTO num_exp_ln VALUES (6,'11.45000246622944403127');

-- numeric.sql:445
INSERT INTO num_exp_ln VALUES (7,'18.23469429965478772991');

-- numeric.sql:446
INSERT INTO num_exp_ln VALUES (8,'11.22365546576315513668');

-- numeric.sql:447
INSERT INTO num_exp_ln VALUES (9,'17.03145425013166006962');

-- numeric.sql:450
INSERT INTO num_exp_log10 VALUES (0,'NaN');

-- numeric.sql:451
INSERT INTO num_exp_log10 VALUES (1,'NaN');

-- numeric.sql:452
INSERT INTO num_exp_log10 VALUES (2,'7.53578122160797276459');

-- numeric.sql:453
INSERT INTO num_exp_log10 VALUES (3,'.63447727016073160075');

-- numeric.sql:454
INSERT INTO num_exp_log10 VALUES (4,'6.89206461372691743345');

-- numeric.sql:455
INSERT INTO num_exp_log10 VALUES (5,'4.21476541614777768626');

-- numeric.sql:456
INSERT INTO num_exp_log10 VALUES (6,'4.97267288886207207671');

-- numeric.sql:457
INSERT INTO num_exp_log10 VALUES (7,'7.91922711353275546914');

-- numeric.sql:458
INSERT INTO num_exp_log10 VALUES (8,'4.87437163556421004138');

-- numeric.sql:459
INSERT INTO num_exp_log10 VALUES (9,'7.39666659961986567059');

-- numeric.sql:462
INSERT INTO num_exp_power_10_ln VALUES (0,'NaN');

-- numeric.sql:463
INSERT INTO num_exp_power_10_ln VALUES (1,'NaN');

-- numeric.sql:464
INSERT INTO num_exp_power_10_ln VALUES (2,'224790267919917955.13261618583642653184');

-- numeric.sql:465
INSERT INTO num_exp_power_10_ln VALUES (3,'28.90266599445155957393');

-- numeric.sql:466
INSERT INTO num_exp_power_10_ln VALUES (4,'7405685069594999.07733999469386277636');

-- numeric.sql:467
INSERT INTO num_exp_power_10_ln VALUES (5,'5068226527.32127265408584640098');

-- numeric.sql:468
INSERT INTO num_exp_power_10_ln VALUES (6,'281839893606.99372343357047819067');

-- numeric.sql:469
INSERT INTO num_exp_power_10_ln VALUES (7,'1716699575118597095.42330819910640247627');

-- numeric.sql:470
INSERT INTO num_exp_power_10_ln VALUES (8,'167361463828.07491320069016125952');

-- numeric.sql:471
INSERT INTO num_exp_power_10_ln VALUES (9,'107511333880052007.04141124673540337457');

-- numeric.sql:474
INSERT INTO num_data VALUES (0, '0');

-- numeric.sql:475
INSERT INTO num_data VALUES (1, '0');

-- numeric.sql:476
INSERT INTO num_data VALUES (2, '-34338492.215397047');

-- numeric.sql:477
INSERT INTO num_data VALUES (3, '4.31');

-- numeric.sql:478
INSERT INTO num_data VALUES (4, '7799461.4119');

-- numeric.sql:479
INSERT INTO num_data VALUES (5, '16397.038491');

-- numeric.sql:480
INSERT INTO num_data VALUES (6, '93901.57763026');

-- numeric.sql:481
INSERT INTO num_data VALUES (7, '-83028485');

-- numeric.sql:482
INSERT INTO num_data VALUES (8, '74881');

-- numeric.sql:483
INSERT INTO num_data VALUES (9, '-24926804.045047420');

-- numeric.sql:516
INSERT INTO num_result SELECT t1.id, t2.id, t1.val + t2.val
    FROM num_data t1, num_data t2;

-- numeric.sql:518
SELECT t1.id1, t1.id2, t1.result, t2.expected
    FROM num_result t1, num_exp_add t2
    WHERE t1.id1 = t2.id1 AND t1.id2 = t2.id2
    AND t1.result != t2.expected;

-- numeric.sql:524
INSERT INTO num_result SELECT t1.id, t2.id, round(t1.val + t2.val, 10)
    FROM num_data t1, num_data t2;

-- numeric.sql:526
SELECT t1.id1, t1.id2, t1.result, round(t2.expected, 10) as expected
    FROM num_result t1, num_exp_add t2
    WHERE t1.id1 = t2.id1 AND t1.id2 = t2.id2
    AND t1.result != round(t2.expected, 10);

-- numeric.sql:535
INSERT INTO num_result SELECT t1.id, t2.id, t1.val - t2.val
    FROM num_data t1, num_data t2;

-- numeric.sql:537
SELECT t1.id1, t1.id2, t1.result, t2.expected
    FROM num_result t1, num_exp_sub t2
    WHERE t1.id1 = t2.id1 AND t1.id2 = t2.id2
    AND t1.result != t2.expected;

-- numeric.sql:543
INSERT INTO num_result SELECT t1.id, t2.id, round(t1.val - t2.val, 40)
    FROM num_data t1, num_data t2;

-- numeric.sql:545
SELECT t1.id1, t1.id2, t1.result, round(t2.expected, 40)
    FROM num_result t1, num_exp_sub t2
    WHERE t1.id1 = t2.id1 AND t1.id2 = t2.id2
    AND t1.result != round(t2.expected, 40);

-- numeric.sql:554
INSERT INTO num_result SELECT t1.id, t2.id, t1.val * t2.val
    FROM num_data t1, num_data t2;

-- numeric.sql:556
SELECT t1.id1, t1.id2, t1.result, t2.expected
    FROM num_result t1, num_exp_mul t2
    WHERE t1.id1 = t2.id1 AND t1.id2 = t2.id2
    AND t1.result != t2.expected;

-- numeric.sql:562
INSERT INTO num_result SELECT t1.id, t2.id, round(t1.val * t2.val, 30)
    FROM num_data t1, num_data t2;

-- numeric.sql:564
SELECT t1.id1, t1.id2, t1.result, round(t2.expected, 30) as expected
    FROM num_result t1, num_exp_mul t2
    WHERE t1.id1 = t2.id1 AND t1.id2 = t2.id2
    AND t1.result != round(t2.expected, 30);

-- numeric.sql:573
INSERT INTO num_result SELECT t1.id, t2.id, t1.val / t2.val
    FROM num_data t1, num_data t2
    WHERE t2.val != '0.0';

-- numeric.sql:576
SELECT t1.id1, t1.id2, t1.result, t2.expected
    FROM num_result t1, num_exp_div t2
    WHERE t1.id1 = t2.id1 AND t1.id2 = t2.id2
    AND t1.result != t2.expected;

-- numeric.sql:582
INSERT INTO num_result SELECT t1.id, t2.id, round(t1.val / t2.val, 80)
    FROM num_data t1, num_data t2
    WHERE t2.val != '0.0';

-- numeric.sql:585
SELECT t1.id1, t1.id2, t1.result, round(t2.expected, 80) as expected
    FROM num_result t1, num_exp_div t2
    WHERE t1.id1 = t2.id1 AND t1.id2 = t2.id2
    AND t1.result != round(t2.expected, 80);

-- numeric.sql:594
INSERT INTO num_result SELECT id, 0, SQRT(ABS(val))
    FROM num_data;

-- numeric.sql:596
SELECT t1.id1, t1.result, t2.expected
    FROM num_result t1, num_exp_sqrt t2
    WHERE t1.id1 = t2.id
    AND t1.result != t2.expected;

-- numeric.sql:605
INSERT INTO num_result SELECT id, 0, LN(ABS(val))
    FROM num_data
    WHERE val != '0.0';

-- numeric.sql:608
SELECT t1.id1, t1.result, t2.expected
    FROM num_result t1, num_exp_ln t2
    WHERE t1.id1 = t2.id
    AND t1.result != t2.expected;

-- numeric.sql:617
INSERT INTO num_result SELECT id, 0, LOG(numeric '10', ABS(val))
    FROM num_data
    WHERE val != '0.0';

-- numeric.sql:620
SELECT t1.id1, t1.result, t2.expected
    FROM num_result t1, num_exp_log10 t2
    WHERE t1.id1 = t2.id
    AND t1.result != t2.expected;

-- numeric.sql:629
INSERT INTO num_result SELECT id, 0, POWER(numeric '10', LN(ABS(round(val,200))))
    FROM num_data
    WHERE val != '0.0';

-- numeric.sql:632
SELECT t1.id1, t1.result, t2.expected
    FROM num_result t1, num_exp_power_10_ln t2
    WHERE t1.id1 = t2.id
    AND t1.result != t2.expected;

-- numeric.sql:643
WITH v(x) AS
  (VALUES('0'::numeric),('1'),('-1'),('4.2'),('inf'),('-inf'),('nan'))
SELECT x1, x2,
  x1 + x2 AS sum,
  x1 - x2 AS diff,
  x1 * x2 AS prod
FROM v AS v1(x1), v AS v2(x2);

-- numeric.sql:651
WITH v(x) AS
  (VALUES('0'::numeric),('1'),('-1'),('4.2'),('inf'),('-inf'),('nan'))
SELECT x1, x2,
  x1 / x2 AS quot,
  x1 % x2 AS mod,
  div(x1, x2) AS div
FROM v AS v1(x1), v AS v2(x2) WHERE x2 != 0;

-- numeric.sql:659
SELECT 'inf'::numeric / '0';

-- numeric.sql:660
SELECT '-inf'::numeric / '0';

-- numeric.sql:661
SELECT 'nan'::numeric / '0';

-- numeric.sql:662
SELECT '0'::numeric / '0';

-- numeric.sql:663
SELECT 'inf'::numeric % '0';

-- numeric.sql:664
SELECT '-inf'::numeric % '0';

-- numeric.sql:665
SELECT 'nan'::numeric % '0';

-- numeric.sql:666
SELECT '0'::numeric % '0';

-- numeric.sql:667
SELECT div('inf'::numeric, '0');

-- numeric.sql:668
SELECT div('-inf'::numeric, '0');

-- numeric.sql:669
SELECT div('nan'::numeric, '0');

-- numeric.sql:670
SELECT div('0'::numeric, '0');

-- numeric.sql:672
WITH v(x) AS
  (VALUES('0'::numeric),('1'),('-1'),('4.2'),('-7.777'),('inf'),('-inf'),('nan'))
SELECT x, -x as minusx, abs(x), floor(x), ceil(x), sign(x), numeric_inc(x) as inc
FROM v;

-- numeric.sql:677
WITH v(x) AS
  (VALUES('0'::numeric),('1'),('-1'),('4.2'),('-7.777'),('inf'),('-inf'),('nan'))
SELECT x, round(x), round(x,1) as round1, trunc(x), trunc(x,1) as trunc1
FROM v;

-- numeric.sql:683
WITH v(x) AS
  (VALUES('0'::numeric),('1'),('-1'),('4.2'),('-7.777'),('1e340'),('-1e340'),
         ('inf'),('-inf'),('nan'),
         ('inf'),('-inf'),('nan'))
SELECT substring(x::text, 1, 32)
FROM v ORDER BY x;

-- numeric.sql:690
WITH v(x) AS
  (VALUES('0'::numeric),('1'),('4.2'),('inf'),('nan'))
SELECT x, sqrt(x)
FROM v;

-- numeric.sql:695
SELECT sqrt('-1'::numeric);

-- numeric.sql:696
SELECT sqrt('-inf'::numeric);

-- numeric.sql:698
WITH v(x) AS
  (VALUES('1'::numeric),('4.2'),('inf'),('nan'))
SELECT x,
  log(x),
  log10(x),
  ln(x)
FROM v;

-- numeric.sql:706
SELECT ln('0'::numeric);

-- numeric.sql:707
SELECT ln('-1'::numeric);

-- numeric.sql:708
SELECT ln('-inf'::numeric);

-- numeric.sql:710
WITH v(x) AS
  (VALUES('2'::numeric),('4.2'),('inf'),('nan'))
SELECT x1, x2,
  log(x1, x2)
FROM v AS v1(x1), v AS v2(x2);

-- numeric.sql:716
SELECT log('0'::numeric, '10');

-- numeric.sql:717
SELECT log('10'::numeric, '0');

-- numeric.sql:718
SELECT log('-inf'::numeric, '10');

-- numeric.sql:719
SELECT log('10'::numeric, '-inf');

-- numeric.sql:720
SELECT log('inf'::numeric, '0');

-- numeric.sql:721
SELECT log('inf'::numeric, '-inf');

-- numeric.sql:722
SELECT log('-inf'::numeric, 'inf');

-- numeric.sql:724
WITH v(x) AS
  (VALUES('0'::numeric),('1'),('2'),('4.2'),('inf'),('nan'))
SELECT x1, x2,
  power(x1, x2)
FROM v AS v1(x1), v AS v2(x2) WHERE x1 != 0 OR x2 >= 0;

-- numeric.sql:730
SELECT power('0'::numeric, '-1');

-- numeric.sql:731
SELECT power('0'::numeric, '-inf');

-- numeric.sql:732
SELECT power('-1'::numeric, 'inf');

-- numeric.sql:733
SELECT power('-2'::numeric, '3');

-- numeric.sql:734
SELECT power('-2'::numeric, '3.3');

-- numeric.sql:735
SELECT power('-2'::numeric, '-1');

-- numeric.sql:736
SELECT power('-2'::numeric, '-1.5');

-- numeric.sql:737
SELECT power('-2'::numeric, 'inf');

-- numeric.sql:738
SELECT power('-2'::numeric, '-inf');

-- numeric.sql:739
SELECT power('inf'::numeric, '-2');

-- numeric.sql:740
SELECT power('inf'::numeric, '-inf');

-- numeric.sql:741
SELECT power('-inf'::numeric, '2');

-- numeric.sql:742
SELECT power('-inf'::numeric, '3');

-- numeric.sql:743
SELECT power('-inf'::numeric, '4.5');

-- numeric.sql:744
SELECT power('-inf'::numeric, '-2');

-- numeric.sql:745
SELECT power('-inf'::numeric, '-3');

-- numeric.sql:746
SELECT power('-inf'::numeric, '0');

-- numeric.sql:747
SELECT power('-inf'::numeric, 'inf');

-- numeric.sql:748
SELECT power('-inf'::numeric, '-inf');

-- numeric.sql:754
SELECT AVG(val) FROM num_data;

-- numeric.sql:755
SELECT MAX(val) FROM num_data;

-- numeric.sql:756
SELECT MIN(val) FROM num_data;

-- numeric.sql:757
SELECT STDDEV(val) FROM num_data;

-- numeric.sql:758
SELECT VARIANCE(val) FROM num_data;

-- numeric.sql:761 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE fract_only (id int, val numeric(4,4));

-- numeric.sql:762
INSERT INTO fract_only VALUES (1, '0.0');

-- numeric.sql:763
INSERT INTO fract_only VALUES (2, '0.1');

-- numeric.sql:764
INSERT INTO fract_only VALUES (3, '1.0');

-- numeric.sql:765
INSERT INTO fract_only VALUES (4, '-0.9999');

-- numeric.sql:766
INSERT INTO fract_only VALUES (5, '0.99994');

-- numeric.sql:767
INSERT INTO fract_only VALUES (6, '0.99995');

-- numeric.sql:768
INSERT INTO fract_only VALUES (7, '0.00001');

-- numeric.sql:769
INSERT INTO fract_only VALUES (8, '0.00017');

-- numeric.sql:770
INSERT INTO fract_only VALUES (9, 'NaN');

-- numeric.sql:771
INSERT INTO fract_only VALUES (10, 'Inf');

-- numeric.sql:772
INSERT INTO fract_only VALUES (11, '-Inf');

-- numeric.sql:773
SELECT * FROM fract_only;

-- numeric.sql:774
DROP TABLE fract_only;

-- numeric.sql:777
SELECT (-9223372036854775808.5)::int8;

-- numeric.sql:778
SELECT (-9223372036854775808.4)::int8;

-- numeric.sql:779
SELECT 9223372036854775807.4::int8;

-- numeric.sql:780
SELECT 9223372036854775807.5::int8;

-- numeric.sql:781
SELECT (-2147483648.5)::int4;

-- numeric.sql:782
SELECT (-2147483648.4)::int4;

-- numeric.sql:783
SELECT 2147483647.4::int4;

-- numeric.sql:784
SELECT 2147483647.5::int4;

-- numeric.sql:785
SELECT (-32768.5)::int2;

-- numeric.sql:786
SELECT (-32768.4)::int2;

-- numeric.sql:787
SELECT 32767.4::int2;

-- numeric.sql:788
SELECT 32767.5::int2;

-- numeric.sql:791
SELECT 'NaN'::float8::numeric;

-- numeric.sql:792
SELECT 'Infinity'::float8::numeric;

-- numeric.sql:793
SELECT '-Infinity'::float8::numeric;

-- numeric.sql:794
SELECT 'NaN'::numeric::float8;

-- numeric.sql:795
SELECT 'Infinity'::numeric::float8;

-- numeric.sql:796
SELECT '-Infinity'::numeric::float8;

-- numeric.sql:797
SELECT 'NaN'::float4::numeric;

-- numeric.sql:798
SELECT 'Infinity'::float4::numeric;

-- numeric.sql:799
SELECT '-Infinity'::float4::numeric;

-- numeric.sql:800
SELECT 'NaN'::numeric::float4;

-- numeric.sql:801
SELECT 'Infinity'::numeric::float4;

-- numeric.sql:802
SELECT '-Infinity'::numeric::float4;

-- numeric.sql:803
SELECT '42'::int2::numeric;

-- numeric.sql:804
SELECT 'NaN'::numeric::int2;

-- numeric.sql:805
SELECT 'Infinity'::numeric::int2;

-- numeric.sql:806
SELECT '-Infinity'::numeric::int2;

-- numeric.sql:807
SELECT 'NaN'::numeric::int4;

-- numeric.sql:808
SELECT 'Infinity'::numeric::int4;

-- numeric.sql:809
SELECT '-Infinity'::numeric::int4;

-- numeric.sql:810
SELECT 'NaN'::numeric::int8;

-- numeric.sql:811
SELECT 'Infinity'::numeric::int8;

-- numeric.sql:812
SELECT '-Infinity'::numeric::int8;

-- numeric.sql:815 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE ceil_floor_round (a numeric);

-- numeric.sql:816
INSERT INTO ceil_floor_round VALUES ('-5.5');

-- numeric.sql:817
INSERT INTO ceil_floor_round VALUES ('-5.499999');

-- numeric.sql:818
INSERT INTO ceil_floor_round VALUES ('9.5');

-- numeric.sql:819
INSERT INTO ceil_floor_round VALUES ('9.4999999');

-- numeric.sql:820
INSERT INTO ceil_floor_round VALUES ('0.0');

-- numeric.sql:821
INSERT INTO ceil_floor_round VALUES ('0.0000001');

-- numeric.sql:822
INSERT INTO ceil_floor_round VALUES ('-0.000001');

-- numeric.sql:823
SELECT a, ceil(a), ceiling(a), floor(a), round(a) FROM ceil_floor_round;

-- numeric.sql:824
DROP TABLE ceil_floor_round;

-- numeric.sql:827
SELECT i as pow,
	round((-2.5 * 10 ^ i)::numeric, -i),
	round((-1.5 * 10 ^ i)::numeric, -i),
	round((-0.5 * 10 ^ i)::numeric, -i),
	round((0.5 * 10 ^ i)::numeric, -i),
	round((1.5 * 10 ^ i)::numeric, -i),
	round((2.5 * 10 ^ i)::numeric, -i)
FROM generate_series(-5,5) AS t(i);

-- numeric.sql:837
SELECT round(4.4e131071, -131071) = 4e131071;

-- numeric.sql:838
SELECT round(4.5e131071, -131071) = 5e131071;

-- numeric.sql:839
SELECT round(4.5e131071, -131072);

-- numeric.sql:840
SELECT round(5.5e131071, -131072);

-- numeric.sql:841
SELECT round(5.5e131071, -131073);

-- numeric.sql:842
SELECT round(5.5e131071, -1000000);

-- numeric.sql:845
SELECT round(5e-16383, 1000000) = 5e-16383;

-- numeric.sql:846
SELECT round(5e-16383, 16383) = 5e-16383;

-- numeric.sql:847
SELECT round(5e-16383, 16382) = 1e-16382;

-- numeric.sql:848
SELECT round(5e-16383, 16381) = 0;

-- numeric.sql:851
SELECT trunc(9.9e131071, -131071) = 9e131071;

-- numeric.sql:852
SELECT trunc(9.9e131071, -131072);

-- numeric.sql:853
SELECT trunc(9.9e131071, -131073);

-- numeric.sql:854
SELECT trunc(9.9e131071, -1000000);

-- numeric.sql:857
SELECT trunc(5e-16383, 1000000) = 5e-16383;

-- numeric.sql:858
SELECT trunc(5e-16383, 16383) = 5e-16383;

-- numeric.sql:859
SELECT trunc(5e-16383, 16382) = 0;

-- numeric.sql:865
SELECT width_bucket(5.0, 3.0, 4.0, 0);

-- numeric.sql:866
SELECT width_bucket(5.0, 3.0, 4.0, -5);

-- numeric.sql:867
SELECT width_bucket(3.5, 3.0, 3.0, 888);

-- numeric.sql:868
SELECT width_bucket(5.0::float8, 3.0::float8, 4.0::float8, 0);

-- numeric.sql:869
SELECT width_bucket(5.0::float8, 3.0::float8, 4.0::float8, -5);

-- numeric.sql:870
SELECT width_bucket(3.5::float8, 3.0::float8, 3.0::float8, 888);

-- numeric.sql:871
SELECT width_bucket('NaN', 3.0, 4.0, 888);

-- numeric.sql:872
SELECT width_bucket(0::float8, 'NaN', 4.0::float8, 888);

-- numeric.sql:873
SELECT width_bucket(2.0, 3.0, '-inf', 888);

-- numeric.sql:874
SELECT width_bucket(0::float8, '-inf', 4.0::float8, 888);

-- numeric.sql:877 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE width_bucket_test (operand_num numeric, operand_f8 float8);

-- numeric.sql:879 (inline COPY data as INSERT)
INSERT INTO width_bucket_test (operand_num) VALUES
  (-5.2),
  (-0.0000000001),
  (0.000000000001),
  (1),
  (1.99999999999999),
  (2),
  (2.00000000000001),
  (3),
  (4),
  (4.5),
  (5),
  (5.5),
  (6),
  (7),
  (8),
  (9),
  (9.99999999999999),
  (10),
  (10.0000000000001);

-- numeric.sql:903
SELECT
    operand_num,
    width_bucket(operand_num, 0, 10, 5) AS wb_1,
    width_bucket(operand_f8, 0, 10, 5) AS wb_1f,
    width_bucket(operand_num, 10, 0, 5) AS wb_2,
    width_bucket(operand_f8, 10, 0, 5) AS wb_2f,
    width_bucket(operand_num, 2, 8, 4) AS wb_3,
    width_bucket(operand_f8, 2, 8, 4) AS wb_3f,
    width_bucket(operand_num, 5.0, 5.5, 20) AS wb_4,
    width_bucket(operand_f8, 5.0, 5.5, 20) AS wb_4f,
    width_bucket(operand_num, -25, 25, 10) AS wb_5,
    width_bucket(operand_f8, -25, 25, 10) AS wb_5f
    FROM width_bucket_test;

-- numeric.sql:919
SELECT width_bucket(0.0::numeric, 'Infinity'::numeric, 5, 10);

-- numeric.sql:920
SELECT width_bucket(0.0::numeric, 5, '-Infinity'::numeric, 20);

-- numeric.sql:921
SELECT width_bucket('Infinity'::numeric, 1, 10, 10),
       width_bucket('-Infinity'::numeric, 1, 10, 10);

-- numeric.sql:923
SELECT width_bucket(0.0::float8, 'Infinity'::float8, 5, 10);

-- numeric.sql:924
SELECT width_bucket(0.0::float8, 5, '-Infinity'::float8, 20);

-- numeric.sql:925
SELECT width_bucket('Infinity'::float8, 1, 10, 10),
       width_bucket('-Infinity'::float8, 1, 10, 10);

-- numeric.sql:928
DROP TABLE width_bucket_test;

-- numeric.sql:931
SELECT x, width_bucket(x::float8, 10, 100, 9) as flt,
       width_bucket(x::numeric, 10, 100, 9) as num
FROM generate_series(0, 110, 10) x;

-- numeric.sql:934
SELECT x, width_bucket(x::float8, 100, 10, 9) as flt,
       width_bucket(x::numeric, 100, 10, 9) as num
FROM generate_series(0, 110, 10) x;

-- numeric.sql:938
SELECT width_bucket(0, -1e100::numeric, 1, 10);

-- numeric.sql:939
SELECT width_bucket(0, -1e100::float8, 1, 10);

-- numeric.sql:940
SELECT width_bucket(1, 1e100::numeric, 0, 10);

-- numeric.sql:941
SELECT width_bucket(1, 1e100::float8, 0, 10);

-- numeric.sql:944
SELECT oper, low, high, cnt, width_bucket(oper, low, high, cnt)
FROM
  (SELECT 1.797e+308::float8 AS big, 5e-324::float8 AS tiny) as v,
  LATERAL (VALUES
    (10.5::float8, -big, big, 1),
    (10.5::float8, -big, big, 2),
    (10.5::float8, -big, big, 3),
    (big / 4, -big / 2, big / 2, 10),
    (10.5::float8, big, -big, 1),
    (10.5::float8, big, -big, 2),
    (10.5::float8, big, -big, 3),
    (big / 4, big / 2, -big / 2, 10),
    (0, 0, tiny, 4),
    (tiny, 0, tiny, 4),
    (0, 0, 1, 2147483647),
    (1, 1, 0, 2147483647)
  ) as sample(oper, low, high, cnt);

-- numeric.sql:962
SELECT width_bucket(1::float8, 0, 1, 2147483647);

-- numeric.sql:963
SELECT width_bucket(0::float8, 1, 0, 2147483647);

-- numeric.sql:968
SELECT to_char(val, '9G999G999G999G999G999')
	FROM num_data;

-- numeric.sql:971
SELECT to_char(val, '9G999G999G999G999G999D999G999G999G999G999')
	FROM num_data;

-- numeric.sql:974
SELECT to_char(val, '9999999999999999.999999999999999PR')
	FROM num_data;

-- numeric.sql:977
SELECT to_char(val, '9999999999999999.999999999999999S')
	FROM num_data;

-- numeric.sql:980
SELECT to_char(val, 'MI9999999999999999.999999999999999')     FROM num_data;

-- numeric.sql:981
SELECT to_char(val, 'FMS9999999999999999.999999999999999')    FROM num_data;

-- numeric.sql:982
SELECT to_char(val, 'FM9999999999999999.999999999999999THPR') FROM num_data;

-- numeric.sql:983
SELECT to_char(val, 'SG9999999999999999.999999999999999th')   FROM num_data;

-- numeric.sql:984
SELECT to_char(val, '0999999999999999.999999999999999')       FROM num_data;

-- numeric.sql:985
SELECT to_char(val, 'S0999999999999999.999999999999999')      FROM num_data;

-- numeric.sql:986
SELECT to_char(val, 'FM0999999999999999.999999999999999')     FROM num_data;

-- numeric.sql:987
SELECT to_char(val, 'FM9999999999999999.099999999999999') 	FROM num_data;

-- numeric.sql:988
SELECT to_char(val, 'FM9999999999990999.990999999999999') 	FROM num_data;

-- numeric.sql:989
SELECT to_char(val, 'FM0999999999999999.999909999999999') 	FROM num_data;

-- numeric.sql:990
SELECT to_char(val, 'FM9999999990999999.099999999999999') 	FROM num_data;

-- numeric.sql:991
SELECT to_char(val, 'L9999999999999999.099999999999999')	FROM num_data;

-- numeric.sql:992
SELECT to_char(val, 'FM9999999999999999.99999999999999')	FROM num_data;

-- numeric.sql:993
SELECT to_char(val, 'S 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 . 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9') FROM num_data;

-- numeric.sql:994
SELECT to_char(val, 'FMS 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 . 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9') FROM num_data;

-- numeric.sql:995
SELECT to_char(val, E'99999 "text" 9999 "9999" 999 "\\"text between quote marks\\"" 9999') FROM num_data;

-- numeric.sql:996
SELECT to_char(val, '999999SG9999999999')			FROM num_data;

-- numeric.sql:997
SELECT to_char(val, 'FM9999999999999999.999999999999999')	FROM num_data;

-- numeric.sql:998
SELECT to_char(val, '9.999EEEE')				FROM num_data;

-- numeric.sql:999
SELECT to_char(val, 'FMRN')					FROM num_data;

-- numeric.sql:1001
WITH v(val) AS
  (VALUES('0'::numeric),('-4.2'),('4.2e9'),('1.2e-5'),('inf'),('-inf'),('nan'))
SELECT val,
  to_char(val, '9.999EEEE') as numeric,
  to_char(val::float8, '9.999EEEE') as float8,
  to_char(val::float4, '9.999EEEE') as float4
FROM v;

-- numeric.sql:1009
WITH v(exp) AS
  (VALUES(-16379),(-16378),(-1234),(-789),(-45),(-5),(-4),(-3),(-2),(-1),(0),
         (1),(2),(3),(4),(5),(38),(275),(2345),(45678),(131070),(131071))
SELECT exp,
  to_char(('1.2345e'||exp)::numeric, '9.999EEEE') as numeric
FROM v;

-- numeric.sql:1016
WITH v(val) AS
  (VALUES('0'::numeric),('-4.2'),('4.2e9'),('1.2e-5'),('inf'),('-inf'),('nan'))
SELECT val,
  to_char(val, 'MI9999999999.99') as numeric,
  to_char(val::float8, 'MI9999999999.99') as float8,
  to_char(val::float4, 'MI9999999999.99') as float4
FROM v;

-- numeric.sql:1024
WITH v(val) AS
  (VALUES('0'::numeric),('-4.2'),('4.2e9'),('1.2e-5'),('inf'),('-inf'),('nan'))
SELECT val,
  to_char(val, 'MI99.99') as numeric,
  to_char(val::float8, 'MI99.99') as float8,
  to_char(val::float4, 'MI99.99') as float4
FROM v;

-- numeric.sql:1032
SELECT to_char('100'::numeric, 'FM999.9');

-- numeric.sql:1033
SELECT to_char('100'::numeric, 'FM999.');

-- numeric.sql:1034
SELECT to_char('100'::numeric, 'FM999');

-- numeric.sql:1035
SELECT to_char('12345678901'::float8, 'FM9999999999D9999900000000000000000');

-- numeric.sql:1037
SELECT to_char('100'::numeric, 'rn');

-- numeric.sql:1038
SELECT to_char('1234'::numeric, 'rn');

-- numeric.sql:1039
SELECT to_char('1235'::float4, 'rn');

-- numeric.sql:1040
SELECT to_char('1236'::float8, 'rn');

-- numeric.sql:1041
SELECT to_char('1237'::float8, 'fmrn');

-- numeric.sql:1042
SELECT to_char('100e9'::numeric, 'RN');

-- numeric.sql:1043
SELECT to_char('100e9'::float4, 'RN');

-- numeric.sql:1044
SELECT to_char('100e9'::float8, 'RN');

-- numeric.sql:1046
SELECT to_char(1234.56::numeric, '99999V99');

-- numeric.sql:1047
SELECT to_char(1234.56::float4, '99999V99');

-- numeric.sql:1048
SELECT to_char(1234.56::float8, '99999V99');

-- numeric.sql:1051
SELECT to_char('100'::numeric, 'foo999');

-- numeric.sql:1052
SELECT to_char('100'::numeric, 'f\oo999');

-- numeric.sql:1053
SELECT to_char('100'::numeric, 'f\\oo999');

-- numeric.sql:1054
SELECT to_char('100'::numeric, 'f\"oo999');

-- numeric.sql:1055
SELECT to_char('100'::numeric, 'f\\"oo999');

-- numeric.sql:1056
SELECT to_char('100'::numeric, 'f"ool"999');

-- numeric.sql:1057
SELECT to_char('100'::numeric, 'f"\ool"999');

-- numeric.sql:1058
SELECT to_char('100'::numeric, 'f"\\ool"999');

-- numeric.sql:1059
SELECT to_char('100'::numeric, 'f"ool\"999');

-- numeric.sql:1060
SELECT to_char('100'::numeric, 'f"ool\\"999');

-- numeric.sql:1065
SELECT to_number('-34,338,492', '99G999G999');

-- numeric.sql:1066
SELECT to_number('-34,338,492.654,878', '99G999G999D999G999');

-- numeric.sql:1067
SELECT to_number('<564646.654564>', '999999.999999PR');

-- numeric.sql:1068
SELECT to_number('0.00001-', '9.999999S');

-- numeric.sql:1069
SELECT to_number('5.01-', 'FM9.999999S');

-- numeric.sql:1070
SELECT to_number('5.01-', 'FM9.999999MI');

-- numeric.sql:1071
SELECT to_number('5 4 4 4 4 8 . 7 8', '9 9 9 9 9 9 . 9 9');

-- numeric.sql:1072
SELECT to_number('.01', 'FM9.99');

-- numeric.sql:1073
SELECT to_number('.0', '99999999.99999999');

-- numeric.sql:1074
SELECT to_number('0', '99.99');

-- numeric.sql:1075
SELECT to_number('.-01', 'S99.99');

-- numeric.sql:1076
SELECT to_number('.01-', '99.99S');

-- numeric.sql:1077
SELECT to_number(' . 0 1-', ' 9 9 . 9 9 S');

-- numeric.sql:1078
SELECT to_number('34,50','999,99');

-- numeric.sql:1079
SELECT to_number('123,000','999G');

-- numeric.sql:1080
SELECT to_number('123456','999G999');

-- numeric.sql:1081
SELECT to_number('$1234.56','L9,999.99');

-- numeric.sql:1082
SELECT to_number('$1234.56','L99,999.99');

-- numeric.sql:1083
SELECT to_number('$1,234.56','L99,999.99');

-- numeric.sql:1084
SELECT to_number('1234.56','L99,999.99');

-- numeric.sql:1085
SELECT to_number('1,234.56','L99,999.99');

-- numeric.sql:1086
SELECT to_number('42nd', '99th');

-- numeric.sql:1087
SELECT to_number('123456', '99999V99');

-- numeric.sql:1090
WITH rows AS
  (SELECT i, to_char(i, 'RN') AS roman FROM generate_series(1, 3999) AS i)
SELECT
  bool_and(to_number(roman, 'RN') = i) as valid
FROM rows;

-- numeric.sql:1097
SELECT to_number('CvIiI', 'rn');

-- numeric.sql:1098
SELECT to_number('MMXX  ', 'RN');

-- numeric.sql:1099
SELECT to_number('  XIV', '  RN');

-- numeric.sql:1100
SELECT to_number('  XIV  ', '  RN');

-- numeric.sql:1101
SELECT to_number('M CC', 'RN');

-- numeric.sql:1103
SELECT to_number('viv', 'RN');

-- numeric.sql:1104
SELECT to_number('DCCCD', 'RN');

-- numeric.sql:1105
SELECT to_number('XIXL', 'RN');

-- numeric.sql:1106
SELECT to_number('MCCM', 'RN');

-- numeric.sql:1107
SELECT to_number('MMMM', 'RN');

-- numeric.sql:1108
SELECT to_number('VV', 'RN');

-- numeric.sql:1109
SELECT to_number('IL', 'RN');

-- numeric.sql:1110
SELECT to_number('VIX', 'RN');

-- numeric.sql:1111
SELECT to_number('LXC', 'RN');

-- numeric.sql:1112
SELECT to_number('DCM', 'RN');

-- numeric.sql:1113
SELECT to_number('MMMDCM', 'RN');

-- numeric.sql:1114
SELECT to_number('CLXC', 'RN');

-- numeric.sql:1115
SELECT to_number('CM', 'MIRN');

-- numeric.sql:1116
SELECT to_number('CM', 'RNRN');

-- numeric.sql:1117
SELECT to_number('qiv', 'RN');

-- numeric.sql:1118
SELECT to_number('', 'RN');

-- numeric.sql:1119
SELECT to_number(' ', 'RN');

-- numeric.sql:1127 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_input_test (n1 numeric);

-- numeric.sql:1130
INSERT INTO num_input_test(n1) VALUES (' 123');

-- numeric.sql:1131
INSERT INTO num_input_test(n1) VALUES ('   3245874    ');

-- numeric.sql:1132
INSERT INTO num_input_test(n1) VALUES ('  -93853');

-- numeric.sql:1133
INSERT INTO num_input_test(n1) VALUES ('555.50');

-- numeric.sql:1134
INSERT INTO num_input_test(n1) VALUES ('-555.50');

-- numeric.sql:1135
INSERT INTO num_input_test(n1) VALUES ('NaN ');

-- numeric.sql:1136
INSERT INTO num_input_test(n1) VALUES ('        nan');

-- numeric.sql:1137
INSERT INTO num_input_test(n1) VALUES (' inf ');

-- numeric.sql:1138
INSERT INTO num_input_test(n1) VALUES (' +inf ');

-- numeric.sql:1139
INSERT INTO num_input_test(n1) VALUES (' -inf ');

-- numeric.sql:1140
INSERT INTO num_input_test(n1) VALUES (' Infinity ');

-- numeric.sql:1141
INSERT INTO num_input_test(n1) VALUES (' +inFinity ');

-- numeric.sql:1142
INSERT INTO num_input_test(n1) VALUES (' -INFINITY ');

-- numeric.sql:1143
INSERT INTO num_input_test(n1) VALUES ('12_000_000_000');

-- numeric.sql:1144
INSERT INTO num_input_test(n1) VALUES ('12_000.123_456');

-- numeric.sql:1145
INSERT INTO num_input_test(n1) VALUES ('23_000_000_000e-1_0');

-- numeric.sql:1146
INSERT INTO num_input_test(n1) VALUES ('.000_000_000_123e1_0');

-- numeric.sql:1147
INSERT INTO num_input_test(n1) VALUES ('.000_000_000_123e+1_1');

-- numeric.sql:1148
INSERT INTO num_input_test(n1) VALUES ('0b10001110111100111100001001010');

-- numeric.sql:1149
INSERT INTO num_input_test(n1) VALUES ('  -0B_1010_1011_0101_0100_1010_1001_1000_1100_1110_1011_0001_1111_0000_1010_1101_0010  ');

-- numeric.sql:1150
INSERT INTO num_input_test(n1) VALUES ('  +0o112402761777 ');

-- numeric.sql:1151
INSERT INTO num_input_test(n1) VALUES ('-0O0012_5524_5230_6334_3167_0261');

-- numeric.sql:1152
INSERT INTO num_input_test(n1) VALUES ('-0x0000000000000000000000000deadbeef');

-- numeric.sql:1153
INSERT INTO num_input_test(n1) VALUES (' 0X_30b1_F33a_6DF0_bD4E_64DF_9BdA_7D15 ');

-- numeric.sql:1156
INSERT INTO num_input_test(n1) VALUES ('     ');

-- numeric.sql:1157
INSERT INTO num_input_test(n1) VALUES ('   1234   %');

-- numeric.sql:1158
INSERT INTO num_input_test(n1) VALUES ('xyz');

-- numeric.sql:1159
INSERT INTO num_input_test(n1) VALUES ('- 1234');

-- numeric.sql:1160
INSERT INTO num_input_test(n1) VALUES ('5 . 0');

-- numeric.sql:1161
INSERT INTO num_input_test(n1) VALUES ('5. 0   ');

-- numeric.sql:1162
INSERT INTO num_input_test(n1) VALUES ('');

-- numeric.sql:1163
INSERT INTO num_input_test(n1) VALUES (' N aN ');

-- numeric.sql:1164
INSERT INTO num_input_test(n1) VALUES ('+NaN');

-- numeric.sql:1165
INSERT INTO num_input_test(n1) VALUES ('-NaN');

-- numeric.sql:1166
INSERT INTO num_input_test(n1) VALUES ('+ infinity');

-- numeric.sql:1167
INSERT INTO num_input_test(n1) VALUES ('_123');

-- numeric.sql:1168
INSERT INTO num_input_test(n1) VALUES ('123_');

-- numeric.sql:1169
INSERT INTO num_input_test(n1) VALUES ('12__34');

-- numeric.sql:1170
INSERT INTO num_input_test(n1) VALUES ('123_.456');

-- numeric.sql:1171
INSERT INTO num_input_test(n1) VALUES ('123._456');

-- numeric.sql:1172
INSERT INTO num_input_test(n1) VALUES ('1.2e_34');

-- numeric.sql:1173
INSERT INTO num_input_test(n1) VALUES ('1.2e34_');

-- numeric.sql:1174
INSERT INTO num_input_test(n1) VALUES ('1.2e3__4');

-- numeric.sql:1175
INSERT INTO num_input_test(n1) VALUES ('0b1112');

-- numeric.sql:1176
INSERT INTO num_input_test(n1) VALUES ('0c1112');

-- numeric.sql:1177
INSERT INTO num_input_test(n1) VALUES ('0o12345678');

-- numeric.sql:1178
INSERT INTO num_input_test(n1) VALUES ('0x1eg');

-- numeric.sql:1179
INSERT INTO num_input_test(n1) VALUES ('0x12.34');

-- numeric.sql:1180
INSERT INTO num_input_test(n1) VALUES ('0x__1234');

-- numeric.sql:1181
INSERT INTO num_input_test(n1) VALUES ('0x1234_');

-- numeric.sql:1182
INSERT INTO num_input_test(n1) VALUES ('0x12__34');

-- numeric.sql:1184
SELECT * FROM num_input_test;

-- numeric.sql:1200 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_typemod_test (
  millions numeric(3, -6),
  thousands numeric(3, -3),
  units numeric(3, 0),
  thousandths numeric(3, 3),
  millionths numeric(3, 6)
);

-- numeric.sql:1210
INSERT INTO num_typemod_test VALUES (123456, 123, 0.123, 0.000123, 0.000000123);

-- numeric.sql:1211
INSERT INTO num_typemod_test VALUES (654321, 654, 0.654, 0.000654, 0.000000654);

-- numeric.sql:1212
INSERT INTO num_typemod_test VALUES (2345678, 2345, 2.345, 0.002345, 0.000002345);

-- numeric.sql:1213
INSERT INTO num_typemod_test VALUES (7654321, 7654, 7.654, 0.007654, 0.000007654);

-- numeric.sql:1214
INSERT INTO num_typemod_test VALUES (12345678, 12345, 12.345, 0.012345, 0.000012345);

-- numeric.sql:1215
INSERT INTO num_typemod_test VALUES (87654321, 87654, 87.654, 0.087654, 0.000087654);

-- numeric.sql:1216
INSERT INTO num_typemod_test VALUES (123456789, 123456, 123.456, 0.123456, 0.000123456);

-- numeric.sql:1217
INSERT INTO num_typemod_test VALUES (987654321, 987654, 987.654, 0.987654, 0.000987654);

-- numeric.sql:1218
INSERT INTO num_typemod_test VALUES ('NaN', 'NaN', 'NaN', 'NaN', 'NaN');

-- numeric.sql:1220
SELECT scale(millions), * FROM num_typemod_test ORDER BY millions;

-- numeric.sql:1223
INSERT INTO num_typemod_test (millions) VALUES ('inf');

-- numeric.sql:1224
INSERT INTO num_typemod_test (millions) VALUES (999500000);

-- numeric.sql:1225
INSERT INTO num_typemod_test (thousands) VALUES (999500);

-- numeric.sql:1226
INSERT INTO num_typemod_test (units) VALUES (999.5);

-- numeric.sql:1227
INSERT INTO num_typemod_test (thousandths) VALUES (0.9995);

-- numeric.sql:1228
INSERT INTO num_typemod_test (millionths) VALUES (0.0009995);

-- numeric.sql:1234
select 4790999999999999999999999999999999999999999999999999999999999999999999999999999999999999 * 9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999;

-- numeric.sql:1236
select 4789999999999999999999999999999999999999999999999999999999999999999999999999999999999999 * 9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999;

-- numeric.sql:1238
select 4770999999999999999999999999999999999999999999999999999999999999999999999999999999999999 * 9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999;

-- numeric.sql:1240
select 4769999999999999999999999999999999999999999999999999999999999999999999999999999999999999 * 9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999;

-- numeric.sql:1242
select trim_scale((0.1 - 2e-16383) * (0.1 - 3e-16383));

-- numeric.sql:1248
select 999999999999999999999::numeric/1000000000000000000000;

-- numeric.sql:1249
select div(999999999999999999999::numeric,1000000000000000000000);

-- numeric.sql:1250
select mod(999999999999999999999::numeric,1000000000000000000000);

-- numeric.sql:1251
select div(-9999999999999999999999::numeric,1000000000000000000000);

-- numeric.sql:1252
select mod(-9999999999999999999999::numeric,1000000000000000000000);

-- numeric.sql:1253
select div(-9999999999999999999999::numeric,1000000000000000000000)*1000000000000000000000 + mod(-9999999999999999999999::numeric,1000000000000000000000);

-- numeric.sql:1254
select mod (70.0,70);

-- numeric.sql:1255
select div (70.0,70);

-- numeric.sql:1256
select 70.0 / 70;

-- numeric.sql:1257
select 12345678901234567890 % 123;

-- numeric.sql:1258
select 12345678901234567890 / 123;

-- numeric.sql:1259
select div(12345678901234567890, 123);

-- numeric.sql:1260
select div(12345678901234567890, 123) * 123 + 12345678901234567890 % 123;

-- numeric.sql:1261
select 8e9000 - div(8e18000 - 1, 9e9000 - 1) * 9;

-- numeric.sql:1262
select 7328412092 - div(53705623790171816464 - 1, 7328412092);

-- numeric.sql:1263
select div(539913372912345678, 539913372912345678);

-- numeric.sql:1269
select sqrt(1.000000000000003::numeric);

-- numeric.sql:1270
select sqrt(1.000000000000004::numeric);

-- numeric.sql:1271
select sqrt(96627521408608.56340355805::numeric);

-- numeric.sql:1272
select sqrt(96627521408608.56340355806::numeric);

-- numeric.sql:1273
select sqrt(515549506212297735.073688290367::numeric);

-- numeric.sql:1274
select sqrt(515549506212297735.073688290368::numeric);

-- numeric.sql:1275
select sqrt(8015491789940783531003294973900306::numeric);

-- numeric.sql:1276
select sqrt(8015491789940783531003294973900307::numeric);

-- numeric.sql:1282
select 10.0 ^ -2147483648 as rounds_to_zero;

-- numeric.sql:1283
select 10.0 ^ -2147483647 as rounds_to_zero;

-- numeric.sql:1284
select 10.0 ^ 2147483647 as overflows;

-- numeric.sql:1285
select 117743296169.0 ^ 1000000000 as overflows;

-- numeric.sql:1288
select 3.789 ^ 21.0000000000000000;

-- numeric.sql:1289
select 3.789 ^ 35.0000000000000000;

-- numeric.sql:1290
select 1.2 ^ 345;

-- numeric.sql:1291
select 0.12 ^ (-20);

-- numeric.sql:1292
select 1.000000000123 ^ (-2147483648);

-- numeric.sql:1293
select coalesce(nullif(0.9999999999 ^ 23300000000000, 0), 0) as rounds_to_zero;

-- numeric.sql:1294
select round(((1 - 1.500012345678e-1000) ^ 1.45e1003) * 1e1000);

-- numeric.sql:1297
select 0.12 ^ (-25);

-- numeric.sql:1298
select 0.5678 ^ (-85);

-- numeric.sql:1299
select coalesce(nullif(0.9999999999 ^ 70000000000000, 0), 0) as underflows;

-- numeric.sql:1302
select (-1.0) ^ 2147483646;

-- numeric.sql:1303
select (-1.0) ^ 2147483647;

-- numeric.sql:1304
select (-1.0) ^ 2147483648;

-- numeric.sql:1305
select (-1.0) ^ 1000000000000000;

-- numeric.sql:1306
select (-1.0) ^ 1000000000000001;

-- numeric.sql:1309
select n, 10.0 ^ n as "10^n", (10.0 ^ n) * (10.0 ^ (-n)) = 1 as ok
from generate_series(-20, 20) n;

-- numeric.sql:1317
select 0.0 ^ 0.0;

-- numeric.sql:1318
select (-12.34) ^ 0.0;

-- numeric.sql:1319
select 12.34 ^ 0.0;

-- numeric.sql:1320
select 0.0 ^ 12.34;

-- numeric.sql:1323
select 'NaN'::numeric ^ 'NaN'::numeric;

-- numeric.sql:1324
select 'NaN'::numeric ^ 0;

-- numeric.sql:1325
select 'NaN'::numeric ^ 1;

-- numeric.sql:1326
select 0 ^ 'NaN'::numeric;

-- numeric.sql:1327
select 1 ^ 'NaN'::numeric;

-- numeric.sql:1330
select 0.0 ^ (-12.34);

-- numeric.sql:1331
select (-12.34) ^ 1.2;

-- numeric.sql:1334
select 32.1 ^ 9.8;

-- numeric.sql:1335
select 32.1 ^ (-9.8);

-- numeric.sql:1336
select 12.3 ^ 45.6;

-- numeric.sql:1337
select 12.3 ^ (-45.6);

-- numeric.sql:1340
select 1.234 ^ 5678;

-- numeric.sql:1347
select exp(0.0);

-- numeric.sql:1348
select exp(1.0);

-- numeric.sql:1349
select exp(1.0::numeric(71,70));

-- numeric.sql:1350
select exp('nan'::numeric);

-- numeric.sql:1351
select exp('inf'::numeric);

-- numeric.sql:1352
select exp('-inf'::numeric);

-- numeric.sql:1353
select coalesce(nullif(exp(-5000::numeric), 0), 0) as rounds_to_zero;

-- numeric.sql:1354
select coalesce(nullif(exp(-10000::numeric), 0), 0) as underflows;

-- numeric.sql:1357
select exp(32.999);

-- numeric.sql:1358
select exp(-32.999);

-- numeric.sql:1359
select exp(123.456);

-- numeric.sql:1360
select exp(-123.456);

-- numeric.sql:1363
select exp(1234.5678);

-- numeric.sql:1368
select * from generate_series(0.0::numeric, 4.0::numeric);

-- numeric.sql:1369
select * from generate_series(0.1::numeric, 4.0::numeric, 1.3::numeric);

-- numeric.sql:1370
select * from generate_series(4.0::numeric, -1.5::numeric, -2.2::numeric);

-- numeric.sql:1372
select * from generate_series(-100::numeric, 100::numeric, 0::numeric);

-- numeric.sql:1373
select * from generate_series(-100::numeric, 100::numeric, 'nan'::numeric);

-- numeric.sql:1374
select * from generate_series('nan'::numeric, 100::numeric, 10::numeric);

-- numeric.sql:1375
select * from generate_series(0::numeric, 'nan'::numeric, 10::numeric);

-- numeric.sql:1376
select * from generate_series('inf'::numeric, 'inf'::numeric, 10::numeric);

-- numeric.sql:1377
select * from generate_series(0::numeric, 'inf'::numeric, 10::numeric);

-- numeric.sql:1378
select * from generate_series(0::numeric, '42'::numeric, '-inf'::numeric);

-- numeric.sql:1380
select (i / (10::numeric ^ 131071))::numeric(1,0)
	from generate_series(6 * (10::numeric ^ 131071),
			     9 * (10::numeric ^ 131071),
			     10::numeric ^ 131071) as a(i);

-- numeric.sql:1385
select * from generate_series(1::numeric, 3::numeric) i, generate_series(i,3) j;

-- numeric.sql:1386
select * from generate_series(1::numeric, 3::numeric) i, generate_series(1,i) j;

-- numeric.sql:1387
select * from generate_series(1::numeric, 3::numeric) i, generate_series(1,5,i) j;

-- numeric.sql:1394
select ln(-12.34);

-- numeric.sql:1395
select ln(0.0);

-- numeric.sql:1398
select ln(1.2345678e-28);

-- numeric.sql:1399
select ln(0.0456789);

-- numeric.sql:1400
select ln(0.349873948359354029493948309745709580730482050975);

-- numeric.sql:1401
select ln(0.99949452);

-- numeric.sql:1402
select ln(1.00049687395);

-- numeric.sql:1403
select ln(1234.567890123456789);

-- numeric.sql:1404
select ln(5.80397490724e5);

-- numeric.sql:1405
select ln(9.342536355e34);

-- numeric.sql:1412
select log(-12.34);

-- numeric.sql:1413
select log(0.0);

-- numeric.sql:1416
select log(1.234567e-89);

-- numeric.sql:1417
select log(3.4634998359873254962349856073435545);

-- numeric.sql:1418
select log(9.999999999999999999);

-- numeric.sql:1419
select log(10.00000000000000000);

-- numeric.sql:1420
select log(10.00000000000000001);

-- numeric.sql:1421
select log(590489.45235237);

-- numeric.sql:1428
select log(-12.34, 56.78);

-- numeric.sql:1429
select log(-12.34, -56.78);

-- numeric.sql:1430
select log(12.34, -56.78);

-- numeric.sql:1431
select log(0.0, 12.34);

-- numeric.sql:1432
select log(12.34, 0.0);

-- numeric.sql:1433
select log(1.0, 12.34);

-- numeric.sql:1436
select log(1.23e-89, 6.4689e45);

-- numeric.sql:1437
select log(0.99923, 4.58934e34);

-- numeric.sql:1438
select log(1.000016, 8.452010e18);

-- numeric.sql:1439
select log(3.1954752e47, 9.4792021e-73);

-- numeric.sql:1445
select scale(numeric 'NaN');

-- numeric.sql:1446
select scale(numeric 'inf');

-- numeric.sql:1447
select scale(NULL::numeric);

-- numeric.sql:1448
select scale(1.12);

-- numeric.sql:1449
select scale(0);

-- numeric.sql:1450
select scale(0.00);

-- numeric.sql:1451
select scale(1.12345);

-- numeric.sql:1452
select scale(110123.12475871856128);

-- numeric.sql:1453
select scale(-1123.12471856128);

-- numeric.sql:1454
select scale(-13.000000000000000);

-- numeric.sql:1460
select min_scale(numeric 'NaN') is NULL;

-- numeric.sql:1461
select min_scale(numeric 'inf') is NULL;

-- numeric.sql:1462
select min_scale(0);

-- numeric.sql:1463
select min_scale(0.00);

-- numeric.sql:1464
select min_scale(1.0);

-- numeric.sql:1465
select min_scale(1.1);

-- numeric.sql:1466
select min_scale(1.12);

-- numeric.sql:1467
select min_scale(1.123);

-- numeric.sql:1468
select min_scale(1.1234);

-- numeric.sql:1469
select min_scale(1.12345);

-- numeric.sql:1470
select min_scale(1.1000);

-- numeric.sql:1471
select min_scale(1e100);

-- numeric.sql:1477
select trim_scale(numeric 'NaN');

-- numeric.sql:1478
select trim_scale(numeric 'inf');

-- numeric.sql:1479
select trim_scale(1.120);

-- numeric.sql:1480
select trim_scale(0);

-- numeric.sql:1481
select trim_scale(0.00);

-- numeric.sql:1482
select trim_scale(1.1234500);

-- numeric.sql:1483
select trim_scale(110123.12475871856128000);

-- numeric.sql:1484
select trim_scale(-1123.124718561280000000);

-- numeric.sql:1485
select trim_scale(-13.00000000000000000000);

-- numeric.sql:1486
select trim_scale(1e100);

-- numeric.sql:1493
SELECT SUM(9999::numeric) FROM generate_series(1, 100000);

-- numeric.sql:1494
SELECT SUM((-9999)::numeric) FROM generate_series(1, 100000);

-- numeric.sql:1499 (CREATE TABLE as CREATE TEMP TABLE)
CREATE TEMP TABLE num_variance (a numeric);

-- numeric.sql:1500
INSERT INTO num_variance VALUES (0);

-- numeric.sql:1501
INSERT INTO num_variance VALUES (3e-500);

-- numeric.sql:1502
INSERT INTO num_variance VALUES (-3e-500);

-- numeric.sql:1503
INSERT INTO num_variance VALUES (4e-500 - 1e-16383);

-- numeric.sql:1504
INSERT INTO num_variance VALUES (-4e-500 + 1e-16383);

-- numeric.sql:1507
SELECT trim_scale(variance(a) * 1e1000) FROM num_variance;

-- numeric.sql:1514
SELECT trim_scale(variance(a) * 1e1000) FROM num_variance;

-- numeric.sql:1519
INSERT INTO num_variance SELECT 9e131071 + x FROM generate_series(1, 5) x;

-- numeric.sql:1520
SELECT variance(a) FROM num_variance;

-- numeric.sql:1527
SELECT variance(a) FROM num_variance;

-- numeric.sql:1530
DROP TABLE num_variance;

-- numeric.sql:1535
SELECT a, b, gcd(a, b), gcd(a, -b), gcd(-b, a), gcd(-b, -a)
FROM (VALUES (0::numeric, 0::numeric),
             (0::numeric, numeric 'NaN'),
             (0::numeric, 46375::numeric),
             (433125::numeric, 46375::numeric),
             (43312.5::numeric, 4637.5::numeric),
             (4331.250::numeric, 463.75000::numeric),
             ('inf', '0'),
             ('inf', '42'),
             ('inf', 'inf')
     ) AS v(a, b);

-- numeric.sql:1550
SELECT a,b, lcm(a, b), lcm(a, -b), lcm(-b, a), lcm(-b, -a)
FROM (VALUES (0::numeric, 0::numeric),
             (0::numeric, numeric 'NaN'),
             (0::numeric, 13272::numeric),
             (13272::numeric, 13272::numeric),
             (423282::numeric, 13272::numeric),
             (42328.2::numeric, 1327.2::numeric),
             (4232.820::numeric, 132.72000::numeric),
             ('inf', '0'),
             ('inf', '42'),
             ('inf', 'inf')
     ) AS v(a, b);

-- numeric.sql:1563
SELECT lcm(9999 * (10::numeric)^131068 + (10::numeric^131068 - 1), 2);

-- numeric.sql:1568
SELECT factorial(4);

-- numeric.sql:1569
SELECT factorial(15);

-- numeric.sql:1570
SELECT factorial(100000);

-- numeric.sql:1571
SELECT factorial(0);

-- numeric.sql:1572
SELECT factorial(-4);
