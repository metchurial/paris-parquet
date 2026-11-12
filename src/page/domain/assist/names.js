// What two column names say about a join: their words, normalized (snake and camel case split, a small table
// of abbreviations, singular and plural folded, the key suffixes id, key, no, code, num, nbr taken as one word), the
// share of words they have in common (Jaccard), and the `x_id` / `x.id` pattern, where the stem names the other table.

const NM_ABBR = { cust: "customer", custs: "customer", prod: "product", prd: "product", ord: "order", qty: "quantity", amt: "amount", num: "no", nbr: "no", number: "no",
  acct: "account", addr: "address", emp: "employee", dept: "department", org: "organization", cat: "category", desc: "description", dt: "date", ts: "timestamp", usr: "user", uid: "user" };
const NM_KEY = new Set(["id", "key", "no", "code", "uuid", "guid"]);

/** A word in one form: lower case, an abbreviation spelled out, a plural made singular. */
export function nameStem(w) {
  let s = String(w).toLowerCase();
  if (NM_ABBR[s]) s = NM_ABBR[s];
  if (s.length > 4 && s.endsWith("ies")) s = s.slice(0, -3) + "y";
  else if (s.length > 4 && /(ses|xes|ches|shes)$/.test(s)) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  return NM_ABBR[s] || s;
}

/** A name's words: `customerID`, `customer_id` and `CUSTOMER-ID` are customer, id. */
export function nameWords(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean).map(nameStem);
}

/** The share of words two names have in common, the key words (id, no, ...) left out unless that is all there is. */
export function nameJaccard(a, b) {
  const strip = (ws) => { const core = ws.filter((w) => !NM_KEY.has(w)); return new Set(core.length ? core : ws); };
  const x = strip(nameWords(a)), y = strip(nameWords(b));
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  const any = new Set([...x, ...y]).size;
  return any ? both / any : 0;
}

/** Whether a name ends in a key word: customer_id, order_no, sku_code, uuid. */
export const nameKeyLike = (name) => { const ws = nameWords(name); return ws.length > 0 && NM_KEY.has(ws[ws.length - 1]); };

/** `customer_id` (or `cust_no`) against `customers.id`: the stem names the other table. */
export function namePattern(col, otherCol, otherTable) {
  const ws = nameWords(col), other = nameWords(otherCol);
  if (ws.length < 2 || !NM_KEY.has(ws[ws.length - 1]) || other.length !== 1 || !NM_KEY.has(other[0])) return false;
  const stem = ws.slice(0, -1).join("_");
  const table = nameWords(String(otherTable).split(".").pop()).join("_");
  return stem === table;
}
