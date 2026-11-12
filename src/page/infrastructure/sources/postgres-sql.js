/**
 * The SQL a database source sends (P8, decision 5): names quoted exactly, literals that read the same whatever the server's
 * string settings, the predicates of a WHERE the database can run exactly as the engine would, key sets as one array
 * parameter, and the statements that read a table by keyset or block-range pages.
 *
 * A predicate is pushed only when PostgreSQL would keep every row the engine keeps: the engine still applies the whole
 * WHERE to what comes back, so pushing less is always correct and pushing more never happens.
 */

/** A name as PostgreSQL reads it back exactly: always quoted, so case and keywords never matter. */
export function pgsIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/** A schema-qualified table name. */
export function pgsTableName(relation) {
  return pgsIdent(relation.schema) + "." + pgsIdent(relation.name);
}

/**
 * A string literal. A backslash takes the E'' form, which means the same whether standard_conforming_strings is on or
 * off; any other text is a plain literal.
 */
export function pgsLiteral(text) {
  const s = String(text);
  if (s.indexOf("\\") < 0) return "'" + s.replace(/'/g, "''") + "'";
  return "E'" + s.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'";
}

/** A number written into SQL only when it is plainly one; anything else is never inlined. */
const PGS_NUMBER = /^-?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;

/** A model name part (`{ name, quoted }` or a string) folded the way PostgreSQL folds it: unquoted names in lower case. */
export function pgsFold(part) {
  if (typeof part === "string") return part.toLowerCase();
  return part.quoted ? part.name : String(part.name).toLowerCase();
}

/**
 * Which column of the table a model column node names, by PostgreSQL's folding; null when none or more than one does.
 * @param {{ name: string, quoted?: boolean }} node
 * @param {{ name: string }[]} columns
 */
function pgsColumnOf(node, columns) {
  if (!node || node.kind !== "column") return null;
  const want = pgsFold({ name: node.name, quoted: !!node.quoted });
  const hits = columns.filter((c) => c.name === want);
  return hits.length === 1 ? hits[0] : null;
}

/** A literal node's value as SQL for a column of this kind, or null when it cannot be pushed as written. */
function pgsLiteralFor(node, col) {
  if (!node) return null;
  if (node.kind === "unary" && node.op === "-" && node.operand && node.operand.kind === "literal" && node.operand.type === "number") {
    const inner = pgsLiteralFor(node.operand, col);
    return inner === null ? null : "-" + inner;
  }
  if (node.kind !== "literal") return null;
  const spec = col.spec, v = node.value;
  if (spec.kind === "number") {
    if (node.type !== "number" || !PGS_NUMBER.test(String(v))) return null;
    return String(v);
  }
  if (spec.kind === "string") {
    /* text and varchar compare as written in both; char(n), json and the types read as text compare otherwise */
    if (!col.plainText || node.type !== "string") return null;
    return pgsLiteral(v);
  }
  if (spec.kind === "temporal" && spec.sub === "date") {
    if ((node.type !== "string" && node.type !== "date") || !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return null;
    return "DATE " + pgsLiteral(v);
  }
  if (spec.kind === "bool") {
    if (node.type !== "boolean") return null;
    return v === true || String(v).toLowerCase() === "true" ? "TRUE" : "FALSE";
  }
  return null;
}

const PGS_COMPARE = new Set(["=", "<>", "<", "<=", ">", ">="]);
const PGS_FLIP = { "<": ">", "<=": ">=", ">": "<", ">=": "<=", "=": "=", "<>": "<>" };

/** The column as an operand of an ordering comparison: text in code point order, the engine's (P6, decision 3). */
function pgsOrdered(col) {
  return pgsIdent(col.name) + (col.spec.kind === "string" ? ' COLLATE "C"' : "");
}

/** One conjunct as SQL the database runs exactly as the engine does, or null. */
function pgsConjunct(node, columns) {
  if (!node) return null;
  if (node.kind === "binary" && PGS_COMPARE.has(node.op)) {
    let col = pgsColumnOf(node.left, columns), lit = col ? pgsLiteralFor(node.right, col) : null, op = node.op;
    if (!col || lit === null) {
      col = pgsColumnOf(node.right, columns);
      lit = col ? pgsLiteralFor(node.left, col) : null;
      op = PGS_FLIP[node.op];
    }
    if (!col || lit === null) return null;
    return (op === "=" || op === "<>" ? pgsIdent(col.name) : pgsOrdered(col)) + " " + op + " " + lit;
  }
  if (node.kind === "isNull") {
    const col = pgsColumnOf(node.expr, columns);
    return col ? pgsIdent(col.name) + (node.negated ? " IS NOT NULL" : " IS NULL") : null;
  }
  if (node.kind === "between" && !node.negated && !node.symmetric) {
    const col = pgsColumnOf(node.expr, columns);
    const lo = col ? pgsLiteralFor(node.low, col) : null, hi = col ? pgsLiteralFor(node.high, col) : null;
    return lo !== null && hi !== null ? pgsOrdered(col) + " BETWEEN " + lo + " AND " + hi : null;
  }
  if (node.kind === "in" && !node.negated && Array.isArray(node.list) && node.list.length) {
    const col = pgsColumnOf(node.expr, columns);
    if (!col) return null;
    const items = node.list.map((x) => pgsLiteralFor(x, col));
    return items.every((x) => x !== null) ? pgsIdent(col.name) + " IN (" + items.join(", ") + ")" : null;
  }
  if (node.kind === "like" && !node.negated && !node.insensitive && !node.syntax && !node.escape) {
    const col = pgsColumnOf(node.expr, columns);
    const pat = col && col.plainText && node.pattern && node.pattern.kind === "literal" && node.pattern.type === "string" ? node.pattern.value : null;
    return pat === null ? null : pgsIdent(col.name) + " LIKE " + pgsLiteral(pat);
  }
  return null;
}

/**
 * The conjuncts of a WHERE (the model's expression) that PostgreSQL can run on this table exactly as the engine does,
 * as SQL; the rest are left to the engine, which applies the whole WHERE again in any case.
 *
 * @param {object | null | undefined} where
 * @param {{ name: string, spec: object, plainText?: boolean }[]} columns the table's columns
 * @returns {string[]}
 */
export function pgsPushablePredicates(where, columns) {
  if (!where) return [];
  const conj = [];
  const split = (n) => {
    if (n && n.kind === "binary" && String(n.op).toLowerCase() === "and") {
      split(n.left);
      split(n.right);
    } else conj.push(n);
  };
  split(where);
  const out = [];
  for (const c of conj) {
    const sql = pgsConjunct(c, columns);
    if (sql !== null && !out.includes(sql)) out.push(sql);
  }
  return out;
}

/** Days from 1970-01-01 as YYYY-MM-DD, or null for a value that is not a whole day. */
function pgsDateText(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms % 86400000 !== 0) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/** An array element in PostgreSQL's array text: quoted, with backslash and double quote escaped. */
function pgsArrayItem(text) {
  return '"' + String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/**
 * Key values from the other side of a join as the text of one array parameter for `= ANY($1::type[])`, keeping only
 * values a column of this kind can equal (a key 1.5 can never equal an integer column's value, and is not sent); null
 * when a value's kind does not fit the column at all, so the keys cannot be pushed.
 *
 * @param {unknown[]} values distinct engine values, no nulls
 * @param {{ spec: { kind: string, label?: string, decimal?: boolean, sub?: string }, plainText?: boolean }} col
 * @returns {{ text: string, count: number } | null}
 */
export function pgsKeyArray(values, col) {
  const spec = col.spec, items = [];
  const integer = spec.kind === "number" && !spec.decimal && /^int/.test(spec.label || "");
  for (const v of values) {
    if (spec.kind === "number") {
      if (typeof v === "bigint") { items.push(v.toString()); continue; }
      if (typeof v === "string" && spec.decimal && PGS_NUMBER.test(v)) { items.push(v); continue; }
      if (typeof v !== "number") return null;
      if (!Number.isFinite(v)) return null;
      if (integer && !Number.isInteger(v)) continue;
      items.push(Number.isInteger(v) && Math.abs(v) < 1e21 ? v.toFixed(0) : String(v));
    } else if (spec.kind === "string") {
      if (!col.plainText || typeof v !== "string") return null;
      items.push(pgsArrayItem(v));
    } else if (spec.kind === "temporal" && spec.sub === "date") {
      const d = pgsDateText(v);
      if (d === null) return null;
      items.push(d);
    } else return null;
  }
  return { text: "{" + items.join(",") + "}", count: items.length };
}

/**
 * The statement of a read of one table: the columns asked for, the conjuncts pushed, and a row limit.
 * @param {{ schema: string, name: string }} relation
 * @param {string[]} columns
 * @param {string[]} conditions SQL conjuncts, AND-ed
 * @param {number | null} [limit]
 */
export function pgsSelect(relation, columns, conditions, limit) {
  return "SELECT " + (columns.length ? columns.map(pgsIdent).join(", ") : "NULL") + " FROM " + pgsTableName(relation) +
    (conditions.length ? " WHERE " + conditions.join(" AND ") : "") + (limit != null ? " LIMIT " + limit : "");
}

/**
 * The statement reading one keyset or block-range page, its rows in the page's own stable order (so a row's position
 * inside the page is the same on every read in the snapshot), optionally only rows [from, to) of it.
 *
 * @param {{ schema: string, name: string, kind: string, key: { name: string, type: string } | null }} relation
 * @param {string[]} columns
 * @param {{ lo?: string, hi?: string, blockFrom?: number, blockTo?: number }} page key bounds as text, or blocks
 * @param {number} [from]
 * @param {number} [to]
 */
export function pgsPageSelect(relation, columns, page, from, to) {
  const cols = columns.length ? columns.map(pgsIdent).join(", ") : "NULL";
  let where, order;
  if (relation.key) {
    const k = pgsIdent(relation.key.name), type = relation.key.type;
    where = k + " >= " + pgsLiteral(page.lo) + "::" + type + " AND " + k + " <= " + pgsLiteral(page.hi) + "::" + type;
    order = k;
  } else {
    where = "ctid >= '(" + page.blockFrom + ",0)'::tid AND ctid < '(" + page.blockTo + ",0)'::tid";
    /* a partitioned table's partitions each count blocks from 0: a row is told apart by its partition too */
    order = relation.kind === "p" ? "tableoid, ctid" : "ctid";
  }
  const slice = from !== undefined && to !== undefined ? (from > 0 ? " OFFSET " + from : "") + " LIMIT " + (to - from) : "";
  return "SELECT " + cols + " FROM " + pgsTableName(relation) + " WHERE " + where + " ORDER BY " + order + slice;
}

/**
 * The statement that finds keyset pages in one pass over the key in order: the key (as text and as itself) of each
 * page's first and last row, by row number.
 * @param {{ schema: string, name: string, key: { name: string } }} relation
 * @param {number} pageRows
 */
export function pgsKeysetMarks(relation, pageRows) {
  const k = pgsIdent(relation.key.name);
  return "SELECT n, k, k::text AS t FROM (SELECT " + k + " AS k, row_number() OVER w AS n, lead(" + k + ") OVER w IS NULL AS last FROM " +
    pgsTableName(relation) + " WINDOW w AS (ORDER BY " + k + ")) AS marks WHERE n % " + pageRows + " IN (0, 1) OR last ORDER BY n";
}

/**
 * The statement that counts a table's rows per range of `blocks` blocks, for block-range pages of a table without a
 * single-column primary key.
 * @param {{ schema: string, name: string }} relation
 * @param {number} blocks
 */
export function pgsBlockCounts(relation, blocks) {
  return "SELECT ((ctid::text::point)[0]::bigint / " + blocks + ")::bigint AS p, count(*)::bigint AS n FROM " + pgsTableName(relation) + " GROUP BY 1 ORDER BY 1";
}
