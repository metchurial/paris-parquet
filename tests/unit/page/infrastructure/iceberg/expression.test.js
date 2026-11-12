// The pruning evaluator: binding filters to field ids, its answers on bounds, null and NaN counts, partition
// projection through each transform, and the one property everything rests on, checked over random files: a file
// that holds a matching row is never said to be unable to match.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  iceApplyTransform, iceBindFilter, iceExactStat, iceMightMatch, iceParseSchema, iceParseTransform, iceProjectFilter,
} from "../../../../../src/page/infrastructure/iceberg/index.js";

const schema = iceParseSchema({
  type: "struct", "schema-id": 0, fields: [
    { id: 1, name: "id", required: false, type: "long" }, { id: 2, name: "name", required: false, type: "string" },
    { id: 3, name: "score", required: false, type: "double" }, { id: 4, name: "ts", required: false, type: "timestamp" },
    { id: 5, name: "q", required: false, type: "int" }, { id: 6, name: "amount", required: false, type: "decimal(9, 2)" },
    { id: 7, name: "p", required: false, type: { type: "struct", fields: [{ id: 8, name: "x", required: false, type: "int" }] } },
    { id: 9, name: "tags", required: false, type: { type: "list", "element-id": 10, element: "string", "element-required": false } },
  ],
});

/** @param {Record<number, any>} byId */
const stats = (byId) => (/** @type {number} */ id) => byId[id] ?? null;
const range = (/** @type {unknown} */ lower, /** @type {unknown} */ upper, extra = {}) => ({ lower, upper, noNulls: true, allNull: false, noNaN: true, ...extra });

describe("binding", () => {
  it("binds names to ids, folds an unquoted name, and pushes NOT to the leaves", () => {
    assert.deepEqual(iceBindFilter({ op: "not", arg: { op: "and", args: [{ op: "<", ref: "ID", value: 5 }, { op: "is null", ref: "name" }] } }, schema), {
      op: "or", args: [{ op: "gte", id: 1, type: schema.byId.get(1)?.field.type, lit: { floor: 5n, ceil: 5n } }, { op: "notNull", id: 2, type: schema.byId.get(2)?.field.type }],
    });
    assert.equal(iceBindFilter({ op: "=", ref: "p.x", value: 3 }, schema).op, "eq");
  });

  it("refuses a column the schema does not have, or an operator it does not know", () => {
    assert.throws(() => iceBindFilter({ op: "=", ref: "nope", value: 1 }, schema), /no column "nope"/);
    assert.throws(() => iceBindFilter({ op: "~", ref: "id", value: 1 }, schema), /unknown operator/);
    assert.throws(() => iceBindFilter({ op: "=", ref: "tags.element", value: 1 }, schema), /no column "tags.element"/, "a list's element is not a filterable column");
  });

  it("reads what it cannot judge as TRUE, and comparisons with NULL as FALSE", () => {
    assert.deepEqual(iceBindFilter({ op: "=", ref: "id", value: "abc" }, schema), { op: "true" });
    assert.deepEqual(iceBindFilter({ op: "=", ref: "p", value: 1 }, schema), { op: "true" });
    assert.deepEqual(iceBindFilter({ op: "=", ref: "tags", value: 1 }, schema), { op: "true" });
    assert.deepEqual(iceBindFilter({ op: "<", ref: "name", value: "\uFFFD" }, schema), { op: "true" }, "UTF-16 and code point order disagree here");
    assert.equal(iceBindFilter({ op: "=", ref: "name", value: "\uFFFD" }, schema).op, "eq", "equality is the same in both orders");
    assert.deepEqual(iceBindFilter({ op: "=", ref: "id", value: null }, schema), { op: "false" });
    assert.deepEqual(iceBindFilter({ op: "not", arg: { op: "!=", ref: "id", value: null } }, schema), { op: "false" });
    assert.deepEqual(iceBindFilter({ op: "in", ref: "id", values: [null] }, schema), { op: "false" });
  });
});

