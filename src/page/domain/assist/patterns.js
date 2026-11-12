// The date and time patterns the SQL box offers inside to_char's and to_date's format string, most used
// first: whole formats, then single fields. Each one is a template the engine's to_char runs
// (tests/unit/page/domain/assist/patterns.test.js holds the table to that).

export const DATE_PATTERNS = [
  "YYYY-MM-DD", "YYYY-MM-DD HH24:MI:SS", "YYYY-MM", "YYYY", "DD Mon YYYY", "FMMonth YYYY", "Mon YYYY", "YYYY\"Q\"Q", "IYYY-\"W\"IW",
  "Dy, DD Mon YYYY", "DD/MM/YYYY", "MM/DD/YYYY", "YYYYMMDD", "HH24:MI", "HH24:MI:SS", "HH12:MI AM", "FMDay", "Q", "MM", "DD", "IW", "HH24",
];
