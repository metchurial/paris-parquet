/**
 * The page's feature slots (docs/architecture.md, tiers): the places where the Community page takes in a feature of
 * the Enterprise tier, without importing it. Each slot says what it answers while no feature fills it, which is the
 * page as it is without that feature. An Enterprise composition root registers each feature with its `Feature` id
 * (domain/tier); bootstrap starts the registered features once and reads every slot through `slotOf`.
 */
import { isFeature } from "../../domain/tier/index.js";

/**
 * A place in the page that a feature fills.
 * @readonly
 * @enum {string}
 */
export const Slot = Object.freeze({
  /** Settings' administration pages: the admin console's tabs, shown to an admin. */
  ADMIN_PAGES: "admin-pages",
  /**
   * The SQL editor's document kept by a feature: the document the box edits while a shared SQL is shown
   * (application/ports, sql-document), a shared SQL's text, its versions and its line threads.
   */
  SQL_DOCUMENT: "sql-document",
  /**
   * The backend's shared SQL documents: the SQLs page's list, a repository page's versions of a SQL, and who a shared
   * one is shared with, in words.
   */
  SHARED_SQLS: "shared-sqls",
  /**
   * Comment threads: the comments the search finds, on the backend and in the SQLs this page has open, and going to
   * one; the results their embedded SQL ran; and how a mention in a repository page's comment is said and opened.
   */
  COMMENTS: "comments",
  /**
   * People's profiles: what they draw with, read again at each sign-in; whether one can be opened now, and a person's
   * profile page to open; Home's part under its cards; a person's colour, circle and presence as every list draws
   * them, and which @names in a SQL's comments are people.
   */
  PROFILES: "profiles",
  /**
   * Repository pages: an object's page to open (at a tab, or at a comment); what the backend knows of the objects
   * Datasets lists, and the tables it recommends there; and a watched repository's notice in words.
   */
  REPOSITORY_PAGES: "repository-pages",
  /**
   * The administration of users, groups, roles and permissions: Home's card for it, shown to an admin, and the
   * permissions on the stores the backend signs for, which the Sources page lists.
   */
  ACCESS_PAGES: "access-pages",
  /** The Monitor: Home's card for it, shown to an admin. */
  MONITOR_PAGES: "monitor-pages",
  /**
   * Data quality: whether an object's runs can be shown now (signed in to a backend that runs data quality), and the
   * icon of a run's status (passed, failed, error); Datasets' Quality column, shown only while runs can be, draws an
   * object's last runs with it.
   */
  DATA_QUALITY: "data-quality",
  /**
   * The backend's system tables, which the role a page connects as sees no row of: a table of them to open, a
   * statement over them to run, and whether a schema of a connected database is locked to the person signed in.
   */
  SYSTEM_TABLES: "system-tables",
  /**
   * Where a page with no backend keeps its workspace in this browser: a store with the workspace client's members
   * (infrastructure/workspace), so its SQL, its tables and its files come back after a reload; null keeps nothing.
   */
  BROWSER_STORE: "browser-store",
});

/** Every slot's name, in declaration order. */
export const SLOTS = Object.freeze(Object.values(Slot));

/**
 * What each slot answers while no started feature fills it. Its members are the slot's contract: a filling has every
 * one of them, each a function.
 */
const SLOT_ABSENT = Object.freeze({
  [Slot.ADMIN_PAGES]: Object.freeze({ show() {}, hide() {}, signedIn: () => false }),
  [Slot.SQL_DOCUMENT]: Object.freeze({
    signedIn() {},
    buffersChanged() {},
    keepsOwn: () => false,
    ownUid: async () => null,
    sharedText: () => null,
    pageVersions: () => [],
    lineThreads: async () => null,
    showVersion: async () => false,
    showLatest() {},
    document: () => null,
  }),
  [Slot.SHARED_SQLS]: Object.freeze({ client: () => null, grants: () => ({ text: "", title: "" }) }),
  [Slot.COMMENTS]: Object.freeze({ search: async () => null, embeds: () => ({ runs: [], frames: [] }), here: () => [], open: () => false, mentions() {} }),
  [Slot.PROFILES]: Object.freeze({
    signedIn() {},
    reachable: () => false,
    open: () => false,
    home() {},
    known: () => null,
    color: () => null,
    presence: () => "",
    circle: () => "",
  }),
  [Slot.REPOSITORY_PAGES]: Object.freeze({
    open: () => false,
    openAt: () => false,
    lookup: async () => new Map(),
    recommended: async () => null,
    watchWords: () => "",
    watchOpen: () => false,
  }),
  [Slot.ACCESS_PAGES]: Object.freeze({ card: () => null, permissions: async () => null }),
  [Slot.MONITOR_PAGES]: Object.freeze({ card: () => null }),
  [Slot.DATA_QUALITY]: Object.freeze({ available: () => false, icon: () => "" }),
  [Slot.SYSTEM_TABLES]: Object.freeze({ open: () => null, gate: () => null, locked: () => false }),
  [Slot.BROWSER_STORE]: Object.freeze({ workspace: () => null }),
});

