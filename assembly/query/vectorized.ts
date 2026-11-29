// Global buffers (GC roots) στη linear memory του Wasm
let buildKeysBuf: ArrayBuffer = new ArrayBuffer(0);
let buildValsBuf: ArrayBuffer = new ArrayBuffer(0);
let probeKeysBuf: ArrayBuffer = new ArrayBuffer(0);
let probeAmountsBuf: ArrayBuffer = new ArrayBuffer(0);
let selVecBuf: ArrayBuffer = new ArrayBuffer(0);

// Hash Table (Open Addressing / Linear Probing) & GroupBy Accumulators
let htKeysBuf: ArrayBuffer = new ArrayBuffer(0);
let htValsBuf: ArrayBuffer = new ArrayBuffer(0);
let groupSumsBuf: ArrayBuffer = new ArrayBuffer(0);
let groupCountsBuf: ArrayBuffer = new ArrayBuffer(0);

let buildKeysPtr: usize = 0;
let buildValsPtr: usize = 0;
let probeKeysPtr: usize = 0;
let probeAmountsPtr: usize = 0;
let selVecPtr: usize = 0;
let htKeysPtr: usize = 0;
let htValsPtr: usize = 0;
let groupSumsPtr: usize = 0;
let groupCountsPtr: usize = 0;

const EMPTY_KEY: i32 = -2147483648; // Sentinel για κενή θέση στο Hash Table

/**
 * Δεσμεύει μόνιμους columnar buffers στη linear memory του Wasm.
 * Επιστρέφει [buildKeysPtr, buildValsPtr, probeKeysPtr, probeAmountsPtr, selVecPtr, groupSumsPtr, groupCountsPtr].
 */
export function vecInitBuffers(
  maxBuildRows: i32,
  maxProbeRows: i32,
  htCapacity: i32,
  maxGroups: i32,
): Uint32Array {
  buildKeysBuf = new ArrayBuffer(maxBuildRows * 4);
  buildValsBuf = new ArrayBuffer(maxBuildRows * 4);
  probeKeysBuf = new ArrayBuffer(maxProbeRows * 4);
  probeAmountsBuf = new ArrayBuffer(maxProbeRows * 8);
  selVecBuf = new ArrayBuffer(maxProbeRows * 4);

  htKeysBuf = new ArrayBuffer(htCapacity * 4);
  htValsBuf = new ArrayBuffer(htCapacity * 4);
  groupSumsBuf = new ArrayBuffer(maxGroups * 8);
  groupCountsBuf = new ArrayBuffer(maxGroups * 4);

  buildKeysPtr = changetype<usize>(buildKeysBuf);
  buildValsPtr = changetype<usize>(buildValsBuf);
  probeKeysPtr = changetype<usize>(probeKeysBuf);
  probeAmountsPtr = changetype<usize>(probeAmountsBuf);
  selVecPtr = changetype<usize>(selVecBuf);
  htKeysPtr = changetype<usize>(htKeysBuf);
  htValsPtr = changetype<usize>(htValsBuf);
  groupSumsPtr = changetype<usize>(groupSumsBuf);
  groupCountsPtr = changetype<usize>(groupCountsBuf);

  const ptrs = new Uint32Array(7);
  ptrs[0] = buildKeysPtr as u32;
  ptrs[1] = buildValsPtr as u32;
  ptrs[2] = probeKeysPtr as u32;
  ptrs[3] = probeAmountsPtr as u32;
  ptrs[4] = selVecPtr as u32;
  ptrs[5] = groupSumsPtr as u32;
  ptrs[6] = groupCountsPtr as u32;
  return ptrs;
}

/**
 * 1. Vectorized Filter (Late Materialization):
 * Σαρώνει τη στήλη `probeAmounts` (f64) και γράφει στο `selVec` (i32)
 * μόνο τα row indices όπου `amount >= minAmount`.
 * Επιστρέφει το πλήθος γραμμών που πέρασαν (`selCount`).
 */
