import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { ShardedCluster } from "../host/cluster.ts";

const TEST_DIR = "cluster-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });

  console.log(
    "🚀 Έναρξη δοκιμών Επιπέδου 4 (Consistent Hashing & Sharding)...\n",
  );

  // ------------------------------------------------------------------
  // 1. Δημιουργία Cluster 3 κόμβων & κατανομή 100 κλειδιών
  // ------------------------------------------------------------------
  // const cluster = new ShardedCluster(TEST_DIR, 50);
  const cluster = new ShardedCluster(TEST_DIR, 50, 1, 1, 1); // N=1, W=1, R=1
  await cluster.addNode("node-1");
  await cluster.addNode("node-2");
  await cluster.addNode("node-3");

  const TOTAL_KEYS = 100;
  for (let i = 0; i < TOTAL_KEYS; i++) {
    await cluster.set(`user:${i}`, `value-${i}`);
  }

  const distBefore = await cluster.getDistribution();
  console.log("Κατανομή σε 3 κόμβους:", distBefore);

  // Κάθε κόμβος πρέπει να έχει πάρει σημαντικό μερίδιο (χάρη στα 50 virtual nodes)
  for (const [nodeId, count] of Object.entries(distBefore)) {
    assert.ok(
      count > 15,
      `Ο κόμβος ${nodeId} πήρε πολύ λίγα κλειδιά (${count})`,
    );
  }
  assert.equal(
    distBefore["node-1"] + distBefore["node-2"] + distBefore["node-3"],
    TOTAL_KEYS,
  );
  console.log("✅ 1. Ισομερής κατανομή (Virtual Nodes): OK");

  // ------------------------------------------------------------------
  // 2. Ανάγνωση & Διαγραφή μέσω Routing
  // ------------------------------------------------------------------
  assert.equal(await cluster.get("user:42"), "value-42");
  await cluster.delete("user:42");
  assert.equal(await cluster.get("user:42"), null);
  await cluster.set("user:42", "value-42"); // Επαναφορά
  console.log("✅ 2. Routing (set / get / delete): OK");

  // ------------------------------------------------------------------
  // 3. Horizontal Scaling: Προσθήκη 4ου κόμβου & Rebalancing
  // ------------------------------------------------------------------
  await cluster.addNode("node-4");
  const moved = await cluster.rebalance();
  const distAfter = await cluster.getDistribution();

  console.log(
    `\nΜετά την προσθήκη του node-4 (μετακινήθηκαν ${moved}/${TOTAL_KEYS} κλειδιά):`,
    distAfter,
  );

  // Με Consistent Hashing μετακινούνται ~25% των κλειδιών (όχι ~75% όπως με hash % N!)
  assert.ok(
    moved > 10 && moved < 45,
    `Αναμενόταν μετακίνηση ~25% των κλειδιών, μετακινήθηκαν ${moved}`,
  );

  // Επιβεβαίωση ότι ΚΑΙ ΤΑ 100 κλειδιά διαβάζονται σωστά μετά το rebalancing
  for (let i = 0; i < TOTAL_KEYS; i++) {
    assert.equal(await cluster.get(`user:${i}`), `value-${i}`);
  }
  console.log("✅ 3. Horizontal Scaling & Minimal Rebalancing: OK");

  await cluster.close();
  console.log("\n🎉 Όλες οι δοκιμές του Επιπέδου 4 πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
