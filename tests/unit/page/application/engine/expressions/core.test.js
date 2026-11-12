// The engine's shared vocabulary (src/page/application/engine/expressions/core.js): exact decimals, PostgreSQL's input functions, three-valued logic,
// typed keys and comparison, type names, and the text PostgreSQL's output functions write. Expected values are
// PostgreSQL 18.6's (metchurial-pg18, database paris_probe5 with TimeZone UTC, DateStyle ISO, extra_float_digits 1),
// each obtained from the SELECT quoted beside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addMonths, and3, booleanInput, compareDecimal, compareText, compareValues, DAY_MS, decimalAt, decimalDigits, decimalType,
  floatInput, fmtInterval, integerInput, interval, keyTypeOf, modelTypeToType, not3, numericDivide, numericInput, numericSpecialInput, or3,
  parseDateText, parseDecimal, parseTimestampText, parseTimeText, rescale, specToType, T_BIGINT, T_BINARY, T_BOOL, T_DATE,
  T_DOUBLE, T_INT, T_INTERVAL, T_NUMERIC, T_STRING, T_TIME, T_TIMESTAMP, typeText, typeToSpec, valueKey, valueText,
} from "../../../../../../src/page/application/engine/expressions/core.js";
import { PROFILE_POSTGRES } from "../../../../../../src/page/domain/sql/profile.js";
import { decimalString } from "../../../../../../src/page/infrastructure/parquet/types.js";

const T_REAL = { t: "float" }, T_TIMESTAMPTZ = { t: "timestamp", utc: true };
const UTC = (y, m, d, h = 0, mi = 0, s = 0) => Date.UTC(y, m - 1, d, h, mi, s);

test("parseDecimal reads plain, negative, fractional and exponent forms exactly", () => {
  assert.deepEqual(parseDecimal("12.340"), { unscaled: 12340n, scale: 3 });
  assert.deepEqual(parseDecimal("-0.5"), { unscaled: -5n, scale: 1 });
  assert.deepEqual(parseDecimal(7), { unscaled: 7n, scale: 0 });
  assert.deepEqual(parseDecimal("1.5e3"), { unscaled: 1500n, scale: 0 });
  assert.deepEqual(parseDecimal("123456789012345678901234567890.12"), { unscaled: 12345678901234567890123456789012n, scale: 2 });
  assert.throws(() => parseDecimal("abc"));
});

test("rescale rounds half away from zero by default (numeric's rounding), truncates on 'down', half-even on request", () => {
  assert.equal(rescale(125n, 2, 1), 13n);
  assert.equal(rescale(-125n, 2, 1), -13n);
  assert.equal(rescale(125n, 2, 1, "down"), 12n);
  assert.equal(rescale(125n, 2, 1, "half-even"), 12n);
  assert.equal(rescale(135n, 2, 1, "half-even"), 14n);
  assert.equal(rescale(5n, 0, 2), 500n);
  assert.equal(decimalString(rescale(parseDecimal("2.567").unscaled, 3, 2, "down"), 2), "2.56");
  assert.equal(decimalAt("2.567", 2), "2.57");
});

test("compareDecimal is exact across scales and signs", () => {
  assert.equal(compareDecimal("1.50", "1.5"), 0);                       /* 1.50::numeric = 1.5::numeric: t */
  assert.equal(compareDecimal("-0.01", "0"), -1);
  assert.equal(compareDecimal("10", "9.999999999999999999"), 1);
  assert.equal(decimalDigits(0n), 1);
  assert.equal(decimalDigits(-12345n), 5);
});

