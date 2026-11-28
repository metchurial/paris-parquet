// The plan executor: a front-end model bound to a typed plan (plan.js) and run as operators with PostgreSQL's semantics
// (exec.js). Other modules import from here only.

export { evalQuery, runStatement } from "./exec.js";
export { bindStatement, engineCapabilities } from "./plan.js";
