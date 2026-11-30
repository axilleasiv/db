// Product Quantization & ADC Engine
// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let pqArena: ArrayBuffer = new ArrayBuffer(0);
let pqArenaPtr: usize = 0;
let pqArenaCap: i32 = 0;
let pqArenaOffset: i32 = 0;

export function pqInitArena(totalBytes: i32): u32 {
  const cap = (totalBytes + 15) & ~15;
  pqArena = new ArrayBuffer(cap);
  pqArenaPtr = changetype<usize>(pqArena);
  pqArenaCap = cap;
  pqArenaOffset = 0;
  return pqArenaPtr as u32;
}

export function pqResetArena(): void {
  pqArenaOffset = 0;
}

export function pqAllocAligned(byteLength: i32): u32 {
  const aligned = (byteLength + 15) & ~15;
  if (pqArenaOffset + aligned > pqArenaCap) {
    unreachable();
  }
  const ptr = pqArenaPtr + (pqArenaOffset as usize);
  memory.fill(ptr, 0, aligned as usize);
  pqArenaOffset += aligned;
  return ptr as u32;
}

// =====================================================================
// SIMD SQUARED EUCLIDEAN DISTANCE (f32x4) ΣΕ ΥΠΟ-ΔΙΑΝΥΣΜΑ
// =====================================================================

@inline
function l2SqSubvec(aPtr: usize, bPtr: usize, subDim: i32): f32 {
  let d: i32 = 0;
  const simdLimit: i32 = subDim & ~3;

  if (simdLimit > 0) {
    let acc: v128 = f32x4.splat(0.0);
    while (d < simdLimit) {
      const off: usize = (d as usize) << 2;
      const diff: v128 = f32x4.sub(v128.load(aPtr + off), v128.load(bPtr + off));
      acc = f32x4.add(acc, f32x4.mul(diff, diff));
      d += 4;
    }
    let sum: f32 =
      f32x4.extract_lane(acc, 0) +
      f32x4.extract_lane(acc, 1) +
      f32x4.extract_lane(acc, 2) +
      f32x4.extract_lane(acc, 3);

    while (d < subDim) {
      const off: usize = (d as usize) << 2;
      const diff: f32 = load<f32>(aPtr + off) - load<f32>(bPtr + off);
      sum += diff * diff;
      d++;
    }
    return sum;
  }

  let scalarSum: f32 = 0.0;
  while (d < subDim) {
    const off: usize = (d as usize) << 2;
    const diff: f32 = load<f32>(aPtr + off) - load<f32>(bPtr + off);
    scalarSum += diff * diff;
    d++;
  }
  return scalarSum;
}

// =====================================================================
// 1. ΕΚΠΑΙΔΕΥΣΗ SUBSPACE CODEBOOK (SIMD Lloyd's K-Means, K = 256)
// =====================================================================

/**
 * Εκπαιδεύει τα `kCentroids` (256) κεντροειδή του υποχώρου `subIdx`
 * πάνω σε `numTrain` διανύσματα διάστασης `dim`.
 */
