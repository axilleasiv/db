/**
 * Υπολογίζει το Cosine Similarity μεταξύ δύο διανυσμάτων ίσου μήκους:
 * cos(θ) = (A · B) / (||A|| * ||B||)
 * Επιστρέφει τιμή από -1.0 (αντίθετα) έως 1.0 (ταυτόσημα).
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): f32 {
  const len = a.length;
  if (len == 0 || len != b.length) return 0.0 as f32;

  let dot: f32 = 0.0;
  let normA: f32 = 0.0;
  let normB: f32 = 0.0;

  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  const denom = Mathf.sqrt(normA) * Mathf.sqrt(normB);
  if (denom == 0.0) return 0.0 as f32;

  return dot / denom;
}

/**
 * Μαζικός υπολογισμός Cosine Similarity (1 κλήση Wasm για N διανύσματα).
 * @param query      Το διάνυσμα αναζήτησης (μήκος = dim)
 * @param flatMatrix Όλα τα διανύσματα της βάσης συνεχόμενα (μήκος = N * dim)
 * @param dim        Ο αριθμός διαστάσεων κάθε διανύσματος (π.χ. 4, 768, 1536)
 * @returns Float32Array μήκους N με το score κάθε διανύσματος
 */
export function batchCosineSimilarity(
  query: Float32Array,
  flatMatrix: Float32Array,
  dim: i32,
): Float32Array {
  if (dim <= 0 || query.length != dim) return new Float32Array(0);

  const count = flatMatrix.length / dim;
  const scores = new Float32Array(count);

  // Προ-υπολογίζουμε το μέτρο (norm) του query μία μόνο φορά
  let queryNormSq: f32 = 0.0;
  for (let d = 0; d < dim; d++) {
    const q = query[d];
    queryNormSq += q * q;
  }
  const queryNorm = Mathf.sqrt(queryNormSq);
  if (queryNorm == 0.0) return scores;

  // Υπολογισμός ομοιότητας για κάθε διάνυσμα i στον επίπεδο πίνακα
  for (let i = 0; i < count; i++) {
    const offset = i * dim;
    let dot: f32 = 0.0;
    let vecNormSq: f32 = 0.0;

    for (let d = 0; d < dim; d++) {
      const v = flatMatrix[offset + d];
      dot += query[d] * v;
      vecNormSq += v * v;
    }

    const denom = queryNorm * Mathf.sqrt(vecNormSq);
    scores[i] = denom == 0.0 ? (0.0 as f32) : dot / denom;
  }

  return scores;
}

// =====================================================================
// Zero-Copy + Wasm SIMD (v128 / f32x4) Engine
// =====================================================================

// Οι global αναφορές κρατούν τα buffers ζωντανά στη μνήμη (GC roots) χωρίς __pin
let matrixBuf: ArrayBuffer = new ArrayBuffer(0);
let queryBuf: ArrayBuffer = new ArrayBuffer(0);
let scoresBuf: ArrayBuffer = new ArrayBuffer(0);

// Μόνιμοι buffers στη linear memory του Wasm (καρφιτσωμένοι με __pin)
let pinnedMatrixPtr: usize = 0;
let pinnedQueryPtr: usize = 0;
let pinnedScoresPtr: usize = 0;

/**
 * Δεσμεύει μόνιμους buffers στη μνήμη του Wasm για:
 * - matrix: count * dim * 4 bytes
 * - query:  dim * 4 bytes
 * - scores: count * 4 bytes
 * Επιστρέφει τους pointers (byte offsets) ώστε ο JS host να φτιάξει Float32Array views.
 */
export function initSimdBuffers(count: i32, dim: i32): Uint32Array {
  matrixBuf = new ArrayBuffer(count * dim * 4);
  queryBuf = new ArrayBuffer(dim * 4);
  scoresBuf = new ArrayBuffer(count * 4);

  pinnedMatrixPtr = changetype<usize>(matrixBuf);
  pinnedQueryPtr = changetype<usize>(queryBuf);
  pinnedScoresPtr = changetype<usize>(scoresBuf);

  const ptrs = new Uint32Array(3);
  ptrs[0] = pinnedMatrixPtr as u32;
  ptrs[1] = pinnedQueryPtr as u32;
  ptrs[2] = pinnedScoresPtr as u32;
  return ptrs;
}

