// A WHERE clause as a predicate program (the key-first memo, section 5, phase K item 1): AND, OR and NOT over leaves,
// a leaf being one test of one column against constants. The kernels evaluate a program a stretch of rows at a time
// into bitmaps (src/page/infrastructure/kernels/predicates.js); this module only builds and describes programs.
//
// Every leaf carries the engine's own per-row test as well (`testRow`, and `testValue` for a value that is not in a
// row, such as a dictionary entry): what a kernel cannot decide, or a column the kernels cannot read, is evaluated by
// that test, so a program answers exactly what the per-row evaluation answers. Results are three-valued: a bit says
// true (T) and another false (F); neither is unknown (NULL). AND is T = all T, F = any F; OR the reverse; NOT swaps.

/**
 * What a kernel needs to evaluate a leaf over a column's stored values.
 * @typedef {object} PredKernel
 * @property {"num" | "text" | "null" | "bool" | "unknown"} type num: numbers (or dates and times as numbers) against
 *   number literals; text: UTF-8 views or dictionary codes; null: IS [NOT] NULL; bool: a boolean column, decided by
 *   testValue(true) and testValue(false); unknown: every non-null row is NULL (a comparison with a NULL constant)
 * @property {string} [op] eq, ne, lt, le, gt, ge, between, in, like
 * @property {any[]} [lits] the constants: numbers (or BigInt for exact comparisons), or strings
 * @property {boolean} [total] SQL's order: NaN equals NaN and sorts above every number
 * @property {"i64" | "i128" | null} [exact] compare integers exactly (lits are BigInt; i128: a decimal's unscaled value)
 * @property {number} [scale] i128: the decimal scale the literals are given at
 * @property {{kind: "none" | "multiply" | "divide" | "nanos", k: number} | null} [transform] how a stored number
 *   becomes the number compared (a date's days, a timestamp's unit)
 * @property {boolean} [negated] null: IS NOT NULL
 * @property {boolean} [missUnknown] in: a value in no literal is NULL rather than false (the list had a NULL)
 * @property {Uint16Array | null} [tokens] like: the pattern (likeTokens)
 * @property {boolean} [fold] like: ASCII letters match either case
 * @property {boolean} [asciiOnly] like: a value with a non-ASCII character is left to JS (Unicode case folding decides it)
 * @property {"number" | "text" | "bool"} [accepts] which stored columns the leaf reads (set by predLeaf)
 */

/**
 * A program node.
 * @typedef {{kind: "and" | "or", args: PredNode[], strict?: boolean} | {kind: "not", arg: PredNode} |
 *   {kind: "leaf", ci: number, kernel: PredKernel | null, testRow: (r: number) => any, testValue: ((v: any) => any) | null}} PredNode
 */

/**
 * A leaf: one test of column `ci`. `kernel` null means only JS can evaluate it.
 * @param {number} ci the column, as the evaluator's `cols` index it
 * @param {PredKernel | null} kernel
 * @param {(r: number) => any} testRow the engine's test of row r: true, false, or null / undefined for unknown
 * @param {((v: any) => any) | null} testValue the same test of a value (a dictionary entry); null when there is none
 * @returns {PredNode}
 */
export function predLeaf(ci, kernel, testRow, testValue) {
  return { kind: "leaf", ci, kernel: testValue ? kernel : null, testRow, testValue };
}

/**
 * AND of `args`, evaluated left to right as the engine does: an argument is evaluated only for rows the ones before it
 * did not make false; with `strict`, only for rows they all made true (the executor's residual WHERE).
 * @param {PredNode[]} args
 * @param {boolean} [strict]
 * @returns {PredNode}
 */
export function predAnd(args, strict = false) {
  return args.length === 1 ? args[0] : { kind: "and", args, strict };
}

/**
 * OR of `args`: an argument is evaluated only for rows the ones before it did not make true.
 * @param {PredNode[]} args
 * @returns {PredNode}
 */
export function predOr(args) {
  return args.length === 1 ? args[0] : { kind: "or", args };
}

/**
 * @param {PredNode} arg
 * @returns {PredNode}
 */
export function predNot(arg) {
  return { kind: "not", arg };
}

const predNot3Local = (a) => (a === true ? false : a === false ? true : null);

