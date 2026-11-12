/**
 * A database table as a dataset the engine reads like a file (P8, decision 5; src/page/infrastructure/sources/delimited.js is the precedent): a
 * footer made up from the catalog, one part, and one "row group" per page (postgres-pages.js). The part carries the
 * reader, so the engine's loader reads it like any row group, the columns of one page fetched together in one
 * statement in the database's snapshot.
 */

import { pgsBlockPages, pgsBlocksPerPage, pgsKeysetPages, pgsPageRowsFor, pgsValueStats } from "./postgres-pages.js";
import { pgsBlockCounts, pgsKeysetMarks, pgsPageSelect } from "./postgres-sql.js";
import { pgsColumnValues, pgsWireWidth } from "./postgres-types.js";

/** Key types whose order is the same in the database and in the engine, so a page's key bounds are its statistics. */
const PGS_ORDERED_KEYS = new Set(["number", "temporal"]);

/** A schema leaf for one column, as the metadata panel and the pushdown read a parquet leaf. */
function pgsLeaf(col) {
  return {
    name: col.name, path: [col.name], label: col.name, type: col.spec.physical, typeLength: null,
    rep: col.notNull ? "REQUIRED" : "OPTIONAL", converted: col.typeName, logical: null, scale: null, precision: null,
    maxDef: col.notNull ? 0 : 1, maxRep: 0, chain: [], children: [], nativeSpec: col.spec,
  };
}

/** A column-chunk-shaped record for one column of one page: what the budget prices and the pushdown tests. */
function pgsChunk(col, rows, stats) {
  const bytes = Math.ceil(rows * col.width);
  return {
    filePath: null, fileOffset: 0, columnIndexOffset: null, columnIndexLength: null, offsetIndexOffset: null, offsetIndexLength: null,
    cryptoMetadata: false, encryptedMetadata: false,
    meta: {
      type: col.spec.physical, encodings: [], path: [col.name], codec: "UNCOMPRESSED", numValues: rows,
      totalUncompressedSize: bytes, totalCompressedSize: bytes, dataPageOffset: 0, indexPageOffset: null, dictionaryPageOffset: null,
      statistics: stats, encodingStats: [], bloomFilterOffset: null, bloomFilterLength: null,
    },
  };
}

/**
 * The dataset of one table of a connected database, its pages not planned yet: rows and size are the catalog's
 * estimates (pg_class) until `pgsPlanPages` counts them.
 *
 * @param {object} database the DatabaseSource (postgres-database.js)
 * @param {object} table a catalog table: { oid, schema, name, kind, reltuples, relpages, bytes, key, indexed, columns }
 * @param {import("../../application/ports/source-reader.js").SourceReader} reader
 * @returns {object}
 */
export function pgsTableDataset(database, table, reader) {
  const label = table.schema + "." + table.name;
  const leaves = table.columns.map(pgsLeaf);
  const leafByPath = new Map(table.columns.map((c, i) => [c.name, leaves[i]]));
  const rowBytes = table.columns.reduce((s, c) => s + c.width, 0) + 4;
  const estimate = table.reltuples >= 0 ? table.reltuples : table.relpages > 0 ? (table.relpages * 8192) / rowBytes : 0;
  const meta = {
    version: null, schema: { root: { name: "", children: leaves, rep: "REQUIRED" }, nodes: [{ name: "", children: leaves, rep: "REQUIRED" }, ...leaves], leaves },
    numRows: Math.round(estimate), rowGroups: [], keyValue: [], columnOrders: null, encryption: null, footerSigned: false, footerLength: 0,
    createdBy: "PostgreSQL " + database.serverVersion + " (" + database.label + "): " + label + (table.key ? ", pages by " + table.key.name : ", pages by block range"),
  };
  const part = {
    kind: "postgres", reader, path: label, src: { name: label, size: table.bytes }, partition: [], partValues: {}, leafByPath, meta,
    rows: meta.numRows, size: table.bytes,
  };
  const columns = table.columns.map((c, i) => ({ key: c.name, name: c.name, leaf: leaves[i], spec: c.spec, sig: c.typeName, from: part, nullable: !c.notNull }));
  return {
    kind: "postgres", database, relation: table, generation: database.generation, planned: false, estimated: true,
    parts: [part], columns, partitionCols: [], skipped: [], reference: meta,
    numRows: meta.numRows, numGroups: Math.max(1, Math.ceil(meta.numRows / pgsPageRowsFor(rowBytes))), size: table.bytes, rowBytes,
  };
}

/**
 * Counts the table's pages, exactly, in the database's snapshot: one pass over the primary key in order, or one count
 * of rows per block range. The pages then stand for the table's rows for as long as the snapshot lasts.
 *
 * @param {object} dataset from pgsTableDataset
 * @param {{ query(sql: string): Promise<{ columns: unknown[][], n: number }> }} run runs a statement in the snapshot
 * @param {number} [pageRows] rows per page; by default from the rows' width (pgsPageRowsFor)
 */