test("numeric division keeps at least 16 significant digits, as select_div_scale does", () => {
  /* SELECT 1::numeric/3, 10::numeric/4, 2::numeric/3, 1::numeric/7000, 123456789::numeric/7, 1.50/0.5, 1::numeric/3.000000000000000000000000 */
  assert.equal(numericDivide("1", "3", 16), "0.33333333333333333333");
  assert.equal(numericDivide("10", "4", 16), "2.5000000000000000");
  assert.equal(numericDivide("2", "3", 16), "0.66666666666666666667");
  assert.equal(numericDivide("1", "7000", 16), "0.00014285714285714286");
  assert.equal(numericDivide("123456789", "7", 16), "17636684.142857142857");
  assert.equal(numericDivide("1.50", "0.5", 16), "3.0000000000000000");
  assert.equal(numericDivide("1", "3.000000000000000000000000", 16), "0.333333333333333333333333");
});

test("PostgreSQL's input functions: numeric_in, int4in, float8in, boolin", () => {
  /* SELECT '1.5e3'::numeric, '1e-3'::numeric, ' -0.50 '::numeric, '1_000.5'::numeric, '.5'::numeric, '5.'::numeric, '0x1F'::numeric, '1.20E+2'::numeric */
  assert.deepEqual(["1.5e3", "1e-3", " -0.50 ", "1_000.5", ".5", "5.", "0x1F", "1.20E+2"].map(numericInput), ["1500", "0.001", "-0.50", "1000.5", "0.5", "5", "31", "120"]);
  assert.equal(numericInput("1e"), null);                               /* invalid input syntax for type numeric: "1e" */
  assert.equal(numericInput("abc"), null);
  /* SELECT ' 12 '::int, '1_000'::int, '0x1F'::int, '0o17'::int, '0b101'::int, '-0x10'::int, '+7'::int */
  assert.deepEqual([" 12 ", "1_000", "0x1F", "0o17", "0b101", "-0x10", "+7"].map(integerInput), [12n, 1000n, 31n, 15n, 5n, -16n, 7n]);
  assert.equal(integerInput("1.5"), null);                              /* invalid input syntax for type integer: "1.5" */
  assert.equal(integerInput("1__0"), null);
  /* SELECT ' 1.5 '::float8, 'inf'::float8, '-Infinity'::float8, 'nan'::float8, '1e5'::float8, '.5'::float8 */
  assert.deepEqual([" 1.5 ", "inf", "-Infinity", "1e5", ".5"].map(floatInput), [1.5, Infinity, -Infinity, 100000, 0.5]);
  assert.ok(Number.isNaN(floatInput("nan")));
  assert.equal(floatInput("x"), null);
  /* SELECT 'yes'::bool, 'of'::bool, 'on'::bool, ' T '::bool, '1'::bool, 'n'::bool, 'tr'::bool; 'o' and '' are errors */
  assert.deepEqual(["yes", "of", "on", " T ", "1", "n", "tr"].map(booleanInput), [true, false, true, true, true, false, true]);
  assert.equal(booleanInput("o"), null);
  assert.equal(booleanInput(""), null);
  assert.equal(booleanInput("maybe"), null);
});

test("three-valued logic follows the SQL truth tables", () => {
  assert.equal(and3(true, null), null);
  assert.equal(and3(false, null), false);
  assert.equal(or3(true, null), true);
  assert.equal(or3(false, null), null);
  assert.equal(not3(null), null);
  assert.equal(not3(false), true);
});

test("addMonths clamps the day to the end of a shorter month, as timestamp + interval does", () => {
  /* SELECT date '2024-01-31' + interval '1 month', date '2024-02-29' + interval '1 month', date '2024-02-29' + interval '1 year',
     timestamp '2024-01-31 10:30' + interval '-13 months' */
  assert.equal(addMonths(UTC(2024, 1, 31), 1), UTC(2024, 2, 29));
  assert.equal(addMonths(UTC(2024, 2, 29), 1), UTC(2024, 3, 29));
  assert.equal(addMonths(UTC(2024, 2, 29), 12), UTC(2025, 2, 28));
  assert.equal(addMonths(UTC(2024, 1, 31, 10, 30), -13), UTC(2022, 12, 31, 10, 30));
});

