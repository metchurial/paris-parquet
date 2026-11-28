// A result as it leaves the engine: column by column, every value something postMessage carries and React can show
// (numbers and booleans as they are, BigInt as BigInt, decimals as their exact text, dates as YYYY-MM-DD, timestamps
// as ISO 8601, bytes as hex). The page reads it with result.js.

import { typeText } from "../application/engine/expressions/index.js";
import { rowsReader } from "../domain/values/index.js";

/** One value as it leaves the engine. @param {unknown} v @param {string | undefined} t */
function valueOut(v, t) {
  if (v === undefined || v === null) return null;
  if (typeof v === "number" && (t === "timestamp" || t === "date")) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? v : t === "date" ? d.toISOString().slice(0, 10) : d.toISOString();
  }
  if (v instanceof Uint8Array) return Array.from(v, (b) => b.toString(16).padStart(2, "0")).join("");
  if (typeof v === "object" && v && "months" in v && "days" in v) return { ...v };
  return v;
}

/**
 * The engine's relation as columns, at most `limit` rows of it.
 * @param {{ cols: { name: string, type: any, rows: any }[], n: number }} result
 * @param {number} limit
 * @returns {{ columns: { name: string, type: string, values: unknown[] }[], numRows: number, truncated: boolean }}
 */
export function columnsOut(result, limit) {
  const n = Math.min(result.n, limit);
  const columns = result.cols.map((c) => {
    const at = rowsReader(c.rows);
    const values = new Array(n);
    for (let i = 0; i < n; i++) values[i] = valueOut(at(i), c.type?.t);
    return { name: c.name, type: typeText(c.type), values };
  });
  return { columns, numRows: n, truncated: result.n > n };
}
