// Values and their representations (docs/architecture.md, domain): conversions that depend on the value alone, and
// the column batch the kernels decode into, with the adapter that reads it as rows. Other modules import from here only.

export { arraySegment, batchFromPlain, batchRows, batchSegment, ColumnBatch, ColumnRows, cellReader, codesSegment, columnRowsOf, computedRows, int64AsDouble, narrowCodes, numericRuns, physicalReader, rowReader, rowsConcat, rowsGather, rowsHeldBytes, rowsOf, rowsProxy, rowsReader, rowsSegments, rowsSlice, textReader } from "./column-batch.js";
export { ARRAY_MAXDIM, arrayNested, arrayShape, beBigInt, decimalString, float16, JULIAN_EPOCH, shapedArray, withShape } from "./convert.js";
export { rawStat } from "./stat.js";
