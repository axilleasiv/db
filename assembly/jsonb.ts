// JSONB Path Extractor & Columnar Engine
// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let jsonbArena: ArrayBuffer = new ArrayBuffer(0);
let jsonbArenaPtr: usize = 0;
let jsonbArenaCap: i32 = 0;
let jsonbArenaOffset: i32 = 0;

export const JSONB_NULL: u8 = 0;
export const JSONB_FALSE: u8 = 1;
export const JSONB_TRUE: u8 = 2;
export const JSONB_FLOAT64: u8 = 3;
export const JSONB_STRING: u8 = 4;
export const JSONB_ARRAY: u8 = 5;
export const JSONB_OBJECT: u8 = 6;

const STEP_OBJECT_KEY: i32 = 0;
const STEP_ARRAY_INDEX: i32 = 1;

export function jsonbInitArena(totalBytes: i32): u32 {
  const cap: i32 = (totalBytes + 15) & ~15;
  jsonbArena = new ArrayBuffer(cap);
  jsonbArenaPtr = changetype<usize>(jsonbArena);
  jsonbArenaCap = cap;
  jsonbArenaOffset = 0;
  return jsonbArenaPtr as u32;
}

export function jsonbResetArena(): void {
  jsonbArenaOffset = 0;
}

export function jsonbAllocAligned(byteLength: i32): u32 {
  const aligned: i32 = (byteLength + 15) & ~15;
  if (jsonbArenaOffset + aligned > jsonbArenaCap) {
    unreachable();
  }
  const ptr: usize = jsonbArenaPtr + (jsonbArenaOffset as usize);
  memory.fill(ptr, 0, aligned as usize);
  jsonbArenaOffset += aligned;
  return ptr as u32;
}

// =====================================================================
// ΣΥΓΚΡΙΣΗ UTF-8 ΚΛΕΙΔΙΩΝ ΙΣΟΥ ΜΗΚΟΥΣ (Word-Accelerated)
// =====================================================================

@inline
function compareSameLenBytes(ptrA: usize, ptrB: usize, len: i32): i32 {
  for (let i: i32 = 0; i < len; i++) {
    const off: usize = i as usize;
    const a: i32 = load<u8>(ptrA + off) as i32;
    const b: i32 = load<u8>(ptrB + off) as i32;
    if (a != b) return a - b;
  }
  return 0;
}

@inline
function bytesEqualFast(ptrA: usize, ptrB: usize, len: i32): bool {
  let i: i32 = 0;
  const wordLimit: i32 = len & ~3;
  while (i < wordLimit) {
    const off: usize = i as usize;
    if (load<u32>(ptrA + off) != load<u32>(ptrB + off)) return false;
    i += 4;
  }
  while (i < len) {
    const off: usize = i as usize;
    if (load<u8>(ptrA + off) != load<u8>(ptrB + off)) return false;
    i++;
  }
  return true;
}

// =====================================================================
// 1. O(log K) & O(1) PATH NAVIGATION KERNEL
//    Δομή Compiled Path (`pathProgPtr`):
//      [0]: stepCount (i32)
//      [4 + s * 12]: [stepKind: i32, keyOffOrIdx: i32, keyByteLen: i32]
// =====================================================================

@inline
function navigatePathInternal(docPtr: usize, pathProgPtr: usize): usize {
  const stepCount: i32 = load<i32>(pathProgPtr);
  let curPtr: usize = docPtr;

  for (let s: i32 = 0; s < stepCount; s++) {
    const stepPtr: usize = pathProgPtr + 4 + ((s * 12) as usize);
    const stepKind: i32 = load<i32>(stepPtr);
    const nodeTag: u8 = load<u8>(curPtr);

    if (stepKind == STEP_OBJECT_KEY) {
      if (nodeTag != JSONB_OBJECT) return 0;

      const keyCount: i32 = load<u32>(curPtr + 4) as i32;
      if (keyCount <= 0) return 0;

      const targetKeyPtr: usize = pathProgPtr + (load<i32>(stepPtr + 4) as usize);
      const targetLen: i32 = load<i32>(stepPtr + 8);
      const dirBase: usize = curPtr + 8;

      // PostgreSQL-style Binary Search πάνω σε (keyLen, utf8Bytes)
      let lo: i32 = 0;
      let hi: i32 = keyCount - 1;
      let nextPtr: usize = 0;

      while (lo <= hi) {
        const mid: i32 = (lo + hi) >>> 1;
        const entryPtr: usize = dirBase + ((mid * 12) as usize);
        const eLen: i32 = load<u32>(entryPtr + 4) as i32;

        let cmp: i32 = eLen - targetLen;
        if (cmp == 0) {
          const eKeyPtr: usize = curPtr + (load<u32>(entryPtr) as usize);
          cmp = compareSameLenBytes(eKeyPtr, targetKeyPtr, targetLen);
        }

        if (cmp < 0) {
          lo = mid + 1;
        } else if (cmp > 0) {
          hi = mid - 1;
        } else {
          const valOff: usize = load<u32>(entryPtr + 8) as usize;
          nextPtr = curPtr + valOff;
          break;
        }
      }

      if (nextPtr == 0) return 0;
      curPtr = nextPtr;
    } else {
      // STEP_ARRAY_INDEX -> O(1) άμεσο άλμα μέσω του πίνακα offsets!
      if (nodeTag != JSONB_ARRAY) return 0;

      const elemCount: i32 = load<u32>(curPtr + 4) as i32;
      const rawIdx: i32 = load<i32>(stepPtr + 4);
      // Υποστήριξη αρνητικών δεικτών (π.χ. -1 = τελευταίο στοιχείο, όπως στην PostgreSQL!)
      const actualIdx: i32 = rawIdx < 0 ? elemCount + rawIdx : rawIdx;

      if (actualIdx < 0 || actualIdx >= elemCount) return 0;

      const valOff: usize = load<u32>(curPtr + 8 + ((actualIdx as usize) << 2)) as usize;
      curPtr = curPtr + valOff;
    }
  }

  return curPtr;
}

