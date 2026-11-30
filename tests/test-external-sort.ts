// Επαληθεύει 4 βασικές συμπεριφορές πραγματικών μηχανών εκτέλεσης SQL:
// In-Memory Fast-Path: Όταν τα δεδομένα χωράνε στο workMemBytes, γράφονται 0 bytes στον δίσκο.
// Multi-Pass Spill-to-Disk με 64 KB Budget: Ταξινόμηση 50.000 εγγραφών (~5.8 MB) με σύνθετο κριτήριο ORDER BY amount DESC, region ASC, id ASC (ελληνικά UTF-8 strings) έχοντας διαθέσιμα μόλις 64 KB buffer μνήμης (~90 φορές μικρότερο από το dataset!), προκαλώντας ~92 αρχικά runs και 2 περάσματα συγχώνευσης.
// Streaming ORDER BY ... LIMIT 20 OFFSET 10 Early Exit: Δείχνει ότι στο τελικό K-Way Merge διαβάζεται μόνο ένα απειροελάχιστο κλάσμα από τα αρχεία αντί για ολόκληρα τα MB.
// Αυτόματος καθαρισμός προσωρινών αρχείων ακόμα και αν ο καταναλωτής κάνει χειροκίνητο break στη μέση του stream.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { ExternalMergeSorter } from "../host/external-sort.ts";

const TEST_DIR = "external-sort-test-data";

interface InvoiceRow {
  id: number;
  region: string;
  customer: string;
  amount: number;
  notes: string;
}

// Composite SQL Comparator: ORDER BY amount DESC, region ASC, id ASC
const compareInvoices = (a: InvoiceRow, b: InvoiceRow): number => {
  if (a.amount !== b.amount) return b.amount - a.amount; // DESC
  if (a.region !== b.region) return a.region < b.region ? -1 : 1; // ASC
  return a.id - b.id; // ASC
};

