// Table metadata (specification, "Table Metadata"), format versions 1 to 3: schemas, partition specs, sort orders,
// snapshots and the refs that name them. Version 1's single `schema` and `partition-spec` are read as the lists later
// versions keep; a version 1 snapshot has sequence number 0 and may list its manifests inline instead of in a list.
//
// Snapshot ids stay bigints (iceParseJson keeps them exact), and so do sequence numbers, as the Avro reader gives
// them in manifests: the two are compared with each other when deletes are matched to data files.
import { IcebergError, iceParseJson } from "./json.js";
import { iceParseTransform } from "./transforms.js";
import { iceInt, iceParseSchema } from "./types.js";

/**
 * @typedef {import("./types.js").IceSchema} IceSchema
 * @typedef {import("./expression.js").IcePartitionField} IcePartitionField
 * @typedef {{ specId: number, fields: IcePartitionField[] }} IcePartitionSpec
 * @typedef {{ orderId: number, fields: { sourceId: number, transform: import("./transforms.js").IceTransform, direction: string, nullOrder: string }[] }} IceSortOrder
 * @typedef {{
 *   snapshotId: bigint,
 *   parentSnapshotId: bigint | null,
 *   sequenceNumber: bigint,
 *   timestampMs: number,
 *   manifestList: string | null,
 *   manifests: string[] | null,
 *   summary: Record<string, string>,
 *   schemaId: number | null,
 *   firstRowId: bigint | null,
 *   addedRows: bigint | null,
 * }} IceSnapshot
 * @typedef {{ name: string, snapshotId: bigint, type: "branch" | "tag" }} IceRef
 * @typedef {{
 *   formatVersion: 1 | 2 | 3,
 *   tableUuid: string | null,
 *   location: string,
 *   lastSequenceNumber: bigint,
 *   lastUpdatedMs: number,
 *   lastColumnId: number,
 *   schemas: Map<number, IceSchema>,
 *   currentSchemaId: number,
 *   specs: Map<number, IcePartitionSpec>,
 *   defaultSpecId: number,
 *   sortOrders: Map<number, IceSortOrder>,
 *   defaultSortOrderId: number,
 *   properties: Record<string, string>,
 *   currentSnapshotId: bigint | null,
 *   snapshots: Map<bigint, IceSnapshot>,
 *   refs: Map<string, IceRef>,
 *   snapshotLog: { snapshotId: bigint, timestampMs: number }[],
 *   nextRowId: bigint | null,
 * }} IceTableMetadata
 */

/**
 * @param {unknown} v
 * @param {string} what
 * @returns {bigint}
 */
function iceBig(v, what) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  throw new IcebergError(`metadata: ${what} is not an integer`);
}

/**
 * Reads table metadata from its JSON text (or bytes, or an already parsed object whose ids are exact).
 *
 * @param {string | Uint8Array | object} input
 * @returns {IceTableMetadata}
 */