/**
 * Εντοπίζει τον κόμβο στη διαδρομή `pathProgPtr` μέσα στο έγγραφο `docPtr`.
 * Επιστρέφει το σχετικό offset από την αρχή του εγγράφου (ή -1 αν δεν βρεθεί)
 * και γράφει στο `outMetaPtr` (24 bytes):
 *   [0]: tag (i32), [4]: lenOrCount (i32), [8]: f64Val (f64), [16]: payloadAbsPtr (u32)
 */
export function jsonbExtractPath(
  docPtr: usize,
  pathProgPtr: usize,
  outMetaPtr: usize
): i32 {
  const targetPtr: usize = navigatePathInternal(docPtr, pathProgPtr);
  if (targetPtr == 0) {
    store<i32>(outMetaPtr, -1);
    return -1;
  }

  const tag: u8 = load<u8>(targetPtr);
  store<i32>(outMetaPtr, tag as i32);

  if (tag == JSONB_FLOAT64) {
    store<i32>(outMetaPtr + 4, 8);
    store<f64>(outMetaPtr + 8, load<f64>(targetPtr + 1));
    store<u32>(outMetaPtr + 16, (targetPtr + 1) as u32);
  } else if (tag == JSONB_STRING) {
    const sLen: i32 = load<u32>(targetPtr + 1) as i32;
    store<i32>(outMetaPtr + 4, sLen);
    store<f64>(outMetaPtr + 8, 0.0);
    store<u32>(outMetaPtr + 16, (targetPtr + 5) as u32);
  } else if (tag == JSONB_ARRAY || tag == JSONB_OBJECT) {
    store<i32>(outMetaPtr + 4, load<u32>(targetPtr + 4) as i32);
    store<f64>(outMetaPtr + 8, 0.0);
    store<u32>(outMetaPtr + 16, targetPtr as u32);
  } else {
    store<i32>(outMetaPtr + 4, 0);
    store<f64>(outMetaPtr + 8, tag == JSONB_TRUE ? 1.0 : 0.0);
    store<u32>(outMetaPtr + 16, targetPtr as u32);
  }

  return (targetPtr - docPtr) as i32;
}

// =====================================================================
// 2. COLUMNAR BATCH SCAN & AGGREGATION ΠΑΝΩ ΣΕ ΣΤΗΛΗ JSONB
//    Format στήλης (`colStreamPtr`): επαναλαμβανόμενα [docByteLen: u32][jsonbBytes...]
// =====================================================================

/**
 * Εκτελεί ερώτημα τύπου:
 *   SELECT COUNT(*), SUM(doc->metricPath)
 *   FROM table
 *   WHERE doc->>filterPath = expectedString
 * εξ ολοκλήρου μέσα στο Wasm χωρίς καμία δέσμευση μνήμης!
 * Γράφει το `SUM` (f64) στο `outSumPtr` και επιστρέφει το `COUNT(*)` (i32).
 */
export function jsonbFilterStringAndSumBatch(
  colStreamPtr: usize,
  numDocs: i32,
  filterPathPtr: usize,
  expectedStrPtr: usize,
  expectedStrLen: i32,
  metricPathPtr: usize,
  outSumPtr: usize
): i32 {
  let cursor: usize = colStreamPtr;
  let matchCount: i32 = 0;
  let totalSum: f64 = 0.0;

  for (let i: i32 = 0; i < numDocs; i++) {
    const docLen: usize = load<u32>(cursor) as usize;
    const docPtr: usize = cursor + 4;

    const filterNode: usize = navigatePathInternal(docPtr, filterPathPtr);
    if (filterNode != 0 && load<u8>(filterNode) == JSONB_STRING) {
      const sLen: i32 = load<u32>(filterNode + 1) as i32;
      if (
        sLen == expectedStrLen &&
        bytesEqualFast(filterNode + 5, expectedStrPtr, expectedStrLen)
      ) {
        matchCount++;
        const metricNode: usize = navigatePathInternal(docPtr, metricPathPtr);
        if (metricNode != 0 && load<u8>(metricNode) == JSONB_FLOAT64) {
          totalSum += load<f64>(metricNode + 1);
        }
      }
    }

    cursor = docPtr + docLen;
  }

  store<f64>(outSumPtr, totalSum);
  return matchCount;
}