describe("iceMightMatch on bounds", () => {
  const f = (/** @type {any} */ e) => iceBindFilter(e, schema);
  it("skips a file whose bounds exclude the value, and keeps the edges", () => {
    const s = stats({ 1: range(10n, 20n) });
    assert.equal(iceMightMatch(f({ op: "<", ref: "id", value: 10 }), s), false);
    assert.equal(iceMightMatch(f({ op: "<=", ref: "id", value: 10 }), s), true);
    assert.equal(iceMightMatch(f({ op: ">", ref: "id", value: 20 }), s), false);
    assert.equal(iceMightMatch(f({ op: ">=", ref: "id", value: 20 }), s), true);
    assert.equal(iceMightMatch(f({ op: "=", ref: "id", value: 21 }), s), false);
    assert.equal(iceMightMatch(f({ op: "=", ref: "id", value: 15 }), s), true);
    assert.equal(iceMightMatch(f({ op: "in", ref: "id", values: [1, 2, 30] }), s), false);
    assert.equal(iceMightMatch(f({ op: "in", ref: "id", values: [1, 12] }), s), true);
    assert.equal(iceMightMatch(f({ op: "<", ref: "id", value: 10.5 }), s), true, "x < 10.5 holds for x = 10");
    assert.equal(iceMightMatch(f({ op: ">", ref: "id", value: 19.5 }), s), true, "x > 19.5 holds for x = 20");
    assert.equal(iceMightMatch(f({ op: ">", ref: "id", value: 20.5 }), s), false);
  });

  it("uses null counts for IS NULL and IS NOT NULL, and an all-null file matches no comparison", () => {
    assert.equal(iceMightMatch(f({ op: "is null", ref: "id" }), stats({ 1: range(1n, 2n) })), false);
    assert.equal(iceMightMatch(f({ op: "is null", ref: "id" }), stats({ 1: range(1n, 2n, { noNulls: false }) })), true);
    const allNull = stats({ 1: { noNulls: false, allNull: true, noNaN: true } });
    assert.equal(iceMightMatch(f({ op: "is not null", ref: "id" }), allNull), false);
    assert.equal(iceMightMatch(f({ op: "!=", ref: "id", value: 1 }), allNull), false);
    assert.equal(iceMightMatch(f({ op: "is null", ref: "id" }), allNull), true);
  });

  it("skips != and NOT IN only where every value is the one excluded", () => {
    assert.equal(iceMightMatch(f({ op: "!=", ref: "id", value: 5 }), stats({ 1: range(5n, 5n, { noNulls: false }) })), false);
    assert.equal(iceMightMatch(f({ op: "!=", ref: "id", value: 5 }), stats({ 1: range(5n, 6n) })), true);
    assert.equal(iceMightMatch(f({ op: "not in", ref: "id", values: [4, 5] }), stats({ 1: range(5n, 5n) })), false);
  });

  it("keeps a float file for > and >= unless it is known to hold no NaN, which PostgreSQL sorts above every number", () => {
    const withNaN = stats({ 3: range(1, 2, { noNaN: false }) });
    assert.equal(iceMightMatch(f({ op: ">", ref: "score", value: 100 }), withNaN), true);
    assert.equal(iceMightMatch(f({ op: "<", ref: "score", value: 0 }), withNaN), false);
    assert.equal(iceMightMatch(f({ op: ">", ref: "score", value: 100 }), stats({ 3: range(1, 2) })), false);
  });

  it("knows nothing of a column a file lacks, and so reads it", () => {
    assert.equal(iceMightMatch(f({ op: "=", ref: "id", value: 1 }), stats({})), true);
    assert.equal(iceMightMatch(f({ op: "and", args: [{ op: "=", ref: "id", value: 1 }, { op: "=", ref: "name", value: "z" }] }), stats({ 2: range("a", "c") })), false);
    assert.equal(iceMightMatch(f({ op: "or", args: [{ op: "=", ref: "id", value: 1 }, { op: "=", ref: "name", value: "z" }] }), stats({ 2: range("a", "c") })), true);
  });

  it("compares decimals and timestamps in their own units", () => {
    assert.equal(iceMightMatch(f({ op: ">=", ref: "amount", value: "10.01" }), stats({ 6: range(500n, 1000n) })), false);
    assert.equal(iceMightMatch(f({ op: ">=", ref: "amount", value: "10.00" }), stats({ 6: range(500n, 1000n) })), true);
    assert.equal(iceMightMatch(f({ op: "<", ref: "ts", value: "2024-01-01" }), stats({ 4: range(1704067200000000n, 1704153600000000n) })), false);
  });
});

