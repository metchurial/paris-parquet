// Scans with pushdown: footer statistics, Bloom filters and page indexes narrow what a WHERE reads, and whole-file runs
// go row group by row group. Other modules import from here only.

export { bloomBytes, bloomHas, chunkBounds, clauseCanMatch, clauseGroups, clauseRanges, planReport, planScan, readBloom, runHooks, scanTrace, xxh64 } from "./pushdown.js";
