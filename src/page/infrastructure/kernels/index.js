// The kernels' public surface (P7): the realm's instance and its arena, the batch layout, and each kernel's
// JS entry. Other modules import from here only.
//
// The page is assembled by tools/build/compose.mjs from the files themselves (its MANIFEST lists them), so this file is
// for imports under Node and for editors; it adds nothing to the page.

export { AGG_BUCKETS, AGG_DOMAIN, AGG_FEED, AGG_FOLD_SINGLE, AGG_FOLD_TOTAL, AGG_OP, AGG_SLICE, AGG_STATE_OVERFLOW, AggDecline, AggFull, AggInstance, aggBucketOf, aggDomOfSpec, KernelAgg, KernelSketch } from "./aggregate.js";
export { KernelArena } from "./arena.js";
export { batchAlloc, batchGetText, batchGetValidity, batchGetValues, batchPutText, batchPutValidity, batchPutValues, VIEW_BYTES, VIEW_INLINE } from "./batch.js";
export { KERNEL_CLANG } from "./binary.js";
export { CODEC_ENCODE_MIN_BYTES, CODEC_KERNEL_MIN_BYTES, codecCompressKernel, codecDecompressInto, codecDecompressKernel, codecKernelPays, kernelCompress, kernelDecompress } from "./codecs.js";
export { BLOOM_BITS_PER_KEY, JOIN_NONE, joinDomOfType, KernelBloom, KernelJoinKeys } from "./join.js";
export { KERNEL_ABI, KERNEL_STATUS, KERNELS, kernelArena, kernelArenaBytes, kernelCountsAdd, kernelCountsSay, kernelCountsTake, kernelInstance, kernelMemoryCeiling, kernelSays, kernelsBudget, kernelsDisable, kernelsDrop, kernelsWarm } from "./loader.js";
export { KernelOrder, openKernelOrder, orderDomOfSpec, orderDomOfType } from "./order.js";
export { bitsCountRange, ChunkBatchDecoder, KernelDecline, PAGE_OUTPUT, pageCodecInArena, pageKernelReady, pageKernelTakes } from "./pages.js";
export { bitsToIndex, countBits, PRED_PIECE, PRED_SELECT_SHARE, predicateBits, predicateDictionaryBits, predicateIndex, predicateMatchRows } from "./predicates.js";
export { kernelRleHybrid, RLE_KERNEL_ANY_VALUES, RLE_KERNEL_MIN_VALUES, rleHybridKernel, rleKernelPays } from "./rle-hybrid.js";
