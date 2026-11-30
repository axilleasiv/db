// Απελευθερώνει αυτόματα τη μνήμη των προσωρινών πινάκων του Hypergraph Peeling
// αμέσως μόλις χτιστεί κάθε Xor Filter(filterSetArenaOffset),
// κρατώντας στη μνήμη μόνο τον συμπαγή πίνακα αποτυπωμάτων:

import {
  memory,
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
} from "../build/release.js";

let strScratchPtr = 0;
let strScratchCap = 0;

/**
 * Αρχικοποιεί το κοινόχρηστο Wasm Arena για τα Bloom, Cuckoo & Xor Filters.
 */
export function initWasmFilterArena(
  arenaBytes = 32 * 1024 * 1024,
  maxStringBytes = 4096,
): void {
  filterInitArena(arenaBytes);
  filterResetArena();
  strScratchCap = maxStringBytes;
  strScratchPtr = filterAllocAligned(maxStringBytes);
}

function writeScratchUtf8(text: string): number {
  const buf = Buffer.from(text, "utf8");
  const len = Math.min(buf.length, strScratchCap);
  new Uint8Array(memory.buffer, strScratchPtr, len).set(buf.subarray(0, len));
  return len;
}

/** Δεσμεύει staging buffer u32 στη μνήμη του Wasm για zero-copy benchmarks */
export function allocFilterU32Buffer(length: number): {
  ptr: number;
  view: Uint32Array;
} {
  const ptr = filterAllocAligned(length * 4);
  return {
    ptr,
    view: new Uint32Array(memory.buffer, ptr, length),
  };
}

// =====================================================================
// 1. WASM BLOOM FILTER
// =====================================================================

export class WasmBloomFilter {
  readonly ptr: number;
  readonly numBits: number;
  readonly kHashes: number;

  constructor(expectedItems: number, bitsPerKey = 10) {
    this.numBits = Math.max(64, Math.ceil(expectedItems * bitsPerKey));
    this.kHashes = Math.max(1, Math.round(bitsPerKey * Math.LN2));
    this.ptr = wBloomCreate(this.numBits, this.kHashes);
  }

  addInt(key: number): void {
    wBloomAddU32(this.ptr, key >>> 0);
  }

  addString(key: string): void {
    const len = writeScratchUtf8(key);
    wBloomAddBytes(this.ptr, strScratchPtr, len);
  }

  addBatchFromPtr(keysPtr: number, count: number): void {
    wBloomAddBatchU32(this.ptr, keysPtr, count);
  }

  hasInt(key: number): boolean {
    return wBloomContainsU32(this.ptr, key >>> 0) === 1;
  }

  hasString(key: string): boolean {
    const len = writeScratchUtf8(key);
    return wBloomContainsBytes(this.ptr, strScratchPtr, len) === 1;
  }

  containsBatchCount(keysPtr: number, count: number): number {
    return wBloomContainsBatchU32(this.ptr, keysPtr, count);
  }

  byteSize(): number {
    return wBloomByteSize(this.ptr);
  }

  bitsPerKey(numKeys: number): number {
    return (this.byteSize() * 8) / numKeys;
  }
}

// =====================================================================
// 2. WASM CUCKOO FILTER (4-way x 16-bit με υποστήριξη DELETE!)
// =====================================================================

export class WasmCuckooFilter {
  readonly ptr: number;
  readonly numBuckets: number;

  constructor(expectedItems: number, targetMaxLoad = 0.92) {
    const minBuckets = Math.max(
      2,
      Math.ceil(expectedItems / (4 * targetMaxLoad)),
    );
    let pow2 = 2;
    while (pow2 < minBuckets) pow2 <<= 1;
    this.numBuckets = pow2;
    this.ptr = cuckooCreate(pow2);
  }

  addInt(key: number): boolean {
    return cuckooInsertU32(this.ptr, key >>> 0) === 1;
  }

  addString(key: string): boolean {
    const len = writeScratchUtf8(key);
    return cuckooInsertBytes(this.ptr, strScratchPtr, len) === 1;
  }

  addBatchFromPtr(keysPtr: number, count: number): number {
    return cuckooInsertBatchU32(this.ptr, keysPtr, count);
  }

  hasInt(key: number): boolean {
    return cuckooContainsU32(this.ptr, key >>> 0) === 1;
  }

  hasString(key: string): boolean {
    const len = writeScratchUtf8(key);
    return cuckooContainsBytes(this.ptr, strScratchPtr, len) === 1;
  }

  containsBatchCount(keysPtr: number, count: number): number {
    return cuckooContainsBatchU32(this.ptr, keysPtr, count);
  }

  deleteInt(key: number): boolean {
    return cuckooDeleteU32(this.ptr, key >>> 0) === 1;
  }

  deleteString(key: string): boolean {
    const len = writeScratchUtf8(key);
    return cuckooDeleteBytes(this.ptr, strScratchPtr, len) === 1;
  }

  deleteBatchFromPtr(keysPtr: number, count: number): number {
    return cuckooDeleteBatchU32(this.ptr, keysPtr, count);
  }

  get size(): number {
    return cuckooCount(this.ptr) >>> 0;
  }

  loadFactor(): number {
    return cuckooLoadFactor(this.ptr);
  }

  byteSize(): number {
    return cuckooByteSize(this.ptr);
  }

