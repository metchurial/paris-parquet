// What the SQL event log keeps of a statement (src/page/domain/sql: facts.js, sha256.js, event.js): metchurial's
// facts read from the front-end's model, their fingerprint bit for bit as metchurial computes its core_id, the
// template's fingerprint, the event's shape, and the local-time context of docs/corpus-intelligence.md §2.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { sqlEventOf, sqlFactsOf, sqlFingerprint, sqlLocalTime, sqlSha256Hex, sqlStatementOf } from "../../../../../src/page/domain/sql/index.js";
import { loadMetchurial } from "../../../../conformance/lib.mjs";

const M = loadMetchurial();
const modelOf = (sql) => M.buildModels(sql, { dialect: "postgres" }).statements[0].model;
const factsOf = (sql) => sqlFactsOf(modelOf(sql));
/* metchurial docs/query-identity.md's worked example */
const BASE = `SELECT A.ACCT_ID, B.CTRT_NO, C.STAT_CD, D.TBSAMPLE001,
    CASE WHEN B.CTRT_TYPE_CD = '01' THEN B.BASE_AMT * 1.05 WHEN B.CTRT_TYPE_CD = '02' THEN B.BASE_AMT * 1.10 ELSE B.BASE_AMT END AS ADJ_AMT
FROM TBACCT A
INNER JOIN TBCTRT B ON A.ACCT_ID = B.ACCT_ID
LEFT OUTER JOIN TBSTAT C ON B.CTRT_NO = C.CTRT_NO
JOIN TBSAMPLE001 D ON A.ACCT_ID = D.ACCT_ID
WHERE C.STAT_CD IN ('01', '02') AND B.CTRT_TYPE_CD <> '99' AND A.OPEN_DT BETWEEN '20200101' AND '20261231'
GROUP BY A.ACCT_ID, B.CTRT_NO, C.STAT_CD, D.TBSAMPLE001, B.CTRT_TYPE_CD, B.BASE_AMT`;
const STRUCTURE = /^(TBL|JOINTYPE|REL|SHAPE)\|/;
const structureId = (facts) => sqlFingerprint(facts.filter((f) => STRUCTURE.test(f)).join("\n")).hex;

describe("sqlSha256Hex", () => {
  it("is SHA-256, for ASCII, UTF-8 and every length around a block's edge", () => {
    for (const text of ["", "abc", "한국어 SQL ✓", ..."x".repeat(130).split("").map((_c, i) => "y".repeat(i))]) {
      assert.equal(sqlSha256Hex(text), createHash("sha256").update(text, "utf8").digest("hex"), JSON.stringify(text.slice(0, 20)) + " of " + text.length);
    }
  });
  it("gives the first 64 bits as a signed bigint's decimal", () => {
    const f = sqlFingerprint("abc");
    assert.equal(f.hex, "ba7816bf8f01cfea");
    assert.equal(f.id, BigInt.asIntN(64, 0xba7816bf8f01cfean).toString());
    assert.ok(BigInt(f.id) < 0n, "the top bit set is a negative bigint");
  });
});