describe("partition projection", () => {
  const field = (/** @type {number} */ fieldId, /** @type {number} */ sourceId, /** @type {string} */ transform) => ({ fieldId, sourceId, name: "p" + fieldId, transform: iceParseTransform(transform) });
  const f = (/** @type {any} */ e) => iceBindFilter(e, schema);

  it("carries = through bucket, ranges through monotonic transforms, nothing through void", () => {
    const bucket = iceProjectFilter(f({ op: "=", ref: "id", value: 34 }), [field(1000, 1, "bucket[16]")], schema);
    assert.deepEqual(bucket, { op: "eq", id: 1000, type: { kind: "primitive", name: "int", readable: true }, lit: { floor: 2017239379 % 16, ceil: 2017239379 % 16 } });
    assert.deepEqual(iceProjectFilter(f({ op: "<", ref: "id", value: 34 }), [field(1000, 1, "bucket[16]")], schema), { op: "true" });
    const day = iceProjectFilter(f({ op: ">", ref: "ts", value: "2024-01-02T05:00:00" }), [field(1001, 4, "day")], schema);
    assert.equal(day.op, "gte");
    assert.deepEqual(iceProjectFilter(f({ op: "=", ref: "id", value: 1 }), [field(1002, 1, "void")], schema), { op: "true" });
    const both = iceProjectFilter(f({ op: "=", ref: "name", value: "iceberg" }), [field(1003, 2, "truncate[3]"), field(1004, 2, "bucket[4]")], schema);
    assert.equal(both.op, "and");
  });

  it("skips partitions by their exact values", () => {
    const p = iceProjectFilter(f({ op: "and", args: [{ op: ">=", ref: "name", value: "m" }, { op: "is not null", ref: "id" }] }), [field(1000, 2, "truncate[1]"), field(1001, 1, "identity")], schema);
    const tuple = (/** @type {unknown} */ letter, /** @type {unknown} */ id) => (/** @type {number} */ k) => iceExactStat(k === 1000 ? letter : id);
    assert.equal(iceMightMatch(p, tuple("a", 1n)), false);
    assert.equal(iceMightMatch(p, tuple("m", 1n)), true);
    assert.equal(iceMightMatch(p, tuple("z", null)), false);
    assert.equal(iceMightMatch(p, tuple(null, 1n)), false);
  });
});

/**
 * The engine's answer for one row, as PostgreSQL gives it: true, false or null (unknown), NaN equal to itself and
 * above every number, strings in the engine's order (JavaScript's, by UTF-16 unit), while the files' bounds below are
 * in code point order, as writers make them.
 * @param {any} e
 * @param {Record<string, unknown>} row
 * @returns {boolean | null}
 */
