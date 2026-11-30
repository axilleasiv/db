// Εξαγωγή του Storage Engine module προς το TypeScript Host
export {
  HEADER_SIZE,
  encodeRecord,
  decodeHeader,
  verifyRecord,
} from "./storage/record";

export { bloomAdd, bloomMayContain } from "./storage/bloom";
export { fnv1a32, findRingIndex } from "./distributed/ring";
export {
  computeScale,
  quantizeInt8,
  dequantizeInt8,
  batchCosineSimilarityInt8,
} from "./vector/quantization";

export {
  cosineSimilarity,
  batchCosineSimilarity,
  initSimdBuffers,
  simdSearchZeroCopy,
} from "./vector/cosine";

export {
  SLOTTED_PAGE_SIZE,
  bptInitPool,
  bptFormatPage,
  bptIsLeaf,
  bptGetNumKeys,
  bptGetRightOrNext,
  bptSetRightOrNext,
  bptLeafSearch,
  bptInternalLookupChild,
  bptLeafInsert,
  bptInternalInsert,
  bptSplitLeaf,
  bptSplitInternal,
  bptLeafReadKeyAt,
  bptLeafReadValAt,
} from "./storage/slotted";

export {
  hybridInitBuffers,
  hybridResetQuery,
  bm25AccumulateTerm,
  hybridComputeRRF,
} from "./vector/hybrid";

export {
  vecInitBuffers,
  vecFilterProbeGte,
  vecBuildHashTable,
  vecProbeJoinAndAggregate,
} from "./query/vectorized";

export {
  merkleInit,
  merkleReset,
  merkleHashScratch,
  merkleInsertEntry,
  merkleBuildTree,
} from "./merkle";

export {
  crdtInitArena,
  crdtAllocAligned,
  crdtPnMergeSimd,
  crdtPnValueSimd,
  crdtRleMerge,
  crdtRleAddRange,
  crdtRleContains,
  crdtRleCardinality,
} from "./crdt";

export {
  compInitArena,
  compResetArena,
  compAllocAligned,
  compRleEncodeI32,
  compRleDecodeSimdI32,
  compRleCountEqualsI32,
  compMaxBitWidthU32,
  compBitPackU32,
  compBitUnpackU32,
  compDeltaBitPackEncodeI32,
  compDeltaBitPackDecodeI32,
} from "./compression";

export {
  tsInitArena,
  tsResetArena,
  tsAllocAligned,
  gorillaEncodeBlock,
  gorillaDecodeBlock,
  gorillaAccumulateRangeAgg,
  gorillaInitBuckets,
  gorillaAccumulateBuckets,
} from "./gorilla";

export {
  sketchInitArena,
  sketchResetArena,
  sketchAllocAligned,
  hllAddU32,
  hllAddBytes,
  hllAddBatchU32,
  hllMergeSimd,
  hllEstimate,
  cmsAddU32,
  cmsAddBytes,
  cmsAddBatchU32,
  cmsEstimateU32,
  cmsEstimateBytes,
  cmsMergeSimd,
} from "./sketches";

export {
  geoInitArena,
  geoResetArena,
  geoAllocAligned,
  geohashEncode,
  geohashDecode,
  geohashNeighbors,
  geoHaversineMeters,
  geoFilterRadiusBatch,
} from "./geohash";

export {
  graphInitArena,
  graphResetArena,
  graphAllocAligned,
  graphBuildCsr,
  graphBfsShortestPath,
  graphReconstructPath,
  graphKHopCount,
  graphPageRank,
} from "./graph";

export {
  roaringInitArena,
  roaringResetArena,
  roaringAllocAligned,
  roaringCreate,
  roaringAdd,
  roaringAddMany,
  roaringContains,
  roaringCardinality,
  roaringByteSize,
  roaringContainerStats,
  roaringToArray,
  roaringAnd,
  roaringAndCount,
  roaringOr,
  roaringAndNot,
} from "./roaring";

export {
  fuzzyInitArena,
  fuzzyResetTrie,
  fuzzyGetWordScratchPtr,
  fuzzyGetWordBScratchPtr,
  fuzzyGetOutIdsPtr,
  fuzzyGetOutDistsPtr,
  fuzzyGetOutWeightsPtr,
  fuzzyGetStatsPtr,
  fuzzyActiveTrieBytes,
  trieInsert,
  trieAutocomplete,
  trieFuzzySearch,
  fuzzyEditDistanceU16,
} from "./fuzzy";

export {
  pqInitArena,
  pqResetArena,
  pqAllocAligned,
  pqTrainSubspace,
  pqEncodeBatch,
  pqDecodeVector,
  pqComputeDistanceTable,
  pqSearchAdcTopK,
} from "./pq";

export {
  artInitArena,
  artReset,
  artAllocAligned,
  artGetArenaBasePtr,
  artGetKeyScratchPtr,
  artGetOutLeavesPtr,
  artWasFound,
  artGetStatsPtr,
  artInsertScratch,
  artLookupScratch,
  artPrefixScanScratch,
  artInsertPackedBatch,
  artLookupPackedBatch,
} from "./art";

export {
  filterInitArena,
  filterResetArena,
  filterGetArenaOffset,
  filterSetArenaOffset,
  filterAllocAligned,
  filterHashU32BatchToU64,
  filterHashBytesToU64,
  wBloomCreate,
  wBloomByteSize,
  wBloomAddU32,
  wBloomAddBytes,
  wBloomAddBatchU32,
  wBloomContainsU32,
  wBloomContainsBytes,
  wBloomContainsBatchU32,
  cuckooCreate,
  cuckooCount,
  cuckooByteSize,
  cuckooLoadFactor,
  cuckooInsertU32,
  cuckooInsertBytes,
  cuckooInsertBatchU32,
  cuckooContainsU32,
  cuckooContainsBytes,
  cuckooContainsBatchU32,
  cuckooDeleteU32,
  cuckooDeleteBytes,
  cuckooDeleteBatchU32,
  xorComputeBlockLen,
  xorCreate,
  xorByteSize,
  xorBuildFromHashes64,
  xorContainsU32,
  xorContainsBytes,
  xorContainsBatchU32,
} from "./filters";

export {
  JSONB_NULL,
  JSONB_FALSE,
  JSONB_TRUE,
  JSONB_FLOAT64,
  JSONB_STRING,
  JSONB_ARRAY,
  JSONB_OBJECT,
  jsonbInitArena,
  jsonbResetArena,
  jsonbAllocAligned,
  jsonbExtractPath,
  jsonbFilterStringAndSumBatch,
} from "./jsonb";