describe("sqlFactsOf", () => {
  it("reads metchurial's worked example to its 13 facts and 6 GROUPBY, and its structure id to 88499a34355030b2", () => {
    const facts = factsOf(BASE);
    assert.deepEqual(facts.filter((f) => !f.startsWith("GROUPBY|")), [
      "JOINTYPE|INNER=2", "JOINTYPE|LEFT=1", "PRED|TBACCT.OPEN_DT|BETWEEN", "PRED|TBCTRT.CTRT_TYPE_CD|<>", "PRED|TBSTAT.STAT_CD|IN",
      "REL|=|TBACCT.ACCT_ID|TBCTRT.ACCT_ID", "REL|=|TBACCT.ACCT_ID|TBSAMPLE001.ACCT_ID", "REL|=|TBCTRT.CTRT_NO|TBSTAT.CTRT_NO", "SHAPE|BLOCKS=1",
      "TBL|(no-schema)|TBACCT", "TBL|(no-schema)|TBCTRT", "TBL|(no-schema)|TBSAMPLE001", "TBL|(no-schema)|TBSTAT",
    ]);
    assert.equal(facts.filter((f) => f.startsWith("GROUPBY|")).length, 6);
    assert.equal(structureId(facts), "88499a34355030b2");
  });
  it("keeps the structure id through metchurial's cosmetic variants", () => {
    const variants = [
      BASE.replace(/\bA\b/g, "ACC").replace(/\bB\b/g, "CON"),
      BASE.replace("D.TBSAMPLE001,", "D.TBSAMPLE001, A.OPEN_DT,"),
      BASE.replace("WHERE C.STAT_CD IN ('01', '02') AND", "WHERE"),
      BASE.replace("JOIN TBSAMPLE001 D ON A.ACCT_ID = D.ACCT_ID", "JOIN TBSAMPLE001 D ON D.ACCT_ID = A.ACCT_ID"),
    ];
    for (const v of variants) assert.equal(structureId(factsOf(v)), "88499a34355030b2", v.slice(0, 60));
    /* and loses it when a join type flips */
    assert.notEqual(structureId(factsOf(BASE.replace("LEFT OUTER JOIN", "JOIN"))), "88499a34355030b2");
  });
  it("reads a comma join and its JOIN … ON to the same facts, and a schema into TBL", () => {
    assert.deepEqual(factsOf("SELECT o.amount FROM sales.orders o, customers c WHERE o.cust = c.id AND o.amount > 5"),
      factsOf("SELECT x.amount FROM sales.orders x JOIN customers y ON y.id = x.cust WHERE x.amount > 5"));
    assert.ok(factsOf("SELECT 1 FROM sales.orders").includes("TBL|SALES|ORDERS"));
  });
  it("names no CTE as a table, counts every block, and reads a subquery's facts", () => {
    assert.deepEqual(factsOf("WITH w AS (SELECT * FROM orders) SELECT count(*) FROM w WHERE EXISTS (SELECT 1 FROM c WHERE c.id = w.id)"),
      ["PRED|SUBQUERY|EXISTS", "REL|=|C.ID|W.ID", "SHAPE|BLOCKS=3", "TBL|(no-schema)|C", "TBL|(no-schema)|ORDERS"]);
  });
  it("reads writes: the target is a table, the WHERE filters it", () => {
    assert.deepEqual(factsOf("UPDATE orders SET status = 'x' WHERE id = 7"), ["PRED|ID|=", "SHAPE|BLOCKS=0", "TBL|(no-schema)|ORDERS"]);
    assert.deepEqual(factsOf("INSERT INTO t SELECT * FROM u WHERE x = 1"), ["PRED|X|=", "SHAPE|BLOCKS=1", "TBL|(no-schema)|T", "TBL|(no-schema)|U"]);
    assert.deepEqual(factsOf("CREATE TEMP TABLE x AS SELECT a FROM y WHERE b = 2"), ["PRED|B|=", "SHAPE|BLOCKS=1", "TBL|(no-schema)|X", "TBL|(no-schema)|Y"]);
  });
  it("never holds a literal", () => {
    const facts = factsOf("SELECT upper(name), count(*) FROM people p WHERE p.ssn = '123-45-6789' AND p.salary > 98765 AND lower(p.city) LIKE 'secret%' GROUP BY upper(name)");
    assert.ok(!JSON.stringify(facts).match(/123-45|98765|secret/), JSON.stringify(facts));
    assert.ok(facts.includes("PRED|LOWER(PEOPLE.CITY)|LIKE") && facts.includes("GROUPBY|UPPER(NAME)"), JSON.stringify(facts));
  });
  it("is empty for no model", () => {
    assert.deepEqual(sqlFactsOf(null), []);
    assert.deepEqual(sqlFactsOf({ kind: "use", schema: ["x"] }), []);
  });
});

