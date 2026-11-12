// A permission's pattern, pure, as the system database matches it (paris_can(), 0002_roles.sql's `regex`): what a role's
// permission covers. Who may use a store the backend signs for (domain/sources), and what a user ends up with
// (domain/access), read patterns this way.

/**
 * Returns whether a pattern covers a path, as the database matches it: `*` within one level, and every path below.
 * @param {string} pattern
 * @param {string} path
 * @returns {boolean}
 */
export function accessPatternMatches(pattern, path) {
  const re = "^" + String(pattern).replace(/[\\^$+?()[\]{}|]/g, "\\$&").replaceAll(".", "\\.").replaceAll("*", "[^./]*") + "($|[./])";
  return new RegExp(re).test(String(path));
}
