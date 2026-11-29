// Δείχνει καθαρά γιατί το Hybrid Search κερδίζει και τις δύο μεθόδους ξεχωριστά:
// Ένα έγγραφο έχει ακριβή κωδικό σφάλματος (ERR_WAL_CRC32) που δεν υπάρχει στο semantic vector.
// Ένα άλλο έγγραφο έχει υψηλή εννοιολογική συνάφεια χωρίς τις λέξεις-κλειδιά.
// Το έγγραφο που εμφανίζεται ψηλά και στα δύο ανεβαίνει στην κορυφή μέσω RRF.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { VectorDB } from "../host/vector.ts";
import { HybridSearchEngine } from "../host/hybrid.ts";

const TEST_DIR = "hybrid-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών Hybrid Search (BM25 + Wasm VectorDB + RRF)...\n",
  );

  const vectorDb = new VectorDB(TEST_DIR, 4); // 4D: [Storage, Consensus, Security, UI]
  await vectorDb.init();

  const hybrid = new HybridSearchEngine(vectorDb);

  await hybrid.upsert({
    id: "doc:wal-crc",
    text: "Αντιμετώπιση σφάλματος ERR_WAL_CRC32 κατά την ανάκτηση δίσκου",
    vector: [0.92, 0.05, 0.1, 0.0],
    metadata: { category: "storage" },
  });

  await hybrid.upsert({
    id: "doc:lsm-compaction",
    text: "Βελτιστοποίηση εγγραφών με LSM-Tree compaction και Bloom filters",
    vector: [0.96, 0.05, 0.0, 0.0],
    metadata: { category: "storage" },
  });

  await hybrid.upsert({
    id: "doc:raft-election",
    text: "Εκλογή Leader στον αλγόριθμο συναίνεσης Raft με heartbeats",
    vector: [0.05, 0.98, 0.05, 0.0],
    metadata: { category: "distributed" },
  });

  await hybrid.upsert({
    id: "doc:wal-generic",
    text: "Γενικός οδηγός αποθήκευσης δεδομένων και προστασίας ακεραιότητας",
    vector: [0.94, 0.05, 0.2, 0.0],
    metadata: { category: "storage" },
  });

  // ------------------------------------------------------------------
  // 1. Ακριβής κωδικός σφάλματος (όπου το Vector-only βάζει 3ο το doc:wal-crc,
  //    αλλά το BM25 + RRF το φέρνει 1ο!)
  // ------------------------------------------------------------------
  const storageQueryVec = [0.95, 0.05, 0.05, 0.0];

  const vectorOnly = vectorDb.search(storageQueryVec, 4);
  assert.equal(
    vectorOnly[0].id,
    "doc:lsm-compaction",
    "Το Vector-only προτιμά το LSM (score 0.999)",
  );

  const hybridResults = hybrid.search(
    "σφάλμα ERR_WAL_CRC32",
    storageQueryVec,
    4,
  );
  console.table(
    hybridResults.map((r) => ({
      ID: r.id,
      RRF: Number(r.rrfScore.toFixed(5)),
      "BM25 Rank": r.bm25Rank ?? "-",
      "Vec Rank": r.vectorRank ?? "-",
      "BM25 Score": Number(r.bm25Score.toFixed(3)),
      "Vec Score": Number(r.vectorScore.toFixed(3)),
    })),
  );

  assert.equal(
    hybridResults[0].id,
    "doc:wal-crc",
    "Το Hybrid Search (RRF) έπρεπε να φέρει 1ο το doc:wal-crc επειδή ταίριαξε και σε BM25 και σε Vector!",
  );
  console.log(
    "✅ 1. Συνδυασμός ακριβούς keyword (ERR_WAL_CRC32) + semantic vector μέσω RRF: OK",
  );

  // ------------------------------------------------------------------
  // 2. Καθαρά σημασιολογικό query χωρίς κοινές λέξεις (Semantic Fallback)
  // ------------------------------------------------------------------
  const semanticFallback = hybrid.search(
    "κατανεμημένη συμφωνία κόμβων", // καμία κοινή λέξη με το "Εκλογή Leader... Raft"
    [0.0, 0.99, 0.0, 0.0],
    2,
  );
  assert.equal(semanticFallback[0].id, "doc:raft-election");
  assert.equal(semanticFallback[0].bm25Rank, null);
  assert.equal(semanticFallback[0].vectorRank, 1);
  console.log(
    "✅ 2. Semantic fallback όταν δεν υπάρχουν κοινά tokens στο BM25: OK",
  );

  // ------------------------------------------------------------------
  // 3. Ενημέρωση (Upsert) υπάρχοντος εγγράφου στον Inverted Index
  // ------------------------------------------------------------------
  await hybrid.upsert({
    id: "doc:wal-crc",
    text: "Νέος οδηγός UI και οπτικοποίησης",
    vector: [0.0, 0.0, 0.0, 1.0],
  });
  const afterUpdate = hybrid.bm25.search("ERR_WAL_CRC32", 5);
  assert.equal(
    afterUpdate.length,
    0,
    "Ο παλιός όρος ERR_WAL_CRC32 έπρεπε να έχει αφαιρεθεί μετά το upsert",
  );
  console.log(
    "✅ 3. Καθαρή ενημέρωση Inverted Index (αφαίρεση παλιών postings): OK",
  );

  await rm(TEST_DIR, { recursive: true, force: true });
  console.log("\n🎉 Όλες οι δοκιμές του Hybrid Search πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