/**
 * A feature as its composition root registers it: its id, and what starts it. `init` is given what the page lends its
 * features, wires the feature to it, and returns what it fills: each slot's name with its filling.
 * @typedef {{ feature: string, init: (context: object) => Partial<Record<string, object>> | undefined }} FeatureRegistration
 */

/**
 * Makes a registry of features and the slots they fill. The page keeps one (`registerFeature`, `startFeatures`,
 * `slotOf`); a test makes its own.
 *
 * @returns {{ registerFeature: (registration: FeatureRegistration) => void,
 *   startFeatures: (context: object, entitles?: (feature: string) => boolean) => string[],
 *   slotOf: (slot: string) => object, slotFilled: (slot: string) => boolean }}
 */
export function featureSlots() {
  /** @type {FeatureRegistration[]} */
  const registered = [];
  /** @type {Map<string, { feature: string, filling: object }>} */
  const filled = new Map();
  /** @type {string[] | null} */
  let started = null;

  function register(registration) {
    const { feature, init } = registration || {};
    if (!isFeature(feature)) throw new TypeError("not a feature: " + String(feature));
    if (typeof init !== "function") throw new TypeError("feature " + feature + " has no init function");
    if (registered.some((r) => r.feature === feature)) throw new Error("feature " + feature + " is registered twice");
    if (started) throw new Error("feature " + feature + " is registered after the features started");
    registered.push({ feature, init });
  }

  function fill(feature, slot, filling) {
    if (!SLOTS.includes(slot)) throw new TypeError("feature " + feature + " fills no slot of the page: " + String(slot));
    if (filled.has(slot)) throw new Error("slot " + slot + " is filled by " + filled.get(slot).feature + " and again by " + feature);
    const lacks = Object.keys(SLOT_ABSENT[slot]).filter((name) => typeof filling?.[name] !== "function");
    if (lacks.length) throw new TypeError("feature " + feature + " fills slot " + slot + " without " + lacks.join(", "));
    filled.set(slot, { feature, filling });
  }

  function start(context, entitles = () => true) {
    if (started) throw new Error("the features have started already");
    started = [];
    for (const { feature, init } of registered) {
      if (!entitles(feature)) continue;
      const fillings = init(context) || {};
      for (const [slot, filling] of Object.entries(fillings)) fill(feature, slot, filling);
      started.push(feature);
    }
    return [...started];
  }

  function read(slot) {
    if (!SLOTS.includes(slot)) throw new TypeError("not a slot: " + String(slot));
    const got = filled.get(slot);
    return got ? got.filling : SLOT_ABSENT[slot];
  }

  function has(slot) {
    if (!SLOTS.includes(slot)) throw new TypeError("not a slot: " + String(slot));
    return filled.has(slot);
  }

  return { registerFeature: register, startFeatures: start, slotOf: read, slotFilled: has };
}

/** The page's one registry. */
const pageSlots = featureSlots();

/**
 * Registers a feature of the page, to start with the others when bootstrap starts them.
 *
 * @param {FeatureRegistration} registration
 * @returns {void}
 * @throws {TypeError} if `feature` is not a feature's wire name, or `init` is not a function
 * @throws {Error} if the feature is registered already, or the features have started
 */
export function registerFeature(registration) {
  pageSlots.registerFeature(registration);
}

/**
 * Starts each registered feature the deployment is entitled to, in the order they were registered, and puts what
 * each fills into the page's slots. The page starts its features once.
 *
 * @param {object} context what the page lends its features (bootstrap/main.js)
 * @param {(feature: string) => boolean} [entitles] whether a feature may start; every one may, by default
 * @returns {string[]} the features started, in order
 * @throws {TypeError} if a feature fills a slot the page does not declare, or leaves out one of its members
 * @throws {Error} if the features have started already, or two features fill one slot
 */
export function startFeatures(context, entitles) {
  return pageSlots.startFeatures(context, entitles);
}

/**
 * Returns what fills `slot`: the started feature's filling, or the slot's answer without one.
 *
 * @param {Slot} slot
 * @returns {object}
 * @throws {TypeError} if `slot` is not a slot's name
 */
export function slotOf(slot) {
  return pageSlots.slotOf(slot);
}

/**
 * Returns whether a started feature fills `slot`: a link, tab or card that leads to what the slot stands for is shown
 * only then.
 *
 * @param {Slot} slot
 * @returns {boolean}
 * @throws {TypeError} if `slot` is not a slot's name
 */
export function slotFilled(slot) {
  return pageSlots.slotFilled(slot);
}
