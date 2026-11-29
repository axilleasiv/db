// Δοκιμάζει 3 κρίσιμα σενάρια πάνω σε 2 ξεχωριστά LSMTreeDB shards:
// Ατομική Μεταφορά(Happy Path): Αφαίρεση 100€ από τη Μαρία(Shard A)
// και πρόσθεση 100€ στον Νίκο(Shard B) $\rightarrow$ COMMITTED.
// Βλάβη στο Phase 1(Atomic Rollback): Το Shard B αποτυγχάνει στο prepare()
// $\rightarrow$ το σύστημα κάνει ABORT και το υπόλοιπο της Μαρίας στο Shard A
// μένει εντελώς ανέπαφο.Lock Conflict(Concurrency): Μια δεύτερη συναλλαγή
// προσπαθεί να πειράξει κλειδί που είναι ήδη κλειδωμένο σε PREPARING κατάσταση
// από άλλη συναλλαγή $\rightarrow$ απορρίπτεται καθαρά χωρίς data corruption.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { LSMTreeDB } from "../host/lsm.ts";
import { TransactionCoordinator, TwoPhaseParticipant } from "../host/2pc.ts";

const TEST_DIR = "2pc-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών Two-Phase Commit (2PC) Distributed Transactions...\n",
  );

  // 2 ξεχωριστά Shards (LSM-Tree instances)
  const dbShardA = new LSMTreeDB(`${TEST_DIR}/shard-a`, 16);
  const dbShardB = new LSMTreeDB(`${TEST_DIR}/shard-b`, 16);
  await dbShardA.init();
  await dbShardB.init();

  // Αρχικά υπόλοιπα
  await dbShardA.set("acc:maria", "500");
  await dbShardB.set("acc:nikos", "200");

  const shardA = new TwoPhaseParticipant("shard-A", dbShardA);
  const shardB = new TwoPhaseParticipant("shard-B", dbShardB);

  const coordinator = new TransactionCoordinator();
  coordinator.registerParticipant(shardA);
  coordinator.registerParticipant(shardB);

  // ==================================================================
  // 1. Επιτυχής Κατανεμημένη Μεταφορά: Μαρία (-100) -> Νίκος (+100)
  // ==================================================================
  const tx1 = await coordinator.executeTransaction([
    { shardId: "shard-A", key: "acc:maria", value: "400" },
    { shardId: "shard-B", key: "acc:nikos", value: "300" },
  ]);

  assert.equal(tx1.committed, true, "Η tx1 έπρεπε να γίνει COMMIT");
  assert.equal(await dbShardA.get("acc:maria"), "400");
  assert.equal(await dbShardB.get("acc:nikos"), "300");
  assert.equal(
    shardA.getActiveLockCount(),
    0,
    "Όλα τα locks έπρεπε να έχουν ελευθερωθεί",
  );
  assert.equal(shardB.getActiveLockCount(), 0);
  console.log(
    "✅ 1. Επιτυχές 2PC Commit σε 2 Shards (Μαρία=400, Νίκος=300): OK",
  );

  // ==================================================================
  // 2. Αποτυχία στο Shard B κατά το Prepare -> Αυτόματο Rollback στο Shard A!
  // ==================================================================
  shardB.simulatePrepareFailure = true;

  const tx2 = await coordinator.executeTransaction([
    { shardId: "shard-A", key: "acc:maria", value: "100" }, // Θα πέρναγε αν δεν υπήρχε 2PC!
    { shardId: "shard-B", key: "acc:nikos", value: "600" },
  ]);

  assert.equal(tx2.committed, false, "Η tx2 έπρεπε να γίνει ABORT");
  assert.equal(
    await dbShardA.get("acc:maria"),
    "400",
    "Το Shard A έπρεπε να μείνει ανέπαφο (400)!",
  );
  assert.equal(
    await dbShardB.get("acc:nikos"),
    "300",
    "Το Shard B έπρεπε να μείνει ανέπαφο (300)!",
  );
  assert.equal(
    shardA.getActiveLockCount(),
    0,
    "Τα locks του Shard A έπρεπε να ελευθερωθούν μετά το Abort",
  );
  shardB.simulatePrepareFailure = false;
  console.log(
    `✅ 2. Atomic Rollback μετά από αποτυχία κόμβου (${tx2.reason}): OK`,
  );

  // ==================================================================
  // 3. Lock Conflict: Ενεργό lock από manual prepare μπλοκάρει ανταγωνιστική tx
  // ==================================================================
  const prepA = await shardA.prepare("tx-manual", [
    { shardId: "shard-A", key: "acc:maria", value: "350" },
  ]);
  assert.equal(prepA.vote, "YES");

  // Ανταγωνιστική συναλλαγή προσπαθεί να πειράξει το acc:maria όσο είναι κλειδωμένο
  const tx3 = await coordinator.executeTransaction([
    { shardId: "shard-A", key: "acc:maria", value: "999" },
    { shardId: "shard-B", key: "acc:nikos", value: "999" },
  ]);

  assert.equal(
    tx3.committed,
    false,
    "Η tx3 έπρεπε να απορριφθεί λόγω lock conflict",
  );
  assert.equal(
    await dbShardB.get("acc:nikos"),
    "300",
    "Το Shard B δεν έπρεπε να επηρεαστεί",
  );

  // Ολοκλήρωση της αρχικής tx-manual
  await shardA.commit("tx-manual");
  assert.equal(await dbShardA.get("acc:maria"), "350");
  assert.equal(shardA.getActiveLockCount(), 0);
  console.log(`✅ 3. Lock Conflict Isolation (${tx3.reason}): OK`);

  console.log("\n📋 Coordinator Decision Log:");
  console.table(coordinator.log);

  await dbShardA.close();
  await dbShardB.close();
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές του Two-Phase Commit (2PC) πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