test("temporal text parsing keeps micros, reads zones and rejects impossible dates", () => {
  assert.equal(parseTimestampText("2024-01-02 03:04:05.123456"), (UTC(2024, 1, 2, 3, 4, 5) * 1000 + 123456) / 1000);
  assert.equal(parseTimestampText("2024-01-02 03:04"), UTC(2024, 1, 2, 3, 4));
  assert.equal(parseDateText("2024-02-29"), UTC(2024, 2, 29));
  assert.equal(parseDateText("2024-1-2"), UTC(2024, 1, 2));
  assert.ok(Number.isNaN(parseDateText("2023-02-29")));                /* date/time field value out of range: "2023-02-29" */
  assert.equal(parseTimeText("10:20:30.5"), ((10 * 60 + 20) * 60 + 30) * 1000 + 500);
  /* SELECT '2024-01-02T03:04:05+02:00'::timestamptz, '2024-01-02 03:04:05 PST'::timestamptz, '2024-07-02 03:04:05 Europe/Paris'::timestamptz */
  assert.equal(parseTimestampText("2024-01-02T03:04:05+02:00"), UTC(2024, 1, 2, 1, 4, 5));
  assert.equal(parseTimestampText("2024-01-02 03:04:05 PST"), UTC(2024, 1, 2, 11, 4, 5));
  assert.equal(parseTimestampText("2024-07-02 03:04:05 Europe/Paris"), UTC(2024, 7, 2, 1, 4, 5));
});

test("timestamp input rejects '2024-01-02-03.04.05' (a dash before the time, dots in it)", () => {
  /* SELECT '2024-01-02-03.04.05'::timestamp: invalid input syntax for type timestamp */
  assert.ok(Number.isNaN(parseTimestampText("2024-01-02-03.04.05")));
});

test("valueKey equates equal values and separates types; char(n) keys drop trailing blanks", () => {
  assert.equal(valueKey("1.50", decimalType(5, 2)), valueKey("1.5", decimalType(5, 1)));
  /* only zeros after the point are dropped: 10 and 1 are two numbers, 10.0 and 10 one */
  assert.notEqual(valueKey("10", T_NUMERIC), valueKey("1", T_NUMERIC));
  assert.equal(valueKey("10.0", T_NUMERIC), valueKey("10", T_NUMERIC));
  assert.equal(valueKey("-0.00", T_NUMERIC), valueKey("0", T_NUMERIC));
  assert.equal(valueKey("NaN", T_NUMERIC), "dNaN");
  assert.notEqual(valueKey(1, T_INT), valueKey("1", T_STRING));
  assert.equal(valueKey(-0, T_DOUBLE), valueKey(0, T_DOUBLE));
  assert.equal(valueKey(null, T_INT), valueKey(undefined, T_STRING));
  assert.equal(valueKey(9007199254740993n, T_BIGINT), "n9007199254740993");
  /* SELECT 'ab '::char(3) = 'ab'::char(3): t */
  const padded = keyTypeOf({ t: "string", n: 3, fixed: true }, PROFILE_POSTGRES);
  assert.equal(valueKey("ab ", padded), valueKey("ab", padded));
  assert.notEqual(valueKey("ab ", T_STRING), valueKey("ab", T_STRING));
});

test("compareValues orders numbers, bigints, text by code point, bytea, booleans, and NaN above every number", () => {
  assert.equal(compareValues(1, 2, T_INT), -1);
  assert.equal(compareValues(9007199254740993n, 9007199254740992, T_BIGINT), 1);
  /* SELECT 'B' < 'a', 'é' > 'z' (code point order, the C collation): t, t */
  assert.equal(compareValues("B", "a", T_STRING), -1);
  assert.equal(compareValues("é", "z", T_STRING), 1);
  /* SELECT 'x'::bytea < 'x\000'::bytea, 'NaN'::float8 > 'Infinity'::float8, true > false: t, t, t */
  assert.equal(compareValues(new Uint8Array([0x78]), new Uint8Array([0x78, 0]), T_BINARY), -1);
  assert.equal(compareValues(NaN, Infinity, T_DOUBLE), 1);
  assert.equal(compareValues(true, false, T_BOOL), 1);
});

