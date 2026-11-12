// Types for the metchurial-js artifacts (`Metchurial` global) and the neutral SQL
// model (docs/adr/0002-neutral-sql-model.md). Hand-written; they ship beside the
// artifact so a host can vendor the contract. Offsets and ranges are UTF-16 code
// units (JS string indexes).

/** A registered dialect id (#36): open, not a fixed set — `Metchurial.dialects()` lists what a given artifact carries. */
export type DialectId = string;
/** @deprecated alias of `DialectId`, kept so existing call sites still type-check */
export type Dialect = DialectId;
/** What a dialect actually has data for (#36.2). A host reads this to show what a dialect supports, and a provider declines a dialect it has none for; a missing capability is absent, never borrowed from another dialect. */
export interface DialectCapabilities { grammar: boolean; catalog: boolean | "partial"; signatures: boolean; patterns: boolean; model: boolean; printer: boolean; repair: boolean; portability: boolean }
/** One dialect as a host shows it: what `describeDialect` returns and the Worker client's `dialects()` lists. */
export interface DialectInfo { id: DialectId; displayName: string; capabilities: DialectCapabilities; /** how unquoted names fold */ caseFolding?: "upper" | "lower" | "insensitive"; /** the characters that quote a name and a string */ quoting?: { identifier: string; string: string } }
export type Range = [start: number, end: number];

/** Where a date/time element sits: a DATE has no time part, a TIME no date part. */
export type PatternPart = "date" | "time" | "timestamp" | "zone";
/** One element of a Db2-style template (`YYYY`, `HH24`): `case` is which spellings the dialect accepts; `parse` whether the reading function accepts it, and if not the error it raises. */
export interface TemplateElement { text: string; meaning: string; field: string; part: PatternPart; case: "any" | "upper" | "text"; parse: boolean; parseError?: string }
/** One letter of a letter-run language (Spark's `yyyy`, `MM`): the run lengths it takes (`min`..`max`, or exactly `counts`). `documented: false` for one the engine takes that its reference does not list. */
export interface LetterElement { letter: string; min?: number; max?: number; counts?: number[]; meaning: string; field: string; part: PatternPart; parse: boolean; parseError?: string; documented?: boolean }
/** A dialect's date and time patterns (#31), from `patterns(dialect)`; null for a dialect with none. */
export interface DatetimePatterns {
  language: "template" | "letters";
  reference: string;
  /** what every row was run against */
  checked: string;
  caseRules?: Record<string, string>;
  /** the functions that take a pattern, which argument it is, and whether they write a value ("format") or read one ("parse") */
  functions: { name: string; arg: number; role: "format" | "parse" }[];
  literals: { separators?: string; quoted?: boolean; quote?: string; optionalSection?: [string, string]; reserved?: string };
  elements: (TemplateElement | LetterElement)[];
  /** letters the dialect refuses, with why (Spark's week-based ones) */
  refused?: { letter: string; why: string }[];
  common: { pattern: string; label: string; part: PatternPart; roles: ("format" | "parse")[] }[];
}

/** A `*` or `t.*` in a select list: the tables it stands for, and (given a schema that has them all) the columns it expands to. */
export interface StarExpansion { range: [number, number]; qualifier?: string; tables: string[]; columns?: string[] }

/** An operand of a predicate: a column, a literal, or other text. */
export type Operand = { kind: "column"; name: string; qualifier?: string[] } | { kind: "literal"; type: string; value?: string | boolean } | { kind: "expr"; text: string };
/** One atomic condition of WHERE / HAVING / JOIN ON (split at AND, OR and NOT), for statements the model reads completely. */
export interface Predicate { clause: "where" | "having" | "on"; kind: "comparison" | "in" | "between" | "like" | "isNull" | "exists" | "other"; op?: string; negated?: boolean; left?: Operand; right?: Operand | Operand[]; range: [number, number]; text: string }

/** A call `name(...)`: its argument count (`COUNT(*)` is 1 argument with `star`), whether an OVER follows, and, when the catalog knows the name, its id and class. */
export interface FunctionCall { name: string; args: number; star?: boolean; windowed: boolean; catalogId?: string; class?: string; range: [number, number] }

