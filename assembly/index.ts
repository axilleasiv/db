// Εξαγωγή του Storage Engine module προς το TypeScript Host
export {
  HEADER_SIZE,
  encodeRecord,
  decodeHeader,
  verifyRecord,
} from "./storage/record";

export { bloomAdd, bloomMayContain } from "./storage/bloom";
export { fnv1a32, findRingIndex } from "./distributed/ring";
export { cosineSimilarity, batchCosineSimilarity } from "./vector/cosine";
export {
  computeScale,
  quantizeInt8,
  dequantizeInt8,
  batchCosineSimilarityInt8,
} from "./vector/quantization";
