// The order of a statement's clauses: SELECT, FROM, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT as the outermost
// query block writes them, read from its text (a masked template reads the same), strings, comments and parentheses
// skipped. What the next clause after another usually is, counted per person in the SQL event log, is an n-gram over
// these: `FROM>WHERE`, `GROUP BY>ORDER BY`, and `>END` for the clause a query ends with.

const SQC_WORDS = /^(select|from|where|group|having|order|limit|offset|FETCH|WINDOW|union|intersect|except)$/i;

/** The clauses of the outermost block, in order, each once where it starts (GROUP and ORDER as GROUP BY and ORDER BY). */
export function sqlClauseSequence(text) {
  const s = String(text || "");
  const out = [];
  let depth = 0;
  const re = /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[()]|[A-Za-z_][\w$]*/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const t = m[0];
    if (t === "(") depth++;
    else if (t === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && SQC_WORDS.test(t)) {
      const w = t.toUpperCase();
      if (/^(UNION|INTERSECT|EXCEPT)$/.test(w)) break;
      const name = w === "GROUP" ? "GROUP BY" : w === "ORDER" ? "ORDER BY" : w;
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

/** The clause bigrams of a statement: `FROM>WHERE`, ..., and the last clause followed by END. */
export function sqlClauseBigrams(text) {
  const seq = sqlClauseSequence(text);
  if (!seq.length) return [];
  const out = [];
  for (let i = 1; i < seq.length; i++) out.push(seq[i - 1] + ">" + seq[i]);
  out.push(seq[seq.length - 1] + ">END");
  return out;
}