/** A join between two real tables: an explicit JOIN (type as written, OUTER dropped; predicate is the ON/USING text) or a comma join found through a comparison in WHERE (`type` "WHERE-IMPLICIT", predicate upper-cased with table names). */
export interface JoinRelation {
  left: { name: string; parts: string[]; alias: string | null; range: [number, number] };
  right: { name: string; parts: string[]; alias: string | null; range: [number, number] };
  type: string;
  predicate: string;
  range: [number, number];
  predicateRange?: [number, number];
}

export interface Edit { range: Range; text: string }
/** `kind`: "replace" (a typo fix), "repair" (token edits found by the repair search, applied together), or a completion kind. */
export interface Suggestion { label: string; kind: string; detail?: string; edits: Edit[]; score: number }
export interface Diagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  range: Range;
  /** The input ended while more was expected (the user is still typing). */
  incomplete?: boolean;
  offending?: string;
  expected?: string[];
  suggestions?: Suggestion[];
  /** False when the best suggestion is not clearly ahead of the runner-up. */
  confident?: boolean;
}

export interface Node { range?: Range; raw?: string }
export interface Unrepresentable extends Node { kind: "unrepresentable"; construct?: string; text: string }

type Unit = "year" | "month" | "week" | "day" | "hour" | "minute" | "second" | "millisecond" | "microsecond";
type Comparison = "=" | "<>" | "<" | "<=" | ">" | ">=";
export type Expr =
  | (Node & { kind: "column"; name: string; qualifier?: string[]; quoted?: boolean })
  | (Node & { kind: "literal"; /** binary: hex digits; bit: PostgreSQL's B'..' / X'..' bit strings, binary digits */ type: "string" | "number" | "boolean" | "null" | "date" | "time" | "timestamp" | "binary" | "bit"; value?: string | boolean; /** Spark's typed numbers: 1L, 1S, 1Y, 1D, 1F, 1BD */ numberType?: "tinyint" | "smallint" | "bigint" | "float" | "double" | "decimal" })
  | (Node & { kind: "star"; qualifier?: string[] })
  | (Node & { kind: "call"; name: string; canonicalId?: string; args: Expr[]; /** PostgreSQL's named notation, one entry per argument (null: positional) */ argNames?: (string | null)[]; distinct?: boolean; star?: boolean; filter?: Expr; withinGroup?: OrderKey[]; /** an aggregate's input order, PostgreSQL's string_agg(x, ',' ORDER BY y) */ orderBy?: OrderKey[]; nulls?: "ignore" | "respect"; over?: WindowSpec })
  | (Node & { kind: "register"; name: "current date" | "current timestamp" | "current time" })
  | (Node & { kind: "duration"; value: Expr; unit: Unit })
  | (Node & { kind: "interval"; parts: { value: string; unit: Unit }[]; qualifier?: { from: Unit; to: Unit } })
  | (Node & { kind: "unary"; op: "not" | "-" | "+"; operand: Expr })
  | (Node & { kind: "binary"; op: "+" | "-" | "*" | "/" | "%" | "div" | "||" | Comparison | "<=>" | "and" | "or" | PgOperator; left: Expr; right: Expr })
  | (Node & { kind: "cast"; expr: Expr; type: SqlType; try?: boolean })
  | (Node & { kind: "case"; operand?: Expr; whens: { when: Expr; result: Expr }[]; else?: Expr })
  | (Node & { kind: "extract"; field: string; expr: Expr })
  | (Node & { kind: "trim"; side?: "both" | "leading" | "trailing"; chars?: Expr; expr: Expr })
  | (Node & { kind: "position"; needle: Expr; haystack: Expr; unit?: string })
  | (Node & { kind: "in"; expr: Expr; list?: Expr[]; query?: Query; negated?: boolean })
  | (Node & { kind: "between"; expr: Expr; low: Expr; high: Expr; /** PostgreSQL's BETWEEN SYMMETRIC */ symmetric?: boolean; negated?: boolean })
  | (Node & { kind: "like"; expr: Expr; pattern: Expr; escape?: Expr; negated?: boolean; /** ILIKE, ~* */ insensitive?: boolean; /** SIMILAR TO, or a POSIX regular expression match (~ ~* !~ !~*); LIKE when absent */ syntax?: "similar" | "regex" })
  | (Node & { kind: "isNull"; expr: Expr; negated?: boolean })
  | (Node & { kind: "isTruth"; expr: Expr; truth: "true" | "false" | "unknown"; negated?: boolean })
  | (Node & { kind: "exists"; query: Query; negated?: boolean })
  | (Node & { kind: "quantified"; op: Comparison; quantifier: "any" | "all"; expr: Expr; /** one of query and array */ query?: Query; array?: Expr })
  | (Node & { kind: "subquery"; query: Query })
  | (Node & { kind: "param"; raw?: string })
  /** ARRAY[..] (items) or ARRAY(subquery) (query) */
  | (Node & { kind: "array"; items?: Expr[]; query?: Query })
  /** a[i], or a slice a[lo:hi] (PostgreSQL's, counted from 1) */
  | (Node & { kind: "subscript"; expr: Expr; index?: Expr; slice?: boolean; lower?: Expr; upper?: Expr })
  | (Node & { kind: "atTimeZone"; expr: Expr; zone: Expr })
  /** a row value: PostgreSQL's ROW(a, b) or (a, b), compared item by item (0.5.0) */
  | (Node & { kind: "row"; items: Expr[] })
  /** DEFAULT as an INSERT's VALUES value or an UPDATE's SET value */
  | (Node & { kind: "default" })
  | Unrepresentable;