export function pqTrainSubspace(
  trainVecsPtr: usize,
  numTrain: i32,
  dim: i32,
  subIdx: i32,
  subDim: i32,
  kCentroids: i32,
  iterations: i32,
  centroidsOutPtr: usize,
  sumsScratchPtr: usize,
  countsScratchPtr: usize
): void {
  if (numTrain <= 0) return;

  const subColOffset: i32 = subIdx * subDim;
  const subBytes: usize = (subDim as usize) << 2;

  // Ντετερμινιστική αρχικοποίηση κεντροειδών (Forgy spread πάνω στο δείγμα)
  for (let c: i32 = 0; c < kCentroids; c++) {
    const hash: u32 =
      ((c as u32) * 2654435761) ^ (((subIdx + 1) as u32) * 2246822519);
    const sampleIdx: i32 = ((hash >>> 1) as i32) % numTrain;

    const srcPtr: usize =
      trainVecsPtr + (((sampleIdx * dim + subColOffset) as usize) << 2);
    const dstPtr: usize =
      centroidsOutPtr + (((c * subDim) as usize) << 2);
    memory.copy(dstPtr, srcPtr, subBytes);
  }

  const totalSumsBytes: usize = ((kCentroids * subDim) as usize) << 2;
  const totalCountsBytes: usize = (kCentroids as usize) << 2;

  for (let iter: i32 = 0; iter < iterations; iter++) {
    memory.fill(sumsScratchPtr, 0, totalSumsBytes);
    memory.fill(countsScratchPtr, 0, totalCountsBytes);

    // Βήμα Ανάθεσης (Assignment Step με SIMD L2^2)
    for (let i: i32 = 0; i < numTrain; i++) {
      const vecSubPtr: usize =
        trainVecsPtr + (((i * dim + subColOffset) as usize) << 2);

      let bestK: i32 = 0;
      let bestDist: f32 = f32.MAX_VALUE;

      for (let c: i32 = 0; c < kCentroids; c++) {
        const centPtr: usize = centroidsOutPtr + (((c * subDim) as usize) << 2);
        const dist: f32 = l2SqSubvec(vecSubPtr, centPtr, subDim);
        if (dist < bestDist) {
          bestDist = dist;
          bestK = c;
        }
      }

      const cntOff: usize = (bestK as usize) << 2;
      store<i32>(countsScratchPtr + cntOff, load<i32>(countsScratchPtr + cntOff) + 1);

      const sumPtr: usize = sumsScratchPtr + (((bestK * subDim) as usize) << 2);
      for (let j: i32 = 0; j < subDim; j++) {
        const jOff: usize = (j as usize) << 2;
        store<f32>(
          sumPtr + jOff,
          load<f32>(sumPtr + jOff) + load<f32>(vecSubPtr + jOff)
        );
      }
    }

    // Βήμα Ενημέρωσης Κέντρων (Update Step)
    for (let c: i32 = 0; c < kCentroids; c++) {
      const cnt: i32 = load<i32>(countsScratchPtr + ((c as usize) << 2));
      if (cnt > 0) {
        const invCnt: f32 = (1.0 as f32) / (cnt as f32);
        const centPtr: usize = centroidsOutPtr + (((c * subDim) as usize) << 2);
        const sumPtr: usize = sumsScratchPtr + (((c * subDim) as usize) << 2);

        for (let j: i32 = 0; j < subDim; j++) {
          const jOff: usize = (j as usize) << 2;
          store<f32>(centPtr + jOff, load<f32>(sumPtr + jOff) * invCnt);
        }
      } else {
        // Αν κάποιο κεντροειδές μείνει άδειο, το επανατοποθετούμε σε πραγματικό δείγμα
        const fallbackIdx: i32 = (c * 97 + iter * 31) % numTrain;
        const srcPtr: usize =
          trainVecsPtr + (((fallbackIdx * dim + subColOffset) as usize) << 2);
        const centPtr: usize = centroidsOutPtr + (((c * subDim) as usize) << 2);
        memory.copy(centPtr, srcPtr, subBytes);
      }
    }
  }
}

// =====================================================================
// 2. ΚΩΔΙΚΟΠΟΙΗΣΗ (QUANTIZATION) & ΑΝΑΚΑΤΑΣΚΕΥΗ ΔΙΑΝΥΣΜΑΤΩΝ
// =====================================================================

/**
 * Συμπιέζει `count` διανύσματα f32 σε `count * numSubspaces` bytes (u8 κωδικούς).
 */
export function pqEncodeBatch(
  vecsPtr: usize,
  count: i32,
  dim: i32,
  numSubspaces: i32,
  kCentroids: i32,
  codebookPtr: usize,
  codesOutPtr: usize
): void {
  const subDim: i32 = dim / numSubspaces;
  const subCodebookFloats: i32 = kCentroids * subDim;

  for (let i: i32 = 0; i < count; i++) {
    const vecBase: usize = vecsPtr + (((i * dim) as usize) << 2);
    const codeRowPtr: usize = codesOutPtr + ((i * numSubspaces) as usize);

    for (let m: i32 = 0; m < numSubspaces; m++) {
      const vecSubPtr: usize = vecBase + (((m * subDim) as usize) << 2);
      const cbSubPtr: usize =
        codebookPtr + (((m * subCodebookFloats) as usize) << 2);

      let bestK: i32 = 0;
      let bestDist: f32 = f32.MAX_VALUE;

      for (let c: i32 = 0; c < kCentroids; c++) {
        const centPtr: usize = cbSubPtr + (((c * subDim) as usize) << 2);
        const dist: f32 = l2SqSubvec(vecSubPtr, centPtr, subDim);
        if (dist < bestDist) {
          bestDist = dist;
          bestK = c;
        }
      }

      store<u8>(codeRowPtr + (m as usize), bestK as u8);
    }
  }
}

/**
 * Αποκωδικοποιεί (ανακατασκευάζει προσεγγιστικά) ένα διάνυσμα από τους M u8 κωδικούς του.
 */
