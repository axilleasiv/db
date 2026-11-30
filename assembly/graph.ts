// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let graphArena: ArrayBuffer = new ArrayBuffer(0);
let graphArenaPtr: usize = 0;
let graphArenaCap: i32 = 0;
let graphArenaOffset: i32 = 0;

export function graphInitArena(totalBytes: i32): u32 {
  const cap = (totalBytes + 15) & ~15;
  graphArena = new ArrayBuffer(cap);
  graphArenaPtr = changetype<usize>(graphArena);
  graphArenaCap = cap;
  graphArenaOffset = 0;
  return graphArenaPtr as u32;
}

export function graphResetArena(): void {
  graphArenaOffset = 0;
}

export function graphAllocAligned(byteLength: i32): u32 {
  const aligned = (byteLength + 15) & ~15;
  if (graphArenaOffset + aligned > graphArenaCap) {
    unreachable();
  }
  const ptr = graphArenaPtr + <usize>graphArenaOffset;
  memory.fill(ptr, 0, <usize>aligned);
  graphArenaOffset += aligned;
  return ptr as u32;
}

// =====================================================================
// 1. ΚΑΤΑΣΚΕΥΗ COMPRESSED SPARSE ROW (CSR) ΣΕ O(V + E)
// =====================================================================

/**
 * Μετατρέπει δύο επίπεδους πίνακες ακμών (srcEdges, dstEdges) σε δομή CSR:
 * - rowOffsets: μέγεθος (numVertices + 1) * 4 bytes
 * - colIndices: μέγεθος numEdges * 4 bytes
 */
export function graphBuildCsr(
  numVertices: i32,
  numEdges: i32,
  srcEdgesPtr: usize,
  dstEdgesPtr: usize,
  rowOffsetsPtr: usize,
  colIndicesPtr: usize,
  cursorScratchPtr: usize,
): void {
  // 1. Μηδενισμός του rowOffsets (V + 1 στοιχεία)
  memory.fill(rowOffsetsPtr, 0, <usize>((numVertices + 1) << 2));

  // 2. Καταμέτρηση εξερχόμενου βαθμού (out-degree) κάθε κορυφής u στη θέση u + 1
  for (let e: i32 = 0; e < numEdges; e++) {
    const u: i32 = load<i32>(srcEdgesPtr + ((<usize>e) << 2));
    const off: usize = (<usize>(u + 1)) << 2;
    store<i32>(rowOffsetsPtr + off, load<i32>(rowOffsetsPtr + off) + 1);
  }

  // 3. Αθροιστικό πρόθεμα (Prefix Sum) ώστε το rowOffsets[u] να δείχνει την αρχή της λίστας του u
  for (let u: i32 = 0; u < numVertices; u++) {
    const curOff: usize = (<usize>u) << 2;
    const nextOff: usize = (<usize>(u + 1)) << 2;
    store<i32>(
      rowOffsetsPtr + nextOff,
      load<i32>(rowOffsetsPtr + nextOff) + load<i32>(rowOffsetsPtr + curOff),
    );
  }

  // 4. Αντιγραφή των αρχικών offsets στο scratch cursor
  memory.copy(cursorScratchPtr, rowOffsetsPtr, <usize>(numVertices << 2));

  // 5. Τοποθέτηση των προορισμών (dst) σειριακά στον πίνακα colIndices
  for (let e: i32 = 0; e < numEdges; e++) {
    const offE: usize = (<usize>e) << 2;
    const u: i32 = load<i32>(srcEdgesPtr + offE);
    const v: i32 = load<i32>(dstEdgesPtr + offE);

    const uOff: usize = (<usize>u) << 2;
    const pos: i32 = load<i32>(cursorScratchPtr + uOff);
    store<i32>(cursorScratchPtr + uOff, pos + 1);
    store<i32>(colIndicesPtr + ((<usize>pos) << 2), v);
  }
}

// =====================================================================
// 2. SHORTEST PATH (BFS) & K-HOP REACHABILITY ΠΑΝΩ ΣΤΟ CSR
// =====================================================================

/**
 * Εκτελεί Breadth-First Search (BFS) από το `source`.
 * - Αν `target >= 0`, σταματά μόλις βρει το `target` (early exit) και επιστρέφει την απόσταση (ή -1).
 * - Αν `target < 0`, εξερευνά όλη τη συνεκτική συνιστώσα και επιστρέφει το πλήθος επισκέψεων.
 */