type PgOperator = "->" | "->>" | "#>" | "#>>" | "@>" | "<@" | "?" | "?|" | "?&" | "&&";

export interface SqlType {
  name: "integer" | "smallint" | "bigint" | "decimal" | "double" | "real" | "string" | "boolean" | "date" | "time" | "timestamp" | "binary" | "interval" | "json" | "jsonb" | "bit" | "array" | "map" | "struct";
  /** a decimal's digits, or a time or timestamp's fractional digits */
  precision?: number;
  scale?: number;
  length?: number;
  fixed?: boolean;
  withTimeZone?: boolean;
  args?: SqlType[];
}
export interface FrameBound { kind: "unboundedPreceding" | "preceding" | "currentRow" | "following" | "unboundedFollowing"; offset?: Expr }
export interface WindowSpec {
  /** a named window (`OVER w`, or the base of `OVER (w ORDER BY ..)`) */
  name?: string;
  partitionBy?: Expr[];
  orderBy?: OrderKey[];
  /** kept as written */
  frame?: string;
  /** the frame read into bounds, when it has the standard's shape */
  frameSpec?: { unit: "rows" | "range" | "groups"; start: FrameBound; end?: FrameBound; exclude?: string };
}
export interface OrderKey { expr: Expr; direction?: "asc" | "desc"; nulls?: "first" | "last" }

export type Relation =
  | (Node & { kind: "table"; name: (string | { name: string; quoted?: boolean })[]; alias?: string; columns?: string[]; /** PostgreSQL's FROM ONLY t */ only?: boolean; sample?: { method: string; args: Expr[]; repeatable?: Expr } })
  | (Node & { kind: "subquery"; query: Query; alias: string; columns?: string[]; lateral?: boolean })
  | (Node & { kind: "values"; rows: Expr[][]; alias?: string; columns?: string[] })
  | (Node & { kind: "tableFunction"; call: Expr & { kind: "call" }; alias?: string; columns?: string[]; lateral?: boolean; /** WITH ORDINALITY */ ordinality?: boolean })
  | (Node & { kind: "join"; joinType: "inner" | "left" | "right" | "full" | "cross" | "semi" | "anti"; natural?: boolean; left: Relation; right: Relation; on?: Expr; using?: string[] })
  | Unrepresentable;

export type GroupItem = Expr | (Node & { kind: "rollup" | "cube"; items: (Expr | { kind: "row"; items: Expr[] })[] }) | (Node & { kind: "groupingSets"; sets: Expr[][] });
export interface Select extends Node {
  kind: "select";
  distinct?: boolean;
  /** PostgreSQL's DISTINCT ON (exprs), in place of distinct */
  distinctOn?: Expr[];
  items: ({ expr: Expr; alias?: string } & Node)[];
  from?: Relation[];
  /** Spark's LATERAL VIEW [OUTER] generator(..) alias AS columns, after the FROM list */
  lateralViews?: ({ generator: Expr & { kind: "call" }; outer?: boolean; alias?: string; columns?: string[] } & Node)[];
  where?: Expr;
  groupBy?: GroupItem[];
  /** Spark's GROUP BY ALL */
  groupByAll?: boolean;
  having?: Expr;
  /** WINDOW w AS (..) */
  windows?: { name: string; spec: WindowSpec }[];
}
export interface SetOp extends Node { kind: "setop"; op: "union" | "intersect" | "except"; all?: boolean; left: QueryBody; right: QueryBody }
export type QueryBody = Select | SetOp | (Node & { kind: "values"; rows: Expr[][] }) | Unrepresentable;

