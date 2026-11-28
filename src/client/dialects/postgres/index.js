// PostgreSQL: the dialect the engine answers in. metchurial's front end reads the text into its neutral model, and
// the engine evaluates the model with PostgreSQL's rules (domain/sql's PROFILE_POSTGRES): what PostgreSQL would answer
// otherwise, it refuses by name.

export const POSTGRES = Object.freeze({
  id: "postgres",
  label: "PostgreSQL",
  /* the front end's dialect id, which every call to it names */
  frontend: "postgres",
  /* the vendored build that carries it */
  bundle: "metchurial-postgres.js",
});
