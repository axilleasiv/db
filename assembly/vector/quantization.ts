/**
 * Υπολογίζει τον συντελεστή κλίμακας (scale = max(|v|) / 127)
 * για συμμετρική κβαντοποίηση ενός διανύσματος Float32 σε Int8.
 */
export function computeScale(vec: Float32Array): f32 {
  let maxAbs: f32 = 0.0;
  for (let i = 0; i < vec.length; i++) {
    const a = Mathf.abs(vec[i]);
    if (a > maxAbs) maxAbs = a;
  }
  return maxAbs == 0.0 ? (1.0 as f32) : maxAbs / (127.0 as f32);
}

/**
 * Συμπιέζει ένα διάνυσμα Float32 (4 bytes/τιμή) σε Int8 (1 byte/τιμή).
 * Χρησιμοποιεί συμμετρική κβαντοποίηση στο εύρος [-127, 127].
 */
export function quantizeInt8(vec: Float32Array): Int8Array {
  const len = vec.length;
  const out = new Int8Array(len);
  const scale = computeScale(vec);

  for (let i = 0; i < len; i++) {
    let scaled = Mathf.round(vec[i] / scale);
    if (scaled > 127.0) scaled = 127.0;
    if (scaled < -127.0) scaled = -127.0;
    out[i] = scaled as i8;
  }

  return out;
}

/**
 * Αποσυμπιέζει ένα Int8 διάνυσμα πίσω σε Float32 (για έλεγχο σφάλματος ανακατασκευής).
 */
export function dequantizeInt8(qVec: Int8Array, scale: f32): Float32Array {
  const len = qVec.length;
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = (qVec[i] as f32) * scale;
  }
  return out;
}

/**
 * Μαζικός υπολογισμός Cosine Similarity ΑΠΕΥΘΕΙΑΣ πάνω σε συμπιεσμένα Int8 διανύσματα.
 * Το dot product και τα norms υπολογίζονται σε i32 (ταχύτατη ακέραια αριθμητική).
 */
export function batchCosineSimilarityInt8(
  query: Int8Array,
  flatMatrix: Int8Array,
  dim: i32,
): Float32Array {
  if (dim <= 0 || query.length != dim) return new Float32Array(0);

  const count = flatMatrix.length / dim;
  const scores = new Float32Array(count);

  // Υπολογισμός norm του query σε i32
  let queryNormSq: i32 = 0;
  for (let d = 0; d < dim; d++) {
    const q = query[d] as i32;
    queryNormSq += q * q;
  }
  const queryNorm = Mathf.sqrt(queryNormSq as f32);
  if (queryNorm == 0.0) return scores;

  // Υπολογισμός ομοιότητας για κάθε συμπιεσμένο διάνυσμα στον επίπεδο πίνακα
  for (let i = 0; i < count; i++) {
    const offset = i * dim;
    let dot: i32 = 0;
    let vecNormSq: i32 = 0;

    for (let d = 0; d < dim; d++) {
      const q = query[d] as i32;
      const v = flatMatrix[offset + d] as i32;
      dot += q * v;
      vecNormSq += v * v;
    }

    const denom = queryNorm * Mathf.sqrt(vecNormSq as f32);
    scores[i] = denom == 0.0 ? (0.0 as f32) : (dot as f32) / denom;
  }

  return scores;
}