export interface Query extends Node {
  kind: "query";
  ctes?: { name: string; quoted?: boolean; columns?: string[]; /** PostgreSQL's AS [NOT] MATERIALIZED */ materialized?: boolean; query: Query }[];
  /** WITH RECURSIVE (PostgreSQL) */
  recursive?: boolean;
  body: QueryBody;
  orderBy?: OrderKey[];
  limit?: { count?: Expr; offset?: Expr; /** FETCH FIRST .. WITH TIES */ withTies?: boolean };
  /** PostgreSQL's FOR UPDATE / SHARE .. */
  locking?: { strength: "update" | "no key update" | "share" | "key share"; of?: NameParts[]; wait?: "nowait" | "skip locked" }[];
  /** Clauses read but not interpreted, e.g. Db2's `WITH UR`. */
  trailers?: { construct: string; text: string; range?: Range; grade?: "caveat" | "manual"; ref?: string }[];
  /** Input the builder did not consume. */
  tail?: Unrepresentable;
  /** Which dialect the model was read from; lets a printer say where the target differs. */
  origin?: { dialect: Dialect; modelVersion?: string };
}

type NameParts = (string | { name: string; quoted?: boolean })[];
type DmlCommon = Node & { tail?: Unrepresentable; origin?: { dialect: Dialect; modelVersion?: string } };
type Clauses = { construct: string; text: string }[];
/** INSERT INTO / OVERWRITE on one table, from VALUES rows or a query. */
type Returning = ({ expr: Expr; alias?: string } & Node)[];
export type Insert = DmlCommon & {
  kind: "insert";
  table: NameParts;
  columns?: string[];
  overwrite?: boolean;
  source: Query | { kind: "values"; rows: Expr[][] };
  /** PostgreSQL's ON CONFLICT */
  onConflict?: { target?: { columns?: string[]; where?: Expr; constraint?: string }; action: "nothing" | "update"; set?: { column: NameParts; value: Expr }[]; where?: Expr };
  returning?: Returning;
};
export type Update = DmlCommon & { kind: "update"; table: { kind: "table"; name: NameParts; alias?: string }; set: { column: NameParts; value: Expr }[]; from?: Relation[]; where?: Expr; returning?: Returning };
/** `using`: PostgreSQL's DELETE .. USING */
export type Delete = DmlCommon & { kind: "delete"; table: { kind: "table"; name: NameParts; alias?: string }; using?: Relation[]; where?: Expr; returning?: Returning };
export type MergeAction =
  | { kind: "update"; set: { column: NameParts; value: Expr }[] }
  | { kind: "updateAll" }
  | { kind: "delete" }
  | { kind: "insert"; columns?: string[]; values: Expr[] }
  | { kind: "insertAll" };
