// A credential asked for once and kept until shortly before it expires: a token, a SAS, temporary keys. Two requests
// that need one while it is being fetched share the one fetch.

/** How long before its expiry a credential is fetched again. */
export const RENEW_MS = 60_000;

/**
 * @template T
 * @param {() => Promise<T & { expiresAt?: number }>} fetchOne
 * @param {() => number} [now]
 * @returns {() => Promise<T & { expiresAt?: number }>}
 */
export function cachedCredential(fetchOne, now = Date.now) {
  let held = null, pending = null;
  return async () => {
    if (held && (held.expiresAt ?? Infinity) - RENEW_MS > now()) return held;
    pending ??= fetchOne().then((c) => {
      held = c;
      return c;
    }).finally(() => {
      pending = null;
    });
    return pending;
  };
}