describe("sqlStatementOf", () => {
  it("names a statement by its facts: other literals, aliases and layout are one fp, another table another", () => {
    const a = sqlStatementOf("SELECT * FROM orders o WHERE o.amount > 100", modelOf("SELECT * FROM orders o WHERE o.amount > 100"));
    const b = sqlStatementOf("select *\nfrom orders x\nwhere x.amount > 5", modelOf("select * from orders x where x.amount > 5"));
    const c = sqlStatementOf("SELECT * FROM refunds WHERE amount > 100", modelOf("SELECT * FROM refunds WHERE amount > 100"));
    assert.equal(a.fp, b.fp);
    assert.notEqual(a.fp, c.fp);
    assert.equal(a.fp, sqlFingerprint(a.facts.join("\n")).id);
    assert.equal(a.template, "SELECT * FROM orders o WHERE o.amount > ?");
    assert.match(a.fp, /^-?\d{1,19}$/);
  });
  it("names a statement with no model by its template, and keeps no template past the cap", () => {
    const s = sqlStatementOf("VACUUM orders", null);
    assert.equal(s.fp, s.templateFp);
    assert.deepEqual(s.facts, []);
    const long = sqlStatementOf("SELECT " + "a, ".repeat(9000) + "b FROM t", null);
    assert.equal(long.template, null);
    assert.equal(sqlStatementOf("-- nothing\n", null), null);
  });
});

describe("sqlLocalTime", () => {
  it("reads §2's example: 2026-09-24 09:14 in Seoul is a Thursday, 18.23 h, four business days before the month ends", () => {
    /* 09:14:07 UTC is 18:14:07 in Seoul */
    assert.deepEqual(sqlLocalTime(new Date("2026-09-24T09:14:07.311Z"), "Asia/Seoul"), { tz: "Asia/Seoul", hour: 18.24, weekday: 4, day: 24, bdToMonthEnd: 4 });
  });
  it("takes the day from the zone, not from UTC, and counts no business day on the last day", () => {
    assert.deepEqual(sqlLocalTime(new Date("2026-10-31T23:30:00Z"), "America/Los_Angeles"), { tz: "America/Los_Angeles", hour: 16.5, weekday: 6, day: 31, bdToMonthEnd: 0 });
    assert.equal(sqlLocalTime(new Date("2026-10-31T23:30:00Z"), "Asia/Tokyo").day, 1);
    assert.equal(sqlLocalTime(new Date("2026-11-02T12:00:00Z"), "UTC").bdToMonthEnd, 20);
  });
  it("falls back to UTC for a zone it does not know", () => {
    assert.equal(sqlLocalTime(new Date("2026-11-02T12:00:00Z"), "Mars/Olympus").tz, "UTC");
  });
});

describe("sqlEventOf", () => {
  it("shapes a run: fingerprints, template, facts, source, whole numbers, and the local time in its context", () => {
    const st = sqlStatementOf("SELECT 1 FROM orders WHERE id = 5", modelOf("SELECT 1 FROM orders WHERE id = 5"));
    const e = sqlEventOf({ kind: "run", at: new Date("2026-11-06T01:02:03Z"), timeZone: "UTC", statement: st, source: "database/paris/demo/orders",
      rows: 3, ms: 12.6, groupsRead: 2, groupsSkipped: null, context: { where: "database", status: "done" } });
    assert.deepEqual(e, {
      kind: "run", at: "2026-11-06T01:02:03.000Z", fp: st.fp, templateFp: st.templateFp, dialect: "postgres", template: "SELECT ? FROM orders WHERE id = ?",
      facts: st.facts, source: "database/paris/demo/orders", rows: 3, ms: 13, groupsRead: 2,
      context: { tz: "UTC", hour: 1.03, weekday: 5, day: 6, bdToMonthEnd: 16, where: "database", status: "done" },
    });
  });
  it("shapes a suggestion's event with no statement, and refuses a kind it does not know", () => {
    const e = sqlEventOf({ kind: "accepted", at: new Date(0), timeZone: "UTC", context: { suggestion: { kind: "column", origin: "data" }, chars: 6 } });
    assert.equal(e.fp, undefined);
    assert.equal(e.template, undefined);
    assert.throws(() => sqlEventOf({ kind: "typed", at: new Date(0), timeZone: "UTC" }), /kind/);
  });
});