export type Merge = DmlCommon & { kind: "merge"; target: { kind: "table"; name: NameParts; alias?: string }; source: Relation; on: Expr; whens: { matched: boolean; bySource?: boolean; condition?: Expr; action: MergeAction }[]; elseIgnore?: boolean };
export interface ColumnDefinition { name: string; type?: string; dataType?: SqlType; notNull?: boolean; default?: Expr; comment?: string; primaryKey?: boolean; unique?: boolean; references?: { table: NameParts; columns?: string[] } }
export type CreateTable = DmlCommon & {
  kind: "createTable";
  name: NameParts;
  orReplace?: boolean;
  temporary?: boolean;
  global?: boolean;
  /** Db2's DECLARE GLOBAL TEMPORARY TABLE */
  declared?: boolean;
  external?: boolean;
  ifNotExists?: boolean;
  columns?: ColumnDefinition[];
  constraints?: { kind: "primaryKey" | "unique" | "foreignKey" | "check"; name?: string; columns?: string[]; references?: { table: NameParts; columns?: string[] }; condition?: Expr; text: string }[];
  like?: NameParts;
  /** Spark's data source format, or PostgreSQL's table access method */
  using?: string;
  /** PostgreSQL's storage parameters, WITH (name = value, ...): each value as text; a name alone has none (PostgreSQL sets it true) */
  storage?: { name: string; value?: string }[];
  query?: Query;
  /** Db2's WITH [NO] DATA */
  withData?: boolean;
  onCommit?: "preserve rows" | "delete rows" | "drop";
  /** storage clauses kept as written */
  clauses?: Clauses;
};
export type CreateView = DmlCommon & { kind: "createView"; name: NameParts; orReplace?: boolean; temporary?: boolean; global?: boolean; ifNotExists?: boolean; columns?: string[]; query: Query; checkOption?: "cascaded" | "local"; clauses?: Clauses };
export type Drop = DmlCommon & { kind: "drop"; object: "table" | "view"; name: NameParts; ifExists?: boolean; clauses?: Clauses };
export type Truncate = DmlCommon & { kind: "truncate"; table: NameParts; clauses?: Clauses };
/** USE db, or Db2's SET [CURRENT] SCHEMA */
export type Use = DmlCommon & { kind: "use"; schema: NameParts };
/** Spark's SET key = value (no key: list every property) */
export type SetProperty = DmlCommon & { kind: "set"; key?: string; value?: string };
export type Cache = DmlCommon & { kind: "cache"; table: NameParts; lazy?: boolean; options?: string; query?: Query };
export type Uncache = DmlCommon & { kind: "uncache"; table: NameParts; ifExists?: boolean };
/** What the builder produces and the printers accept: a query, a DML statement on one table, or a script statement. */
export type SqlModel = Query | Insert | Update | Delete | Merge | CreateTable | CreateView | Drop | Truncate | Use | SetProperty | Cache | Uncache;

export interface ModelProblem { path: string; message: string }
export interface BuildResult { model: SqlModel; complete: boolean; unrepresentable: number; empty?: boolean }
/** One statement of a script (`buildModels`): its range in the script (the model's ranges are the script's too) and its diagnostics. */
export interface ScriptStatement { range: [number, number]; model: SqlModel; complete: boolean; unrepresentable: number; diagnostics: Diagnostic[] }
export interface Unprintable { construct: string; path: string; grade: "caveat" | "manual"; why: string; ref?: string }
export interface PrintResult { text: string; unprintable: Unprintable[] }

export interface Repair { kind: string; range: Range; [k: string]: unknown }
export interface ParseResult { clean: boolean; diagnostics: Diagnostic[]; errors: Diagnostic[]; repairs: Repair[]; attempts: number; reachedEof: boolean; placeholders: { kind: string; range: Range; text: string }[] }
/** A column's domain, supplied by a host that knows more than names and types (#32). Every field is optional. */
export interface ColumnDomain {
  kind: "boolean" | "enum" | "range" | "open";
  values?: { value: string | number | boolean; count?: number }[];
  /** true: `values` is the whole domain; false: the most frequent values, or a sample. */
  complete: boolean;
  countKind?: "exact" | "approx";
  /** Share of non-null rows the listed values account for. */
  coverage?: number;
  min?: unknown;
  max?: unknown;
  nullCount?: number;
  distinct?: number;
}
export interface SchemaColumn { name: string; type?: string; nullable?: boolean; domain?: ColumnDomain }
/** `evidence`: "declared" (the default) for a key the catalog states, "data" for one the host found in its values. */
export interface SchemaReference { columns: string[]; table: string; to: string[]; evidence?: "declared" | "data" }
/** `unrelated`: column pairs the host's data says do not join, so a matching name does not propose them. */
export interface Schema { tables: { name: string; columns: SchemaColumn[]; primaryKey?: string[]; references?: SchemaReference[]; unrelated?: { columns: string[]; table: string; to: string[] }[] }[] }
/** `entry`: "statement" (default), "file" (EOF-anchored), "condition" (a bare predicate), or "auto" (statement first, then condition; the result's `entry` says which read it). */
export type Entry = "statement" | "file" | "condition" | "auto";
/** Postgres server settings that change how text is read (`standard_conforming_strings`; `backslash_quote` is recorded, never changes what is read). */
export interface PostgresOptions { standard_conforming_strings?: boolean; backslash_quote?: "safe_encoding" | "on" | "off" }
/** SQL Server SET options that change how text is read (`quoted_identifier`; `ansi_nulls` and `ansi_padding` are recorded, never change what is read). */
export interface TsqlOptions { quoted_identifier?: boolean; ansi_nulls?: boolean; ansi_padding?: boolean }
/** `templates: false` reads a dialect's placeholders (`${x}`, `{{ x }}`, psql `:'var'`, sqlcmd `$(var)`, ...) as written instead of neutralizing them. */
export interface AnalyzeOptions { dialect?: Dialect; entry?: Entry; schema?: Schema; caret?: number; spark?: Record<string, boolean>; postgres?: PostgresOptions; tsql?: TsqlOptions; templates?: boolean; budgetMs?: number; statementBudgetMs?: number; /** false: the tables and views earlier statements of the script make are not known to the statements after them */ scriptTables?: boolean }
/** `origin`: `override` (a hand-written rule of the direction), `hub` (a rename joined from two dialects' hub mapping rows), `engine` (the engine's own: a terminator, a dropped `GO` line, a marker, `TARGET-INVALID`). */
export interface ConversionEdit { ruleId: string; kind: string; fidelity: "exact" | "caveat" | "manual"; severity: string; start: number; end: number; sourceText: string; targetText: string; message: string; catalogRef: string; line: number; column: number; outLine: number; nested: boolean; origin: "override" | "hub" | "engine" | "schema" }
export interface ConversionResult { sourceDialect: Dialect; targetDialect: Dialect; text: string; edits: ConversionEdit[]; diagnostics: { ruleId: string; severity: string; fidelity: string; message: string; line: number; column: number; snippet: string; catalogRef: string }[]; lineMap: number[]; statements: number; convertedClean: number; caveat: number; manual: number; unparsedPassthrough: number; failed: boolean; changed: boolean }

