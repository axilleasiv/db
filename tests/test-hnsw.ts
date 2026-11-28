import assert from "node:assert/strict";
import { cosineSimilarity } from "../build/release.js";
import { HNSWIndex } from "../host/hnsw.ts";

// Βοηθητική: δημιουργία ντετερμινιστικού διανύσματος
function makeVector(seed: number, dim: number): Float32Array {
  const vec = new Float32Array(dim);
  for (let d = 0; d < dim; d++) {
    vec[d] =
      Math.sin(seed * 1.37 + d * 0.41) + Math.cos(seed * 0.73 - d * 0.19);
  }
  return vec;
}

async function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών HNSW (Hierarchical Navigable Small World)...\n",
  );

  const DIM = 16;
  const COUNT = 200;
  const hnsw = new HNSWIndex(DIM, 8, 32);

  const dataset: Array<{ id: string; vec: Float32Array }> = [];
  for (let i = 0; i < COUNT; i++) {
    const vec = makeVector(i + 1, DIM);
    const id = `vec:${i}`;
    dataset.push({ id, vec });
    hnsw.insert(id, vec, { index: i });
  }

  // ------------------------------------------------------------------
  // 1. Έλεγχος Ιεραρχικής Δομής (Skip-List Levels)
  // ------------------------------------------------------------------
  const stats = hnsw.getStats();
  console.log("Δομή HNSW ανά επίπεδο:", stats.levelCounts);
  assert.equal(stats.totalNodes, COUNT);
  assert.equal(
    stats.levelCounts[0],
    COUNT,
    "Το επίπεδο 0 πρέπει να περιέχει όλους τους κόμβους",
  );
  assert.ok(
    stats.maxLevel >= 1,
    "Με 200 κόμβους και M=8 πρέπει να υπάρχουν τουλάχιστον 2 επίπεδα",
  );
  console.log("✅ 1. Πολυεπίπεδη δομή γράφου (Hierarchical Levels): OK");

  // ------------------------------------------------------------------
  // 2. Σύγκριση HNSW vs Brute-Force (Top-5 Recall & Υπο-γραμμική σάρωση)
  // ------------------------------------------------------------------
  const query = makeVector(999, DIM); // Νέο query διάνυσμα
  const TOP_K = 5;

  // Exact Brute-Force για ground truth
  const exactTopK = dataset
    .map((item) => ({ id: item.id, score: cosineSimilarity(query, item.vec) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K);

  // HNSW Search
  const { results: hnswTopK, visitedCount } = hnsw.search(query, TOP_K, 32);

  const exactIds = new Set(exactTopK.map((x) => x.id));
  const hits = hnswTopK.filter((x) => exactIds.has(x.id)).length;
  const recall = hits / TOP_K;

  console.log(
    `Top-${TOP_K} Recall: ${(recall * 100).toFixed(0)}% (${hits}/${TOP_K}) | Επισκέφθηκε ${visitedCount}/${COUNT} κόμβους`,
  );

  assert.equal(
    hnswTopK[0].id,
    exactTopK[0].id,
    "Το Top-1 του HNSW έπρεπε να ταυτίζεται με το Exact!",
  );
  assert.ok(
    recall >= 0.8,
    `Αναμενόταν Recall >= 80%, βρέθηκε ${recall * 100}%`,
  );
  assert.ok(
    visitedCount < COUNT,
    `Το HNSW έπρεπε να επισκεφθεί λιγότερους από ${COUNT} κόμβους (επισκέφθηκε ${visitedCount})`,
  );
  console.log("✅ 2. Top-5 Recall & Υπο-γραμμική αναζήτηση: OK");

  // ------------------------------------------------------------------
  // 3. Ακριβής εύρεση υπάρχοντος διανύσματος
  // ------------------------------------------------------------------
  const existing = dataset[123];
  const exactMatch = hnsw.search(existing.vec, 1, 24);
  assert.equal(exactMatch.results[0].id, "vec:123");
  assert.ok(exactMatch.results[0].score > 0.9999);
  console.log("✅ 3. Exact Match αναζήτηση υπάρχοντος κόμβου: OK");

  console.log("\n🎉 Όλες οι δοκιμές του HNSW πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
