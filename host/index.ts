import { appendFile } from "node:fs/promises";
import { encodeRecord } from "../build/release.js";

const encoder = new TextEncoder();

async function main() {
  const key = encoder.encode("user:1");
  const value = encoder.encode('{"name":"Nikos","role":"admin"}');

  // 1. Ο υπολογισμός/serialization γίνεται μέσα στο Wasm
  const recordBytes = encodeRecord(key, value);

  // 2. Το I/O στον δίσκο το αναλαμβάνει ο Node.js Host
  await appendFile("data.wal", recordBytes);

  console.log(`Εγγράφηκαν ${recordBytes.length} bytes στο data.wal`);
}

main().catch(console.error);