function pg(e, row) {
  const cmp = (/** @type {any} */ a, /** @type {any} */ b) => {
    const an = typeof a === "number" && Number.isNaN(a), bn = typeof b === "number" && Number.isNaN(b);
    if (an || bn) return an && bn ? 0 : an ? 1 : -1;
    return a < b ? -1 : a > b ? 1 : 0;
  };
  switch (e.op) {
    case "and": {
      const v = e.args.map((/** @type {any} */ a) => pg(a, row));
      return v.includes(false) ? false : v.includes(null) ? null : true;
    }
    case "or": {
      const v = e.args.map((/** @type {any} */ a) => pg(a, row));
      return v.includes(true) ? true : v.includes(null) ? null : false;
    }
    case "not": {
      const v = pg(e.arg, row);
      return v === null ? null : !v;
    }
    case "is null":
      return row[e.ref] === null;
    case "is not null":
      return row[e.ref] !== null;
    default: {
      const x = row[e.ref];
      if (x === null) return null;
      if (e.op === "in" || e.op === "not in") {
        const hit = e.values.some((/** @type {any} */ v) => cmp(x, v) === 0);
        return e.op === "in" ? hit : !hit;
      }
      const c = cmp(x, e.value);
      return { "=": c === 0, "!=": c !== 0, "<": c < 0, "<=": c <= 0, ">": c > 0, ">=": c >= 0 }[/** @type {"="} */ (e.op)];
    }
  }
}