// assist: the pluggable completion and guidance layer (ADR 0004)
export type EgressLevel = "none" | "names" | "names+stats" | "values";
export type Clause = "select" | "from" | "where" | "group-by" | "having" | "order-by" | "on" | "set" | "values" | "other";
export interface DomainWant { kind: "domain"; table: string | null; column: string; op: string; prefix?: string; exclude?: (string | number)[] }
/** In a JOIN's ON: the tables it joins, whose columns' data can say which of them belong together (answered in the schema's `references` and `unrelated`). */
export interface KeysWant { kind: "keys"; tables: string[] }
export interface LiteralAt {
  /** what is being typed: a quoted string, a bare word or number, or nothing yet */
  kind: "string" | "bare" | "none";
  range: [number, number];
  /** the text typed so far, without the opening quote */
  text: string;
  /** the comparison it belongs to */
  op: string;
  /** the upper bound of a BETWEEN */
  high?: boolean;
  column?: { name: string; qualifier?: string; table: string | null; type?: string };
}
export type HighlightKind = "keyword" | "function" | "string" | "name" | "number" | "constant" | "comment" | "parameter" | "template" | "";
export type HighlightSpan = [start: number, end: number, kind: HighlightKind];
export interface FunctionListing {
  /** the dialect's spelling */
  name: string;
  category: "datetime" | "aggregate" | "window" | "regex" | "string" | "numeric" | "conditional" | "conversion" | "collection" | "json" | "hash" | "binary" | "register" | "other";
  /** the engine's own filing, where the dialect carries a function universe */
  kind?: string;
  id?: string;
  /** the catalog's own class, as its source spells it */
  class?: string;
  /** how each dialect that has it spells it */
  spellings?: { [dialect: string]: string | null };
  /** metchurial's grading of each direction to or from this dialect */
  mapping?: { [direction: string]: string };
  refs?: string[];
}
/** A column a relation exposes; `source` names the base column a CTE's or derived table's column passes through. */
export interface RelationColumn { name: string; type?: string; source?: { table: string; column: string } }
/** A relation in scope at a caret (`relationsAt`). */
export interface Relation { kind: "table" | "cte" | "derived" | "script" | "function" | "lateralView" | "variable"; name?: string; alias?: string; parts?: string[]; columns: RelationColumn[] }
/** A table or view a script makes (`scriptTables`); `range` is the defining statement's. */
export interface ScriptTable { name: string; parts: string[]; object: "table" | "view"; temporary?: boolean; columns: RelationColumn[]; range: [number, number] }
export interface AssistScope { alias?: string; name: string; kind?: Relation["kind"]; columns?: RelationColumn[] }
export interface AssistContext {
  version: 1;
  docVersion: number;
  contextHash: string;
  text: string;
  caret: number;
  dialect: DialectId;
  prefix: string;
  replaceRange: [number, number];
  clause: Clause;
  /** where in the query the caret is: select-item, table, after-column, after-condition, group-item, call-arg, ... */
  /** `member`: after a qualifier (`p.`), `qualifier` naming it and `used` the columns the select list already names through it */
  position: { kind: string; clause: string; column?: { name: string; qualifier?: string }; grouped?: boolean; first?: boolean; negated?: boolean; after?: boolean; call?: { name: string; argIndex: number; args: number }; qualifier?: string; used?: string[]; finished?: string; /** after `x.col = o.`: the column the other side names */ partner?: { name: string; qualifier?: string } };
  scope: AssistScope[];
  /** names a table position may take beyond the schema's: the statement's CTEs and the tables the script made so far */
  defined?: { name: string; kind: "cte" | "script"; columns: RelationColumn[] }[];
  /** the aliases the select list gives its columns (what ORDER BY may name) */
  aliases?: string[];
  /** in a JOIN's ON condition: the relation that JOIN brings in and the relations before it */
  join?: { right: AssistScope; left: AssistScope[] };
  call?: { name: string; argIndex: number; args: number };
  /** the caret is inside a quoted string: where the string starts, whether it is closed, what is typed of it before the caret and what it holds after */
  string?: { start: number; closed: boolean; typed: string; after: string };
  literal?: LiteralAt;
  expectedType?: string;
  expected: { tokens: string[]; atName: boolean };
  wants: (DomainWant | KeysWant)[];
  diagnostics: Diagnostic[];
}
export interface AssistCandidate {
  id: string;
  source: string;
  origin: "grammar" | "rule" | "data" | "external";
  presentation: "inline" | "list" | "fix";
  label: string;
  kind: string;
  detail?: string;
  edits: Edit[];
  cursorAfter?: number;
  tabStops?: Range[];
  /** lower is better */
  score: number;
  confidence?: number;
  confident?: boolean;
  basedOn: { docVersion: number; contextHash: string };
}
export interface AssistResult { candidates: Partial<AssistCandidate>[]; isIncomplete?: boolean; validFor?: string }
export interface LifecycleEvent { id: string; event: "shown" | "accepted" | "dismissed"; acceptedChars?: number; reason?: "rejected" | "ignored" | "superseded" }
export interface AssistProvider {
  id: string;
  dialects?: DialectId[] | "*";
  egress: EgressLevel;
  locality?: "local" | "remote";
  budgetMs?: number;
  debounceMs?: number;
  yieldTo?: string[];
  provide(ctx: AssistContext, env: { signal: AbortSignal; schema?: Schema; trigger: "typing" | "explicit" | "follow-up"; selected?: { range: Range; text: string } }): AssistResult | Promise<AssistResult>;
  resolve?(c: AssistCandidate): AssistCandidate | Promise<AssistCandidate>;
  onEvent?(e: LifecycleEvent): void;
}
export interface Suggested { requestId: number; /** what the caret is waiting for (e.g. a column's domain), for the host to supply */ wants: (DomainWant | KeysWant)[]; validFor?: string; stale?: boolean; inline?: AssistCandidate; list: AssistCandidate[]; fixes: AssistCandidate[]; late?: boolean }

