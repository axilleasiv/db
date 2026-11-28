import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { TransactionalDB } from "../host/transaction.ts";

const TEST_DIR = "tx-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });

  console.log(
    "🚀 Έναρξη δοκιμών Επιπέδου 3 + Bonuses (SSI, MVCC GC, Version Recovery)...\n",
  );

  const db = new TransactionalDB(TEST_DIR, 10);
  await db.init();

  // ------------------------------------------------------------------
  // 1. Προστασία από Write Skew (Το πρόβλημα των 2 γιατρών σε εφημερία)
  // Κανόνας: Τουλάχιστον 1 γιατρός πρέπει να παραμείνει σε εφημερία.
  // ------------------------------------------------------------------
  const txInit = db.begin();
  txInit.set("doctor:alice", "on_call");
  txInit.set("doctor:bob", "on_call");
  await txInit.commit(); // v1

  const txAlice = db.begin(); // Snapshot v1
  const txBob = db.begin(); // Snapshot v1

  // Και οι δύο διαβάζουν ότι και ο άλλος είναι σε εφημερία
  const bobStatusForAlice = await txAlice.get("doctor:bob");
  const aliceStatusForBob = await txBob.get("doctor:alice");

  assert.equal(bobStatusForAlice, "on_call");
  assert.equal(aliceStatusForBob, "on_call");

  // Ο καθένας γράφει στο ΔΙΚΟ του κλειδί (άρα δεν υπάρχει Write-Write Conflict!)
  txAlice.set("doctor:alice", "off_call");
  txBob.set("doctor:bob", "off_call");

  // Η Alice προλαβαίνει και φεύγει πρώτη (v2)
  await txAlice.commit();

  // Ο Bob ΠΡΕΠΕΙ να μπλοκαριστεί (Write Skew), γιατί το doctor:alice που διάβασε άλλαξε!
  await assert.rejects(
    async () => {
      await txBob.commit();
    },
    /Write Skew/,
    "Το Serializable Isolation έπρεπε να μπλοκάρει το Write Skew!",
  );
  console.log("✅ 1. Serializable Isolation (Write Skew protection): OK");

  // ------------------------------------------------------------------
  // 2. MVCC Garbage Collection με Low Watermark
  // ------------------------------------------------------------------
  const t1 = db.begin();
  t1.set("price", "10");
  await t1.commit(); // v3
  const t2 = db.begin();
  t2.set("price", "20");
  await t2.commit(); // v4

  // Ανοίγουμε έναν αργό reader στην έκδοση v4 (price = "20")
  const slowReader = db.begin();

  const t3 = db.begin();
  t3.set("price", "30");
  await t3.commit(); // v5
  const t4 = db.begin();
  t4.set("price", "40");
  await t4.commit(); // v6

  // Τρέχουμε GC ενώ ο slowReader είναι ανοιχτός στην v4:
  // Πρέπει να διαγράψει την v3 ("10"), αλλά να ΚΡΑΤΗΣΕΙ την v4 ("20")!
  const deleted1 = await db.gc();
  assert.equal(
    deleted1,
    2,
    "Έπρεπε να διαγραφούν η doctor:alice@v1 και η price@v3",
  );
  assert.equal(await slowReader.get("price"), "20");

  // Κλείνουμε τον slowReader και ξανατρέχουμε GC:
  // Τώρα το watermark ανεβαίνει στην v6 -> διαγράφονται οι v4 και v5!
  slowReader.rollback();
  const deleted2 = await db.gc();
  assert.equal(deleted2, 2, "Έπρεπε να διαγραφούν οι v4 και v5");

  const checkPrice = db.begin();
  assert.equal(await checkPrice.get("price"), "40");
  checkPrice.rollback();
  console.log("✅ 2. MVCC Garbage Collection (Low Watermark): OK");

  // ------------------------------------------------------------------
  // 3. Persistent Version Recovery (Κλείσιμο & επανεκκίνηση)
  // ------------------------------------------------------------------
  const lastVersionBeforeClose = db.getCurrentVersion(); // 6
  await db.close();

  const recoveredDb = new TransactionalDB(TEST_DIR, 10);
  await recoveredDb.init();

  assert.equal(
    recoveredDb.getCurrentVersion(),
    lastVersionBeforeClose,
    "Το currentVersion έπρεπε να ανακτηθεί από τον δίσκο!",
  );

  // Νέο commit πρέπει να πάρει έκδοση 7 (όχι 1!)
  const txAfterRestart = recoveredDb.begin();
  assert.equal(await txAfterRestart.get("price"), "40");
  txAfterRestart.set("price", "50");
  const nextVer = await txAfterRestart.commit();
  assert.equal(nextVer, lastVersionBeforeClose + 1);

  await recoveredDb.close();
  console.log("✅ 3. Persistent Version Recovery: OK");

  console.log("\n🎉 Όλα τα bonus του Επιπέδου 3 πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