export function graphBfsShortestPath(
  numVertices: i32,
  rowOffsetsPtr: usize,
  colIndicesPtr: usize,
  source: i32,
  target: i32,
  distPtr: usize,
  parentPtr: usize,
  queuePtr: usize,
): i32 {
  if (source < 0 || source >= numVertices) return -1;
  if (source == target) {
    store<i32>(distPtr + ((<usize>source) << 2), 0);
    store<i32>(parentPtr + ((<usize>source) << 2), -1);
    return 0;
  }

  const byteLen: usize = (<usize>numVertices) << 2;
  // 0xFF σε κάθε byte ισοδυναμεί με -1 σε προσημασμένο i32 (two's complement)
  memory.fill(distPtr, 0xff, byteLen);
  memory.fill(parentPtr, 0xff, byteLen);

  store<i32>(distPtr + ((<usize>source) << 2), 0);
  store<i32>(queuePtr, source);

  let head: i32 = 0;
  let tail: i32 = 1;

  while (head < tail) {
    const u: i32 = load<i32>(queuePtr + ((<usize>head) << 2));
    head++;

    const uDist: i32 = load<i32>(distPtr + ((<usize>u) << 2));
    const nextDist: i32 = uDist + 1;

    const startEdge: i32 = load<i32>(rowOffsetsPtr + ((<usize>u) << 2));
    const endEdge: i32 = load<i32>(rowOffsetsPtr + ((<usize>(u + 1)) << 2));

    for (let e: i32 = startEdge; e < endEdge; e++) {
      const v: i32 = load<i32>(colIndicesPtr + ((<usize>e) << 2));
      const vOff: usize = (<usize>v) << 2;

      if (load<i32>(distPtr + vOff) == -1) {
        store<i32>(distPtr + vOff, nextDist);
        store<i32>(parentPtr + vOff, u);

        if (v == target) {
          return nextDist;
        }

        store<i32>(queuePtr + ((<usize>tail) << 2), v);
        tail++;
      }
    }
  }

  return target >= 0 ? -1 : tail;
}

/**
 * Ανακατασκευάζει το συντομότερο μονοπάτι [source, ..., target] στο `outPathPtr`.
 * Επιστρέφει το πλήθος των κόμβων του μονοπατιού (ή 0 αν δεν υπάρχει μονοπάτι).
 */
export function graphReconstructPath(
  source: i32,
  target: i32,
  parentPtr: usize,
  outPathPtr: usize,
  maxLen: i32,
): i32 {
  if (source == target) {
    store<i32>(outPathPtr, source);
    return 1;
  }

  let cur: i32 = target;
  let len: i32 = 0;

  while (cur != -1 && len < maxLen) {
    store<i32>(outPathPtr + ((<usize>len) << 2), cur);
    len++;
    if (cur == source) break;
    cur = load<i32>(parentPtr + ((<usize>cur) << 2));
  }

  if (len == 0 || load<i32>(outPathPtr + ((<usize>(len - 1)) << 2)) != source) {
    return 0;
  }

  // Αναστροφή in-place ώστε να ξεκινά από το source
  let lo: i32 = 0;
  let hi: i32 = len - 1;
  while (lo < hi) {
    const offLo: usize = (<usize>lo) << 2;
    const offHi: usize = (<usize>hi) << 2;
    const tmp: i32 = load<i32>(outPathPtr + offLo);
    store<i32>(outPathPtr + offLo, load<i32>(outPathPtr + offHi));
    store<i32>(outPathPtr + offHi, tmp);
    lo++;
    hi--;
  }

  return len;
}

/**
 * Υπολογίζει πόσοι μοναδικοί κόμβοι (εκτός του source) είναι προσβάσιμοι
 * σε απόσταση 1..maxDepth βημάτων (π.χ. "φίλοι φίλων" / fraud ring expansion).
 */
export function graphKHopCount(
  numVertices: i32,
  rowOffsetsPtr: usize,
  colIndicesPtr: usize,
  source: i32,
  maxDepth: i32,
  distPtr: usize,
  queuePtr: usize,
): i32 {
  if (source < 0 || source >= numVertices || maxDepth <= 0) return 0;

  memory.fill(distPtr, 0xff, (<usize>numVertices) << 2);
  store<i32>(distPtr + ((<usize>source) << 2), 0);
  store<i32>(queuePtr, source);

  let head: i32 = 0;
  let tail: i32 = 1;

  while (head < tail) {
    const u: i32 = load<i32>(queuePtr + ((<usize>head) << 2));
    head++;

    const d: i32 = load<i32>(distPtr + ((<usize>u) << 2));
    if (d >= maxDepth) continue;

    const startEdge: i32 = load<i32>(rowOffsetsPtr + ((<usize>u) << 2));
    const endEdge: i32 = load<i32>(rowOffsetsPtr + ((<usize>(u + 1)) << 2));

    for (let e: i32 = startEdge; e < endEdge; e++) {
      const v: i32 = load<i32>(colIndicesPtr + ((<usize>e) << 2));
      const vOff: usize = (<usize>v) << 2;
      if (load<i32>(distPtr + vOff) == -1) {
        store<i32>(distPtr + vOff, d + 1);
        store<i32>(queuePtr + ((<usize>tail) << 2), v);
        tail++;
      }
    }
  }

  return tail - 1;
}

