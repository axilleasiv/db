// Global buffers (GC roots) στη linear memory του Wasm
let treeBuf: ArrayBuffer = new ArrayBuffer(0);
let strBuf: ArrayBuffer = new ArrayBuffer(0);

let treePtr: usize = 0;
let strPtr: usize = 0;
let strCap: i32 = 0;

/**
 * Δεσμεύει μνήμη για ένα πλήρες δυαδικό Merkle Tree με `numBuckets` φύλλα.
 * - Συνολικοί κόμβοι: 2 * numBuckets (κάθε κόμβος = 8 bytes / u64 hash).
 * - Ο κόμβος 1 είναι το Root Hash.
 * - Οι κόμβοι [numBuckets .. 2*numBuckets - 1] είναι τα φύλλα (buckets).
 * Επιστρέφει [treePtr, strPtr].
 */
export function merkleInit(numBuckets: i32, maxStrBytes: i32 = 4096): Uint32Array {
  const totalBytes = numBuckets * 2 * 8;
  treeBuf = new ArrayBuffer(totalBytes);
  treePtr = changetype<usize>(treeBuf);

  strCap = maxStrBytes;
  strBuf = new ArrayBuffer(maxStrBytes);
  strPtr = changetype<usize>(strBuf);

  const ptrs = new Uint32Array(2);
  ptrs[0] = treePtr as u32;
  ptrs[1] = strPtr as u32;
  return ptrs;
}

/** Μηδενίζει όλους τους κόμβους του δέντρου */
export function merkleReset(numBuckets: i32): void {
  memory.fill(treePtr, 0, <usize>(numBuckets * 2 * 8));
}

/** FNV-1a 32-bit hash πάνω στο string scratch buffer του Wasm */
export function merkleHashScratch(byteLen: i32): u32 {
  const len = byteLen < strCap ? byteLen : strCap;
  let hash: u32 = 2166136261;
  for (let i: i32 = 0; i < len; i++) {
    hash ^= <u32>load<u8>(strPtr + <usize>i);
    hash *= 16777619;
  }
  return hash;
}

/** SplitMix64 mixing για αποφυγή συγκρούσεων 64-bit */
@inline
function mix64(x: u64): u64 {
  x ^= x >> 30;
  x *= 0xbf58476d1ce4e5b9;
  x ^= x >> 27;
  x *= 0x94d049bb133111eb;
  x ^= x >> 31;
  return x;
}

/**
 * Προσθέτει ένα ζεύγος (keyHash, valHash) στο αντίστοιχο leaf bucket.
 * Χρησιμοποιεί XOR πάνω σε 64-bit mixed fingerprints ώστε το αποτέλεσμα
 * να είναι 100% ανεξάρτητο από τη σειρά εισαγωγής στα δύο replicas!
 */
export function merkleInsertEntry(numBuckets: i32, keyHash: u32, valHash: u32): void {
  const bucket: i32 = <i32>(keyHash & (<u32>(numBuckets - 1)));
  const leafIdx: i32 = numBuckets + bucket;

  const combined: u64 = ((<u64>keyHash) << 32) | (<u64>valHash);
  const fingerprint: u64 = mix64(combined);

  const offset: usize = <usize>leafIdx << 3;
  store<u64>(treePtr + offset, load<u64>(treePtr + offset) ^ fingerprint);
}

/**
 * Χτίζει bottom-up όλους τους εσωτερικούς κόμβους από τα φύλλα μέχρι τη ρίζα (index 1).
 * Η περιστροφή (rotl) εξασφαλίζει ότι hash(Left, Right) != hash(Right, Left).
 */
export function merkleBuildTree(numBuckets: i32): void {
  for (let i: i32 = numBuckets - 1; i >= 1; i--) {
    const leftOffset: usize = <usize>(i << 1) << 3;
    const rightOffset: usize = <usize>((i << 1) + 1) << 3;
    const parentOffset: usize = <usize>i << 3;

    const leftHash: u64 = load<u64>(treePtr + leftOffset);
    const rightHash: u64 = load<u64>(treePtr + rightOffset);
    const rotRight: u64 = (rightHash << 17) | (rightHash >> 47);

    store<u64>(treePtr + parentOffset, mix64(leftHash ^ rotRight));
  }
}
