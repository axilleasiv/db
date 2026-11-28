import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { TransactionalDB } from "../host/transaction.ts";

const TEST_DIR = "tx-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });

  console.log(
    "🚀 Έναρξη δοκιμών Επιπέδου 3 (Transactions & Snapshot Isolation)...\n",
  );

  const db = new TransactionalDB(TEST_DIR, 10);
  await db.init();

  // ------------------------------------------------------------------
  // 1. Βασικό Commit & Read-Your-Own-Writes
  // ------------------------------------------------------------------
  const tx1 = db.begin();
  tx1.set("account:alice", "100");
  tx1.set("account:bob", "50");

  // Η tx1 βλέπει τις δικές της μη-επικυρωμένες εγγραφές
  assert.equal(await tx1.get("account:alice"), "100");
  const v1 = await tx1.commit();
  assert.equal(v1, 1);
  console.log("✅ 1. Commit & Read-Your-Own-Writes: OK");

  // ------------------------------------------------------------------
  // 2. Rollback (Ακύρωση συναλλαγής)
  // ------------------------------------------------------------------
  const txRollback = db.begin();
  txRollback.set("account:alice", "0");
  txRollback.set("account:bob", "150");
  txRollback.rollback(); // Ακύρωση!

  const txCheck = db.begin();
  assert.equal(await txCheck.get("account:alice"), "100");
  assert.equal(await txCheck.get("account:bob"), "50");
  txCheck.rollback();
  console.log("✅ 2. Rollback (Ατομικότητα): OK");

  // ------------------------------------------------------------------
  // 3. Snapshot Isolation (Ταυτόχρονες συναλλαγές)
  // ------------------------------------------------------------------
  const txReader = db.begin(); // Παίρνει snapshot στην έκδοση 1 (alice=100)
  const txWriter = db.begin(); // Παίρνει snapshot στην έκδοση 1

  // Η txWriter μεταφέρει 30€ από Alice σε Bob και κάνει commit (έκδοση 2)
  txWriter.set("account:alice", "70");
  txWriter.set("account:bob", "80");
  await txWriter.commit();

  // Η txReader ΠΡΕΠΕΙ ακόμα να βλέπει το παλιό snapshot (100 και 50)!
  assert.equal(await txReader.get("account:alice"), "100");
  assert.equal(await txReader.get("account:bob"), "50");
  txReader.rollback();

  // Μια ΝΕΑ συναλλαγή βλέπει τις νέες τιμές (70 και 80)
  const txNewReader = db.begin();
  assert.equal(await txNewReader.get("account:alice"), "70");
  assert.equal(await txNewReader.get("account:bob"), "80");
  txNewReader.rollback();
  console.log("✅ 3. Snapshot Isolation (MVCC): OK");

  // ------------------------------------------------------------------
  // 4. Write-Write Conflict (First-Committer-Wins)
  // ------------------------------------------------------------------
  const txA = db.begin(); // Snapshot έκδοση 2
  const txB = db.begin(); // Snapshot έκδοση 2

  txA.set("account:alice", "60");
  txB.set("account:alice", "50");

  // Η txA προλαβαίνει και κάνει commit πρώτη (έκδοση 3)
  await txA.commit();

  // Η txB ΠΡΕΠΕΙ να απορριφθεί με Write-Write Conflict!
  await assert.rejects(
    async () => {
      await txB.commit();
    },
    /Write-Write Conflict/,
    "Η txB έπρεπε να απορριφθεί λόγω conflict στο account:alice!",
  );
  console.log("✅ 4. Write-Write Conflict (First-Committer-Wins): OK");

  await db.close();
  console.log("\n🎉 Όλες οι δοκιμές του Επιπέδου 3 πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