test("compareText orders by code point: a character past U+FFFF sorts after U+E000..U+FFFF", () => {
  /* SELECT chr(128512) > chr(57344), chr(128512) > chr(65535): t, t. JavaScript's < orders UTF-16 units and says otherwise. */
  assert.equal("\u{1F600}" < "", true);
  assert.equal(compareText("\u{1F600}", ""), 1);
  assert.equal(compareText("\u{1F600}", "￿"), 1);
  assert.equal(compareText("", "\u{1F600}"), -1);
  assert.equal(compareText("\u{1F600}", "\u{1F601}"), -1);
  assert.equal(compareText("a", "ab"), -1);
  assert.equal(compareText("", ""), 0);
});

test("specToType and typeToSpec agree for the reader's column kinds", () => {
  const cases = [
    [{ kind: "number", label: "int32", physical: "INT32" }, "int"],
    [{ kind: "number", label: "int64", physical: "INT64" }, "bigint"],
    [{ kind: "number", label: "double", physical: "DOUBLE" }, "double"],
    [{ kind: "number", label: "decimal(10,2)", physical: "INT64", decimal: true }, "decimal"],
    [{ kind: "string", label: "string" }, "string"],
    [{ kind: "bool", label: "boolean" }, "boolean"],
    [{ kind: "temporal", sub: "date" }, "date"],
    [{ kind: "temporal", sub: "timestamp", utc: true }, "timestamp"],
    [{ kind: "binary", label: "binary" }, "binary"],
  ];
  for (const [spec, t] of cases) {
    const ty = specToType(spec, { precision: 10, scale: 2 });
    assert.equal(ty.t, t, JSON.stringify(spec));
    const back = typeToSpec(ty);
    assert.equal(back.kind, spec.kind);
    if (spec.sub) assert.equal(back.sub, spec.sub);
  }
  assert.deepEqual(specToType({ kind: "number", decimal: true, physical: "INT64" }, { precision: 10, scale: 2 }), decimalType(10, 2));
  assert.equal(typeToSpec(decimalType(10, 2)).label, "decimal(10,2)");
  assert.equal(typeToSpec(T_NUMERIC).free, true);
  assert.equal(typeToSpec(T_TIMESTAMP).utc, false);
});

test("modelTypeToType reads the PostgreSQL front-end's types: numeric is free, char is char(1), timestamptz keeps its zone", () => {
  assert.deepEqual(modelTypeToType({ name: "numeric" }), T_NUMERIC);
  assert.deepEqual(modelTypeToType({ name: "numeric", precision: 10, scale: 2 }), decimalType(10, 2));
  /* SELECT pg_typeof(1::numeric(5)), format_type: numeric(5,0) */
  assert.deepEqual(modelTypeToType({ name: "numeric", precision: 5 }), decimalType(5, 0));
  assert.deepEqual(modelTypeToType({ name: "integer" }), T_INT);
  assert.deepEqual(modelTypeToType({ name: "text" }), T_STRING);
  assert.deepEqual(modelTypeToType({ name: "varchar", length: 10 }), { t: "string", n: 10 });
  assert.deepEqual(modelTypeToType({ name: "char" }), { t: "string", n: 1, fixed: true });
  assert.deepEqual(modelTypeToType({ name: "real" }), T_REAL);
  assert.deepEqual(modelTypeToType({ name: "timestamp", withTimeZone: true }), T_TIMESTAMPTZ);
  assert.deepEqual(modelTypeToType({ name: "array", element: { name: "integer" } }), { t: "array", elem: T_INT });
  assert.deepEqual(modelTypeToType({ name: "date" }), T_DATE);
  /* types the engine has no values for are refused by the caller */
  assert.equal(modelTypeToType({ name: "time", withTimeZone: true }), null);
  assert.equal(modelTypeToType({ name: "json" }), null);
});

