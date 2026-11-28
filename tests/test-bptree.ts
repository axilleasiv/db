// Επίτηδες δίνουμε μικρό maxKeys = 6 και μικρό Buffer Pool(6 frames = 24KB RAM)
// ενώ εισάγουμε 150 κλειδιά, ώστε να προκληθούν πολλαπλά Leaf
// / Internal Splits(ύψος 3 + επίπεδα) και δεκάδες LRU Evictions στον δίσκο:

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { BPlusTree } from "../host/bptree.ts";

const TEST_DIR = "bptree-test-data";
const DB_FILE = `${TEST_DIR}/index.bpt`;

function padKey(n: number): string {
  return `user:${String(n).padStart(4, "0")}`;
}

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log("🚀 Έναρξη δοκιμών B+ Tree & LRU Buffer Pool (4KB Pages)...\n");

  // maxKeys = 6, bufferPoolFrames = 6 (μόλις 6 σελίδες στη RAM!)
  const tree = new BPlusTree(DB_FILE, 6, 6);
  await tree.init();

  // ------------------------------------------------------------------
  // 1. Εισαγωγή 150 κλειδιών με ανακατεμένη σειρά -> Πολλαπλά Page Splits
  // ------------------------------------------------------------------
  const TOTAL = 150;
  for (let i = 0; i < TOTAL; i++) {
    // Ανακατεμένη σειρά (όχι σειριακή) για έλεγχο splits στη μέση/αρχή/τέλος
    const num = (i * 37) % TOTAL;
    await tree.set(padKey(num), `val-${num}`);
  }

  // Update υπάρχοντος κλειδιού
  await tree.set(padKey(42), "updated-42");

  const info = await tree.getTreeInfo();
  const stats = tree.pool.getStats();
  console.log("Δομή B+ Tree:", info);
  console.log("Στατιστικά Buffer Pool:", stats);

  assert.ok(
    info.height >= 3,
    `Με 150 κλειδιά και maxKeys=6 το ύψος έπρεπε να είναι >= 3 (είναι ${info.height})`,
  );
  assert.ok(
    stats.evictions > 20,
    "Το μικρό Buffer Pool (6 frames) έπρεπε να έχει κάνει δεκάδες LRU evictions",
  );
  assert.ok(
    stats.hits > stats.misses,
    "Το Buffer Pool έπρεπε να πετυχαίνει υψηλό cache hit rate",
  );
  console.log(
    "✅ 1. Εισαγωγή 150 κλειδιών, Multi-level Splits & LRU Evictions: OK",
  );

  // ------------------------------------------------------------------
  // 2. Έλεγχος Point Lookups (O(log_B N))
  // ------------------------------------------------------------------
  for (let i = 0; i < TOTAL; i++) {
    const expected = i === 42 ? "updated-42" : `val-${i}`;
    const actual = await tree.get(padKey(i));
    assert.equal(actual, expected, `Λάθος τιμή για το κλειδί ${padKey(i)}`);
  }
  assert.equal(await tree.get("user:9999"), null);
  console.log("✅ 2. Point Lookups σε όλα τα 150 κλειδιά: OK");

  // ------------------------------------------------------------------
  // 3. Γρήγορο Range Scan μέσω της αλυσίδας φύλλων (nextLeafPageId)
  // ------------------------------------------------------------------
  const range = await tree.rangeScan(padKey(20), padKey(35));
  assert.equal(
    range.length,
    16,
    "Το διάστημα [20..35] πρέπει να έχει ακριβώς 16 εγγραφές",
  );
  assert.equal(range[0][0], padKey(20));
  assert.equal(range[15][0], padKey(35));
  // Επιβεβαίωση απόλυτης ταξινόμησης
  for (let i = 1; i < range.length; i++) {
    assert.ok(range[i - 1][0] < range[i][0]);
  }
  console.log("✅ 3. Range Scan πάνω στη συνδεδεμένη λίστα των Leaf Pages: OK");

  // ------------------------------------------------------------------
  // 4. Έλεγχος Pinning προστασίας στο Buffer Pool
  // ------------------------------------------------------------------
  // Καρφιτσώνουμε (pin) τη σελίδα 0 και φορτώνουμε 10 άλλες σελίδες:
  // η σελίδα 0 ΔΕΝ επιτρέπεται να γίνει evict όσο έχει pinCount > 0!
  const metaBuf = await tree.pool.fetchPage(0);
  metaBuf[4095] = 99; // Σημάδι στη μνήμη χωρίς dirty flag
  for (let p = 1; p <= 10; p++) {
    await tree.pool.fetchPage(p);
    tree.pool.unpinPage(p, false);
  }
  const metaAgain = await tree.pool.fetchPage(0);
  assert.equal(
    metaAgain[4095],
    99,
    "Η pinned σελίδα 0 δεν έπρεπε να έχει εκδιωχθεί από τη RAM!",
  );
  tree.pool.unpinPage(0, false);
  tree.pool.unpinPage(0, false);
  console.log("✅ 4. Προστασία Pinned Pages από LRU Eviction: OK");

  // ------------------------------------------------------------------
  // 5. Persistence & Επανεκκίνηση από το αρχείο 4KB σελίδων
  // ------------------------------------------------------------------
  await tree.close();

  const reopened = new BPlusTree(DB_FILE, 6, 8);
  await reopened.init();
  assert.equal(await reopened.get(padKey(0)), "val-0");
  assert.equal(await reopened.get(padKey(42)), "updated-42");
  assert.equal(await reopened.get(padKey(149)), "val-149");
  await reopened.close();
  console.log(
    "✅ 5. Disk Persistence & Reopen επαλήθευση (Page 0 Header + Nodes): OK",
  );

  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές του B+ Tree & Buffer Pool πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