/** A node's per-row test, put together from its leaves' with the engine's short-circuits. */
function predComposeTest(node, which) {
  if (node.kind === "leaf") return which === "row" ? node.testRow : node.testValue;
  if (node.kind === "not") {
    const f = predComposeTest(node.arg, which);
    return (x) => predNot3Local(f(x));
  }
  const fs = node.args.map((a) => predComposeTest(a, which));
  if (node.kind === "or") {
    return (x) => {
      let out = false;
      for (let i = 0; i < fs.length; i++) {
        const v = fs[i](x);
        if (v === true) return true;
        if (v !== false) out = null;
      }
      return out;
    };
  }
  if (node.strict) {
    return (x) => {
      for (let i = 0; i < fs.length; i++) {
        const v = fs[i](x);
        if (v !== true) return v === false ? false : null;
      }
      return true;
    };
  }
  return (x) => {
    let out = true;
    for (let i = 0; i < fs.length; i++) {
      const v = fs[i](x);
      if (v === false) return false;
      if (v !== true) out = null;
    }
    return out;
  };
}

/**
 * A compiled program's nodes: a stretch of one column the kernels can evaluate on its own ("col": its leaves all
 * have kernels and read that column), something only JS evaluates ("js"), and AND / OR / NOT over those.
 * @typedef {{kind: "and" | "or", args: ProgNode[], strict: boolean, js: boolean} | {kind: "not", arg: ProgNode, js: boolean} |
 *   {kind: "col", ci: number, tree: PredNode, testRow: (r: number) => any, testValue: (v: any) => any, js: false} |
 *   {kind: "js", testRow: (r: number) => any, cis: Set<number>, js: true}} ProgNode
 */

/**
 * @typedef {object} PredProgram
 * @property {ProgNode} root
 * @property {number} jsNodes how many parts only JS evaluates
 * @property {number} colNodes how many parts the kernels may evaluate
 * @property {Set<number>} columns the columns its leaves name (a part only JS evaluates may read others)
 * @property {(r: number) => any} testRow the whole program as the engine's per-row test
 */

/* the columns a node's leaves name (a leaf of no one column, ci < 0, names none) */
function predLeafColumns(node, into) {
  if (node.kind === "leaf") { if (node.ci >= 0) into.add(node.ci); }
  else if (node.kind === "not") predLeafColumns(node.arg, into);
  else for (const a of node.args) predLeafColumns(a, into);
  return into;
}

function predAllKernel(node) {
  if (node.kind === "leaf") return !!node.kernel;
  if (node.kind === "not") return predAllKernel(node.arg);
  return node.args.every(predAllKernel);
}

function predBuild(node) {
  const cis = predLeafColumns(node, new Set());
  if (cis.size === 1 && predAllKernel(node)) {
    return { kind: "col", ci: [...cis][0], tree: node, testRow: predComposeTest(node, "row"), testValue: predComposeTest(node, "value"), js: false };
  }
  if (node.kind === "leaf") return { kind: "js", testRow: node.testRow, cis, js: true };
  if (node.kind === "not") {
    const arg = predBuild(node.arg);
    return arg.kind === "js" ? { kind: "js", testRow: predComposeTest(node, "row"), cis, js: true } : { kind: "not", arg, js: arg.js };
  }
  const args = node.args.map(predBuild);
  /* neighbouring parts only JS evaluates become one, evaluated row by row with the engine's own short-circuits */
  const merged = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].kind !== "js") { merged.push(args[i]); continue; }
    let j = i;
    while (j + 1 < args.length && args[j + 1].kind === "js") j++;
    if (j === i) merged.push(args[i]);
    else {
      const part = { kind: node.kind, args: node.args.slice(i, j + 1), strict: node.strict };
      merged.push({ kind: "js", testRow: predComposeTest(part, "row"), cis: predLeafColumns(part, new Set()), js: true });
    }
    i = j;
  }
  if (merged.length === 1 && merged[0].kind === "js") return { kind: "js", testRow: predComposeTest(node, "row"), cis, js: true };
  return { kind: node.kind, args: merged, strict: !!node.strict, js: merged.some((a) => a.js) };
}

function predCountKinds(node, out) {
  if (node.kind === "js") out.js++;
  else if (node.kind === "col") out.col++;
  else if (node.kind === "not") predCountKinds(node.arg, out);
  else for (const a of node.args) predCountKinds(a, out);
  return out;
}

/**
 * Compiles a predicate tree: the parts that read one column with kernels for every leaf become "col" nodes (which a
 * kernel evaluates over a dictionary once, or over the values), everything else "js" nodes.
 * @param {PredNode} tree
 * @returns {PredProgram}
 */
export function predCompile(tree) {
  const root = predBuild(tree);
  const kinds = predCountKinds(root, { js: 0, col: 0 });
  return { root, jsNodes: kinds.js, colNodes: kinds.col, columns: predLeafColumns(tree, new Set()), testRow: predComposeTest(tree, "row") };
}

/**
 * The program's answer for a row where column `ci` is NULL, for a "col" node: what its test gives a NULL value.
 * @param {ProgNode & {kind: "col"}} node
 * @returns {boolean | null}
 */