test("typeText names types as PostgreSQL does", () => {
  const names = [[T_INT, "integer"], [T_BIGINT, "bigint"], [{ t: "smallint" }, "smallint"], [T_NUMERIC, "numeric"], [decimalType(10, 2), "numeric(10,2)"],
    [T_DOUBLE, "double precision"], [T_REAL, "real"], [T_STRING, "text"], [{ t: "string", n: 10 }, "character varying(10)"],
    [{ t: "string", n: 3, fixed: true }, "character(3)"], [T_TIMESTAMP, "timestamp"], [T_TIMESTAMPTZ, "timestamp with time zone"], [T_DATE, "date"],
    [T_TIME, "time"], [T_INTERVAL, "interval"], [T_BOOL, "boolean"], [T_BINARY, "bytea"], [{ t: "array", elem: T_STRING }, "text[]"]];
  for (const [ty, name] of names) assert.equal(typeText(ty), name);
});

test("valueText writes each type as PostgreSQL's output function does", () => {
  assert.equal(valueText(null, T_INT), null);
  assert.equal(valueText(UTC(2024, 1, 2), T_DATE), "2024-01-02");
  /* SELECT timestamp '2024-01-02 03:04:05.0005', timestamptz '2024-01-02 03:04:05+02', time '10:20:30.5' */
  assert.equal(valueText(UTC(2024, 1, 2, 3, 4, 5) + 0.5, T_TIMESTAMP), "2024-01-02 03:04:05.0005");
  assert.equal(valueText(UTC(2024, 1, 2, 1, 4, 5), T_TIMESTAMPTZ), "2024-01-02 01:04:05+00");
  assert.equal(valueText((10 * 3600 + 20 * 60 + 30.5) * 1000, T_TIME), "10:20:30.5");
  assert.equal(valueText(true, T_BOOL), "true");                        /* true::text */
  assert.equal(valueText(false, T_BOOL), "false");
  assert.equal(valueText("123.4500", T_NUMERIC), "123.4500");
  assert.equal(valueText(new Uint8Array([0, 255]), T_BINARY), "\\x00ff");
  assert.equal(DAY_MS, 86400000);
});

test("valueText writes a BC date as PostgreSQL does", () => {
  /* SELECT make_date(-44, 3, 15), timestamp '0044-03-15 00:00:00 BC': 0044-03-15 BC, 0044-03-15 00:00:00 BC */
  assert.equal(valueText(UTC(-43, 3, 15), T_DATE), "0044-03-15 BC");
  assert.equal(valueText(UTC(-43, 3, 15), T_TIMESTAMP), "0044-03-15 00:00:00 BC");
});

test("double precision and real print the shortest text that reads back, in exponent form past 15 (real: 6) digits", () => {
  /* SELECT 3::float8, 1e15::float8, 1e14::float8, 123456789012345.6::float8, 1e-5::float8, 0.0001::float8, -0::float8,
     'NaN'::float8, '-Infinity'::float8, 0.1::float8 + 0.2::float8, 1.5e-7::float8 */
  const doubles = [[3, "3"], [1e15, "1e+15"], [1e14, "100000000000000"], [123456789012345.6, "123456789012345.6"], [1e-5, "1e-05"], [0.0001, "0.0001"],
    [-0, "-0"], [NaN, "NaN"], [-Infinity, "-Infinity"], [0.1 + 0.2, "0.30000000000000004"], [1.5e-7, "1.5e-07"], [1.0000000000000001e305, "1.0000000000000001e+305"]];
  for (const [v, text] of doubles) assert.equal(valueText(v, T_DOUBLE), text, String(v));
  /* SELECT 2.5::real, 1e6::real, 123456::real, 1234567::real, 0.1::real, 1e-5::real, (1/3::float8)::real */
  const reals = [[2.5, "2.5"], [1e6, "1e+06"], [123456, "123456"], [1234567, "1.234567e+06"], [0.1, "0.1"], [1e-5, "1e-05"], [1 / 3, "0.33333334"]];
  for (const [v, text] of reals) assert.equal(valueText(v, T_REAL), text, String(v));
});

