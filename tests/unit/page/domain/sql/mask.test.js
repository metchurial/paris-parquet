// The literal masker of the SQL event log (src/page/domain/sql/mask.js): every literal PostgreSQL's lexer would
// read becomes `?`, every comment goes, and nothing a literal holds survives, however it is quoted or escaped.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sqlLexTokens, sqlMask } from "../../../../../src/page/domain/sql/index.js";

const t = (sql) => sqlMask(sql).template;
/** The template, checked to hold none of `secrets` and to mask to itself. */
function clean(sql, secrets) {
  const m = sqlMask(sql);
  for (const s of secrets) assert.ok(!m.template.includes(s), `${JSON.stringify(s)} is in the template ${JSON.stringify(m.template)}`);
  for (const s of secrets) assert.ok(!m.normal.includes(s), `${JSON.stringify(s)} is in the normal form ${JSON.stringify(m.normal)}`);
  assert.equal(sqlMask(m.template).template, m.template, "masking a template gives it back");
  assert.equal(sqlMask(m.template).literals, 0, "a template holds no literal");
  return m.template;
}

describe("sqlMask", () => {
  it("masks numbers in every form PostgreSQL reads", () => {
    assert.equal(clean("SELECT 42, 4.2, .42, 4., 4e2, 4.2E-3, 0x2A, 0o52, 0b101010, 1_000_000", ["42", "4.2", "2A", "101010", "000"]),
      "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?");
  });
  it("keeps names with digits in them, and $1 parameters", () => {
    assert.equal(t("SELECT t1.c2 FROM s3.t1 WHERE c2 = $1 AND d = $12"), "SELECT t1.c2 FROM s3.t1 WHERE c2 = $1 AND d = $12");
  });
  it("masks strings with doubled quotes, and a backslash in a standard string ends nothing", () => {
    assert.equal(clean("SELECT 'it''s', '', '''', 'a\\' FROM t WHERE x = 'secret'", ["it", "secret", "s'"]), "SELECT ?, ?, ?, ? FROM t WHERE x = ?");
  });
  it("masks E'' strings, whose backslash escapes a quote", () => {
    assert.equal(clean("SELECT E'it\\'s a secret', e'\\\\', E'tab\\tx' FROM t", ["secret", "tab"]), "SELECT ?, ?, ? FROM t");
    /* the escaped quote does not end it: what follows is still inside */
    assert.equal(clean("SELECT E'a\\' OR 1=1 --' AS x", ["OR 1", "1=1"]), "SELECT ? AS x");
  });
  it("masks U&'', B'', X'' and N'' strings, and keeps U&\"\" names", () => {
    assert.equal(clean("SELECT U&'d\\0061t\\+000061' UESCAPE '!', B'1010', X'1F', N'national', U&\"col\\0041\" FROM t", ["0061", "1010", "1F", "national"]),
      "SELECT ? UESCAPE ?, ?, ?, ?, U&\"col\\0041\" FROM t");
  });
  it("masks dollar quotes, tagged or not, whatever they hold", () => {
    assert.equal(clean("SELECT $$it's -- not a comment$$, $q$a $$ b ' c$q$, $tag_1$x$tag_1$ FROM t", ["it's", "not a comment", "a $$", "' c", "x$"]),
      "SELECT ?, ?, ? FROM t");
  });
  it("tells a dollar quote from a parameter and a $ inside a name", () => {
    assert.equal(t("SELECT a$b, $1 FROM t$x WHERE y = $2"), "SELECT a$b, $1 FROM t$x WHERE y = $2");
  });
  it("drops line comments and nested block comments, with the literals in them", () => {
    assert.equal(clean("SELECT a -- customer 4711, 'x'\nFROM t /* outer /* inner 99 */ still 'comment' */ WHERE b = 1", ["4711", "customer", "inner", "99", "still"]),
      "SELECT a\nFROM t WHERE b = ?");
  });
  it("reads quotes inside comments and dashes inside strings as PostgreSQL does", () => {
    assert.equal(clean("SELECT '-- no comment', '/* none */' -- it's here\nFROM t", ["no comment", "none", "it's"]), "SELECT ?, ?\nFROM t");
    assert.equal(clean("SELECT a/* 'x */, 'y' FROM t", ["x", "y'"]), "SELECT a , ? FROM t");
  });
  it("keeps quoted identifiers, a doubled quote in them included", () => {
    assert.equal(t('SELECT "Order ""Id""", "x" FROM "My Table"'), 'SELECT "Order ""Id""", "x" FROM "My Table"');
  });
  it("keeps a typed literal's type and masks its text", () => {
    assert.equal(clean("SELECT DATE '2026-11-06', TIMESTAMP '2026-11-06 09:14', INTERVAL '3 days', '2026-01-01'::date, CAST('7' AS int)", ["2026", "09:14", "3 days", "7'"]),
      "SELECT DATE ?, TIMESTAMP ?, INTERVAL ?, ?::date, CAST(? AS int)");
  });
  it("masks a negative number's digits and keeps its sign", () => {
    assert.equal(clean("SELECT * FROM t WHERE x = -5 AND y>-0.5", ["5"]), "SELECT * FROM t WHERE x = -? AND y>-?");
  });
  it("makes an IN list of literals one ?, and leaves a list with columns as it is", () => {
    assert.equal(t("SELECT * FROM t WHERE a IN (1, 2, 3) AND b NOT IN ('x','y') AND c IN (d, 1) AND e in (select 1)"),
      "SELECT * FROM t WHERE a IN (?) AND b NOT IN (?) AND c IN (d, ?) AND e in (select ?)");
    assert.equal(sqlMask("SELECT 1 FROM t WHERE a IN (1, 2)").normal, sqlMask("SELECT 1 FROM t WHERE a IN (1,2,3,4,5)").normal);
  });
  it("keeps the layout: a blank a space, a line break with its indent, nothing at either end", () => {
    assert.equal(t("  SELECT   a,\n\n       b\n  FROM    t\t;  \n"), "SELECT a,\n       b\n  FROM t ;");
  });
  it("reads a string, a comment or a dollar quote left open to the end, and masks or drops it whole", () => {
    assert.equal(clean("SELECT 'never closed, secret", ["secret"]), "SELECT ?");
    assert.equal(clean("SELECT E'open \\' still", ["open", "still"]), "SELECT ?");
    assert.equal(clean("SELECT 1 /* open /* nested */ secret", ["secret"]), "SELECT ?");
    assert.equal(clean("SELECT $x$ unclosed secret", ["secret"]), "SELECT ?");
  });
  it("cuts an operator before a comment that starts inside it", () => {
    assert.equal(t("SELECT a+-- 42\n1"), "SELECT a+\n?");
    assert.equal(t("SELECT a*/* 42 */2"), "SELECT a* ?");
  });
  it("gives one normal form for other case, layout and comments, and another for another query", () => {
    const a = sqlMask("select A, b from T where x = 1 -- one");
    const b = sqlMask("SELECT a,\n  B\nFROM t\nWHERE X = 'two' /* two */");
    assert.equal(a.normal, b.normal);
    assert.notEqual(a.normal, sqlMask("SELECT a, b FROM t WHERE y = 1").normal);
    /* a quoted name keeps its case: "T" is not t */
    assert.notEqual(sqlMask('SELECT a FROM "T"').normal, sqlMask("SELECT a FROM t").normal);
  });
  it("counts the literals it masked", () => {
    assert.equal(sqlMask("SELECT 1, 'a', $$b$$, E'c', x FROM t").literals, 4);
    assert.equal(sqlMask("SELECT x FROM t").literals, 0);
  });
  it("is idempotent over a corpus of awkward statements", () => {
    const corpus = [
      "SELECT 'a'1, 1e, 1..2, x'1' FROM t", "SELECT ?, ?? FROM t WHERE j ? 'k'", "SELECT $1::text || E'\\x41' FROM t",
      "SELECT a FROM t WHERE b ~ '^x' AND c !~* '[0-9]+'", "SELECT 'a' 'b' 'c'", "SELECT 1 FROM t WHERE (a, b) IN ((1, 2), (3, 4))",
      "WITH x AS (SELECT 1) SELECT * FROM x; SELECT 2;", "SELECT \"a\"\"\" FROM t", "--only a comment", "/* only */", "",
    ];
    for (const sql of corpus) assert.equal(sqlMask(sqlMask(sql).template).template, sqlMask(sql).template, sql);
  });
});

describe("sqlLexTokens", () => {
  it("covers every character once, in order", () => {
    const sql = "SELECT E'x\\'y', $a$ ' $a$, \"q\"\"\" -- c\n/* d /* e */ */ 1.5e3 $1 a::int";
    const toks = sqlLexTokens(sql);
    let at = 0;
    for (const tok of toks) {
      assert.equal(tok.start, at);
      assert.ok(tok.end > tok.start);
      at = tok.end;
    }
    assert.equal(at, sql.length);
    assert.deepEqual(toks.filter((x) => x.kind !== "space").map((x) => x.kind),
      ["word", "string", "punct", "string", "punct", "name", "comment", "comment", "number", "param", "word", "op", "word"]);
  });
});
