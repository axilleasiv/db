import assert from "node:assert/strict";
import { IVFIndex } from "../host/ivf.ts";

async function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών Bonus Επιπέδου 5 (IVF Index με k-means Clustering)...\n",
  );

  const DIM = 8;
  const CLUSTERS = 4;
  const PER_CLUSTER = 25; // 100 διανύσματα συνολικά

  // 4 διακριτά «θέματα» στον 8-διάστατο χώρο
  const baseTopics = [
    [1, 1, 0, 0, 0, 0, 0, 0], // Ομάδα 0: Τεχνολογία
    [0, 0, 1, 1, 0, 0, 0, 0], // Ομάδα 1: Φύση
    [0, 0, 0, 0, 1, 1, 0, 0], // Ομάδα 2: Φαγητό
    [0, 0, 0, 0, 0, 0, 1, 1], // Ομάδα 3: Αθλητισμός
  ];

  // Δημιουργία 100 διανυσμάτων (25 γύρω από κάθε θέμα με μικρό θόρυβο)
  const dataset: Array<{ id: string; vec: Float32Array; topic: number }> = [];
  for (let t = 0; t < CLUSTERS; t++) {
    for (let i = 0; i < PER_CLUSTER; i++) {
      const vec = new Float32Array(DIM);
      for (let d = 0; d < DIM; d++) {
        // Ντετερμινιστικός μικρός θόρυβος
        // const noise = ((i * 7 + d * 13) % 10) * 0.015;
        const noise = ((i * 7 + d * 13) % 29) * 0.005;
        vec[d] = baseTopics[t][d] + noise;
      }
      dataset.push({ id: `doc:${t}-${i}`, vec, topic: t });
    }
  }

  // ------------------------------------------------------------------
  // 1. Εκπαίδευση k-means & Εισαγωγή στα Inverted Lists
  // ------------------------------------------------------------------
  const ivf = new IVFIndex(DIM, CLUSTERS);
  ivf.train(
    dataset.map((d) => d.vec),
    20,
  );

  for (const item of dataset) {
    ivf.add(item.id, item.vec, { topic: item.topic });
  }

  const bucketSizes = ivf.getBucketSizes();
  console.log("Μέγεθος buckets (4 clusters):", bucketSizes);
  assert.equal(
    bucketSizes.reduce((a, b) => a + b, 0),
    100,
  );
  // Κάθε cluster πρέπει να έχει πιάσει την ομάδα του (~25 διανύσματα)
  for (const size of bucketSizes) {
    assert.equal(
      size,
      PER_CLUSTER,
      `Κάθε cluster έπρεπε να έχει ${PER_CLUSTER} διανύσματα`,
    );
  }
  console.log("✅ 1. k-means Training & Inverted List Partitioning: OK");

  // ------------------------------------------------------------------
  // 2. Γρήγορη ANN Αναζήτηση (nprobe = 1 -> σαρώνει μόνο 25/100!)
  // ------------------------------------------------------------------
  // Ψάχνουμε ένα διάνυσμα που ανήκει στην Ομάδα 2 (Φαγητό)
  const target = dataset.find((d) => d.id === "doc:2-10")!;
  const { results, scannedCount } = ivf.search(target.vec, 3, 1);

  assert.equal(
    results[0].id,
    "doc:2-10",
    "Έπρεπε να βρει το ακριβές διάνυσμα ως Top-1!",
  );
  assert.ok(results[0].score > 0.9999);
  assert.equal(
    scannedCount,
    25,
    "Με nprobe=1 έπρεπε να σαρώσει μόνο 25 από τα 100 διανύσματα!",
  );

  console.log(
    `✅ 2. ANN Search (nprobe=1): Βρήκε "${results[0].id}" (score=${results[0].score.toFixed(4)}) σαρώνοντας μόνο ${scannedCount}/100 διανύσματα (4x ταχύτερο): OK`,
  );

  // ------------------------------------------------------------------
  // 3. Έλεγχος nprobe = 2 (διπλάσιοι κουβάδες = υψηλότερο recall)
  // ------------------------------------------------------------------
  const probe2 = ivf.search(target.vec, 3, 2);
  assert.equal(probe2.scannedCount, 50);
  assert.equal(probe2.results[0].id, "doc:2-10");
  console.log(
    `✅ 3. ANN Search (nprobe=2): Σάρωσε ${probe2.scannedCount}/100 διανύσματα: OK`,
  );

  console.log("\n🎉 Όλες οι δοκιμές του IVF Index πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