export function pqDecodeVector(
  codeRowPtr: usize,
  dim: i32,
  numSubspaces: i32,
  kCentroids: i32,
  codebookPtr: usize,
  outVecPtr: usize
): void {
  const subDim: i32 = dim / numSubspaces;
  const subBytes: usize = (subDim as usize) << 2;
  const subCodebookFloats: i32 = kCentroids * subDim;

  for (let m: i32 = 0; m < numSubspaces; m++) {
    const code: i32 = load<u8>(codeRowPtr + (m as usize)) as i32;
    const centPtr: usize =
      codebookPtr + ((((m * subCodebookFloats) + code * subDim) as usize) << 2);
    const dstPtr: usize = outVecPtr + (((m * subDim) as usize) << 2);
    memory.copy(dstPtr, centPtr, subBytes);
  }
}

// =====================================================================
// 3. ASYMMETRIC DISTANCE COMPUTATION (ADC LUT + TOP-K MAX-HEAP SCAN)
// =====================================================================

/**
 * Προϋπολογίζει τον πίνακα αποστάσεων LUT μεγέθους [numSubspaces x 256] floats
 * ανάμεσα στο ασυμπίεστο ερώτημα `queryPtr` και όλα τα κεντροειδή.
 */
export function pqComputeDistanceTable(
  queryPtr: usize,
  dim: i32,
  numSubspaces: i32,
  kCentroids: i32,
  codebookPtr: usize,
  distTablePtr: usize
): void {
  const subDim: i32 = dim / numSubspaces;
  const subCodebookFloats: i32 = kCentroids * subDim;

  for (let m: i32 = 0; m < numSubspaces; m++) {
    const qSubPtr: usize = queryPtr + (((m * subDim) as usize) << 2);
    const cbSubPtr: usize =
      codebookPtr + (((m * subCodebookFloats) as usize) << 2);
    const dtSubPtr: usize =
      distTablePtr + (((m * kCentroids) as usize) << 2);

    for (let c: i32 = 0; c < kCentroids; c++) {
      const centPtr: usize = cbSubPtr + (((c * subDim) as usize) << 2);
      const dSq: f32 = l2SqSubvec(qSubPtr, centPtr, subDim);
      store<f32>(dtSubPtr + ((c as usize) << 2), dSq);
    }
  }
}

@inline
function isWorseCandidate(dA: f32, idA: i32, dB: f32, idB: i32): bool {
  return dA != dB ? dA > dB : idA > idB;
}

function pushTopKHeap(
  id: i32,
  dist: f32,
  heapSize: i32,
  cap: i32,
  outIdsPtr: usize,
  outDistsPtr: usize
): i32 {
  if (heapSize < cap) {
    let idx: i32 = heapSize;
    const initOff: usize = (idx as usize) << 2;
    store<i32>(outIdsPtr + initOff, id);
    store<f32>(outDistsPtr + initOff, dist);

    while (idx > 0) {
      const parent: i32 = (idx - 1) >>> 1;
      const pOff: usize = (parent as usize) << 2;
      const iOff: usize = (idx as usize) << 2;
      const pDist: f32 = load<f32>(outDistsPtr + pOff);
      const pId: i32 = load<i32>(outIdsPtr + pOff);

      if (isWorseCandidate(dist, id, pDist, pId)) {
        store<f32>(outDistsPtr + iOff, pDist);
        store<i32>(outIdsPtr + iOff, pId);
        store<f32>(outDistsPtr + pOff, dist);
        store<i32>(outIdsPtr + pOff, id);
        idx = parent;
      } else {
        break;
      }
    }
    return heapSize + 1;
  }

  // Αντικατάσταση της ρίζας (χειρότερη/μεγαλύτερη απόσταση στα Top-K)
  store<f32>(outDistsPtr, dist);
  store<i32>(outIdsPtr, id);

  let idx: i32 = 0;
  while (true) {
    let worst: i32 = idx;
    const left: i32 = (idx << 1) + 1;
    const right: i32 = left + 1;

    if (left < heapSize) {
      const lOff: usize = (left as usize) << 2;
      const wOff: usize = (worst as usize) << 2;
      if (
        isWorseCandidate(
          load<f32>(outDistsPtr + lOff),
          load<i32>(outIdsPtr + lOff),
          load<f32>(outDistsPtr + wOff),
          load<i32>(outIdsPtr + wOff)
        )
      ) {
        worst = left;
      }
    }
    if (right < heapSize) {
      const rOff: usize = (right as usize) << 2;
      const wOff: usize = (worst as usize) << 2;
      if (
        isWorseCandidate(
          load<f32>(outDistsPtr + rOff),
          load<i32>(outIdsPtr + rOff),
          load<f32>(outDistsPtr + wOff),
          load<i32>(outIdsPtr + wOff)
        )
      ) {
        worst = right;
      }
    }
    if (worst == idx) break;

    const iOff: usize = (idx as usize) << 2;
    const wOff: usize = (worst as usize) << 2;
    const tmpD: f32 = load<f32>(outDistsPtr + iOff);
    const tmpId: i32 = load<i32>(outIdsPtr + iOff);

    store<f32>(outDistsPtr + iOff, load<f32>(outDistsPtr + wOff));
    store<i32>(outIdsPtr + iOff, load<i32>(outIdsPtr + wOff));
    store<f32>(outDistsPtr + wOff, tmpD);
    store<i32>(outIdsPtr + wOff, tmpId);
    idx = worst;
  }

  return heapSize;
}

