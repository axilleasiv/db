// Ελέγχει σε 120.000 εγγεγραμμένα κλειδιά και 500.000 ανύπαρκτα κλειδιά:
// Δυναμικό κύκλο ζωής Cuckoo Filter (INSERT → DELETE → Slot Reuse): Διαγραφή 10.000 κλειδιών χωρίς ούτε ένα false negative στα υπόλοιπα 110.000 και επαναχρησιμοποίηση των ελεύθερων θέσεων χωρίς αύξηση μνήμης.
// Hypergraph Peeling των Xor8 & Xor16: Μηδενικά false negatives σε αριθμούς και ελληνικά UTF-8 strings (με διπλότυπα), και αυτόματη αποδέσμευση του προσωρινού χώρου κατασκευής.
// Μέτρηση πραγματικού False Positive Rate (FPR) & Bits/Key: Αποδεικνύει ότι το Xor8 (9.84 bits/key) καταναλώνει λιγότερη μνήμη από το Bloom-10 (10.0 bits/key) πετυχαίνοντας ταυτόχρονα πάνω από 2x χαμηλότερο FPR (~0.39% έναντι ~0.82%).
// Throughput Benchmark (εκατομμύρια αναζητήσεις/δευτερόλεπτο): Θετικές και αρνητικές αναζητήσεις ανάμεσα σε Bloom, Cuckoo16, Xor8 και Xor16.

import assert from "node:assert/strict";
import {
  initWasmFilterArena,
  allocFilterU32Buffer,
  WasmBloomFilter,
  WasmCuckooFilter,
  WasmXorFilter,
} from "../host/wasm-filters.ts";
import { filterGetArenaOffset } from "../build/release.js";

