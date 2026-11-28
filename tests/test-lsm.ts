import assert from "node:assert/strict";
import { rm, readdir } from "node:fs/promises";
import { LSMTreeDB } from "../host/lsm.ts";

const TEST_DIR = "lsm-test-data";

async function runTests() {
  // Καθαρισμός φακέλου από προηγούμενες δοκιμές
  await rm(TEST_DIR, { recursive: true, force: true });

  console.log("🚀 Έναρξη δοκιμών LSM-Tree (WAL, Compaction, Recovery)...\n");

  // ------------------------------------------------------------------
  // 1. Εγγραφές, Auto-Flush & Πολλαπλά SSTables
  // ------------------------------------------------------------------
  const db = new LSMTreeDB(TEST_DIR, 4); // Όριο 4 εγγραφές ανά MemTable
  await db.init();

  // 1ο batch (4 εγγραφές) -> Flush σε sstable-1.db
  await db.set("apple", "μήλο");
  await db.set("banana", "μπανάνα");
  await db.set("cherry", "κεράσι");
  await db.set("fig", "σύκο");

  // 2ο batch (4 εγγραφές) -> Flush σε sstable-2.db (update + delete)
  await db.set("banana", "μπανάνα Κρήτης"); // Ενημέρωση υπάρχοντος
  await db.delete("cherry"); // Tombstone (διαγραφή)
  await db.set("date", "χουρμάς");
  await db.set("grape", "σταφύλι");

  // 3ο batch (2 εγγραφές) -> Μένουν στο MemTable + memtable.wal (δεν γίνεται flush)
  await db.set("elderberry", "σαμπούκος");
  await db.set("kiwi", "ακτινίδιο");

  let files = await readdir(TEST_DIR);
  const sstablesBefore = files.filter((f) => f.startsWith("sstable-"));
  assert.equal(
    sstablesBefore.length,
    2,
    "Έπρεπε να υπάρχουν 2 SSTables πριν το compaction",
  );
  assert.ok(
    files.includes("memtable.wal"),
    "Έπρεπε να υπάρχει το memtable.wal",
  );
  console.log("✅ 1. Auto-Flush & WAL creation: OK", sstablesBefore);

  // ------------------------------------------------------------------
  // 2. Αναγνώσεις (get), Tombstones, Bloom Filter & Range Scan
  // ------------------------------------------------------------------
  assert.equal(await db.get("banana"), "μπανάνα Κρήτης");
  assert.equal(await db.get("cherry"), null); // Διαγραμμένο
  assert.equal(await db.get("elderberry"), "σαμπούκος"); // Από MemTable
  assert.equal(await db.get("mango"), null); // Ανύπαρκτο (κόβεται από Bloom Filter)

  const range = await db.scan("banana", "fig");
  assert.deepEqual(range, [
    ["banana", "μπανάνα Κρήτης"],
    ["date", "χουρμάς"],
    ["elderberry", "σαμπούκος"],
    ["fig", "σύκο"],
  ]);
  console.log("✅ 2. Get, Tombstones, Bloom Filter & Range Scan: OK");

  // ------------------------------------------------------------------
  // 3. Merge Compaction (Συγχώνευση SSTables & καθαρισμός Tombstones)
  // ------------------------------------------------------------------
  await db.compact();

  files = await readdir(TEST_DIR);
  const sstablesAfter = files.filter((f) => f.startsWith("sstable-"));
  assert.equal(
    sstablesAfter.length,
    1,
    "Έπρεπε να μείνει μόνο 1 συγχωνευμένο SSTable",
  );
  assert.equal(sstablesAfter[0], "sstable-3.db");

  // Επιβεβαίωση ότι όλα τα δεδομένα διαβάζονται σωστά και μετά το compaction
  assert.equal(await db.get("banana"), "μπανάνα Κρήτης");
  assert.equal(await db.get("cherry"), null);
  assert.equal(await db.get("apple"), "μήλο");
  console.log("✅ 3. Merge Compaction: OK", sstablesAfter);

  // ------------------------------------------------------------------
  // 4. Crash Recovery (Κλείσιμο & επανεκκίνηση από τον δίσκο)
  // ------------------------------------------------------------------
  await db.close();

  // Νέο instance που διαβάζει από τον ίδιο φάκελο
  const recoveredDb = new LSMTreeDB(TEST_DIR, 4);
  await recoveredDb.init();

  // Έλεγχος δεδομένων που ήρθαν από το sstable-3.db
  assert.equal(await recoveredDb.get("apple"), "μήλο");
  assert.equal(await recoveredDb.get("banana"), "μπανάνα Κρήτης");
  assert.equal(await recoveredDb.get("cherry"), null);
  assert.equal(await recoveredDb.get("grape"), "σταφύλι");

  // Έλεγχος δεδομένων που ΔΕΝ είχαν γίνει flush και ανακτήθηκαν από το memtable.wal!
  assert.equal(await recoveredDb.get("elderberry"), "σαμπούκος");
  assert.equal(await recoveredDb.get("kiwi"), "ακτινίδιο");

  await recoveredDb.close();
  console.log("✅ 4. Crash Recovery (SSTables + MemTable WAL): OK");

  console.log(
    "\n🎉 Όλες οι δοκιμές του Επιπέδου 2 (LSM-Tree) πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
