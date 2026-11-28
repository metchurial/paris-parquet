// The semantic profile (P6, decision 2): PostgreSQL 18's answer to each question where SQL engines differ, as named facts.
// The page runs one dialect, so there is one profile; it stays an object so every choice the engine makes on PostgreSQL's
// behalf is named here, each with a conformance case (tests/conformance/core-pg, regress-pg). Every field is read by the
// engine: a fact nothing reads does not belong here.

/** PostgreSQL 18, as measured on PostgreSQL 18.6 (`metchurial-pg18`, 2026-11-02). */
export const PROFILE_POSTGRES = Object.freeze({
  id: "postgres",
  label: "PostgreSQL 18",
  /* `INT / INT` is an integer and truncates toward zero: 7/2 = 3, -7/2 = -3 */
  intDivision: "truncate",
  /* NULL sorts as the largest value: last on ASC, first on DESC */
  nullsAsc: "last", nullsDesc: "first",
  /* COUNT is bigint; SUM of smallint or int is bigint, of bigint numeric; AVG of any integer is numeric */
  countType: "bigint", sumIntType: "bigint", sumBigintType: "numeric", avgIntType: "numeric",
  /* numeric division keeps at least this many significant digits (select_div_scale: 1/3 = 0.33333333333333333333) */
  numericMinSignificant: 16,
  /* STDDEV and VARIANCE are the sample ones */
  stddevDefault: "sample",
  /* ROUND: numeric rounds half away from zero (2.5 -> 3), double precision half to even (2.5 -> 2) */
  roundNumeric: "half-away", roundDouble: "half-even",
  /* LENGTH counts characters (OCTET_LENGTH counts bytes) */
  lengthUnit: "chars",
  /* CHAR(n) compares without its trailing blanks; VARCHAR and TEXT compare as written */
  charPadCompare: true,
  /* 'a' || NULL is NULL; CONCAT skips NULLs */
  concatNull: "null",
  /* SUBSTR('abc', 0, 2) is 'a': positions before 1 count against the length */
  substrBeforeOne: "count-against-length",
  /* TO_DATE returns a date */
  toDateReturns: "date",
  /* TRANSLATE(s, from, to) */
  translateOrder: "from-to",
  /* GROUP BY () or a grouping set () over no rows still makes its one row */
  groupingSetsOnEmpty: "grand-total",
  /* LIKE is case-sensitive; ILIKE is not */
  likeCaseSensitive: true,
  /* unquoted identifiers fold to lower case (a "..." name is kept as written) */
  caseFold: "lower",
  /* timestamptz is shown in the session TimeZone, UTC unless the run says otherwise */
  timeZone: "UTC",
  /* text compares by code point, as PostgreSQL's "C" collation; the run report says so (P6, decision 3) */
  collation: "C",
});

/** The one profile, by dialect id, for callers that look a profile up. */
export const PROFILES = Object.freeze({ postgres: PROFILE_POSTGRES });

/** Folds an unquoted identifier as PostgreSQL does in a UTF-8 database (ASCII letters to lower case); a quoted one is kept. */
export function foldName(name, quoted, profile = PROFILE_POSTGRES) {
  if (quoted) return name;
  return profile.caseFold === "lower" ? String(name).replace(/[A-Z]+/g, (m) => m.toLowerCase()) : name;
}
/** Two identifiers name the same thing: both folded, then compared exactly. */
export function sameName(a, b, profile = PROFILE_POSTGRES) {
  return a === b || foldName(String(a), false, profile) === foldName(String(b), false, profile);
}
