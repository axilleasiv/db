// 4x Μείωση RAM(byteLength του Float32Array vs Int8Array).
// Σφάλμα Ανακατασκευής(quantize $\rightarrow$ dequantize με μέγιστο σφάλμα $ < 1\% $).
// Ακρίβεια Κατάταξης(Recall): Συγκρίνει τα scores της batchCosineSimilarity
// (Float32) με την batchCosineSimilarityInt8(Int8) σε 128 - διάστατα διανύσματα.
//

import assert from "node:assert/strict";
import {
  computeScale,
  quantizeInt8,
  dequantizeInt8,
  batchCosineSimilarity,
  batchCosineSimilarityInt8,
} from "../build/release.js";

async function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών Bonus Επιπέδου 5 (Scalar Quantization Float32 -> Int8)...\n",
  );

  const DIM = 128;
  const COUNT = 50;

  // ------------------------------------------------------------------
  // 1. 4x Μείωση Μνήμης & Σφάλμα Ανακατασκευής
  // ------------------------------------------------------------------
  const sample = new Float32Array(DIM);
  for (let i = 0; i < DIM; i++) {
    sample[i] = Math.sin(i * 0.3); // Τιμές στο [-1, 1]
  }

  const scale = computeScale(sample);
  const quantized = quantizeInt8(sample);
  const reconstructed = dequantizeInt8(quantized, scale);

  // Έλεγχος 4x συμπίεσης σε bytes (512B -> 128B)
  assert.equal(sample.byteLength, DIM * 4);
  assert.equal(quantized.byteLength, DIM * 1);
  assert.equal(sample.byteLength / quantized.byteLength, 4);

  // Έλεγχος μέγιστου σφάλματος ανακατασκευής (< 0.01)
  let maxErr = 0;
  for (let i = 0; i < DIM; i++) {
    const err = Math.abs(sample[i] - reconstructed[i]);
    if (err > maxErr) maxErr = err;
  }
  assert.ok(maxErr < 0.01, `Πολύ μεγάλο σφάλμα ανακατασκευής: ${maxErr}`);
  console.log(
    `✅ 1. 4x Συμπίεση (${sample.byteLength}B -> ${quantized.byteLength}B) & Max Error = ${maxErr.toFixed(5)}: OK`,
  );

  // ------------------------------------------------------------------
  // 2. Σύγκριση Ακρίβειας Αναζήτησης: Float32 vs Int8 (Batch Cosine)
  // ------------------------------------------------------------------
  const flatF32 = new Float32Array(COUNT * DIM);
  const flatI8 = new Int8Array(COUNT * DIM);

  // Δημιουργία 50 ψευδο-τυχαίων διανυσμάτων 128 διαστάσεων
  for (let n = 0; n < COUNT; n++) {
    const vec = new Float32Array(DIM);
    for (let d = 0; d < DIM; d++) {
      vec[d] = Math.sin(n * 1.7 + d * 0.13) + Math.cos(n * 0.5 - d * 0.27);
    }
    flatF32.set(vec, n * DIM);
    flatI8.set(quantizeInt8(vec), n * DIM);
  }

  // Query διάνυσμα πολύ κοντά στο διάνυσμα #17
  const queryF32 = new Float32Array(DIM);
  for (let d = 0; d < DIM; d++) {
    queryF32[d] = flatF32[17 * DIM + d] + 0.05;
  }
  const queryI8 = quantizeInt8(queryF32);

  // Υπολογισμός scores και με τις δύο μεθόδους στο Wasm
  const scoresF32 = batchCosineSimilarity(queryF32, flatF32, DIM);
  const scoresI8 = batchCosineSimilarityInt8(queryI8, flatI8, DIM);

  // Εύρεση Top-1 για κάθε μέθοδο
  let bestF32 = 0;
  let bestI8 = 0;
  let maxScoreDiff = 0;

  for (let i = 0; i < COUNT; i++) {
    if (scoresF32[i] > scoresF32[bestF32]) bestF32 = i;
    if (scoresI8[i] > scoresI8[bestI8]) bestI8 = i;
    const diff = Math.abs(scoresF32[i] - scoresI8[i]);
    if (diff > maxScoreDiff) maxScoreDiff = diff;
  }

  assert.equal(bestF32, 17);
  assert.equal(
    bestI8,
    17,
    "Η Int8 αναζήτηση έπρεπε να βρει το ίδιο Top-1 (#17)!",
  );
  assert.ok(
    maxScoreDiff < 0.01,
    `Η διαφορά στα scores ήταν πολύ μεγάλη: ${maxScoreDiff}`,
  );

  console.log(
    `✅ 2. Batch Search Float32 vs Int8: Ίδιο Top-1 (#${bestI8}), Max Score Diff = ${maxScoreDiff.toFixed(5)}: OK`,
  );
  console.log(
    `   Μνήμη βάσης (${COUNT}x${DIM}): Float32 = ${flatF32.byteLength}B vs Int8 = ${flatI8.byteLength}B (4x λιγότερη RAM)`,
  );

  console.log("\n🎉 Όλες οι δοκιμές του Scalar Quantization πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