test("intervals print in PostgreSQL's style: years, mons, days, then a time with its own sign", () => {
  /* SELECT interval '14 months', interval '3 days', interval '-1 days 01:01:01.001', interval '1 day 01:01:01.001' * -1,
     interval '1 year 2 mons 3 days 04:05:06.5', interval '-1 year 2 mons', interval '1 day -02:00:00', interval '0',
     interval '-1 mon -2 days', interval '0.000001 s', interval '-90061.001 seconds' */
  const cases = [[interval(14, 0, 0), "1 year 2 mons"], [interval(0, 3, 0), "3 days"], [interval(0, -1, 3661001), "-1 days +01:01:01.001"],
    [interval(0, -1, -3661001), "-1 days -01:01:01.001"], [interval(14, 3, 14706500), "1 year 2 mons 3 days 04:05:06.5"], [interval(-10, 0, 0), "-10 mons"],
    [interval(0, 1, -7200000), "1 day -02:00:00"], [interval(0, 0, 0), "00:00:00"], [interval(-1, -2, 0), "-1 mons -2 days"],
    [interval(0, 0, 0.001), "00:00:00.000001"], [interval(0, 0, -90061001), "-25:01:01.001"]];
  for (const [iv, text] of cases) {
    assert.equal(fmtInterval(iv), text);
    assert.equal(valueText(iv, T_INTERVAL), text);
  }
});

test("arrays print as {a,b,NULL}, quoting what array_out quotes", () => {
  /* SELECT ARRAY[1,NULL,3], ARRAY['a','',NULL,'b c','x"y','NULL','{}'], ARRAY[' a'], ARRAY['a\b'], ARRAY['a,b'], ARRAY[1.5::float8, 1e20], ARRAY[date '2024-01-02'] */
  assert.equal(valueText([1, null, 3], { t: "array", elem: T_INT }), "{1,NULL,3}");
  assert.equal(valueText(["a", "", null, "b c", 'x"y', "NULL", "{}"], { t: "array", elem: T_STRING }), '{a,"",NULL,"b c","x\\"y","NULL","{}"}');
  assert.equal(valueText([" a"], { t: "array", elem: T_STRING }), '{" a"}');
  assert.equal(valueText(["a\\b"], { t: "array", elem: T_STRING }), '{"a\\\\b"}');
  assert.equal(valueText(["a,b"], { t: "array", elem: T_STRING }), '{"a,b"}');
  assert.equal(valueText([1.5, 1e20], { t: "array", elem: T_DOUBLE }), "{1.5,1e+20}");
  assert.equal(valueText([UTC(2024, 1, 2)], { t: "array", elem: T_DATE }), "{2024-01-02}");
});

test("a boolean array prints its elements as t and f", () => {
  /* SELECT ARRAY[true, false]: {t,f} */
  assert.equal(valueText([true, false], { t: "array", elem: T_BOOL }), "{t,f}");
});

test("numeric's NaN and infinities: numeric_in's spellings, and their place in the order (NaN last, equal to itself)", () => {
  assert.equal(numericSpecialInput(" Inf "), "Infinity"); /* ' Inf '::numeric */
  assert.equal(numericSpecialInput("-infinity"), "-Infinity");
  assert.equal(numericSpecialInput("nan"), "NaN");
  assert.equal(numericSpecialInput("-NaN"), null); /* invalid input syntax for type numeric */
  assert.equal(numericSpecialInput("infinit"), null);
  assert.equal(compareDecimal("NaN", "Infinity"), 1);
  assert.equal(compareDecimal("NaN", "NaN"), 0);
  assert.equal(compareDecimal("-Infinity", "-1" + "0".repeat(100)), -1);
  assert.equal(compareDecimal("Infinity", "1" + "0".repeat(1000)), 1);
  assert.throws(() => parseDecimal("NaN"), /this use of it is not run/);
});