export interface Metchurial {
  version: string;
  dialects(): DialectId[];
  /** `catalog: "partial"`: the hub maps a fraction of the engine's functions and the dialect carries the engine's own function universe (see `functionKind`). */
  capabilities(dialect: DialectId): DialectCapabilities;
  /** A dialect's id, display name and capabilities; a host builds its dialect control from `dialects().map(describeDialect)`. */
  describeDialect(dialect: DialectId): DialectInfo;
  /** Adds a dialect (grammar, tokens, assist data) on top of the built-ins, with no rebuild (#36). */
  registerDialect(dialect: object): void;
  /** Removes a previously registered dialect; throws for a built-in id. */
  unregisterDialect(dialect: DialectId): void;
  parse(sql: string, options?: { dialect?: Dialect; entry?: Entry; budgetMs?: number }): ParseResult & { tree: unknown };
  analyze(sql: string, options?: AnalyzeOptions): { statements: ParseResult[]; diagnostics: Diagnostic[]; refs: { tables: unknown[]; columns: unknown[]; ctes: string[]; relations: JoinRelation[]; functions: FunctionCall[]; predicates: Predicate[]; stars: StarExpansion[] }; expected?: { tokens: string[]; atName: boolean } };
  complete(sql: string, caret: number, options?: AnalyzeOptions & { limit?: number }): Suggestion[];
  /** syntax colouring by the dialect's own lexer: spans covering every character once, in order */
  highlight(sql: string, options?: { dialect?: Dialect; templates?: boolean }): HighlightSpan[];
  /** every function a dialect has, for a browsable list */
  listFunctions(dialect: Dialect): FunctionListing[];
  /** a dialect's date and time pattern tables (#31), or null when it has none (`capabilities(d).patterns` is then false) */
  patterns(dialect: Dialect): DatetimePatterns | null;
  /** the relations in scope at `caret` with their columns, innermost query block first */
  relationsAt(sql: string, caret: number, options?: AnalyzeOptions): Relation[];
  /** the tables and views a script makes, as they stand after the statements ending before `options.at` (default: all) */
  scriptTables(sql: string, options?: AnalyzeOptions & { at?: number }): ScriptTable[];
  portability(sql: string, options?: { dialects?: DialectId[] } & object): { [dialect: DialectId]: object; differences: object[]; summary: string };
  /** Any ready direction among db2, spark, postgres and tsql (`readyDirections()`); `stringType` defaults to the target's own (VARCHAR(32672) for Db2, NVARCHAR(MAX) for T-SQL). */
  convert(sql: string, options: { from: Dialect; to: Dialect; strict?: boolean; onUnsupported?: "comment" | "passthrough" | "fail"; mapSchema?: [string, string][]; stringType?: string; allFunctions?: boolean; schema?: Schema }): ConversionResult;
  /** The directed conversions this artifact can run, as `source->target`. */
  readyDirections(): string[];
  /** The dialects `source` converts to. */
  convertibleTargets(source: DialectId): DialectId[];
  /** `postgres` and `templates` are read as the parse reads them (PostgreSQL's standard_conforming_strings) */
  buildModel(sql: string, options?: { dialect?: Dialect; postgres?: PostgresOptions; templates?: boolean }): BuildResult;
  /** every statement of a script: its model, diagnostics and range, in one call */
  buildModels(sql: string, options?: AnalyzeOptions & { diagnostics?: boolean }): { statements: ScriptStatement[] };
  validateModel(model: SqlModel): ModelProblem[];
  /** for db2, spark and postgres; `postgres.standard_conforming_strings: false` prints a string with a backslash as E'..' */
  printModel(model: SqlModel, dialect: Dialect, options?: { pretty?: boolean; stringType?: string; quoteAll?: boolean; parenthesize?: boolean; postgres?: PostgresOptions }): PrintResult;
  load(dialect: Dialect): Promise<Metchurial>;
  createClient(options: { source: string; timeoutMs?: number }): Client;
}