export function iceParseMetadata(input) {
  const json = /** @type {any} */ (
    typeof input === "string" ? iceParseJson(input) : input instanceof Uint8Array ? iceParseJson(new TextDecoder().decode(input)) : input
  );
  if (!json || typeof json !== "object") throw new IcebergError("metadata: not a JSON object");
  const version = iceInt(json["format-version"], "format-version");
  if (version < 1 || version > 3) throw new IcebergError(`metadata: format version ${version} is not one this page reads (1 to 3)`, "unsupported");
  if (typeof json.location !== "string") throw new IcebergError("metadata: no table location");

  /** @type {Map<number, IceSchema>} */
  const schemas = new Map();
  if (Array.isArray(json.schemas)) {
    for (const s of json.schemas) {
      const parsed = iceParseSchema(s);
      schemas.set(parsed.schemaId, parsed);
    }
  } else if (json.schema) {
    const s = iceParseSchema({ ...json.schema, "schema-id": json.schema["schema-id"] ?? 0 });
    schemas.set(s.schemaId, s);
  }
  if (!schemas.size) throw new IcebergError("metadata: no schema");
  const currentSchemaId = json["current-schema-id"] == null ? [...schemas.keys()][0] : iceInt(json["current-schema-id"], "current-schema-id");
  if (!schemas.has(currentSchemaId)) throw new IcebergError(`metadata: current schema ${currentSchemaId} is not listed`);

  /** @type {Map<number, IcePartitionSpec>} */
  const specs = new Map();
  const readSpec = (/** @type {any[]} */ fields, /** @type {number} */ specId) => {
    let next = 1000;
    return {
      specId,
      fields: fields.map((f) => {
        const sourceIds = Array.isArray(f["source-ids"]) ? f["source-ids"] : null;
        if (sourceIds && sourceIds.length !== 1) {
          throw new IcebergError(`partition spec ${specId}: field ${f.name} takes ${sourceIds.length} source columns, which this page does not read`, "unsupported");
        }
        const fieldId = f["field-id"] == null ? next : iceInt(f["field-id"], "partition field-id");
        next = fieldId + 1;
        return { fieldId, sourceId: iceInt(f["source-id"] ?? sourceIds?.[0], "partition source-id"), name: String(f.name), transform: iceParseTransform(f.transform) };
      }),
    };
  };
  if (Array.isArray(json["partition-specs"])) {
    for (const s of json["partition-specs"]) specs.set(iceInt(s["spec-id"], "spec-id"), readSpec(s.fields || [], iceInt(s["spec-id"], "spec-id")));
  } else if (Array.isArray(json["partition-spec"])) {
    specs.set(0, readSpec(json["partition-spec"], 0));
  } else {
    specs.set(0, { specId: 0, fields: [] });
  }
  const defaultSpecId = json["default-spec-id"] == null ? [...specs.keys()][0] : iceInt(json["default-spec-id"], "default-spec-id");

  /** @type {Map<number, IceSortOrder>} */
  const sortOrders = new Map();
  for (const o of Array.isArray(json["sort-orders"]) ? json["sort-orders"] : []) {
    const orderId = iceInt(o["order-id"], "order-id");
    sortOrders.set(orderId, {
      orderId,
      fields: (o.fields || []).map((/** @type {any} */ f) => ({
        sourceId: iceInt(f["source-id"] ?? f["source-ids"]?.[0], "sort source-id"), transform: iceParseTransform(f.transform),
        direction: String(f.direction || "asc"), nullOrder: String(f["null-order"] || "nulls-first"),
      })),
    });
  }

  /** @type {Map<bigint, IceSnapshot>} */
  const snapshots = new Map();
  for (const s of Array.isArray(json.snapshots) ? json.snapshots : []) {
    const id = iceBig(s["snapshot-id"], "snapshot-id");
    snapshots.set(id, {
      snapshotId: id,
      parentSnapshotId: s["parent-snapshot-id"] == null ? null : iceBig(s["parent-snapshot-id"], "parent-snapshot-id"),
      sequenceNumber: s["sequence-number"] == null ? 0n : iceBig(s["sequence-number"], "sequence-number"),
      timestampMs: Number(s["timestamp-ms"] ?? 0),
      manifestList: typeof s["manifest-list"] === "string" ? s["manifest-list"] : null,
      manifests: Array.isArray(s.manifests) ? s.manifests.map(String) : null,
      summary: s.summary && typeof s.summary === "object" ? Object.fromEntries(Object.entries(s.summary).map(([k, v]) => [k, String(v)])) : {},
      schemaId: s["schema-id"] == null ? null : iceInt(s["schema-id"], "schema-id"),
      firstRowId: s["first-row-id"] == null ? null : iceBig(s["first-row-id"], "first-row-id"),
      addedRows: s["added-rows"] == null ? null : iceBig(s["added-rows"], "added-rows"),
    });
  }
  const current = json["current-snapshot-id"];
  const currentSnapshotId = current == null || iceBig(current, "current-snapshot-id") === -1n ? null : iceBig(current, "current-snapshot-id");

  /** @type {Map<string, IceRef>} */
  const refs = new Map();
  if (json.refs && typeof json.refs === "object") {
    for (const [name, r] of Object.entries(json.refs)) {
      const ref = /** @type {any} */ (r);
      refs.set(name, { name, snapshotId: iceBig(ref["snapshot-id"], `ref ${name}`), type: ref.type === "tag" ? "tag" : "branch" });
    }
  }
  if (!refs.has("main") && currentSnapshotId !== null) refs.set("main", { name: "main", snapshotId: currentSnapshotId, type: "branch" });

  const properties = {};
  if (json.properties && typeof json.properties === "object") {
    for (const [k, v] of Object.entries(json.properties)) Object.defineProperty(properties, k, { value: String(v), enumerable: true, writable: true, configurable: true });
  }
  /* the distinct counts a statistics file holds per snapshot and field (a Puffin NDV sketch's `ndv` property), read
     from the metadata alone, never from the file */
  const ndv = new Map();
  for (const st of Array.isArray(json.statistics) ? json.statistics : []) {
    if (!st || st["snapshot-id"] == null || !Array.isArray(st["blob-metadata"])) continue;
    const byField = new Map();
    for (const b of st["blob-metadata"]) {
      const n = b && b.properties ? Number(b.properties.ndv) : Number.NaN;
      if (Array.isArray(b.fields) && b.fields.length === 1 && Number.isFinite(n) && n >= 0) byField.set(Number(b.fields[0]), n);
    }
    if (byField.size) ndv.set(String(st["snapshot-id"]), byField);
  }
  return {
    formatVersion: /** @type {1 | 2 | 3} */ (version),
    ndv,
    tableUuid: typeof json["table-uuid"] === "string" ? json["table-uuid"] : null,
    location: json.location.replace(/\/+$/, ""),
    lastSequenceNumber: json["last-sequence-number"] == null ? 0n : iceBig(json["last-sequence-number"], "last-sequence-number"),
    lastUpdatedMs: Number(json["last-updated-ms"] ?? 0),
    lastColumnId: json["last-column-id"] == null ? 0 : iceInt(json["last-column-id"], "last-column-id"),
    schemas,
    currentSchemaId,
    specs,
    defaultSpecId,
    sortOrders,
    defaultSortOrderId: json["default-sort-order-id"] == null ? 0 : iceInt(json["default-sort-order-id"], "default-sort-order-id"),
    properties,
    currentSnapshotId,
    snapshots,
    refs,
    snapshotLog: (Array.isArray(json["snapshot-log"]) ? json["snapshot-log"] : []).map((/** @type {any} */ e) => ({
      snapshotId: iceBig(e["snapshot-id"], "snapshot-log"), timestampMs: Number(e["timestamp-ms"] ?? 0),
    })),
    nextRowId: json["next-row-id"] == null ? null : iceBig(json["next-row-id"], "next-row-id"),
  };
}

