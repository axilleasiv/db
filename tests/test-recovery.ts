// Ελέγχει ταυτόχρονα και τα 3 κρίσιμα σενάρια crash:
// tx - 1(Committed + No - Force): Έγινε COMMIT, αλλά το crash συνέβη πριν το flushDataFile()
// $\rightarrow$ το REDO επαναφέρει τη νέα τιμή.
// tx - 2(Uncommitted + Steal): Δεν πρόλαβε να κάνει COMMIT, αλλά η dirty σελίδα της
// είχε ήδη γραφτεί στον δίσκο(forceStealFlush = true) $\rightarrow$ το UNDO επαναφέρει
// την παλιά τιμή.Torn Write: Μια μισογραμμένη, κατεστραμμένη γραμμή στο τέλος του wal.log
// $\rightarrow$ εντοπίζεται από το checksum και αγνοείται χωρίς να σπάσει η ανάκτηση.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { RecoverableDB } from "../host/recovery.ts";

const TEST_DIR = "recovery-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών Crash Recovery Simulation (ARIES: Analysis -> Redo -> Undo)...\n",
  );

  // ------------------------------------------------------------------
  // Βήμα 1: Αρχική κατάσταση & Checkpoint στον δίσκο
  // ------------------------------------------------------------------
  const db = new RecoverableDB(TEST_DIR);
  await db.open();

  await db.beginTx("tx-init");
  await db.update("tx-init", "balance:alice", "1000");
  await db.update("tx-init", "balance:bob", "500");
  await db.commitTx("tx-init");
  await db.flushDataFile(); // Checkpoint στον δίσκο

  // ------------------------------------------------------------------
  // Βήμα 2: Ενέργειες ακριβώς πριν το Crash!
  // ------------------------------------------------------------------
  // Α) tx-1: COMMITTED αλλά ΔΕΝ έχει γραφτεί ακόμα στο data.json (No-Force -> θέλει REDO)
  await db.beginTx("tx-1");
  await db.update("tx-1", "balance:alice", "1250", false);
  await db.commitTx("tx-1");

  // Β) tx-2: UNCOMMITTED αλλά η dirty αλλαγή της πρόλαβε να γραφτεί στο data.json (Steal -> θέλει UNDO)
  await db.beginTx("tx-2");
  await db.update("tx-2", "balance:bob", "9999", true); // forceStealFlush = true!
  await db.update("tx-2", "temp:uncommitted", "should-vanish", true);

  // Γ) Απότομο Crash (χάνεται η RAM) + Torn Write στο τέλος του WAL!
  await db.simulateCrash();
  await db.injectCorruptedWalTail(
    'deadbeef|{"lsn":99,"txId":"tx-3","type":"UPDA',
  );

  console.log(
    "💥 Προσομοιώθηκε απότομο Crash (SIGKILL) + Torn WAL tail write!\n",
  );

  // ------------------------------------------------------------------
  // Βήμα 3: Επανεκκίνηση βάσης & Αυτόματη Ανάκτηση (Recovery)
  // ------------------------------------------------------------------
  const recoveredDb = new RecoverableDB(TEST_DIR);
  const report = await recoveredDb.open();

  console.log("📋 Αναφορά ARIES Recovery:");
  console.table([
    {
      "Έγκυρα WAL Records": report.totalLogRecords,
      "Torn/Corrupted Lines": report.corruptedTailLines,
      "Committed Txs": report.committedTxs.join(", "),
      "Aborted (Uncommitted) Txs": report.abortedTxs.join(", "),
      "REDO Applied": report.redoApplied,
      "UNDO Applied": report.undoApplied,
    },
  ]);

  // Επαλήθευση αποτελεσμάτων
  assert.equal(
    report.corruptedTailLines,
    1,
    "Έπρεπε να εντοπιστεί η 1 torn-write γραμμή",
  );
  assert.ok(
    report.committedTxs.includes("tx-1"),
    "Η tx-1 έπρεπε να αναγνωριστεί ως COMMITTED",
  );
  assert.ok(
    report.abortedTxs.includes("tx-2"),
    "Η tx-2 έπρεπε να αναγνωριστεί ως UNCOMMITTED/ABORTED",
  );

  // 1. Έλεγχος REDO: η committed αλλαγή της Alice (1250) σώθηκε!
  assert.equal(
    recoveredDb.get("balance:alice"),
    "1250",
    "Το REDO έπρεπε να επαναφέρει balance:alice = 1250",
  );

  // 2. Έλεγχος UNDO: η uncommitted αλλαγή του Bob (9999) αναιρέθηκε πίσω στο 500!
  assert.equal(
    recoveredDb.get("balance:bob"),
    "500",
    "Το UNDO έπρεπε να επαναφέρει balance:bob = 500",
  );

  // 3. Έλεγχος UNDO νέου κλειδιού: το temp:uncommitted διαγράφηκε εντελώς!
  assert.equal(
    recoveredDb.get("temp:uncommitted"),
    null,
    "Το uncommitted νέο κλειδί έπρεπε να εξαφανιστεί",
  );

  console.log("\n✅ 1. REDO (Committed No-Force Tx): balance:alice = 1250 OK");
  console.log(
    "✅ 2. UNDO (Uncommitted Steal Tx): balance:bob = 500, temp:uncommitted = null OK",
  );
  console.log("✅ 3. Torn Write Protection (Checksum validation): OK");

  await recoveredDb.close();
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές Crash Recovery Simulation πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