export async function pgsPlanPages(dataset, run, pageRows0) {
  if (dataset.planned) return dataset;
  const table = dataset.relation, part = dataset.parts[0];
  if (table.kind === "v" || table.kind === "f") {
    throw new Error(dataset.parts[0].path + " is a " + (table.kind === "v" ? "view" : "foreign table") + ": it has no row positions to read by page; query it in SQL, which sends it to the database");
  }
  const pageRows = pageRows0 || pgsPageRowsFor(dataset.rowBytes);
  let pages;
  if (table.key) {
    const marks = await run.query(pgsKeysetMarks(table, pageRows));
    const [ns, keys, texts] = marks.columns;
    const list = [];
    for (let i = 0; i < marks.n; i++) list.push({ n: Number(ns[i]), key: { v: keys[i], t: texts[i] } });
    pages = pgsKeysetPages(list, pageRows).map((p) => ({ rows: p.rows, lo: p.lo.t, hi: p.hi.t, loValue: p.lo.v, hiValue: p.hi.v }));
  } else {
    const blocks = pgsBlocksPerPage(table.relpages, table.reltuples, pageRows);
    const counts = await run.query(pgsBlockCounts(table, blocks));
    const list = [];
    for (let i = 0; i < counts.n; i++) list.push({ p: Number(counts.columns[0][i]), n: Number(counts.columns[1][i]) });
    pages = pgsBlockPages(list, blocks);
  }
  const keyCol = table.key ? table.columns.find((c) => c.name === table.key.name) : null;
  const keyStats = keyCol && PGS_ORDERED_KEYS.has(keyCol.spec.kind) && !keyCol.spec.decimal;
  part.meta.rowGroups = pages.map((page, gi) => {
    const columns = table.columns.map((c) => pgsChunk(c, page.rows, keyStats && c === keyCol ? { min: page.loValue, max: page.hiValue, nullCount: 0 } : null));
    return { columns, numRows: page.rows, ordinal: gi, totalByteSize: page.rows * dataset.rowBytes, totalCompressedSize: page.rows * dataset.rowBytes, fileOffset: 0, page };
  });
  const rows = pages.reduce((s, p) => s + p.rows, 0);
  part.meta.numRows = part.rows = dataset.numRows = rows;
  dataset.numGroups = pages.length;
  dataset.planned = true;
  dataset.estimated = false;
  return dataset;
}

/** The columns of one read of a page, by name: one statement for every column the loader asks for at once. */
async function pgsReadPage(dataset, rg, sel, names) {
  const database = dataset.database;
  const from = sel ? sel[0][0] : undefined;
  const to = sel ? sel[sel.length - 1][1] : undefined;
  const sql = pgsPageSelect(dataset.relation, names, rg.page, from, to);
  const got = await database.readStatement(sql);
  const span = from === undefined ? rg.numRows : to - from;
  if (got.n !== span) {
    throw new Error("page " + (rg.ordinal + 1) + " of " + dataset.parts[0].path + " returned " + got.n + " rows where its snapshot has " + span);
  }
  const out = new Map();
  names.forEach((name, i) => {
    let values = got.columns[i];
    /* several ranges were read as the span around them: keep the ranges' rows only */
    if (sel && sel.length > 1) {
      const picked = [];
      for (const [a, b] of sel) for (let r = a; r < b; r++) picked.push(values[r - from]);
      values = picked;
    }
    out.set(name, values);
  });
  if (!sel) {
    /* a page read whole knows each column's least and greatest value exactly: later passes in this snapshot prune by them */
    for (const name of names) {
      const ci = dataset.relation.columns.findIndex((c) => c.name === name);
      const chunk = rg.columns[ci];
      if (chunk && !chunk.meta.statistics) chunk.meta.statistics = pgsValueStats(out.get(name), dataset.relation.columns[ci].spec);
    }
  }
  return out;
}

/**
 * The SourceReader of a database table's pages: the columns one loader read asks for together are fetched in one
 * statement (`ctx.keys`), shared by the column reads of that row group through `ctx`.
 * @type {import("../../application/ports/source-reader.js").SourceReader}
 */
export const PGS_READER = {
  kind: "postgres",
  async readColumnRows(dataset, part, rg, col, sel, took, ctx) {
    if (dataset.generation !== dataset.database.generation) {
      throw new Error(part.path + " was opened in an earlier snapshot of the database, which has ended; open it again to read it in the current one");
    }
    const key = rg.ordinal + ":" + (sel ? JSON.stringify(sel) : "*");
    let shared = ctx && ctx.pgsPageKey === key ? ctx.pgsPage : null;
    if (!shared) {
      const names = [col.key];
      if (ctx && ctx.keys) for (const k of ctx.keys) if (k !== col.key && part.leafByPath.has(k)) names.push(k);
      shared = pgsReadPage(dataset, rg, sel, names);
      if (ctx) {
        ctx.pgsPage = shared;
        ctx.pgsPageKey = key;
      }
    }
    let values = (await shared).get(col.key);
    if (!values) values = (await pgsReadPage(dataset, rg, sel, [col.key])).get(col.key);
    if (values.length !== took) throw new Error("page " + (rg.ordinal + 1) + " of " + part.path + ": " + values.length + " rows read where " + took + " were asked for");
    return values;
  },
};

/** The engine's values of every column of a batch from the protocol client. */
export function pgsBatchValues(batch) {
  return { n: batch.rowCount, columns: batch.columns.map(pgsColumnValues) };
}

/** Bytes one value of a catalog column takes, for page sizes: pg_stats' average width where it has one. */
export function pgsColumnWidth(spec, avgWidth) {
  return avgWidth > 0 ? avgWidth : pgsWireWidth(spec);
}
