import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { cosineSimilarity } from "../build/release.js";
import { VectorDB } from "../host/vector.ts";

const TEST_DIR = "vector-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });

  console.log("🚀 Έναρξη δοκιμών Επιπέδου 5 (Vector Database σε Wasm)...\n");

  // ------------------------------------------------------------------
  // 1. Έλεγχος Μαθηματικών (Cosine Similarity στο Wasm)
  // ------------------------------------------------------------------
  const same = cosineSimilarity(
    new Float32Array([1, 2, 3]),
    new Float32Array([2, 4, 6]),
  );
  const ortho = cosineSimilarity(
    new Float32Array([1, 0, 0]),
    new Float32Array([0, 1, 0]),
  );
  const opposite = cosineSimilarity(
    new Float32Array([1, 0]),
    new Float32Array([-1, 0]),
  );

  assert.ok(
    Math.abs(same - 1.0) < 1e-5,
    `Ταυτόσημα διανύσματα έπρεπε να δίνουν ~1.0, έδωσαν ${same}`,
  );
  assert.ok(
    Math.abs(ortho - 0.0) < 1e-5,
    `Ορθογώνια διανύσματα έπρεπε να δίνουν ~0.0, έδωσαν ${ortho}`,
  );
  assert.ok(
    Math.abs(opposite - -1.0) < 1e-5,
    `Αντίθετα διανύσματα έπρεπε να δίνουν ~-1.0, έδωσαν ${opposite}`,
  );
  console.log("✅ 1. Μαθηματικά Cosine Similarity (Wasm): OK");

  // ------------------------------------------------------------------
  // 2. Top-K Σημασιολογική Αναζήτηση (4D Embeddings: [φύση, τεχνολογία, φαγητό, ζώα])
  // ------------------------------------------------------------------
  const db = new VectorDB(TEST_DIR, 4);
  await db.init();

  await db.upsert("doc:1", [0.1, 0.95, 0.0, 0.0], {
    title: "Εισαγωγή στο WebAssembly",
  });
  await db.upsert("doc:2", [0.0, 0.9, 0.1, 0.0], {
    title: "Βάσεις Δεδομένων σε TypeScript",
  });
  await db.upsert("doc:3", [0.8, 0.0, 0.2, 0.9], {
    title: "Άγρια ζώα του Ολύμπου",
  });
  await db.upsert("doc:4", [0.2, 0.0, 0.95, 0.1], {
    title: "Παραδοσιακή ελληνική κουζίνα",
  });

  // Query κοντά σε "τεχνολογία" -> πρέπει να φέρει πρώτα doc:1 και doc:2
  const techResults = db.search([0.05, 1.0, 0.0, 0.0], 2);
  console.log("Top-2 αποτελέσματα για 'τεχνολογία':", techResults);

  assert.equal(techResults.length, 2);
  assert.equal(techResults[0].id, "doc:1");
  assert.equal(techResults[1].id, "doc:2");
  assert.ok(techResults[0].score > 0.99);
  console.log("✅ 2. Top-K Batch Vector Search (Wasm): OK");

  // ------------------------------------------------------------------
  // 3. Persistence & Recovery μέσω LSM-Tree
  // ------------------------------------------------------------------
  await db.close();

  const recoveredDb = new VectorDB(TEST_DIR, 4);
  await recoveredDb.init();

  // Query κοντά σε "φαγητό" μετά την επανεκκίνηση
  const foodResults = recoveredDb.search([0.1, 0.0, 1.0, 0.0], 1);
  assert.equal(foodResults[0].id, "doc:4");
  assert.equal(foodResults[0].metadata?.title, "Παραδοσιακή ελληνική κουζίνα");

  await recoveredDb.close();
  console.log("✅ 3. Persistence & Recovery (VectorDB + LSM-Tree): OK");

  console.log(
    "\n🎉 Όλες οι δοκιμές του Επιπέδου 5 (Vector Database) πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