/**
 * Which snapshot a scan reads, and in which schema: the current one by default; a snapshot id or a tag reads that
 * snapshot in the schema it was written with (as Java and PyIceberg do for time travel); a branch reads its head in
 * the table's current schema. `snapshot` is null for a table nothing was ever written to.
 *
 * @param {IceTableMetadata} meta
 * @param {{ snapshotId?: bigint | number | string | null, ref?: string | null, asOfMs?: number | null }} [pick]
 * @returns {{ snapshot: IceSnapshot | null, schema: IceSchema }}
 */
export function iceSelectSnapshot(meta, pick = {}) {
  const current = meta.schemas.get(meta.currentSchemaId);
  if (!current) throw new IcebergError("metadata: the current schema is missing");
  /** @param {IceSnapshot} s */
  const ownSchema = (s) => (s.schemaId != null && meta.schemas.has(s.schemaId) ? /** @type {IceSchema} */ (meta.schemas.get(s.schemaId)) : current);
  if (pick.snapshotId != null) {
    const id = iceBig(pick.snapshotId, "the snapshot asked for");
    const s = meta.snapshots.get(id);
    if (!s) throw new IcebergError(`no snapshot ${id} in this table`, "missing");
    return { snapshot: s, schema: ownSchema(s) };
  }
  if (pick.ref != null) {
    const r = meta.refs.get(pick.ref);
    if (!r) throw new IcebergError(`no branch or tag named ${JSON.stringify(pick.ref)}`, "missing");
    const s = meta.snapshots.get(r.snapshotId);
    if (!s) throw new IcebergError(`ref ${pick.ref} names snapshot ${r.snapshotId}, which the table does not list`);
    return { snapshot: s, schema: r.type === "tag" ? ownSchema(s) : current };
  }
  if (pick.asOfMs != null) {
    let best = null;
    for (const e of meta.snapshotLog) if (e.timestampMs <= pick.asOfMs) best = e;
    if (!best) throw new IcebergError(`no snapshot at or before ${new Date(pick.asOfMs).toISOString()}`, "missing");
    const s = meta.snapshots.get(best.snapshotId);
    if (!s) throw new IcebergError(`the snapshot log names ${best.snapshotId}, which the table does not list`);
    return { snapshot: s, schema: ownSchema(s) };
  }
  if (meta.currentSnapshotId === null) return { snapshot: null, schema: current };
  const s = meta.snapshots.get(meta.currentSnapshotId);
  if (!s) throw new IcebergError(`the current snapshot ${meta.currentSnapshotId} is not listed`);
  return { snapshot: s, schema: current };
}