export function predNullResult(node) {
  if (!("nullResult" in node)) {
    const v = node.testValue(null);
    /** @type {any} */ (node).nullResult = v === true ? true : v === false ? false : null;
  }
  return /** @type {any} */ (node).nullResult;
}

/**
 * How a column's stored number becomes the number the engine compares (src/page/infrastructure/parquet/types.js typeSpec's conversion:
 * a date's days times 86,400,000, a time or timestamp's unit to milliseconds), for a kernel; undefined where the kernel
 * does not follow the conversion (decimals, unsigned integers, INT96, anything not a plain number).
 * @param {{kind: string, identity?: boolean, sub?: string, label?: string, nested?: boolean}} spec
 * @returns {{kind: "none" | "multiply" | "divide" | "nanos", k: number} | undefined}
 */
export function specNumberTransform(spec) {
  if (!spec || spec.nested) return undefined;
  if (spec.kind === "number") return spec.identity ? { kind: "none", k: 0 } : undefined;
  if (spec.kind !== "temporal") return undefined;
  if (spec.sub === "date") return { kind: "multiply", k: 86400000 };
  const unit = /^(?:timestamp|time)\[(millis|micros|nanos)/.exec(spec.label || "");
  if (!unit) return undefined;
  return unit[1] === "millis" ? { kind: "none", k: 0 } : unit[1] === "micros" ? { kind: "divide", k: 1e3 } : { kind: "nanos", k: 0 };
}

const PRED_UTF8 = new TextEncoder();

/**
 * Whether a JS string is its UTF-8 bytes' own text: no lone surrogates (TextEncoder would replace them) and no U+FFFD
 * (which invalid bytes decode to, so bytes that differ could read as equal).
 * @param {string} s
 * @returns {boolean}
 */
export function textExact(s) {
  if (s.indexOf("�") >= 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

/**
 * @param {string} s
 * @returns {Uint8Array} its UTF-8 bytes
 */
export function predUtf8Bytes(s) {
  return PRED_UTF8.encode(s);
}

/** The pattern tokens the kernels read (paris-kernels src/predicates/predicates.h): a byte is itself, these the wildcards. */
export const LIKE_ANY_RUN = 0x100;
export const LIKE_ANY_ONE = 0x101;

/**
 * A LIKE pattern as kernel tokens: `%` any run, `_` one character (a code point, as PostgreSQL and the engine's
 * u-flag regular expressions read it), every other character its UTF-8 bytes; `escape` makes the character after it
 * literal. An escape at the very end is itself a literal for the builder (query.js likeRegex); for SQL it is an error
 * PostgreSQL raises only while matching (application/engine/expressions/expr.js likeMatcher), so with `trailingEscape: "refuse"` such a pattern
 * gives null and stays with JS. With `fold`, ASCII letters are lower-cased. Null as well where the kernels cannot
 * follow the pattern as JS does (a lone surrogate, an escape that is not one UTF-16 unit).
 * @param {string} pattern
 * @param {{escape?: string | null, fold?: boolean, literal?: boolean, trailingEscape?: "literal" | "refuse"}} [opts]
 *   literal: no wildcards at all (the builder's "contains" needle)
 * @returns {Uint16Array | null}
 */
export function likeTokens(pattern, opts = {}) {
  const esc = opts.escape || null, out = [];
  if (esc && esc.length !== 1) return null;
  let run = "";
  const flush = () => {
    if (!run) return true;
    if (!textExact(run)) return false;
    for (const b of PRED_UTF8.encode(opts.fold ? asciiLower(run) : run)) out.push(b);
    run = "";
    return true;
  };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (!opts.literal && esc && c === esc) {
      if (i + 1 >= pattern.length) {
        if (opts.trailingEscape === "refuse") return null;
        run += c;
        continue;
      }
      /* the escaped character whole: a surrogate pair is one character */
      const hi = pattern.charCodeAt(i + 1);
      run += hi >= 0xd800 && hi <= 0xdbff ? pattern.slice(i + 1, i + 3) : pattern[i + 1];
      i += hi >= 0xd800 && hi <= 0xdbff ? 2 : 1;
      continue;
    }
    if (!opts.literal && (c === "%" || c === "_")) {
      if (!flush()) return null;
      out.push(c === "%" ? LIKE_ANY_RUN : LIKE_ANY_ONE);
      continue;
    }
    run += c;
  }
  if (!flush()) return null;
  return Uint16Array.from(out);
}

/** ASCII letters lower-cased, nothing else touched. */
export function asciiLower(s) {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/**
 * @param {string} s
 * @returns {boolean} every character is ASCII
 */
export function isAsciiText(s) {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return false;
  return true;
}

/** Used by predComposeTest's callers that combine verdicts themselves. */
