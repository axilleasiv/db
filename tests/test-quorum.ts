import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { ShardedCluster } from "../host/cluster.ts";

const TEST_DIR = "quorum-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });

  console.log(
    "🚀 Έναρξη δοκιμών Bonus Επιπέδου 4 (Replication N=3 & Quorum W=2, R=2)...\n",
  );

  // Cluster 4 κόμβων με N=3, W=2, R=2 (W + R = 4 > 3)
  const cluster = new ShardedCluster(TEST_DIR, 50, 3, 2, 2);
  await cluster.addNode("node-1");
  await cluster.addNode("node-2");
  await cluster.addNode("node-3");
  await cluster.addNode("node-4");

  // ------------------------------------------------------------------
  // 1. Replication Factor (N=3)
  // ------------------------------------------------------------------
  const acked = await cluster.set("order:100", "pending");
  assert.equal(acked.length, 3, "Η εγγραφή έπρεπε να αντιγραφεί σε 3 κόμβους");
  assert.equal(await cluster.get("order:100"), "pending");
  console.log("✅ 1. Replication Factor (N=3): OK", acked);

  // ------------------------------------------------------------------
  // 2. Fault Tolerance: Πτώση 1 κόμβου (2/3 ζωντανοί >= W=2, R=2)
  // ------------------------------------------------------------------
  const [replica1, replica2, replica3] = cluster.getNodesForKey("order:100");
  console.log(`💥 Προσομοίωση crash στον κόμβο ${replica1}...`);
  cluster.killNode(replica1);

  // Νέα εγγραφή όσο ο replica1 είναι πεσμένος -> πρέπει να πετύχει στους άλλους 2!
  const ackedAfterCrash = await cluster.set("order:100", "shipped");
  assert.equal(ackedAfterCrash.length, 2);
  assert.equal(await cluster.get("order:100"), "shipped");
  console.log("✅ 2. Fault Tolerance (Επιβίωση με 1 πεσμένο κόμβο): OK");

  // ------------------------------------------------------------------
  // 3. Read Repair: Επαναφορά του πεσμένου κόμβου
  // ------------------------------------------------------------------
  cluster.reviveNode(replica1);

  // Πριν το read, ο replica1 έχει ακόμα την παλιά τιμή ("pending")!
  assert.equal(await cluster.getRawFromNode(replica1, "order:100"), "pending");

  // Κάνουμε ένα Quorum Read -> επιστρέφει "shipped" ΚΑΙ επιδιορθώνει τον replica1!
  assert.equal(await cluster.get("order:100"), "shipped");
  assert.equal(
    await cluster.getRawFromNode(replica1, "order:100"),
    "shipped",
    "Το Read Repair έπρεπε να ενημερώσει τον replica1 σε 'shipped'!",
  );
  console.log(`✅ 3. Read Repair (Ο ${replica1} συγχρονίστηκε αυτόματα): OK`);

  // ------------------------------------------------------------------
  // 4. Απώλεια Quorum: Πτώση 2 κόμβων (1/3 ζωντανός < W=2, R=2)
  // ------------------------------------------------------------------
  cluster.killNode(replica1);
  cluster.killNode(replica2);

  await assert.rejects(
    async () => {
      await cluster.set("order:100", "delivered");
    },
    /Write Quorum/,
    "Έπρεπε να αποτύχει το Write Quorum με 2 πεσμένους replicas!",
  );

  await assert.rejects(
    async () => {
      await cluster.get("order:100");
    },
    /Read Quorum/,
    "Έπρεπε να αποτύχει το Read Quorum με 2 πεσμένους replicas!",
  );
  console.log(
    `✅ 4. Quorum Enforcement (Αποτυχία όταν πέσουν ${replica1} & ${replica2}): OK`,
  );

  // Χρησιμοποιούμε τον replica3 μόνο για να μην υπάρχει unused variable warning
  assert.ok(replica3);

  await cluster.close();
  console.log("\n🎉 Όλες οι δοκιμές Replication & Quorum πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
