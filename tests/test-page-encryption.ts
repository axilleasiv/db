// Επαληθεύει:
// Μηδενική διαρροή plaintext στον δίσκο + Υψηλή εντροπία Shannon(κοντά στα 8.0 bits / byte) διαβάζοντας απευθείας το raw αρχείο από το λειτουργικό σύστημα.
// Μοναδικότητα IV σε διαδοχικές εγγραφές της ίδιας σελίδας.
// Ανίχνευση Bit - Flip Tampering ΚΑΙ Page - Swap Attack(όπου αντιγράφουμε έγκυρο κρυπτογραφημένο block μιας σελίδας στη θέση άλλης, και το GCM AAD την μπλοκάρει ακαριαία).
// Instant $O(1)$ Master Key Rotation σε βάση 200 σελίδων χωρίς καμία εγγραφή σελίδας δεδομένων.
// Benchmark Ταχύτητας(MB / s): Raw Disk I / O απέναντι σε AES - 256 - GCM Disk I / O και Buffer Pool Hits.

import assert from "node:assert/strict";
import { readFile, writeFile, open, rm } from "node:fs/promises";
import {
  LOGICAL_PAGE_SIZE,
  PHYSICAL_PAGE_SIZE,
  EncryptedDiskManager,
  EncryptedBufferPoolManager,
  PageTamperError,
  InvalidMasterKeyError,
} from "../host/page-encryption.ts";

const TEST_DIR = "tde-test-data";
const DB_FILE = `${TEST_DIR}/payroll.encdb`;
const RAW_BENCH_FILE = `${TEST_DIR}/raw-unencrypted.db`;

