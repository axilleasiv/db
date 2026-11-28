import assert from "node:assert/strict";
import { rm, readdir, open } from "node:fs/promises";
import { join } from "node:path";
import { BitcaskDB } from "../host/disk.ts";

const TEST_DIR = "bitcask-test-data";

async function runTests() {
  // Καθαρισμός φακέλου από προηγούμενες δοκιμές
  await rm(TEST_DIR, { recursive: true, force: true });

  console.log(
    "🚀 Έναρξη δοκιμών Bitcask (Segmentation, Compaction, Hint Files, CRC32)...\n",
  );

  // ------------------------------------------------------------------
  // 1. Εγγραφές, Updates, Tombstones & Log Segmentation
  // ------------------------------------------------------------------
  // Μικρό όριο (90 bytes ανά segment) ώστε να προκληθεί rotation σε πολλαπλά .wal
  const db = new BitcaskDB(TEST_DIR, 90);
  await db.open();

  await db.set("user:1", "Nikos");
  await db.set("user:1", "Nikos Papadopoulos"); // Update (παλιά τιμή μένει ως σκουπίδι)
  await db.set("user:2", "Maria");
  await db.set("user:3", "Kostas");
  await db.set("user:4", "Eleni");
  await db.delete("user:2"); // Tombstone

  assert.equal(await db.get("user:1"), "Nikos Papadopoulos");
  assert.equal(await db.get("user:2"), null);
  assert.equal(await db.get("user:3"), "Kostas");
  assert.equal(await db.get("user:4"), "Eleni");
  assert.equal(await db.get("user:999"), null);

  let files = await readdir(TEST_DIR);
  const walsBefore = files.filter((f) => f.endsWith(".wal")).sort();
  assert.ok(
    walsBefore.length >= 2,
    `Έπρεπε να υπάρχουν >= 2 WAL segments, βρέθηκαν: ${walsBefore}`,
  );
  console.log("✅ 1. Set, Get, Delete & Log Segmentation: OK", walsBefore);

  // ------------------------------------------------------------------
  // 2. Compaction & Δημιουργία Hint File
  // ------------------------------------------------------------------
  await db.compact();

  files = await readdir(TEST_DIR);
  const walsAfter = files.filter((f) => f.endsWith(".wal"));
  const hintsAfter = files.filter((f) => f.endsWith(".hint"));

  assert.equal(
    walsAfter.length,
    1,
    "Έπρεπε να μείνει 1 καθαρό .wal μετά το compaction",
  );
  assert.equal(hintsAfter.length, 1, "Έπρεπε να δημιουργηθεί 1 .hint αρχείο");

  // Επιβεβαίωση αναγνώσεων μετά το compaction
  assert.equal(await db.get("user:1"), "Nikos Papadopoulos");
  assert.equal(await db.get("user:2"), null);
  assert.equal(await db.get("user:3"), "Kostas");
  console.log("✅ 2. Compaction & Hint File creation: OK", {
    walsAfter,
    hintsAfter,
  });

  await db.close();

  // ------------------------------------------------------------------
  // 3. Recovery από Hint File (Κλείσιμο & επανεκκίνηση)
  // ------------------------------------------------------------------
  const recoveredDb = new BitcaskDB(TEST_DIR, 90);
  await recoveredDb.open();

  assert.equal(await recoveredDb.get("user:1"), "Nikos Papadopoulos");
  assert.equal(await recoveredDb.get("user:2"), null);
  assert.equal(await recoveredDb.get("user:3"), "Kostas");
  assert.equal(await recoveredDb.get("user:4"), "Eleni");
  console.log("✅ 3. Fast Recovery μέσω Hint File: OK");

  // ------------------------------------------------------------------
  // 4. Έλεγχος Ακεραιότητας CRC32 (Προσομοίωση Bit Rot / Corruption)
  // ------------------------------------------------------------------
  // Αλλοιώνουμε σκόπιμα 1 byte μέσα στο ενεργό .wal αρχείο
  const walFile = join(TEST_DIR, walsAfter[0]);
  const fh = await open(walFile, "r+");
  const byteBuf = new Uint8Array(1);
  await fh.read(byteBuf, 0, 1, 20); // Διαβάζουμε το byte στη θέση 20
  byteBuf[0] ^= 0xff; // Αναστρέφουμε όλα τα bits του (bit flip)
  await fh.write(byteBuf, 0, 1, 20); // Το ξαναγράφουμε αλλοιωμένο
  await fh.sync();
  await fh.close();

  // Η ανάγνωση του αλλοιωμένου κλειδιού ΠΡΕΠΕΙ να πετάξει σφάλμα CRC
  await assert.rejects(
    async () => {
      await recoveredDb.get("user:1");
    },
    /CRC error/,
    "Το CRC32 έπρεπε να εντοπίσει την αλλοίωση δεδομένων!",
  );

  await recoveredDb.close();
  console.log("✅ 4. CRC32 Corruption Detection (Bit Flip): OK");

  console.log(
    "\n🎉 Όλες οι δοκιμές του Επιπέδου 1 (Bitcask) πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
