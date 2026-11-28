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