type Reply<T> = Promise<{ result: T } | { stale: true } | { error: { message: string; code?: string } }>;
export interface Client {
  /** Every dialect the artifact carries, with its display name and capabilities. */
  dialects(): Reply<DialectInfo[]>;
  readonly mode: "worker" | "main";
  parse(sql: string, options?: object): Reply<ParseResult>;
  analyze(sql: string, options?: AnalyzeOptions): Reply<ReturnType<Metchurial["analyze"]>>;
  complete(sql: string, caret: number, options?: AnalyzeOptions): Reply<Suggestion[]>;
  relations(sql: string, caret: number, options?: AnalyzeOptions): Reply<Relation[]>;
  highlight(sql: string, options?: { dialect?: Dialect; templates?: boolean }): Reply<HighlightSpan[]>;
  functions(dialect: Dialect): Reply<FunctionListing[]>;
  patterns(dialect: Dialect): Reply<DatetimePatterns | null>;
  scriptTables(sql: string, options?: AnalyzeOptions & { at?: number }): Reply<ScriptTable[]>;
  portability(sql: string, options?: object): Reply<ReturnType<Metchurial["portability"]>>;
  convert(sql: string, options: Parameters<Metchurial["convert"]>[1]): Reply<ConversionResult>;
  model(sql: string, options?: { dialect?: Dialect }): Reply<BuildResult>;
  models(sql: string, options?: AnalyzeOptions & { diagnostics?: boolean }): Reply<{ statements: ScriptStatement[] }>;
  print(model: SqlModel, options: { dialect: Dialect; pretty?: boolean; stringType?: string }): Reply<PrintResult>;
  dispose(): void;
}

declare global { const Metchurial: Metchurial }
