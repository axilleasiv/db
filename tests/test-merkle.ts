import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { LSMTreeDB } from "../host/lsm.ts";
import { WasmMerkleTree, AntiEntropySyncer } from "../host/merkle.ts";

const TEST_DIR = "merkle-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log("🚀 Έναρξη δοκιμών Wasm Merkle Trees & Anti-Entropy Sync...\n");

  const replicaA = new LSMTreeDB(`${TEST_DIR}/replica-a`, 64);
  const replicaB = new LSMTreeDB(`${TEST_DIR}/replica-b`, 64);
  await replicaA.init();
  await replicaB.init();

  const NUM_KEYS = 1_000;
  const NUM_BUCKETS = 64;

  // 1. Εισαγωγή 1.000 κοινών κλειδιών με ΑΝΤΙΣΤΡΟΦΗ σειρά στα δύο replicas!
  for (let i = 0; i < NUM_KEYS; i++) {
    const k = `user:${String(i).padStart(4, "0")}`;
    const v = JSON.stringify({ v: 1, score: i * 10 });
    await replicaA.set(k, v);
  }
  for (let i = NUM_KEYS - 1; i >= 0; i--) {
    const k = `user:${String(i).padStart(4, "0")}`;
    const v = JSON.stringify({ v: 1, score: i * 10 });
    await replicaB.set(k, v);
  }

  // Έλεγχος: Αντίστροφη σειρά εισαγωγής -> 100% ταυτόσημο Root Hash, 0 keys transferred!
  const syncClean = await AntiEntropySyncer.sync(
    replicaA,
    replicaB,
    NUM_BUCKETS,
  );
  assert.equal(
    syncClean.treeNodesCompared,
    1,
    "Όταν τα Root Hashes ταυτίζονται, ελέγχεται ΜΟΝΟ 1 κόμβος!",
  );
  assert.equal(syncClean.keysExchanged, 0);
  assert.equal(syncClean.inSyncAfter, true);
  console.log(
    "✅ 1. Ταυτόσημα Replicas (αντίστροφη σειρά εισαγωγής): 1 node compared, 0 keys exchanged: OK",
  );

  // 2. Προσομοίωση Network Partition (3 αποκλίσεις):
  //    - user:0042 ενημερώθηκε στο A (v: 2)
  //    - user:1001 γράφτηκε μόνο στο A (missing στο B)
  //    - user:1002 γράφτηκε μόνο στο B (missing στο A)
  await replicaA.set("user:0042", JSON.stringify({ v: 2, score: 9999 }));
  await replicaA.set("user:1001", JSON.stringify({ v: 1, score: 10010 }));
  await replicaB.set("user:1002", JSON.stringify({ v: 1, score: 10020 }));

  const syncAfterPartition = await AntiEntropySyncer.sync(
    replicaA,
    replicaB,
    NUM_BUCKETS,
    // Conflict resolver: κερδίζει η εγγραφή με το μεγαλύτερο `v`
    (_key, valA, valB) =>
      JSON.parse(valA).v >= JSON.parse(valB).v ? valA : valB,
  );

  console.log(
    "\n📋 Αναφορά Anti-Entropy Merkle Sync (μετά από Network Partition):",
  );
  console.table([
    {
      "Σύνολο Κλειδιών": NUM_KEYS + 2,
      "Κόμβοι Δέντρου που Ελέγχθηκαν": `${syncAfterPartition.treeNodesCompared} / ${NUM_BUCKETS * 2 - 1}`,
      "Buckets με Διαφορά": syncAfterPartition.differingBuckets.length,
      "Κλειδιά που Ανταλλάχθηκαν": syncAfterPartition.keysExchanged,
      "Root Hashes Match Μετά": syncAfterPartition.inSyncAfter,
    },
  ]);

  assert.equal(
    syncAfterPartition.inSyncAfter,
    true,
    "Τα δύο replicas έπρεπε να συγκλίνουν 100%!",
  );
  assert.equal(
    syncAfterPartition.keysExchanged,
    3,
    "Έπρεπε να ανταλλαχθούν ακριβώς τα 3 αποκλίνοντα κλειδιά!",
  );
  assert.ok(
    syncAfterPartition.treeNodesCompared < 45,
    "Η δενδρική αναζήτηση έπρεπε να παραλείψει τα περισσότερα κλαδιά του δέντρου!",
  );

  // Επαλήθευση τιμών και στα 2 LSMTreeDB instances
  assert.equal(
    await replicaB.get("user:0042"),
    JSON.stringify({ v: 2, score: 9999 }),
  );
  assert.equal(
    await replicaB.get("user:1001"),
    JSON.stringify({ v: 1, score: 10010 }),
  );
  assert.equal(
    await replicaA.get("user:1002"),
    JSON.stringify({ v: 1, score: 10020 }),
  );

  console.log(
    "✅ 2. Anti-Entropy Repair (3 αποκλίσεις εντοπίστηκαν & επιδιορθώθηκαν): OK",
  );

  await replicaA.close();
  await replicaB.close();
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log("\n🎉 Όλες οι δοκιμές Wasm Merkle Trees πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