/** Υπολογίζει την εντροπία Shannon (0.0 έως 8.0 bits/byte) ενός buffer */
function shannonEntropy(buf: Buffer): number {
  const counts = new Uint32Array(256);
  for (let i = 0; i < buf.length; i++) counts[buf[i]]++;
  let entropy = 0;
  const len = buf.length;
  for (let b = 0; b < 256; b++) {
    if (counts[b] === 0) continue;
    const p = counts[b] / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  const { mkdir } = await import("node:fs/promises");
  await mkdir(TEST_DIR, { recursive: true });

  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Transparent Page Encryption (AES-256-GCM)...\n",
  );

  const MASTER_KEY_V1 = "correct-horse-battery-staple-2026";
  const MASTER_KEY_V2 = "rotated-enterprise-kms-secret-9999";

  // ==================================================================
  // 1. Έλεγχος Plaintext-Zero στον Δίσκο, IV Uniqueness & Shannon Entropy
  // ==================================================================
  const disk = new EncryptedDiskManager(DB_FILE, 42);
  await disk.open(MASTER_KEY_V1);
  const pool = new EncryptedBufferPoolManager(16, disk);

  const p0 = await pool.newPage();
  const p1 = await pool.newPage();

  const secretRecord0 = JSON.stringify({
    employee: "Αχιλλέας Κυριτσάκας",
    afm: "AFM-099887766",
    iban: "GR1601101250000000012300695",
    salaryEur: 4850,
  });
  const secretRecord1 = JSON.stringify({
    employee: "Ελένη Παπαδοπούλου",
    afm: "AFM-112233445",
    iban: "GR9901405550000000098765432",
    salaryEur: 5200,
  });

  p0.data.write(secretRecord0, 0, "utf8");
  p1.data.write(secretRecord1, 0, "utf8");
  pool.unpinPage(p0.pageId, true);
  pool.unpinPage(p1.pageId, true);
  await pool.flushAll();

  // Καταγράφουμε το αρχικό IV της Σελίδας 0 στον δίσκο
  const rawAfterFirstFlush = await readFile(DB_FILE);
  const p0Off = disk.getPhysicalPageOffset(0);
  const firstIvPage0 = Buffer.from(
    rawAfterFirstFlush.subarray(p0Off + 4, p0Off + 16),
  );

  // Ξαναγράφουμε τη Σελίδα 0 -> Το νέο IV στον δίσκο ΠΡΕΠΕΙ να είναι διαφορετικό!
  const p0Again = await pool.fetchPage(0);
  p0Again.write(secretRecord0 + " [UPDATED]", 0, "utf8");
  pool.unpinPage(0, true);
  await pool.flushPage(0);

  await disk.close();

  const rawDiskBytes = await readFile(DB_FILE);
  const secondIvPage0 = rawDiskBytes.subarray(p0Off + 4, p0Off + 16);

  assert.equal(
    firstIvPage0.equals(secondIvPage0),
    false,
    "Κάθε εγγραφή της ίδιας σελίδας πρέπει να παράγει αυστηρά νέο 96-bit IV!",
  );

  // Βεβαιωνόμαστε ότι ΚΑΝΕΝΑ ευαίσθητο string δεν υπάρχει πουθενά στο αρχείο του δίσκου!
  assert.equal(
    rawDiskBytes.includes(Buffer.from("AFM-099887766", "utf8")),
    false,
  );
  assert.equal(
    rawDiskBytes.includes(Buffer.from("GR160110125", "utf8")),
    false,
  );
  assert.equal(rawDiskBytes.includes(Buffer.from("Αχιλλέας", "utf8")), false);

  // Παρότι τα υπόλοιπα ~3.950 bytes της σελίδας ήταν μηδενικά (0x00), το ciphertext πρέπει να έχει εντροπία ~7.95+ bits/byte!
  const ciphertextSlice = rawDiskBytes.subarray(
    p0Off + 32,
    p0Off + PHYSICAL_PAGE_SIZE,
  );
  const entropy = shannonEntropy(ciphertextSlice);
  assert.ok(
    entropy > 7.9,
    `Το ciphertext πρέπει να μοιάζει με ομοιόμορφο θόρυβο (Shannon entropy=${entropy.toFixed(3)})`,
  );

  console.log(
    `✅ 1. Zero Plaintext Leakage στον δίσκο, Fresh Nonce ανά Flush & Εντροπία ${entropy.toFixed(3)} / 8.000 bits/byte: OK`,
  );

  // ==================================================================
  // 2. Επανεκκίνηση Βάσης, Έλεγχος Λάθος Κλειδιού & Πιστή Αποκρυπτογράφηση
  // ==================================================================
  const wrongKeyDisk = new EncryptedDiskManager(DB_FILE, 42);
  await assert.rejects(
    () => wrongKeyDisk.open("wrong-attacker-password"),
    InvalidMasterKeyError,
    "Λάθος Master Key έπρεπε να απορριφθεί αμέσως στο File Header!",
  );

  const diskReopen = new EncryptedDiskManager(DB_FILE, 42);
  await diskReopen.open(MASTER_KEY_V1);
  const poolReopen = new EncryptedBufferPoolManager(16, diskReopen);

  const readP0 = await poolReopen.fetchPage(0);
  assert.ok(readP0.toString("utf8").startsWith(secretRecord0 + " [UPDATED]"));
  poolReopen.unpinPage(0, false);
  await diskReopen.close();
  console.log(
    "✅ 2. Απόρριψη Λάθος Κλειδιού & Πιστή Αποκρυπτογράφηση μετά από Restart: OK",
  );

  // ==================================================================
  // 3. Προστασία Ακεραιότητας: Bit-Flip Tampering & Page-Swap Attack (AAD)!
  // ==================================================================
  const cleanBackup = await readFile(DB_FILE);

  // 3α. Αλλοίωση 1 bit μέσα στο ciphertext της Σελίδας 1
  const bitFlipImage = Buffer.from(cleanBackup);
  const p1Off = diskReopen.getPhysicalPageOffset(1);
  bitFlipImage[p1Off + 500] ^= 0x01;
  await writeFile(DB_FILE, bitFlipImage);

  const tamperDisk1 = new EncryptedDiskManager(DB_FILE, 42);
  await tamperDisk1.open(MASTER_KEY_V1);
  await assert.rejects(
    () => tamperDisk1.readPage(1),
    PageTamperError,
    "Η αλλοίωση έστω και 1 bit έπρεπε να ανιχνευθεί από το GCM AuthTag!",
  );
  await tamperDisk1.close();

  // 3β. Page-Swap Attack: Αντιγράφουμε ολόκληρη την έγκυρη φυσική Σελίδα 1 (με το έγκυρο IV & Tag της!)
  //     πάνω στη θέση της Σελίδας 0 στον δίσκο! Το AAD(tablespaceId, pageId) πρέπει να το μπλοκάρει!
  const swapImage = Buffer.from(cleanBackup);
  cleanBackup.copy(swapImage, p0Off, p1Off, p1Off + PHYSICAL_PAGE_SIZE);
  await writeFile(DB_FILE, swapImage);

  const tamperDisk2 = new EncryptedDiskManager(DB_FILE, 42);
  await tamperDisk2.open(MASTER_KEY_V1);
  await assert.rejects(
    () => tamperDisk2.readPage(0),
    PageTamperError,
    "Η αντιμετάθεση σελίδων (Page-Swap Attack) έπρεπε να ανιχνευθεί μέσω του GCM AAD!",
  );
  await tamperDisk2.close();

  // Επαναφορά του καθαρού αντιγράφου
  await writeFile(DB_FILE, cleanBackup);
  console.log(
    "✅ 3. Ανίχνευση 1-Bit Tampering & Page-Swap Attack (μέσω AES-GCM AAD): OK",
  );

  // ==================================================================
  // 4. Envelope Encryption: O(1) Master Key Rotation σε 200 Σελίδες!
  // ==================================================================
  const rotDisk = new EncryptedDiskManager(DB_FILE, 42);
  await rotDisk.open(MASTER_KEY_V1);
  const rotPool = new EncryptedBufferPoolManager(64, rotDisk);

  const NUM_PAGES = 200; // ~800 KB δεδομένων
  for (let i = 2; i < NUM_PAGES; i++) {
    const pg = await rotPool.newPage();
    pg.data.write(`Page #${pg.pageId} confidential payload`, 0, "utf8");
    rotPool.unpinPage(pg.pageId, true);
  }
  await rotPool.flushAll();

  const writesBeforeRotation = rotDisk.diskWrites;
  const tRot0 = performance.now();
  const newKeyVer = await rotDisk.rotateMasterKey(MASTER_KEY_V1, MASTER_KEY_V2);
  const rotMs = performance.now() - tRot0;
  const dataPagesRewritten = rotDisk.diskWrites - writesBeforeRotation;

  assert.equal(newKeyVer, 2);
  assert.equal(
    dataPagesRewritten,
    0,
    "Το Envelope Key Rotation δεν πρέπει να ξαναγράψει ΚΑΜΙΑ σελίδα δεδομένων!",
  );
  await rotDisk.close();

  // Το παλιό Master Key πρέπει πλέον να αποτυγχάνει!
  const checkOld = new EncryptedDiskManager(DB_FILE, 42);
  await assert.rejects(
    () => checkOld.open(MASTER_KEY_V1),
    InvalidMasterKeyError,
  );

  // Το νέο Master Key ανοίγει κανονικά όλες τις 200 σελίδες!
  const checkNew = new EncryptedDiskManager(DB_FILE, 42);
  await checkNew.open(MASTER_KEY_V2);
  const samplePage150 = await checkNew.readPage(150);
  assert.ok(
    samplePage150.toString("utf8").startsWith("Page #150 confidential payload"),
  );

  console.log(
    `✅ 4. Instant O(1) Master Key Rotation σε 200 σελίδες (${rotMs.toFixed(2)} ms, ${dataPagesRewritten} data pages rewritten): OK`,
  );

  // ==================================================================
  // 5. BENCHMARK: Raw Unencrypted I/O vs AES-256-GCM I/O vs Buffer Pool RAM
  // ==================================================================
  const BENCH_PAGES = 1_000; // 1.000 σελίδες × 4 KB = 3.91 MB
  const totalBytes = BENCH_PAGES * LOGICAL_PAGE_SIZE;
  const totalMB = totalBytes / (1024 * 1024);
  const rawPayload = Buffer.alloc(LOGICAL_PAGE_SIZE, 0xab);

  // Α) Raw Unencrypted Sequential Write & Read (OS FileHandle baseline)
  const rawHandle = await open(RAW_BENCH_FILE, "w+");
  const tRawWrite0 = performance.now();
  for (let i = 0; i < BENCH_PAGES; i++) {
    await rawHandle.write(
      rawPayload,
      0,
      LOGICAL_PAGE_SIZE,
      i * LOGICAL_PAGE_SIZE,
    );
  }
  const rawWriteMs = performance.now() - tRawWrite0;

  const rawReadBuf = Buffer.allocUnsafe(LOGICAL_PAGE_SIZE);
  const tRawRead0 = performance.now();
  for (let i = 0; i < BENCH_PAGES; i++) {
    await rawHandle.read(
      rawReadBuf,
      0,
      LOGICAL_PAGE_SIZE,
      i * LOGICAL_PAGE_SIZE,
    );
  }
  const rawReadMs = performance.now() - tRawRead0;
  await rawHandle.close();

  // Β) AES-256-GCM Encrypted Write & Verified Read (1.000 σελίδες)
  const tEncWrite0 = performance.now();
  for (let i = 0; i < BENCH_PAGES; i++) {
    await checkNew.writePage(i, rawPayload);
  }
  const encWriteMs = performance.now() - tEncWrite0;

  const decReadBuf = Buffer.allocUnsafe(LOGICAL_PAGE_SIZE);
  const tEncRead0 = performance.now();
  for (let i = 0; i < BENCH_PAGES; i++) {
    await checkNew.readPage(i, decReadBuf);
  }
  const encReadMs = performance.now() - tEncRead0;

  // Γ) Buffer Pool Cached Fetch + Unpin (Hot Pages in Plaintext RAM)
  const hotPool = new EncryptedBufferPoolManager(256, checkNew);
  // Προθέρμανση των πρώτων 200 σελίδων στο Buffer Pool
  for (let i = 0; i < 200; i++) {
    await hotPool.fetchPage(i);
    hotPool.unpinPage(i, false);
  }

  let sink = 0;
  const tPoolHit0 = performance.now();
  for (let i = 0; i < BENCH_PAGES; i++) {
    const pg = await hotPool.fetchPage(i % 200);
    sink += pg[0];
    hotPool.unpinPage(i % 200, false);
  }
  const poolHitMs = performance.now() - tPoolHit0;
  if (sink === -1) console.log(sink);

  await checkNew.close();

  const fmtMBs = (ms: number) => `${(totalMB / (ms / 1000)).toFixed(1)} MB/s`;

  console.log(
    `\n⚡ Benchmark Απόδοσης (${BENCH_PAGES.toLocaleString()} Σελίδες × 4 KB = ${totalMB.toFixed(2)} MB):`,
  );
  console.table([
    {
      Λειτουργία: "Raw Unencrypted Disk Write",
      "Χρόνος (ms)": Number(rawWriteMs.toFixed(2)),
      Throughput: fmtMBs(rawWriteMs),
      Σχόλιο: "Απροστάτευτο plaintext στον δίσκο",
    },
    {
      Λειτουργία: "AES-256-GCM + AAD Disk Write",
      "Χρόνος (ms)": Number(encWriteMs.toFixed(2)),
      Throughput: fmtMBs(encWriteMs),
      Σχόλιο: "Hardware AES-NI/ARMv8 + 96-bit IV + 128-bit Tag",
    },
    {
      Λειτουργία: "Raw Unencrypted Disk Read",
      "Χρόνος (ms)": Number(rawReadMs.toFixed(2)),
      Throughput: fmtMBs(rawReadMs),
      Σχόλιο: "Χωρίς έλεγχο αλλοίωσης (bit-rot/tamper)",
    },
    {
      Λειτουργία: "AES-256-GCM Decrypt + Verify Read",
      "Χρόνος (ms)": Number(encReadMs.toFixed(2)),
      Throughput: fmtMBs(encReadMs),
      Σχόλιο: "Πλήρης επαλήθευση ακεραιότητας & Page-Swap AAD",
    },
    {
      Λειτουργία: "Encrypted Buffer Pool (RAM Cache Hit)",
      "Χρόνος (ms)": Number(poolHitMs.toFixed(3)),
      Throughput: fmtMBs(poolHitMs),
      Σχόλιο: "0 crypto cost στα hot pages!",
    },
  ]);

  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές του Transparent Page Encryption πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
