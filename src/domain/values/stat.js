// A footer statistic's bytes read back as the plain value its physical type stores: what the min and max of a row group
// or a page are before the logical type converts them. Pure, so pruning and the Metadata panel read the same value.

/**
 * @param {Uint8Array} bytes the statistic as the footer stores it
 * @param {{ type: string }} leaf the column's physical type
 */
export function rawStat(bytes, leaf) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (leaf.type) {
    case "BOOLEAN": return bytes[0] === 1;
    case "INT32": return dv.getInt32(0, true);
    case "INT64": {
      const v = dv.getBigInt64(0, true);
      return (v >= -9007199254740991n && v <= 9007199254740991n) ? Number(v) : v;
    }
    case "FLOAT": return dv.getFloat32(0, true);
    case "DOUBLE": return dv.getFloat64(0, true);
    case "INT96": return { int96: true, nanos: dv.getBigUint64(0, true), julian: dv.getUint32(8, true) };
    default: return bytes;
  }
}
