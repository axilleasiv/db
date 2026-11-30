// Ελέγχει 4 κλασικά σενάρια βάσεων δεδομένων:
// - Shared(S) Concurrency & Writer(X) Queuing: Δύο readers διαβάζουν ταυτόχρονα,
//   ένας writer περιμένει στην ουρά και ξεμπλοκάρει αυτόματα μόλις γίνουν commit τα reads.
// - Κλασικό Deadlock 2 Συναλλαγών($T_1 \leftrightarrow T_2$): Ακύρωση της νεότερης($T_2$),
//   αυτόματο Undo Rollback της εγγραφής της και επιτυχής ολοκλήρωση της παλαιότερης($T_1$).
// - Κυκλικό Deadlock 3 Κόμβων($T_1 \to T_2 \to T_3 \to T_1$): Γενικευμένη
//   ανίχνευση κύκλου με DFS.
// - Lock Upgrade Deadlock(S → X): Και οι δύο συναλλαγές κρατούν S στο ίδιο κλειδί
//   και ζητούν ταυτόχρονα αναβάθμιση σε X.

import assert from "node:assert/strict";
import { Transactional2PLStore, DeadlockError } from "../host/lock-manager.ts";

const tick = () => new Promise((r) => setTimeout(r, 5));

async function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών Strict Two-Phase Locking (2PL) & Deadlock Detection...\n",
  );

  const store = new Transactional2PLStore({
    "acc:A": "1000",
    "acc:B": "2000",
    "acc:C": "3000",
    "stock:gpu": "5",
  });

  // ==================================================================
  // 1. Συμβατότητα Shared Locks (S + S) & Αυτόματη Αφύπνιση Exclusive (X)
  // ==================================================================
  store.begin("tx-r1");
  store.begin("tx-r2");
  store.begin("tx-w1");

  // Δύο ταυτόχρονοι readers στο ίδιο κλειδί -> δεν μπλοκάρουν μεταξύ τους!
  assert.equal(await store.read("tx-r1", "acc:A"), "1000");
  assert.equal(await store.read("tx-r2", "acc:A"), "1000");

  let writerFinished = false;
  const writerPromise = store.write("tx-w1", "acc:A", "1500").then(() => {
    writerFinished = true;
  });

  await tick();
  assert.equal(
    writerFinished,
    false,
    "Ο writer πρέπει να περιμένει όσο υπάρχουν ενεργοί S holders!",
  );

  store.commit("tx-r1");
  await tick();
  assert.equal(writerFinished, false, "Ο tx-r2 κρατάει ακόμα Shared lock!");

  store.commit("tx-r2");
  await writerPromise; // Τώρα ξεμπλοκάρει αυτόματα!
  assert.equal(writerFinished, true);
  store.commit("tx-w1");
  assert.equal(store.peekRaw("acc:A"), "1500");
  console.log(
    "✅ 1. Shared (S) Concurrency + Exclusive (X) Queueing & Wake-up: OK",
  );

  // ==================================================================
  // 2. Κλασικό 2-Way Deadlock (T1 <-> T2) + Youngest Victim + Undo Rollback
  // ==================================================================
  store.begin("T1-older");
  store.begin("T2-younger");

  // Η T1 κλειδώνει (X) το acc:A, η T2 κλειδώνει (X) το acc:B και γράφει προσωρινή τιμή "9999"
  await store.write("T1-older", "acc:A", "1400");
  await store.write("T2-younger", "acc:B", "9999");

  // Η T1 ζητάει το acc:B -> μπλοκάρει (T1-older -> T2-younger)
  const pT1 = store.write("T1-older", "acc:B", "2100");
  await tick();

  // Η T2 ζητάει το acc:A -> σχηματίζεται κύκλος (T1-older -> T2-younger -> T1-older)!
  const pT2 = store.write("T2-younger", "acc:A", "0");

  const [resT1, resT2] = await Promise.allSettled([pT1, pT2]);

  assert.equal(
    resT2.status,
    "rejected",
    "Η νεότερη συναλλαγή T2-younger έπρεπε να γίνει abort!",
  );
  assert.ok(resT2.reason instanceof DeadlockError);
  assert.equal(resT2.reason.victimTxId, "T2-younger");
  assert.equal(
    resT1.status,
    "fulfilled",
    "Η παλαιότερη συναλλαγή T1-older έπρεπε να ξεμπλοκάρει και να πετύχει!",
  );

  store.commit("T1-older");
  assert.equal(store.peekRaw("acc:A"), "1400");
  assert.equal(
    store.peekRaw("acc:B"),
    "2100",
    "Η βρώμικη εγγραφή 9999 της T2 αναιρέθηκε και εφαρμόστηκε το 2100 της T1!",
  );
  console.log(
    "✅ 2. 2-Way Deadlock Detection, Youngest-Victim Abort & Undo Rollback: OK",
  );

  // ==================================================================
  // 3. Κυκλικό Deadlock 3 Κόμβων (TX1 -> TX2 -> TX3 -> TX1)
  // ==================================================================
  store.begin("TX1");
  store.begin("TX2");
  store.begin("TX3"); // Νεότερη από τις 3

  await store.write("TX1", "acc:A", "100");
  await store.write("TX2", "acc:B", "200");
  await store.write("TX3", "acc:C", "88888"); // Πρέπει να γίνει rollback σε "3000"!

  const w1 = store.read("TX1", "acc:B"); // TX1 -> TX2
  await tick();
  const w2 = store.read("TX2", "acc:C"); // TX2 -> TX3
  await tick();
  const w3 = store.read("TX3", "acc:A"); // TX3 -> TX1 (Κύκλος μήκους 3!)

  const [r1, r2, r3] = await Promise.allSettled([w1, w2, w3]);

  assert.equal(
    r3.status,
    "rejected",
    "Η TX3 (νεότερη στον 3-way κύκλο) έπρεπε να επιλεγεί ως θύμα!",
  );
  assert.equal(r2.status, "fulfilled");
  assert.equal(
    r2.value,
    "3000",
    "Η TX2 πρέπει να διαβάσει την αποκατεστημένη τιμή 3000 μετά το rollback της TX3!",
  );

  // Ολοκληρώνουμε την TX2 ώστε να ελευθερωθεί το acc:B για την TX1
  store.commit("TX2");
  assert.equal(await w1, "200");
  store.commit("TX1");
  console.log("✅ 3. 3-Way Cycle Detection (TX1 -> TX2 -> TX3 -> TX1): OK");

  // ==================================================================
  // 4. Lock Upgrade Deadlock (Και οι 2 κρατούν S και ζητούν αναβάθμιση σε X!)
  // ==================================================================
  store.begin("U1-older");
  store.begin("U2-younger");

  const s1 = Number(await store.read("U1-older", "stock:gpu"));
  const s2 = Number(await store.read("U2-younger", "stock:gpu"));
  assert.equal(s1, 5);
  assert.equal(s2, 5);

  // Και οι δύο προσπαθούν να μειώσουν το stock αναβαθμίζοντας S -> X!
  const up1 = store.write("U1-older", "stock:gpu", String(s1 - 1));
  await tick();
  const up2 = store.write("U2-younger", "stock:gpu", String(s2 - 1));

  const [uRes1, uRes2] = await Promise.allSettled([up1, up2]);

  assert.equal(
    uRes2.status,
    "rejected",
    "Το upgrade της U2-younger έπρεπε να προκαλέσει DeadlockError!",
  );
  assert.equal(
    uRes1.status,
    "fulfilled",
    "Η U1-older έπρεπε να αναβαθμίσει το lock σε X και να γράψει 4!",
  );
  store.commit("U1-older");
  assert.equal(
    store.peekRaw("stock:gpu"),
    "4",
    "Αποτράπηκε το Lost Update (stock:gpu = 4)!",
  );
  console.log(
    "✅ 4. Lock Upgrade Deadlock (S -> X) & Lost Update Prevention: OK",
  );

  console.log("\n📋 Καταγεγραμμένα Deadlocks στον LockManager:");
  console.table(
    store.lockManager.deadlockHistory.map((d, i) => ({
      "#": i + 1,
      "Κύκλος Αναμονής (WFG)": d.cycle.join(" -> "),
      "Θύμα (Youngest Tx)": d.victimTxId,
    })),
  );

  console.log(
    "\n🎉 Όλες οι δοκιμές Two-Phase Locking & Deadlock Detection πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