// =====================================================================
// 3. ITERATIVE PAGERANK ΜΕ SIMD f64x2 CONVERGENCE & DANGLING NODES
// =====================================================================

/**
 * Εκτελεί τον αλγόριθμο PageRank πάνω στη δομή CSR.
 * - Χειρίζεται πλήρως τους dangling κόμβους (outDegree == 0) ώστε Σ(ranks) == 1.0.
 * - Εφαρμόζει τον παράγοντα απόσβεσης (damping) και μετρά το L1 σφάλμα σύγκλισης
 *   με 128-bit SIMD εντολές (`f64x2`).
 * Επιστρέφει το πλήθος των επαναλήψεων που χρειάστηκαν μέχρι τη σύγκλιση.
 */
export function graphPageRank(
  numVertices: i32,
  rowOffsetsPtr: usize,
  colIndicesPtr: usize,
  damping: f64,
  maxIterations: i32,
  tolerance: f64,
  ranksPtr: usize,
  nextRanksPtr: usize,
): i32 {
  if (numVertices <= 0) return 0;

  const invN: f64 = 1.0 / <f64>numVertices;
  const simdLimit: i32 = numVertices & ~1;

  // Αρχικοποίηση όλων των κορυφών με ομοιόμορφη πιθανότητα 1 / V μέσω SIMD
  const initVec: v128 = f64x2.splat(invN);
  let idx: i32 = 0;
  while (idx < simdLimit) {
    v128.store(ranksPtr + ((<usize>idx) << 3), initVec);
    idx += 2;
  }
  if (idx < numVertices) {
    store<f64>(ranksPtr + ((<usize>idx) << 3), invN);
  }

  const dampVec: v128 = f64x2.splat(damping);
  const byteLenF64: usize = (<usize>numVertices) << 3;

  for (let iter: i32 = 0; iter < maxIterations; iter++) {
    memory.fill(nextRanksPtr, 0, byteLenF64);
    let danglingSum: f64 = 0.0;

    // Βήμα Α: Push των συνεισφορών κατά μήκος του σειριακού colIndices
    for (let u: i32 = 0; u < numVertices; u++) {
      const startEdge: i32 = load<i32>(rowOffsetsPtr + ((<usize>u) << 2));
      const endEdge: i32 = load<i32>(rowOffsetsPtr + ((<usize>(u + 1)) << 2));
      const deg: i32 = endEdge - startEdge;
      const rU: f64 = load<f64>(ranksPtr + ((<usize>u) << 3));

      if (deg == 0) {
        danglingSum += rU;
      } else {
        const contrib: f64 = rU / <f64>deg;
        for (let e: i32 = startEdge; e < endEdge; e++) {
          const v: i32 = load<i32>(colIndicesPtr + ((<usize>e) << 2));
          const vOff: usize = (<usize>v) << 3;
          store<f64>(
            nextRanksPtr + vOff,
            load<f64>(nextRanksPtr + vOff) + contrib,
          );
        }
      }
    }

    // Βήμα Β: SIMD f64x2 ενημέρωση νέων βαθμολογιών + υπολογισμός L1 diff
    const baseScore: f64 = (1.0 - damping + damping * danglingSum) * invN;
    const baseVec: v128 = f64x2.splat(baseScore);
    let diffAcc: v128 = f64x2.splat(0.0);

    let v: i32 = 0;
    while (v < simdLimit) {
      const off: usize = (<usize>v) << 3;
      const oldVec: v128 = v128.load(ranksPtr + off);
      const sumVec: v128 = v128.load(nextRanksPtr + off);

      const newVec: v128 = f64x2.add(baseVec, f64x2.mul(dampVec, sumVec));
      v128.store(ranksPtr + off, newVec);

      diffAcc = f64x2.add(diffAcc, f64x2.abs(f64x2.sub(newVec, oldVec)));
      v += 2;
    }

    let l1Diff: f64 =
      f64x2.extract_lane(diffAcc, 0) + f64x2.extract_lane(diffAcc, 1);

    if (v < numVertices) {
      const off: usize = (<usize>v) << 3;
      const oldVal: f64 = load<f64>(ranksPtr + off);
      const newVal: f64 = baseScore + damping * load<f64>(nextRanksPtr + off);
      store<f64>(ranksPtr + off, newVal);
      l1Diff += Math.abs(newVal - oldVal);
    }

    if (l1Diff < tolerance) {
      return iter + 1;
    }
  }

  return maxIterations;
}
