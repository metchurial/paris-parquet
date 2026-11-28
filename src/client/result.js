// A result as the page reads it: its columns' names and types, one column's values, and rows made only when asked
// for. It imports nothing of the engine, so a page whose engine is in a Worker does not carry it.

/**
 * A result to read: its columns' names and types, `column(name)` for one column's values, and `rows`, an array of
 * one object per row, made the first time it is read.
 * @param {ReturnType<typeof columnsOut>} out
 */
export function resultData(out) {
  let rows = null;
  const byName = new Map(out.columns.map((c) => [c.name, c]));
  return {
    columns: out.columns.map((c) => ({ name: c.name, type: c.type })),
    numRows: out.numRows,
    truncated: out.truncated,
    /** @param {string} name */
    column: (name) => byName.get(name)?.values ?? null,
    get rows() {
      if (rows) return rows;
      rows = new Array(out.numRows);
      for (let i = 0; i < out.numRows; i++) {
        const row = {};
        for (const c of out.columns) row[c.name] = c.values[i];
        rows[i] = row;
      }
      return rows;
    },
  };
}