/**
 * Σαρώνει `numVectors` συμπιεσμένους κωδικούς (256 κεντροειδή ανά υποχώρο)
 * με 4-way unrolled LUT lookups στην L1 Cache και επιστρέφει ταξινομημένα τα Top-K.
 */
export function pqSearchAdcTopK(
  codesPtr: usize,
  numVectors: i32,
  numSubspaces: i32,
  distTablePtr: usize,
  topK: i32,
  outIdsPtr: usize,
  outDistsPtr: usize
): i32 {
  if (numVectors <= 0 || topK <= 0) return 0;

  let heapSize: i32 = 0;
  const unrollLimit: i32 = numSubspaces & ~3;
  const subUsize: usize = numSubspaces as usize;

  for (let i: i32 = 0; i < numVectors; i++) {
    const rowPtr: usize = codesPtr + (i as usize) * subUsize;
    let sum: f32 = 0.0;
    let m: i32 = 0;

    // 4-way unrolled table lookups (K = 256 -> m * 256 == m << 8)
    while (m < unrollLimit) {
      const c0: i32 = load<u8>(rowPtr + (m as usize)) as i32;
      const c1: i32 = load<u8>(rowPtr + ((m + 1) as usize)) as i32;
      const c2: i32 = load<u8>(rowPtr + ((m + 2) as usize)) as i32;
      const c3: i32 = load<u8>(rowPtr + ((m + 3) as usize)) as i32;

      sum +=
        load<f32>(distTablePtr + ((((m << 8) + c0) as usize) << 2)) +
        load<f32>(distTablePtr + (((((m + 1) << 8) + c1) as usize) << 2)) +
        load<f32>(distTablePtr + (((((m + 2) << 8) + c2) as usize) << 2)) +
        load<f32>(distTablePtr + (((((m + 3) << 8) + c3) as usize) << 2));
      m += 4;
    }

    while (m < numSubspaces) {
      const c: i32 = load<u8>(rowPtr + (m as usize)) as i32;
      sum += load<f32>(distTablePtr + ((((m << 8) + c) as usize) << 2));
      m++;
    }

    if (heapSize < topK || sum < load<f32>(outDistsPtr)) {
      heapSize = pushTopKHeap(i, sum, heapSize, topK, outIdsPtr, outDistsPtr);
    }
  }

  // Ταξινόμηση αποτελεσμάτων κατά αύξουσα απόσταση (dist ASC, id ASC)
  for (let i: i32 = 1; i < heapSize; i++) {
    const iOff: usize = (i as usize) << 2;
    const curD: f32 = load<f32>(outDistsPtr + iOff);
    const curId: i32 = load<i32>(outIdsPtr + iOff);
    let j: i32 = i - 1;

    while (j >= 0) {
      const jOff: usize = (j as usize) << 2;
      const pD: f32 = load<f32>(outDistsPtr + jOff);
      const pId: i32 = load<i32>(outIdsPtr + jOff);

      if (curD < pD || (curD == pD && curId < pId)) {
        const nextOff: usize = ((j + 1) as usize) << 2;
        store<f32>(outDistsPtr + nextOff, pD);
        store<i32>(outIdsPtr + nextOff, pId);
        j--;
      } else {
        break;
      }
    }
    const insOff: usize = ((j + 1) as usize) << 2;
    store<f32>(outDistsPtr + insOff, curD);
    store<i32>(outIdsPtr + insOff, curId);
  }

  return heapSize;
}