// Οριζόντιο άθροισμα 4 lanes ενός v128 (f32x4)
@inline
function hsumF32x4(v: v128): f32 {
  return (
    f32x4.extract_lane(v, 0) +
    f32x4.extract_lane(v, 1) +
    f32x4.extract_lane(v, 2) +
    f32x4.extract_lane(v, 3)
  );
}

/**
 * Εκτελεί batch cosine similarity ΑΠΕΥΘΕΙΑΣ πάνω στους pinned buffers
 * χρησιμοποιώντας 128-bit SIMD (4 floats ανά κύκλο).
 * Μηδενική αντιγραφή πίνακα κατά την αναζήτηση!
 */
export function simdSearchZeroCopy(count: i32, dim: i32): void {
  if (pinnedMatrixPtr == 0 || pinnedQueryPtr == 0 || pinnedScoresPtr == 0) return;

  const simdSteps: i32 = dim & ~3; // Πολλαπλάσιο του 4 (π.χ. 64 -> 64, 6 -> 4)

  // 1. Μέτρο του query με SIMD
  let qNormVec: v128 = f32x4.splat(0.0);
  for (let d: i32 = 0; d < simdSteps; d += 4) {
    const qv: v128 = v128.load(pinnedQueryPtr + (<usize>d << 2));
    qNormVec = f32x4.add(qNormVec, f32x4.mul(qv, qv));
  }
  let qNormSq: f32 = hsumF32x4(qNormVec);
  for (let d: i32 = simdSteps; d < dim; d++) {
    const q: f32 = load<f32>(pinnedQueryPtr + (<usize>d << 2));
    qNormSq += q * q;
  }

  const qNorm: f32 = Mathf.sqrt(qNormSq);
  if (qNorm == 0.0) {
    for (let i: i32 = 0; i < count; i++) {
      store<f32>(pinnedScoresPtr + (<usize>i << 2), 0.0);
    }
    return;
  }

  // 2. Υπολογισμός score για κάθε διάνυσμα i με f32x4
  const strideBytes: usize = <usize>(dim * 4);
  for (let i: i32 = 0; i < count; i++) {
    const rowPtr: usize = pinnedMatrixPtr + <usize>i * strideBytes;

    let dotVec: v128 = f32x4.splat(0.0);
    let vNormVec: v128 = f32x4.splat(0.0);

    for (let d: i32 = 0; d < simdSteps; d += 4) {
      const byteOff: usize = <usize>d << 2;
      const qv: v128 = v128.load(pinnedQueryPtr + byteOff);
      const vv: v128 = v128.load(rowPtr + byteOff);

      dotVec = f32x4.add(dotVec, f32x4.mul(qv, vv));
      vNormVec = f32x4.add(vNormVec, f32x4.mul(vv, vv));
    }

    let dot: f32 = hsumF32x4(dotVec);
    let vNormSq: f32 = hsumF32x4(vNormVec);

    // Υπόλοιπες διαστάσεις (αν το dim δεν διαιρείται ακριβώς με το 4)
    for (let d: i32 = simdSteps; d < dim; d++) {
      const byteOff: usize = <usize>d << 2;
      const q: f32 = load<f32>(pinnedQueryPtr + byteOff);
      const v: f32 = load<f32>(rowPtr + byteOff);
      dot += q * v;
      vNormSq += v * v;
    }

    const denom: f32 = qNorm * Mathf.sqrt(vNormSq);
    const score: f32 = denom == 0.0 ? (0.0 as f32) : dot / denom;
    store<f32>(pinnedScoresPtr + (<usize>i << 2), score);
  }
}
