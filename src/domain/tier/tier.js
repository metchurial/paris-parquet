// The product's tiers and the features of its paid tier. Community is free and open source; Enterprise is the paid
// tier, and every feature named here belongs to it. A tier is what a deployment is licensed for. It is unrelated to
// the page's builds (index, lean, acid), which this repository calls editions.

/**
 * A tier of the product.
 * @readonly
 * @enum {string}
 */
export const Tier = Object.freeze({
  COMMUNITY: "community",
  ENTERPRISE: "enterprise",
});

/** Every tier's wire name, from the free tier up. */
export const TIERS = Object.freeze(Object.values(Tier));

/**
 * A feature that runs only in the Enterprise tier. A feature of the Community tier is not named here: it needs no
 * check.
 * @readonly
 * @enum {string}
 */
export const Feature = Object.freeze({
  /** Several people editing one shared SQL at once, with presence and cursors. */
  LIVE_EDITING: "live-editing",
  /** Shared objects, their mode bits, and SQL others may run but not read. */
  SHARING: "sharing",
  /** Comment threads, replies and mentions on shared SQL and on cells. */
  COMMENTS: "comments",
  /** A shared SQL's versions, and restoring one. */
  HISTORY: "history",
  /** Repository pages, profiles, watching and recommendations. */
  REPOSITORIES: "repositories",
  /** Groups, roles and their administration. */
  GROUPS: "groups",
  /** The administrator's Monitor of requests, workers and loops. */
  MONITOR: "monitor",
  /** Quality expectations, their scheduled runs, workers and alerts. */
  DATA_QUALITY: "data-quality",
  /** Shared tables on Azure Blob Storage, through signed requests. S3 and S3-compatible stores are Community. */
  OBJECT_STORAGE: "object-storage",
  /** The audit log, and an administrator's reads of the system tables. */
  AUDIT: "audit",
  /** What a page with no backend keeps in this browser, so that a reload finds it: its SQL, its tables and its files. */
  BROWSER_STORE: "browser-store",
});

/** Every feature's wire name, in declaration order. */
export const FEATURES = Object.freeze(Object.values(Feature));

/**
 * Returns whether `value` is a tier's wire name.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export const isTier = (value) => TIERS.includes(value);

/**
 * Returns whether `value` is a feature's wire name.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export const isFeature = (value) => FEATURES.includes(value);

/**
 * Returns whether a deployment licensed for `tier` may run `feature`.
 *
 * @param {Tier} tier the deployment's tier; anything that is not a tier is treated as Community
 * @param {Feature} feature the feature to run
 * @returns {boolean} true only for the Enterprise tier
 * @throws {TypeError} if `feature` is not a feature's wire name
 */
export function entitled(tier, feature) {
  if (!isFeature(feature)) throw new TypeError("not a feature: " + String(feature));
  return tier === Tier.ENTERPRISE;
}