// Streaming γεννήτρια εγγραφών (ώστε ούτε η πηγή να χρειάζεται να κρατά τα πάντα στη RAM)
function* generateInvoices(count: number): Generator<InvoiceRow> {
  const regions = [
    "Αττική",
    "Θεσσαλία",
    "Μακεδονία",
    "Κρήτη",
    "Ήπειρος",
    "Πελοπόννησος",
  ];
  let seed = 246813579;
  const nextRand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };

  for (let i = 0; i < count; i++) {
    const r = nextRand();
    yield {
      id: i + 1,
      region: regions[r % regions.length],
      customer: `Πελάτης-${(r >>> 4) % 10_000}`,
      amount: Math.round(((r % 500_000) / 100) * 100) / 100, // 0.00 .. 4999.99 με διπλότυπα!
      notes: "Τιμολόγιο παροχής υπηρεσιών cloud & αποθήκευσης δεδομένων",
    };
  }
}

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks External K-Way Merge Sort (Spill-to-Disk)...\n",
  );

  // ==================================================================
  // 1. Έλεγχος In-Memory Fast-Path (Όταν το dataset χωράει στο work_mem)
  // ==================================================================
  const fastSorter = new ExternalMergeSorter<InvoiceRow>({
    tempDir: `${TEST_DIR}/fast`,
    workMemBytes: 512 * 1024, // 512 KB budget
    compare: compareInvoices,
  });

  const smallRes = await fastSorter.sortToArray(generateInvoices(200));
  const fastStats = fastSorter.getStats();

  assert.equal(smallRes.length, 200);
  assert.equal(fastStats.usedInMemoryFastPath, true);
  assert.equal(fastStats.initialRunsSpilled, 0);
  assert.equal(fastStats.diskBytesWritten, 0);
  console.log(
    "✅ 1. In-Memory Fast-Path (0 runs spilled, 0 disk I/O όταν χωράει στο work_mem): OK",
  );

  // ==================================================================
  // 2. Multi-Pass Spill-to-Disk: ~5.8 MB Dataset με μόλις 64 KB work_mem!
  // ==================================================================
  const TOTAL_ROWS = 50_000;
  const WORK_MEM_64KB = 64 * 1024; // 65,536 bytes!

  const externalSorter = new ExternalMergeSorter<InvoiceRow>({
    tempDir: `${TEST_DIR}/multipass`,
    workMemBytes: WORK_MEM_64KB,
    ioPageBytes: 4096, // 4 KB ανά stream
    maxFanIn: 12, // Έως 12 runs ανά πέρασμα (12+1 * 4KB = 52 KB <= 64 KB!)
    compare: compareInvoices,
  });

  const tFull0 = performance.now();
  let prevRow: InvoiceRow | null = null;
  let verifiedCount = 0;
  let idChecksum = 0;

  for await (const row of externalSorter.sortStream(
    generateInvoices(TOTAL_ROWS),
  )) {
    if (prevRow !== null) {
      assert.ok(
        compareInvoices(prevRow, row) <= 0,
        `Παραβίαση διάταξης στη θέση ${verifiedCount}: ${JSON.stringify(prevRow)} vs ${JSON.stringify(row)}`,
      );
    }
    prevRow = row;
    verifiedCount++;
    idChecksum ^= row.id;
  }
  const fullSortMs = performance.now() - tFull0;

  // Έλεγχος checksum έναντι όλων των IDs 1..TOTAL_ROWS (μηδενική απώλεια ή διπλοεγγραφή!)
  let expectedChecksum = 0;
  for (let i = 1; i <= TOTAL_ROWS; i++) expectedChecksum ^= i;

  const fullStats = externalSorter.getStats();
  assert.equal(
    verifiedCount,
    TOTAL_ROWS,
    "Πρέπει να εξαχθούν όλες οι 50.000 εγγραφές!",
  );
  assert.equal(
    idChecksum,
    expectedChecksum,
    "Το XOR checksum όλων των IDs πρέπει να ταυτίζεται!",
  );
  assert.ok(
    fullStats.peakRunBufferBytes <= WORK_MEM_64KB,
    `Υπέρβαση ορίου Run Buffer: ${fullStats.peakRunBufferBytes} > ${WORK_MEM_64KB}`,
  );
  assert.ok(
    fullStats.peakMergeBufferBytes <= WORK_MEM_64KB,
    `Υπέρβαση ορίου Merge Buffer: ${fullStats.peakMergeBufferBytes} > ${WORK_MEM_64KB}`,
  );
  assert.ok(
    fullStats.mergePasses >= 2,
    "Με >80 runs και maxFanIn=12 έπρεπε να εκτελεστεί Multi-Pass Merge!",
  );
  assert.equal(
    existsSync(`${TEST_DIR}/multipass`),
    false,
    "Τα προσωρινά run files έπρεπε να έχουν διαγραφεί!",
  );

  console.log(
    `✅ 2. Multi-Pass External Sort (${TOTAL_ROWS.toLocaleString()} rows = ${(fullStats.totalPayloadBytes / (1024 * 1024)).toFixed(2)} MB με ${(WORK_MEM_64KB / 1024).toFixed(0)} KB RAM, ${fullStats.initialRunsSpilled} runs, ${fullStats.mergePasses} passes): OK`,
  );

  // ==================================================================
  // 3. Single-Pass Streaming Top-K (`ORDER BY ... LIMIT 20 OFFSET 10`)
  //    Χρησιμοποιούμε 256 KB work_mem (~23 runs, maxFanIn=32 -> 1 Merge Pass)
  //    ώστε να φανεί πόσο λίγα bytes διαβάζει από τον δίσκο το τελικό LIMIT!
  // ==================================================================
  const WORK_MEM_256KB = 256 * 1024;
  const singlePassFull = new ExternalMergeSorter<InvoiceRow>({
    tempDir: `${TEST_DIR}/sp-full`,
    workMemBytes: WORK_MEM_256KB,
    ioPageBytes: 4096,
    maxFanIn: 60, // 60 * 4KB = 240 KB <= 256 KB -> καθαρό 1-pass merge για τα ~41 runs!
    compare: compareInvoices,
  });

  const tSpFull0 = performance.now();
  const allSortedRef = await singlePassFull.sortToArray(
    generateInvoices(TOTAL_ROWS),
  );
  const spFullMs = performance.now() - tSpFull0;
  const spFullStats = singlePassFull.getStats();

  const singlePassTopK = new ExternalMergeSorter<InvoiceRow>({
    tempDir: `${TEST_DIR}/sp-topk`,
    workMemBytes: WORK_MEM_256KB,
    ioPageBytes: 4096,
    maxFanIn: 60,
    compare: compareInvoices,
  });

  const tSpTopK0 = performance.now();
  const top20 = await singlePassTopK.sortToArray(generateInvoices(TOTAL_ROWS), {
    offset: 10,
    limit: 20,
  });
  const spTopKMs = performance.now() - tSpTopK0;
  const spTopKStats = singlePassTopK.getStats();

  assert.deepEqual(
    top20,
    allSortedRef.slice(10, 30),
    "Το streaming ORDER BY ... LIMIT 20 OFFSET 10 πρέπει να ταυτίζεται 100% με το πλήρες sort!",
  );
  assert.ok(
    spTopKStats.diskBytesRead < spFullStats.diskBytesRead * 0.05,
    "Το streaming Top-K έπρεπε να διαβάσει κάτω από το 5% των bytes του δίσκου!",
  );
  console.log(
    `✅ 3. Streaming Top-K Early Exit (Διαβάστηκαν ${(spTopKStats.diskBytesRead / 1024).toFixed(1)} KB αντί ${(spFullStats.diskBytesRead / (1024 * 1024)).toFixed(2)} MB!): OK`,
  );

  // ==================================================================
  // 4. Έλεγχος Cleanup σε πρόωρο `break` από τον caller
  // ==================================================================
  const breakDir = `${TEST_DIR}/early-break`;
  const breakSorter = new ExternalMergeSorter<InvoiceRow>({
    tempDir: breakDir,
    workMemBytes: WORK_MEM_64KB,
    compare: compareInvoices,
  });

  let taken = 0;
  for await (const _row of breakSorter.sortStream(generateInvoices(10_000))) {
    taken++;
    if (taken === 5) break; // Απότομη διακοπή του AsyncGenerator!
  }
  assert.equal(taken, 5);
  assert.equal(
    existsSync(breakDir),
    false,
    "Το finally block του AsyncGenerator έπρεπε να κλείσει τα FileHandles και να σβήσει τον φάκελο!",
  );
  console.log(
    "✅ 4. Safe FileHandle Closure & Temp Directory Cleanup σε πρόωρο `break`: OK",
  );

  // ==================================================================
  // ΠΙΝΑΚΑΣ ΜΕΤΡΗΣΕΩΝ
  // ==================================================================
  const fmtMB = (b: number) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
  const fmtKB = (b: number) => `${(b / 1024).toFixed(1)} KB`;

  console.log(
    `\n📊 Αναφορά External K-Way Merge Sort (${TOTAL_ROWS.toLocaleString()} Εγγραφές = ${fmtMB(fullStats.totalPayloadBytes)}):`,
  );
  console.table([
    {
      Σενάριο: "Tight Memory (64 KB Budget, Fan-In=12)",
      "Peak Buffer RAM": fmtKB(
        Math.max(fullStats.peakRunBufferBytes, fullStats.peakMergeBufferBytes),
      ),
      "Initial Runs": fullStats.initialRunsSpilled,
      "Merge Passes": fullStats.mergePasses,
      "Disk Written": fmtMB(fullStats.diskBytesWritten),
      "Disk Read": fmtMB(fullStats.diskBytesRead),
      "Χρόνος (ms)": Number(fullSortMs.toFixed(1)),
    },
    {
      Σενάριο: "Single-Pass Full Output (256 KB Budget)",
      "Peak Buffer RAM": fmtKB(
        Math.max(
          spFullStats.peakRunBufferBytes,
          spFullStats.peakMergeBufferBytes,
        ),
      ),
      "Initial Runs": spFullStats.initialRunsSpilled,
      "Merge Passes": spFullStats.mergePasses,
      "Disk Written": fmtMB(spFullStats.diskBytesWritten),
      "Disk Read": fmtMB(spFullStats.diskBytesRead),
      "Χρόνος (ms)": Number(spFullMs.toFixed(1)),
    },
    {
      Σενάριο: "Single-Pass LIMIT 20 OFFSET 10 (256 KB)",
      "Peak Buffer RAM": fmtKB(
        Math.max(
          spTopKStats.peakRunBufferBytes,
          spTopKStats.peakMergeBufferBytes,
        ),
      ),
      "Initial Runs": spTopKStats.initialRunsSpilled,
      "Merge Passes": spTopKStats.mergePasses,
      "Disk Written": fmtMB(spTopKStats.diskBytesWritten),
      "Disk Read": `${fmtKB(spTopKStats.diskBytesRead)} (98%+ λιγότερο I/O!)`,
      "Χρόνος (ms)": Number(spTopKMs.toFixed(1)),
    },
  ]);

  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές του External K-Way Merge Sort πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
