// The SQL dialects a query may be written in, one folder each. PostgreSQL is the one today; another is a folder of its
// own (its front-end build and the profile it is evaluated with) and a line here.

import { POSTGRES } from "./postgres/index.js";

const DIALECTS = new Map([[POSTGRES.id, POSTGRES]]);

/** The dialects there are, by id. */
export function dialects() {
  return [...DIALECTS.keys()];
}

/**
 * A dialect by its id, or an error that names the ones there are.
 * @param {string} [id]
 */
export function dialectOf(id = "postgres") {
  const d = DIALECTS.get(id);
  if (!d) throw new Error(`no dialect "${id}"; there is ${dialects().map((x) => `"${x}"`).join(", ")}`);
  return d;
}