export function vecFilterProbeGte(rowCount: i32, minAmount: f64): i32 {
  let outCount: i32 = 0;
  for (let i: i32 = 0; i < rowCount; i++) {
    const val = load<f64>(probeAmountsPtr + ((<usize>i) << 3));
    if (val >= minAmount) {
      store<i32>(selVecPtr + ((<usize>outCount) << 2), i);
      outCount++;
    }
  }
  return outCount;
}

/**
 * 2. Build Phase του Vectorized Hash Table (Open Addressing, Power-of-2 Capacity):
 * Αντιστοιχίζει `buildKey` (π.χ. userId) -> `buildVal` (π.χ. cityId).
 */
export function vecBuildHashTable(buildRows: i32, htCapacity: i32): void {
  const mask = htCapacity - 1;
  // Αρχικοποίηση όλων των θέσεων με EMPTY_KEY
  for (let i: i32 = 0; i < htCapacity; i++) {
    store<i32>(htKeysPtr + ((<usize>i) << 2), EMPTY_KEY);
  }

  for (let i: i32 = 0; i < buildRows; i++) {
    const key = load<i32>(buildKeysPtr + ((<usize>i) << 2));
    const val = load<i32>(buildValsPtr + ((<usize>i) << 2));

    // Knuth multiplicative hash για 32-bit ακεραίους
    let slot = (<i32>(<u32>key * 2654435761)) & mask;
    while (true) {
      const existing = load<i32>(htKeysPtr + ((<usize>slot) << 2));
      if (existing == EMPTY_KEY || existing == key) {
        store<i32>(htKeysPtr + ((<usize>slot) << 2), key);
        store<i32>(htValsPtr + ((<usize>slot) << 2), val);
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
}

/**
 * 3. Fused Probe HashJoin + HashAggregate (GROUP BY cityId -> COUNT, SUM(amount)):
 * Διαβάζει ΜΟΝΟ τα `selCount` indices από το Selection Vector (`selVec`),
 * βρίσκει το `cityId` από το Wasm Hash Table και αθροίζει κατευθείαν στα `groupSums` / `groupCounts`!
 * Επιστρέφει πόσες γραμμές έκαναν επιτυχές Join.
 */
export function vecProbeJoinAndAggregate(
  selCount: i32,
  htCapacity: i32,
  maxGroups: i32,
): i32 {
  const mask = htCapacity - 1;
  memory.fill(groupSumsPtr, 0, <usize>(maxGroups * 8));
  memory.fill(groupCountsPtr, 0, <usize>(maxGroups * 4));

  let joinedCount: i32 = 0;

  for (let s: i32 = 0; s < selCount; s++) {
    const rowIdx = load<i32>(selVecPtr + ((<usize>s) << 2));
    const userId = load<i32>(probeKeysPtr + ((<usize>rowIdx) << 2));

    // Probe στο Open-Addressing Hash Table
    let slot = (<i32>(<u32>userId * 2654435761)) & mask;
    while (true) {
      const k = load<i32>(htKeysPtr + ((<usize>slot) << 2));
      if (k == EMPTY_KEY) break; // Δεν βρέθηκε ταίριασμα
      if (k == userId) {
        const cityId = load<i32>(htValsPtr + ((<usize>slot) << 2));
        if (cityId >= 0 && cityId < maxGroups) {
          const amount = load<f64>(probeAmountsPtr + ((<usize>rowIdx) << 3));

          const sumAddr = groupSumsPtr + ((<usize>cityId) << 3);
          store<f64>(sumAddr, load<f64>(sumAddr) + amount);

          const cntAddr = groupCountsPtr + ((<usize>cityId) << 2);
          store<i32>(cntAddr, load<i32>(cntAddr) + 1);

          joinedCount++;
        }
        break;
      }
      slot = (slot + 1) & mask;
    }
  }

  return joinedCount;
}
