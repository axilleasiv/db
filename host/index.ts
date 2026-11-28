import { rm } from "node:fs/promises";
import { LSMTreeDB } from "./lsm.ts";

async function main() {
  const dir = "lsm-data";
  await rm(dir, { recursive: true, force: true });

  // MemTable με όριο 4 εγγραφές για να δούμε εύκολα πολλαπλά SSTables
  const db = new LSMTreeDB(dir, 4);
  await db.init();

  // 1ο batch -> δημιουργεί sstable-1.db
  await db.set("apple", "μήλο");
  await db.set("cherry", "κεράσι");
  await db.set("banana", "μπανάνα");
  await db.set("fig", "σύκο");

  // 2ο batch -> δημιουργεί sstable-2.db (ενημερώνει το banana & διαγράφει το cherry)
  await db.set("banana", "μπανάνα Κρήτης");
  await db.delete("cherry");
  await db.set("date", "χουρμάς");
  await db.set("grape", "σταφύλι");

  // Μένει στο MemTable (δεν έχει γίνει ακόμα flush)
  await db.set("elderberry", "σαμπούκος");

  console.log("Αναζητήσεις:");
  console.log("  banana =", await db.get("banana")); // μπανάνα Κρήτης (από sstable-2)
  console.log("  cherry =", await db.get("cherry")); // null (tombstone στο sstable-2)
  console.log("  mango  =", await db.get("mango")); // null (κόβεται από Bloom Filter!)

  console.log("\nRange Query (banana έως fig):");
  const range = await db.scan("banana", "fig");
  for (const [k, v] of range) {
    console.log(`  ${k} -> ${v}`);
  }
}

main().catch(console.error);