  bitsPerKey(numKeys: number): number {
    return (this.byteSize() * 8) / numKeys;
  }
}

// =====================================================================
// 3. WASM XOR FILTER (Xor8: 9.84 bits/key & Xor16: 19.68 bits/key)
// =====================================================================

export class WasmXorFilter {
  readonly ptr: number;
  readonly numKeys: number;
  readonly bitsPerFingerprint: 8 | 16;
  readonly peelAttempts: number;

  private constructor(
    ptr: number,
    numKeys: number,
    bitsPerFingerprint: 8 | 16,
    peelAttempts: number,
  ) {
    this.ptr = ptr;
    this.numKeys = numKeys;
    this.bitsPerFingerprint = bitsPerFingerprint;
    this.peelAttempts = peelAttempts;
  }

  /**
   * Κατασκευάζει Xor8 ή Xor16 Filter απευθείας από προ-δεσμευμένο πίνακα ΜΟΝΑΔΙΚΩΝ u32
   * στη μνήμη του Wasm (π.χ. ταξινομημένα κλειδιά ενός αμετάβλητου SSTable).
   */
  static fromUniqueU32Ptr(
    keysPtr: number,
    count: number,
    bitsPerFingerprint: 8 | 16 = 8,
  ): WasmXorFilter {
    const xfPtr = xorCreate(count, bitsPerFingerprint);

    // Αποθηκεύουμε το offset του Arena ώστε τα προσωρινά buffers του Peeling
    // να απελευθερωθούν ακαριαία μόλις ολοκληρωθεί η κατασκευή!
    const savedOffset = filterGetArenaOffset();
    try {
      const blockLen = xorComputeBlockLen(count);
      const totalSlots = blockLen * 3;

      const hashes64Ptr = filterAllocAligned(Math.max(8, count * 8));
      const t2countPtr = filterAllocAligned(totalSlots * 4);
      const t2hashPtr = filterAllocAligned(totalSlots * 8);
      const queuePtr = filterAllocAligned(totalSlots * 4);
      const stackHPtr = filterAllocAligned(Math.max(8, count * 8));
      const stackSlotPtr = filterAllocAligned(Math.max(4, count * 4));

      filterHashU32BatchToU64(keysPtr, hashes64Ptr, count);

      const attempts = xorBuildFromHashes64(
        xfPtr,
        hashes64Ptr,
        count,
        t2countPtr,
        t2hashPtr,
        queuePtr,
        stackHPtr,
        stackSlotPtr,
      );

      if (attempts === 0) {
        throw new Error(
          "Αποτυχία κατασκευής Xor Filter (βεβαιώσου ότι τα κλειδιά είναι μοναδικά).",
        );
      }

      return new WasmXorFilter(xfPtr, count, bitsPerFingerprint, attempts);
    } finally {
      filterSetArenaOffset(savedOffset);
    }
  }

  /**
   * Κατασκευάζει Xor8 ή Xor16 Filter από λίστα UTF-8 strings (με αυτόματο deduplication).
   */
  static fromStrings(
    strings: Iterable<string>,
    bitsPerFingerprint: 8 | 16 = 8,
  ): WasmXorFilter {
    const unique = Array.from(new Set(strings));
    const count = unique.length;
    const xfPtr = xorCreate(count, bitsPerFingerprint);

    const savedOffset = filterGetArenaOffset();
    try {
      const blockLen = xorComputeBlockLen(count);
      const totalSlots = blockLen * 3;

      const hashes64Ptr = filterAllocAligned(Math.max(8, count * 8));
      const t2countPtr = filterAllocAligned(totalSlots * 4);
      const t2hashPtr = filterAllocAligned(totalSlots * 8);
      const queuePtr = filterAllocAligned(totalSlots * 4);
      const stackHPtr = filterAllocAligned(Math.max(8, count * 8));
      const stackSlotPtr = filterAllocAligned(Math.max(4, count * 4));

      for (let i = 0; i < count; i++) {
        const len = writeScratchUtf8(unique[i]);
        filterHashBytesToU64(strScratchPtr, len, hashes64Ptr + i * 8);
      }

      const attempts = xorBuildFromHashes64(
        xfPtr,
        hashes64Ptr,
        count,
        t2countPtr,
        t2hashPtr,
        queuePtr,
        stackHPtr,
        stackSlotPtr,
      );

      if (attempts === 0) {
        throw new Error("Αποτυχία Hypergraph Peeling στο Xor Filter.");
      }

      return new WasmXorFilter(xfPtr, count, bitsPerFingerprint, attempts);
    } finally {
      filterSetArenaOffset(savedOffset);
    }
  }

  hasInt(key: number): boolean {
    return xorContainsU32(this.ptr, key >>> 0) === 1;
  }

  hasString(key: string): boolean {
    const len = writeScratchUtf8(key);
    return xorContainsBytes(this.ptr, strScratchPtr, len) === 1;
  }

  containsBatchCount(keysPtr: number, count: number): number {
    return xorContainsBatchU32(this.ptr, keysPtr, count);
  }

  byteSize(): number {
    return xorByteSize(this.ptr);
  }

  bitsPerKey(): number {
    return this.numKeys > 0 ? (this.byteSize() * 8) / this.numKeys : 0;
  }
}