describe("never drops a matching row", () => {
  /* a small deterministic generator, so a failure names its seed */
  let seed = Number(process.env.ICEBERG_SEED || 7);
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pickOf = (/** @type {any[]} */ xs) => xs[Math.floor(rnd() * xs.length)];
  const kinds = {
    id: { type: "long", value: () => (rnd() < 0.15 ? null : BigInt(Math.floor(rnd() * 200) - 100)), literal: () => pickOf([Math.floor(rnd() * 220) - 110, Math.floor(rnd() * 220) - 110 + 0.5]) },
    score: { type: "double", value: () => (rnd() < 0.1 ? null : rnd() < 0.1 ? NaN : Math.round(rnd() * 100) / 4), literal: () => Math.round(rnd() * 110) / 4 },
    name: { type: "string", value: () => (rnd() < 0.1 ? null : pickOf(["", "a", "ab", "abc", "b", "ba", "z", "é", "😀", "�"]) + pickOf(["", "x"])), literal: () => pickOf(["a", "ab", "b", "c", "é", "😀", "�", ""]) },
    ts: { type: "timestamp", value: () => (rnd() < 0.1 ? null : BigInt(Math.floor((rnd() - 0.3) * 4 * 86400e6))), literal: () => new Date(Math.floor((rnd() - 0.3) * 4 * 86400e3)).toISOString().replace("Z", "") },
  };
  const names = /** @type {(keyof typeof kinds)[]} */ (Object.keys(kinds));
  /** @param {number} depth @returns {any} */
  const randomFilter = (depth) => {
    if (depth < 2 && rnd() < 0.35) return { op: pickOf(["and", "or"]), args: [randomFilter(depth + 1), randomFilter(depth + 1)] };
    if (depth < 2 && rnd() < 0.1) return { op: "not", arg: randomFilter(depth + 1) };
    const ref = pickOf(names);
    const op = pickOf(["=", "!=", "<", "<=", ">", ">=", "in", "not in", "is null", "is not null"]);
    if (op === "in" || op === "not in") return { op, ref, values: [kinds[ref].literal(), kinds[ref].literal()] };
    return { op, ref, value: kinds[ref].literal() };
  };
  /** A row's value as the filter's literal compares with it (timestamps as ISO text compare in time order here). */
  const asRowValue = (/** @type {string} */ ref, /** @type {any} */ v) => (ref === "ts" && v !== null ? new Date(Number(v / 1000n)).toISOString().replace("Z", "") : v);
  const fileStats = (/** @type {any[]} */ rows) => (/** @type {number} */ id) => {
    const ref = names.find((n) => schema.byId.get(id)?.field.name === n);
    if (!ref) return null;
    const vs = rows.map((r) => r[ref]);
    const real = vs.filter((v) => v !== null && !(typeof v === "number" && Number.isNaN(v)));
    const sorted = real.slice().sort((a, b) => (typeof a === "string" ? cpCompare(a, b) : a < b ? -1 : a > b ? 1 : 0));
    return {
      lower: sorted[0], upper: sorted[sorted.length - 1], noNulls: !vs.includes(null), allNull: vs.every((v) => v === null),
      noNaN: !vs.some((v) => typeof v === "number" && Number.isNaN(v)),
    };
  };

  it("over 4000 random files and filters, on bounds", () => {
    for (let n = 0; n < 4000; n++) {
      const rows = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => Object.fromEntries(names.map((k) => [k, kinds[k].value()])));
      const e = randomFilter(0);
      const bound = iceBindFilter(e, schema);
      const matches = rows.some((r) => pg(e, Object.fromEntries(names.map((k) => [k, asRowValue(k, r[k])]))) === true);
      if (matches) assert.equal(iceMightMatch(bound, fileStats(rows)), true, `seed ${seed}: ${JSON.stringify(e)} matches ${JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
    }
  });

  it("over 4000 random partitions and filters, through identity, bucket, truncate, day and hour", () => {
    const specs = [
      [{ fieldId: 1000, sourceId: 1, transform: "bucket[4]" }, { fieldId: 1001, sourceId: 2, transform: "truncate[1]" }],
      [{ fieldId: 1000, sourceId: 4, transform: "day" }, { fieldId: 1001, sourceId: 1, transform: "truncate[10]" }],
      [{ fieldId: 1000, sourceId: 4, transform: "hour" }, { fieldId: 1001, sourceId: 2, transform: "identity" }, { fieldId: 1002, sourceId: 3, transform: "identity" }],
      [{ fieldId: 1000, sourceId: 4, transform: "month" }, { fieldId: 1001, sourceId: 4, transform: "year" }, { fieldId: 1002, sourceId: 2, transform: "bucket[3]" }],
    ].map((fields) => fields.map((x) => ({ ...x, name: "p" + x.fieldId, transform: iceParseTransform(x.transform) })));
    for (let n = 0; n < 4000; n++) {
      const spec = pickOf(specs);
      const first = Object.fromEntries(names.map((k) => [k, kinds[k].value()]));
      const tuple = new Map(spec.map((/** @type {any} */ pf) => [pf.fieldId, iceApplyTransform(pf.transform, /** @type {any} */ (schema.byId.get(pf.sourceId)).field.type, first[/** @type {string} */ (names.find((k) => schema.byId.get(pf.sourceId)?.field.name === k))])]));
      /* more rows of the same partition: rows whose transformed values equal the first one's */
      const rows = [first];
      for (let k = 0; k < 40 && rows.length < 4; k++) {
        const r = Object.fromEntries(names.map((c) => [c, kinds[c].value()]));
        const same = spec.every((/** @type {any} */ pf) => {
          const src = /** @type {string} */ (names.find((c) => schema.byId.get(pf.sourceId)?.field.name === c));
          const v = iceApplyTransform(pf.transform, /** @type {any} */ (schema.byId.get(pf.sourceId)).field.type, r[src]);
          const w = tuple.get(pf.fieldId);
          return v === w || (Number.isNaN(v) && Number.isNaN(w));
        });
        if (same) rows.push(r);
      }
      const e = randomFilter(0);
      const projected = iceProjectFilter(iceBindFilter(e, schema), spec, schema);
      const matches = rows.some((r) => pg(e, Object.fromEntries(names.map((k) => [k, asRowValue(k, r[k])]))) === true);
      if (matches) assert.equal(iceMightMatch(projected, (id) => (tuple.has(id) ? iceExactStat(tuple.get(id)) : null)), true, `seed ${seed}: ${JSON.stringify(e)}`);
    }
  });
});

/** @param {string} a @param {string} b */
function cpCompare(a, b) {
  const x = [...a].map((c) => /** @type {number} */ (c.codePointAt(0))), y = [...b].map((c) => /** @type {number} */ (c.codePointAt(0)));
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}
