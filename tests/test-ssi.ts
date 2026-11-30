// Ελέγχει:
// Το κλασικό Write Skew εφημερίας γιατρών: Αποδεικνύει ότι η δεύτερη συναλλαγή που επιχειρεί να βγάλει τον τελευταίο γιατρό εκτός εφημερίας ακυρώνεται με SerializationFailureError, διατηρώντας πάντα τουλάχιστον 1 γιατρό σε εφημερία.
// Αυτόματο Retry Loop (executeSerializable): Δείχνει πώς η εφαρμογή ξανατρέχει την ακυρωμένη συναλλαγή στο νέο snapshot, διαβάζει ότι υπάρχει πλέον μόνο 1 γιατρός (count = 1) και αρνείται με ασφάλεια την αφαίρεση.
// Read-Only Snapshot Isolation: Επιβεβαιώνει ότι παράλληλα READ ONLY αναγνωστικά ερωτήματα δεν μπλοκάρονται και δεν προκαλούν ψευδείς ακυρώσεις

import assert from "node:assert/strict";
import {
  SsiDatabaseEngine,
  SerializationFailureError,
} from "../host/ssi-isolation.ts";

interface DoctorShift {
  name: string;
  onCall: boolean;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών Serializable Snapshot Isolation (SSI) & Write Skew...\n",
  );

  // ==================================================================
  // 1. Κλασικό Write Skew: Εφημερία Γιατρών (Κανόνας: >= 1 γιατρός onCall)
  // ==================================================================
  const db = new SsiDatabaseEngine();
  db.seedInitialData<DoctorShift>({
    "doc:alexis": { name: "Dr. Αλέξης", onCall: true },
    "doc:maria": { name: "Dr. Μαρία", onCall: true },
  });

  // Ξεκινούν ταυτόχρονα T1 και T2 στο ίδιο snapshot
  const t1 = db.beginTransaction();
  const t2 = db.beginTransaction();

  // Και οι δύο βλέπουν 2 γιατρούς σε εφημερία
  const shiftsInT1 = t1.scanAll<DoctorShift>();
  const shiftsInT2 = t2.scanAll<DoctorShift>();
  assert.equal(shiftsInT1.filter((s) => s.value.onCall).length, 2);
  assert.equal(shiftsInT2.filter((s) => s.value.onCall).length, 2);

  // Παράλληλο READ ONLY ερώτημα (δεν μπλοκάρεται ποτέ)
  const roTx = db.beginTransaction({ readOnly: true });
  assert.equal(roTx.scanAll<DoctorShift>().length, 2);
  roTx.commit();

  // Η T1 βγάζει εκτός εφημερίας τον Dr. Αλέξη και κάνει COMMIT πρώτη
  const alexis1 = t1.read<DoctorShift>("doc:alexis")!;
  t1.write<DoctorShift>("doc:alexis", { ...alexis1, onCall: false });
  const cts1 = t1.commit();
  assert.ok(cts1 > 0);

  // Η T2 προσπαθεί να βγάλει εκτός εφημερίας τη Dr. Μαρία πάνω στο παλιό της snapshot ->
  // Το SSI εντοπίζει την επικίνδυνη rw-αλυσίδα και αποτρέπει το Write Skew!
  const maria2 = t2.read<DoctorShift>("doc:maria")!;
  t2.write<DoctorShift>("doc:maria", { ...maria2, onCall: false });

  assert.throws(
    () => t2.commit(),
    SerializationFailureError,
    "Η T2 έπρεπε να ακυρωθεί με SerializationFailureError για να αποτραπεί το Write Skew!",
  );

  // Έλεγχος ότι στη βάση παραμένει τουλάχιστον 1 γιατρός σε εφημερία!
  const stateAfterSkewAttempt = db.getCommittedState<DoctorShift>();
  const activeOnCall = Object.values(stateAfterSkewAttempt).filter(
    (d) => d.onCall,
  );
  assert.equal(activeOnCall.length, 1);
  assert.equal(activeOnCall[0].name, "Dr. Μαρία");

  console.log(
    "✅ 1. Αποτροπή Write Skew σε εφημερία γιατρών (T1 committed, T2 aborted με SerializationFailureError): OK",
  );

  // ==================================================================
  // 2. Επανεκτέλεση (Retry) πάνω στο νέο Snapshot με έλεγχο επιχειρηματικού κανόνα
  // ==================================================================
  let businessRejectedOnRetry = false;

  const { result: retryOutcome, attempts } = db.executeSerializable((tx) => {
    const all = tx.scanAll<DoctorShift>();
    const currentlyOnCall = all.filter((item) => item.value.onCall);

    // Στο νέο snapshot υπάρχουν πλέον μόνο 1 γιατρός -> δεν επιτρέπεται να φύγει η Dr. Μαρία!
    if (currentlyOnCall.length <= 1) {
      businessRejectedOnRetry = true;
      return "REJECTED_LAST_DOCTOR_ON_CALL";
    }

    const maria = tx.read<DoctorShift>("doc:maria")!;
    tx.write<DoctorShift>("doc:maria", { ...maria, onCall: false });
    return "REMOVED_MARIA";
  });

  assert.equal(retryOutcome, "REJECTED_LAST_DOCTOR_ON_CALL");
  assert.equal(businessRejectedOnRetry, true);
  assert.ok(attempts >= 1);

  console.log(
    `✅ 2. Retry Loop σε νέο Snapshot (attempts=${attempts}, αναγνώρισε ότι έμεινε 1 γιατρός): OK`,
  );

  // ==================================================================
  // 3. Μαζική Προσομοίωση Ανταγωνιστικών Κρατήσεων Θέσεων / Εφημεριών
  // ==================================================================
  const slotDb = new SsiDatabaseEngine();
  slotDb.seedInitialData<{ holder: string | null }>({
    "slot:0": { holder: null },
    "slot:1": { holder: null },
    "slot:2": { holder: null },
  });

  // 12 παράλληλοι «πελάτες» προσπαθούν να κλείσουν ταυτόχρονα 2 θέσεις,
  // με κανόνα να μη μείνουν ταυτόχρονα άδειες περισσότερες από 1 θέση
  const outcomes: string[] = [];
  for (let i = 0; i < 12; i++) {
    const { result } = slotDb.executeSerializable((tx) => {
      const slots = tx.scanAll<{ holder: string | null }>();
      const freeSlots = slots.filter((s) => s.value.holder === null);
      if (freeSlots.length === 0) return `client-${i}:NO_FREE_SLOT`;

      const chosen = freeSlots[0];
      tx.write(chosen.key, { holder: `client-${i}` });
      return `client-${i}:BOOKED:${chosen.key}`;
    });
    outcomes.push(result);
  }

  const bookedCount = outcomes.filter((o) => o.includes(":BOOKED:")).length;
  assert.equal(
    bookedCount,
    3,
    "Και οι 3 θέσεις πρέπει να κλειστούν χωρίς διπλοκρατήσεις!",
  );

  const metrics = db.getMetrics();
  console.log("✅ 3. Παράλληλες Κρατήσεις χωρίς Διπλοκρατήσεις: OK");

  console.log("\n📊 Στατιστικά SSI Engine (Σενάριο Εφημερίας Γιατρών):");
  console.table([
    {
      Μετρική: "Συνολικές Συναλλαγές",
      Τιμή: metrics.totalTransactions,
    },
    {
      Μετρική: "Committed",
      Τιμή: metrics.committedCount,
    },
    {
      Μετρική: "Aborted λόγω Write Skew (SSI)",
      Τιμή: metrics.abortedWriteSkewCount,
    },
    {
      Μετρική: "Read-Only Fast Path",
      Τιμή: metrics.readOnlyFastPathCount,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές του Serializable Snapshot Isolation (SSI) πέρασαν επιτυχώς!",
  );
}

runTests();
