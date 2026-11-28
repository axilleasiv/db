import { unlink } from "node:fs/promises";
import { BitcaskDB } from "./disk.ts";

async function main() {
  const dbPath = "data.wal";

  // Καθαρίζουμε τυχόν παλιό αρχείο από το προηγούμενο τεστ
  await unlink(dbPath).catch(() => {});

  const db = new BitcaskDB(dbPath);
  await db.open();

  // 1. Εγγραφές και επαναλαμβανόμενες ενημερώσεις στο ίδιο κλειδί
  await db.set("user:1", "Nikos");
  await db.set("user:1", "Nikos Papadopoulos"); // Παλιά τιμή μένει στο WAL ως σκουπίδι
  await db.set("user:2", "Maria");
  await db.set("user:3", "Kostas");

  // 2. Διαγραφή με Tombstone
  await db.delete("user:2");

  console.log("Πριν το Compaction:");
  console.log("  user:1 =", await db.get("user:1"));
  console.log("  user:2 =", await db.get("user:2")); // null
  console.log("  Μέγεθος WAL:", db.getFileSize(), "bytes");

  // 3. Compaction: καθαρισμός παλιών τιμών & tombstones
  await db.compact();

  console.log("\nΜετά το Compaction:");
  console.log("  Μέγεθος WAL:", db.getFileSize(), "bytes");
  await db.close();

  // 4. Προσομοίωση Crash & Recovery: ανοίγουμε νέο instance από το ίδιο αρχείο
  const recoveredDb = new BitcaskDB(dbPath);
  await recoveredDb.open();

  console.log("\nΜετά από επανεκκίνηση (Recovery):");
  console.log("  user:1 =", await recoveredDb.get("user:1"));
  console.log("  user:2 =", await recoveredDb.get("user:2"));
  console.log("  user:3 =", await recoveredDb.get("user:3"));
  await recoveredDb.close();
}

main().catch(console.error);