function measureMs(fn: () => void, runs = 25, warmup = 5): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm Cuckoo Filters & Xor Filters (vs Bloom)...\n",
  );

  initWasmFilterArena(32 * 1024 * 1024);

  // ==================================================================
  // 1. Έλεγχος Cuckoo Filter & Xor Filter σε Ελληνικά UTF-8 Strings + Delete!
  // ==================================================================
  const strCuckoo = new WasmCuckooFilter(64);
  assert.equal(strCuckoo.addString("Θεσσαλονίκη"), true);
  assert.equal(strCuckoo.addString("Λάρισα"), true);
  assert.equal(strCuckoo.addString("sstable:L0:0042"), true);

  assert.equal(strCuckoo.hasString("Λάρισα"), true);
  assert.equal(
    strCuckoo.deleteString("Λάρισα"),
    true,
    "Η διαγραφή υπάρχοντος κλειδιού πρέπει να επιστρέφει true",
  );
  assert.equal(
    strCuckoo.hasString("Λάρισα"),
    false,
    "Μετά το delete, το κλειδί δεν πρέπει να υπάρχει",
  );
  assert.equal(
    strCuckoo.deleteString("Λάρισα"),
    false,
    "Δεύτερη διαγραφή απόντος κλειδιού επιστρέφει false",
  );
  assert.equal(strCuckoo.hasString("Θεσσαλονίκη"), true);

  const strXor = WasmXorFilter.fromStrings(
    ["Αθήνα", "Λάρισα", "Βόλος", "Αθήνα", "Ιωάννινα"], // Με διπλότυπο "Αθήνα"!
    8,
  );
  assert.equal(strXor.numKeys, 4);
  assert.equal(strXor.hasString("Αθήνα"), true);
  assert.equal(strXor.hasString("Λάρισα"), true);
  assert.equal(strXor.hasString("Ιωάννινα"), true);
  console.log(
    "✅ 1. UTF-8 Strings: Cuckoo O(1) Delete & Xor Deduplicated Build: OK",
  );

  // ==================================================================
  // 2. Κλίμακα 120.000 Κλειδιών: Cuckoo High Load Factor (91.55%),
  //    Μαζική Διαγραφή 10.000 Κλειδιών & Επαναχρησιμοποίηση Χώρου!
  // ==================================================================
  const NUM_KEYS = 120_000;
  const DELETE_COUNT = 10_000;
  const NEGATIVE_QUERIES = 500_000;

  const posBuf = allocFilterU32Buffer(NUM_KEYS);
  const newKeysBuf = allocFilterU32Buffer(DELETE_COUNT);
  const negBuf = allocFilterU32Buffer(NEGATIVE_QUERIES);

  for (let i = 0; i < NUM_KEYS; i++) {
    posBuf.view[i] = i + 1; // [1 .. 120,000]
  }
  for (let i = 0; i < DELETE_COUNT; i++) {
    newKeysBuf.view[i] = 900_001 + i; // [900,001 .. 910,000]
  }
  for (let i = 0; i < NEGATIVE_QUERIES; i++) {
    negBuf.view[i] = 2_000_001 + i; // [2,000,001 .. 2,500,000] (100% ανύπαρκτα!)
  }

  const cuckoo = new WasmCuckooFilter(NUM_KEYS, 0.92);
  const tCuckooBuild0 = performance.now();
  const inserted = cuckoo.addBatchFromPtr(posBuf.ptr, NUM_KEYS);
  const cuckooBuildMs = performance.now() - tCuckooBuild0;

  assert.equal(
    inserted,
    NUM_KEYS,
    "Και τα 120.000 κλειδιά πρέπει να χωρέσουν στο 91.55% load factor!",
  );
  assert.equal(
    cuckoo.containsBatchCount(posBuf.ptr, NUM_KEYS),
    NUM_KEYS,
    "0% False Negatives πριν τις διαγραφές στο Cuckoo Filter!",
  );

  const loadPct = cuckoo.loadFactor() * 100;

  // Διαγράφουμε τα πρώτα 10.000 κλειδιά [1 .. 10,000]!
  const deleted = cuckoo.deleteBatchFromPtr(posBuf.ptr, DELETE_COUNT);
  assert.equal(deleted, DELETE_COUNT);
  assert.equal(cuckoo.size, NUM_KEYS - DELETE_COUNT);

  // Κρίσιμη επαλήθευση: ΚΑΝΕΝΑ από τα υπόλοιπα 110.000 κλειδιά [10,001 .. 120,000] δεν επηρεάστηκε!
  const remainingHits = cuckoo.containsBatchCount(
    posBuf.ptr + DELETE_COUNT * 4,
    NUM_KEYS - DELETE_COUNT,
  );
  assert.equal(
    remainingHits,
    NUM_KEYS - DELETE_COUNT,
    "Η διαγραφή 10.000 κλειδιών δεν επιτρέπεται να προκαλέσει ούτε 1 False Negative στα υπόλοιπα 110.000!",
  );

  // Τα διαγραμμένα κλειδιά επιστρέφουν πλέον false (εκτός από το απειροελάχιστο ~0.011% τυχαίο FPR)
  const ghostFalsePos = cuckoo.containsBatchCount(posBuf.ptr, DELETE_COUNT);
  assert.ok(
    ghostFalsePos < 10,
    `Τα διαγραμμένα κλειδιά έπρεπε να έχουν αφαιρεθεί (έμειναν ${ghostFalsePos})`,
  );

  // Εισάγουμε 10.000 ολοκαίνουργια κλειδιά στις θέσεις που ελευθερώθηκαν — ΧΩΡΙΣ αύξηση μνήμης!
  const reinserted = cuckoo.addBatchFromPtr(newKeysBuf.ptr, DELETE_COUNT);
  assert.equal(reinserted, DELETE_COUNT);
  assert.equal(cuckoo.size, NUM_KEYS);
  assert.equal(
    cuckoo.containsBatchCount(newKeysBuf.ptr, DELETE_COUNT),
    DELETE_COUNT,
  );

  // Επαναφέρουμε τα αρχικά 10.000 κλειδιά για δίκαιη σύγκριση στο Benchmark με τα ίδια 120k κλειδιά
  cuckoo.deleteBatchFromPtr(newKeysBuf.ptr, DELETE_COUNT);
  cuckoo.addBatchFromPtr(posBuf.ptr, DELETE_COUNT);

  console.log(
    `✅ 2. Cuckoo16 Lifecycle σε 120k κλειδιά (Load=${loadPct.toFixed(1)}%, 10k Deletes + 10k Re-inserts, 0 False Negatives): OK`,
  );

  // ==================================================================
  // 3. Κατασκευή Bloom-10, Bloom-12, Bloom-18, Xor8 & Xor16 + Zero-Leak Check
  // ==================================================================
  const bloom10 = new WasmBloomFilter(NUM_KEYS, 10); // ~0.82% FPR, k=7
  const bloom12 = new WasmBloomFilter(NUM_KEYS, 12); // ~0.31% FPR, k=8
  const bloom18 = new WasmBloomFilter(NUM_KEYS, 18); // ~0.017% FPR, k=12

  const tBloom10Build0 = performance.now();
  bloom10.addBatchFromPtr(posBuf.ptr, NUM_KEYS);
  const bloom10BuildMs = performance.now() - tBloom10Build0;

  bloom12.addBatchFromPtr(posBuf.ptr, NUM_KEYS);
  bloom18.addBatchFromPtr(posBuf.ptr, NUM_KEYS);

  const offsetBeforeXor = filterGetArenaOffset();
  const tXor8Build0 = performance.now();
  const xor8 = WasmXorFilter.fromUniqueU32Ptr(posBuf.ptr, NUM_KEYS, 8);
  const xor8BuildMs = performance.now() - tXor8Build0;
  const offsetAfterXor8 = filterGetArenaOffset();

  // Το Arena πρέπει να αυξήθηκε ΜΟΝΟ κατά το μέγεθος του Xor8 (~147 KB), όχι κατά τα ~3.8 MB του Peeling!
  assert.ok(
    offsetAfterXor8 - offsetBeforeXor < xor8.byteSize() + 64,
    "Τα προσωρινά buffers του Hypergraph Peeling έπρεπε να απελευθερωθούν πλήρως!",
  );

  const tXor16Build0 = performance.now();
  const xor16 = WasmXorFilter.fromUniqueU32Ptr(posBuf.ptr, NUM_KEYS, 16);
  const xor16BuildMs = performance.now() - tXor16Build0;

  // Έλεγχος 0% False Negatives σε ΟΛΑ τα φίλτρα!
  assert.equal(bloom10.containsBatchCount(posBuf.ptr, NUM_KEYS), NUM_KEYS);
  assert.equal(bloom18.containsBatchCount(posBuf.ptr, NUM_KEYS), NUM_KEYS);
  assert.equal(xor8.containsBatchCount(posBuf.ptr, NUM_KEYS), NUM_KEYS);
  assert.equal(xor16.containsBatchCount(posBuf.ptr, NUM_KEYS), NUM_KEYS);

  // ==================================================================
  // 4. Μέτρηση Πραγματικού False Positive Rate σε 500.000 Ανύπαρκτα Κλειδιά
  // ==================================================================
  const fprPct = (hits: number) => (hits / NEGATIVE_QUERIES) * 100;

  const fprBloom10 = fprPct(
    bloom10.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES),
  );
  const fprBloom12 = fprPct(
    bloom12.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES),
  );
  const fprBloom18 = fprPct(
    bloom18.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES),
  );
  const fprCuckoo16 = fprPct(
    cuckoo.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES),
  );
  const fprXor8 = fprPct(xor8.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES));
  const fprXor16 = fprPct(
    xor16.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES),
  );

  // Το Xor8 (9.84 bits/key) κερδίζει το Bloom-10 (10.0 bits/key) ΚΑΙ σε μνήμη ΚΑΙ σε ακρίβεια!
  assert.ok(xor8.bitsPerKey() < bloom10.bitsPerKey(NUM_KEYS));
  assert.ok(
    fprXor8 < fprBloom10,
    `Το Xor8 (${fprXor8.toFixed(3)}%) έπρεπε να έχει χαμηλότερο FPR από το Bloom-10 (${fprBloom10.toFixed(3)}%)!`,
  );
  assert.ok(fprXor8 > 0.25 && fprXor8 < 0.55);
  assert.ok(fprCuckoo16 < 0.03);
  assert.ok(fprXor16 < 0.008);

  console.log(
    `✅ 3. Επαλήθευση FPR σε 500k negative queries (Bloom10=${fprBloom10.toFixed(3)}%, Xor8=${fprXor8.toFixed(3)}%, Cuckoo16=${fprCuckoo16.toFixed(4)}%, Xor16=${fprXor16.toFixed(4)}%): OK`,
  );

  // ==================================================================
  // 5. BENCHMARKS: Positive & Negative Lookup Throughput
  // ==================================================================
  let sink = 0;

  // Θετικές αναζητήσεις (120.000 υπάρχοντα κλειδιά — το Bloom εκτελεί ΟΛΑ τα k probes!)
  const msPosBloom10 = measureMs(() => {
    sink += bloom10.containsBatchCount(posBuf.ptr, NUM_KEYS);
  });
  const msPosBloom18 = measureMs(() => {
    sink += bloom18.containsBatchCount(posBuf.ptr, NUM_KEYS);
  });
  const msPosCuckoo16 = measureMs(() => {
    sink += cuckoo.containsBatchCount(posBuf.ptr, NUM_KEYS);
  });
  const msPosXor8 = measureMs(() => {
    sink += xor8.containsBatchCount(posBuf.ptr, NUM_KEYS);
  });
  const msPosXor16 = measureMs(() => {
    sink += xor16.containsBatchCount(posBuf.ptr, NUM_KEYS);
  });

  // Αρνητικές αναζητήσεις (500.000 απόντα κλειδιά — κλασικό SSTable point lookup skip!)
  const msNegBloom10 = measureMs(
    () => {
      sink += bloom10.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES);
    },
    15,
    3,
  );
  const msNegBloom18 = measureMs(
    () => {
      sink += bloom18.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES);
    },
    15,
    3,
  );
  const msNegCuckoo16 = measureMs(
    () => {
      sink += cuckoo.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES);
    },
    15,
    3,
  );
  const msNegXor8 = measureMs(
    () => {
      sink += xor8.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES);
    },
    15,
    3,
  );
  const msNegXor16 = measureMs(
    () => {
      sink += xor16.containsBatchCount(negBuf.ptr, NEGATIVE_QUERIES);
    },
    15,
    3,
  );

  if (sink === -1) console.log(sink);

  const fmtKB = (b: number) => `${(b / 1024).toFixed(1)} KB`;
  const fmtMops = (count: number, ms: number) =>
    `${(count / (ms / 1000) / 1e6).toFixed(1)} M ops/s`;

  console.log(
    `\n📊 Πίνακας 1: Μνήμη, Ακρίβεια (FPR) & Δυνατότητες (${NUM_KEYS.toLocaleString()} Κλειδιά):`,
  );
  console.table([
    {
      Φίλτρο: "Wasm Bloom-10 (k=7)",
      Μνήμη: fmtKB(bloom10.byteSize()),
      "Bits / Key": Number(bloom10.bitsPerKey(NUM_KEYS).toFixed(2)),
      "Empirical FPR": `${fprBloom10.toFixed(3)}%`,
      "INSERT / DELETE": "Δυναμικό / ❌ Όχι",
    },
    {
      Φίλτρο: "Wasm Bloom-12 (k=8)",
      Μνήμη: fmtKB(bloom12.byteSize()),
      "Bits / Key": Number(bloom12.bitsPerKey(NUM_KEYS).toFixed(2)),
      "Empirical FPR": `${fprBloom12.toFixed(3)}%`,
      "INSERT / DELETE": "Δυναμικό / ❌ Όχι",
    },
    {
      Φίλτρο: "Wasm Xor8 (Peeling)",
      Μνήμη: fmtKB(xor8.byteSize()),
      "Bits / Key": Number(xor8.bitsPerKey().toFixed(2)),
      "Empirical FPR": `${fprXor8.toFixed(3)}% (1/256)`,
      "INSERT / DELETE": "Static SSTable / ❌ Όχι",
    },
    {
      Φίλτρο: "Wasm Bloom-18 (k=12)",
      Μνήμη: fmtKB(bloom18.byteSize()),
      "Bits / Key": Number(bloom18.bitsPerKey(NUM_KEYS).toFixed(2)),
      "Empirical FPR": `${fprBloom18.toFixed(4)}%`,
      "INSERT / DELETE": "Δυναμικό / ❌ Όχι",
    },
    {
      Φίλτρο: "Wasm Cuckoo-16 (4-way)",
      Μνήμη: fmtKB(cuckoo.byteSize()),
      "Bits / Key": Number(cuckoo.bitsPerKey(NUM_KEYS).toFixed(2)),
      "Empirical FPR": `${fprCuckoo16.toFixed(4)}%`,
      "INSERT / DELETE": "✅ Δυναμικό / ✅ DELETE!",
    },
    {
      Φίλτρο: "Wasm Xor16 (Peeling)",
      Μνήμη: fmtKB(xor16.byteSize()),
      "Bits / Key": Number(xor16.bitsPerKey().toFixed(2)),
      "Empirical FPR": `${fprXor16.toFixed(4)}% (1/65536)`,
      "INSERT / DELETE": "Static SSTable / ❌ Όχι",
    },
  ]);

  console.log(
    "⚡ Πίνακας 2: Ταχύτητα Κατασκευής & Αναζήτησης (Positive vs Negative Lookups):",
  );
  console.table([
    {
      Φίλτρο: "Wasm Bloom-10 (k=7)",
      "Build 120k": `${bloom10BuildMs.toFixed(2)} ms`,
      "Positive Hits (120k)": `${msPosBloom10.toFixed(2)} ms (${fmtMops(NUM_KEYS, msPosBloom10)})`,
      "Negative Misses (500k)": `${msNegBloom10.toFixed(2)} ms (${fmtMops(NEGATIVE_QUERIES, msNegBloom10)})`,
    },
    {
      Φίλτρο: "Wasm Bloom-18 (k=12)",
      "Build 120k": "—",
      "Positive Hits (120k)": `${msPosBloom18.toFixed(2)} ms (${fmtMops(NUM_KEYS, msPosBloom18)})`,
      "Negative Misses (500k)": `${msNegBloom18.toFixed(2)} ms (${fmtMops(NEGATIVE_QUERIES, msNegBloom18)})`,
    },
    {
      Φίλτρο: "Wasm Cuckoo-16 (Delete-ready)",
      "Build 120k": `${cuckooBuildMs.toFixed(2)} ms`,
      "Positive Hits (120k)": `${msPosCuckoo16.toFixed(2)} ms (${fmtMops(NUM_KEYS, msPosCuckoo16)})`,
      "Negative Misses (500k)": `${msNegCuckoo16.toFixed(2)} ms (${fmtMops(NEGATIVE_QUERIES, msNegCuckoo16)})`,
    },
    {
      Φίλτρο: `Wasm Xor8 (attempts=${xor8.peelAttempts})`,
      "Build 120k": `${xor8BuildMs.toFixed(2)} ms`,
      "Positive Hits (120k)": `${msPosXor8.toFixed(2)} ms (${fmtMops(NUM_KEYS, msPosXor8)})`,
      "Negative Misses (500k)": `${msNegXor8.toFixed(2)} ms (${fmtMops(NEGATIVE_QUERIES, msNegXor8)})`,
    },
    {
      Φίλτρο: `Wasm Xor16 (attempts=${xor16.peelAttempts})`,
      "Build 120k": `${xor16BuildMs.toFixed(2)} ms`,
      "Positive Hits (120k)": `${msPosXor16.toFixed(2)} ms (${fmtMops(NUM_KEYS, msPosXor16)})`,
      "Negative Misses (500k)": `${msNegXor16.toFixed(2)} ms (${fmtMops(NEGATIVE_QUERIES, msNegXor16)})`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές Wasm Cuckoo Filters & Xor Filters πέρασαν επιτυχώς!",
  );
}

runTests();
