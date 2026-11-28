// Εξαγωγή του Storage Engine module προς το TypeScript Host
export {
  HEADER_SIZE,
  encodeRecord,
  decodeHeader,
  verifyRecord,
} from "./storage/record";

export { bloomAdd, bloomMayContain } from "./storage/bloom";
