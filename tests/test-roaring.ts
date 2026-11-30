// Ελέγχει:
// Αυτόματο Promotion (Array -> Bitset στα 4.097 στοιχεία) & Demotion (Bitset -> Array μετά από AND / ANDNOT) σε υβριδικό bitmap.
// Ορθότητα όλων των πράξεων (AND, OR, ANDNOT, andCount) ανάμεσα σε αραιά και πυκνά chunks (με IDs μέχρι 50.000.000).
// Multi-Column SQL Filtering πάνω σε 1.000.000 γραμμές, συγκρίνοντας μνήμη και ταχύτητα απέναντι σε Full Columnar/Row Scan και JS Set<number> Indexes.
//
// Θα δεις το σύνθετο φίλτρο 4 στηλών πάνω σε 1.000.000 γραμμές (OR + AND + AND + ANDNOT)
// να ολοκληρώνεται σε κλάσματα του χιλιοστού του δευτερολέπτου (δεκάδες έως εκατοντάδες
// φορές ταχύτερα από σάρωση γραμμών ή JS Set), ενώ το andCount απαντά σχεδόν ακαριαία
// χάρη στις εντολές v128.and + i64.popcnt.

import assert from "node:assert/strict";
import {
  initWasmRoaringArena,
  WasmRoaringBitmap,
  WasmRoaringTableIndex,
} from "../host/wasm-roaring.ts";

function measureMs(fn: () => void, runs = 25, warmup = 5): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm Roaring Bitmaps (Multi-Column Filtering)...\n",
  );

  initWasmRoaringArena(64 * 1024 * 1024, 1_000_000);

  // ==================================================================
  // 1. Έλεγχος Hybrid Containers: Promotion (4096 -> 4097) & Demotion!
  // ==================================================================
  const hybrid = new WasmRoaringBitmap();

  // Chunk 0: βάζουμε ακριβώς 4096 στοιχεία -> πρέπει να παραμείνει Array Container!
  for (let i = 0; i < 4096; i++) {
    hybrid.add(i * 2);
  }
  assert.deepEqual(hybrid.containerStats(), {
    arrayContainers: 1,
    bitsetContainers: 0,
  });

  // Προσθέτουμε το 4097ο στοιχείο στο Chunk 0 -> Αυτόματο Promotion σε Bitset Container!
  hybrid.add(1);
  // Προσθέτουμε και 5 αραιά στοιχεία σε πολύ μακρινά chunks (π.χ. ID 40,000,000)
  const sparseHighIds = [1_000_005, 8_500_123, 25_000_999, 49_999_999];
  for (const id of sparseHighIds) hybrid.add(id);

  assert.equal(hybrid.cardinality(), 4097 + 4);
  assert.deepEqual(hybrid.containerStats(), {
    arrayContainers: 4,
    bitsetContainers: 1,
  });

  // Δημιουργούμε δεύτερο Bitset στο Chunk 0 που μοιράζεται μόνο 100 κοινά στοιχεία με το πρώτο:
  // Η τομή (Bitset ∩ Bitset) πρέπει να κάνει αυτόματα DEMOTE πίσω σε Array Container!
  const otherDense = new WasmRoaringBitmap();
  for (let i = 0; i < 5000; i++) {
    // Τα πρώτα 100 (0, 2, ..., 198) συμπίπτουν με το hybrid, τα υπόλοιπα είναι περιττά >= 3
    otherDense.add(i < 100 ? i * 2 : i * 2 + 3);
  }
  assert.equal(otherDense.containerStats().bitsetContainers, 1);

  const intersected = hybrid.and(otherDense);
  assert.equal(intersected.cardinality(), 100);
  assert.equal(
    hybrid.andCount(otherDense),
    100,
    "Το zero-alloc andCount πρέπει να ταυτίζεται!",
  );
  assert.deepEqual(
    intersected.containerStats(),
    { arrayContainers: 1, bitsetContainers: 0 },
    "Το Bitset ∩ Bitset με <= 4096 αποτελέσματα έπρεπε να υποβιβαστεί (Demote) σε Array Container!",
  );

  // Σύγκριση μνήμης με ασυμπίεστο bitmap εύρους [0 .. 50,000,000]:
  // Ένα κλασικό bitmap μέχρι το 50,000,000 χρειάζεται 6.25 MB, ενώ το Roaring μόλις ~8.2 KB!
  const rawBitsetEquivBytes = Math.ceil(50_000_000 / 8);
  console.log(
    `✅ 1. Hybrid Container Promotion/Demotion & Sparse Compression (${(rawBitsetEquivBytes / 1024 / 1024).toFixed(2)} MB raw -> ${(hybrid.byteSize() / 1024).toFixed(2)} KB Roaring, ${(rawBitsetEquivBytes / hybrid.byteSize()).toFixed(0)}x μικρότερο): OK`,
  );

  // ==================================================================
  // 2. Multi-Column SQL Filtering πάνω σε 1.000.000 Γραμμές!
  //    Query: WHERE city IN ('Αθήνα', 'Λάρισα')
  //             AND tier = 'PRO'
  //             AND status = 'PAID'
  //             AND is_fraud != 1
  // ==================================================================
  const NUM_ROWS = 1_000_000;
  const cities = [
    "Αθήνα",
    "Θεσσαλονίκη",
    "Πάτρα",
    "Ηράκλειο",
    "Λάρισα",
    "Βόλος",
    "Ιωάννινα",
    "Καβάλα",
  ];
  const tiers = ["FREE", "BASIC", "PRO", "ENTERPRISE"];
  const statuses = ["PAID", "PENDING", "CANCELLED"];

  const colCity = new Array<string>(NUM_ROWS);
  const colTier = new Array<string>(NUM_ROWS);
  const colStatus = new Array<string>(NUM_ROWS);
  const colFraud = new Uint8Array(NUM_ROWS);

  // Xorshift32 γεννήτρια για ρεαλιστική κατανομή
  let seed = 987654321;
  const nextRand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };

  for (let r = 0; r < NUM_ROWS; r++) {
    // Η Αθήνα εμφανίζεται συχνά (Bitset containers), η Λάρισα πιο αραιά (Array/Bitset mix)
    const cRoll = nextRand() % 100;
    colCity[r] =
      cRoll < 35
        ? "Αθήνα"
        : cRoll < 40
          ? "Λάρισα"
          : cities[cRoll % cities.length];
    colTier[r] = tiers[nextRand() % tiers.length];
    colStatus[r] =
      nextRand() % 10 < 7 ? "PAID" : statuses[nextRand() % statuses.length];
    colFraud[r] = nextRand() % 50 === 0 ? 1 : 0; // 2% fraud (αραιά Array Containers!)
  }

  // Α) Κατασκευή Wasm Roaring Multi-Column Index
  const roaringIndex = new WasmRoaringTableIndex();
  roaringIndex.indexColumn("city", colCity);
  roaringIndex.indexColumn("tier", colTier);
  roaringIndex.indexColumn("status", colStatus);
  roaringIndex.indexColumn("is_fraud", colFraud);

  // Β) Κατασκευή αντίστοιχων JS Set<number> δεικτών (για σύγκριση μνήμης & ταχύτητας)
  const buildJsSetMap = <T>(arr: ArrayLike<T>) => {
    const m = new Map<T, Set<number>>();
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      let s = m.get(v);
      if (!s) {
        s = new Set();
        m.set(v, s);
      }
      s.add(i);
    }
    return m;
  };
  const jsCityIdx = buildJsSetMap(colCity);
  const jsTierIdx = buildJsSetMap(colTier);
  const jsStatusIdx = buildJsSetMap(colStatus);
  const jsFraudIdx = buildJsSetMap(colFraud);

  // Ground-Truth Full Scan σε Pure JS
  const expectedIds: number[] = [];
  for (let r = 0; r < NUM_ROWS; r++) {
    if (
      (colCity[r] === "Αθήνα" || colCity[r] === "Λάρισα") &&
      colTier[r] === "PRO" &&
      colStatus[r] === "PAID" &&
      colFraud[r] !== 1
    ) {
      expectedIds.push(r);
    }
  }

  // Εκτέλεση του ίδιου ερωτήματος μέσω Wasm Roaring Bitmaps!
  const resultBm = roaringIndex.queryBitmap({
    allOf: {
      city: ["Αθήνα", "Λάρισα"],
      tier: ["PRO"],
      status: ["PAID"],
    },
    noneOf: {
      is_fraud: [1],
    },
  });

  const roaringIds = resultBm.toUint32Array();
  assert.equal(
    roaringIds.length,
    expectedIds.length,
    "Το πλήθος γραμμών του Wasm Roaring Index πρέπει να ταυτίζεται 100% με το Full Scan!",
  );
  assert.deepEqual(
    roaringIds,
    new Uint32Array(expectedIds),
    "Τα Row IDs του Wasm Roaring Index πρέπει να είναι 100% πανομοιότυπα!",
  );

  console.log(
    `✅ 2. 100% Ακρίβεια Multi-Column OR/AND/ANDNOT σε 1.000.000 γραμμές (Matches: ${roaringIds.length.toLocaleString()}): OK`,
  );

  // ==================================================================
  // 3. BENCHMARKS: Full Scan vs JS Set Intersection vs Wasm Roaring SIMD
  // ==================================================================
  let sink = 0;

  // 1. Row-by-Row Scan 1.000.000 εγγραφών
  const msRowScan = measureMs(
    () => {
      let count = 0;
      for (let r = 0; r < NUM_ROWS; r++) {
        if (
          (colCity[r] === "Αθήνα" || colCity[r] === "Λάρισα") &&
          colTier[r] === "PRO" &&
          colStatus[r] === "PAID" &&
          colFraud[r] !== 1
        ) {
          count++;
        }
      }
      sink += count;
    },
    15,
    3,
  );

  // 2. JS Set<number> Index Filtering
  const setAth = jsCityIdx.get("Αθήνα")!;
  const setLar = jsCityIdx.get("Λάρισα")!;
  const setPro = jsTierIdx.get("PRO")!;
  const setPaid = jsStatusIdx.get("PAID")!;
  const setFraud = jsFraudIdx.get(1)!;

  const msJsSetFilter = measureMs(
    () => {
      let count = 0;
      // Ακόμα και με χειροκίνητο selectivity optimization (ξεκινώντας από το setPro):
      for (const id of setPro) {
        if (
          (setAth.has(id) || setLar.has(id)) &&
          setPaid.has(id) &&
          !setFraud.has(id)
        ) {
          count++;
        }
      }
      sink += count;
    },
    15,
    3,
  );

  // 3. Wasm Roaring Multi-Column Bitmap Query (OR + AND + ANDNOT + popcnt)
  // Σημείωση: επαναφέρουμε ένα snapshot του Arena ή τρέχουμε σε ελεγχόμενες επαναλήψεις
  const bmAth = roaringIndex.getBitmap("city", "Αθήνα")!;
  const bmLar = roaringIndex.getBitmap("city", "Λάρισα")!;
  const bmPro = roaringIndex.getBitmap("tier", "PRO")!;
  const bmPaid = roaringIndex.getBitmap("status", "PAID")!;
  const bmFraud = roaringIndex.getBitmap("is_fraud", 1)!;

  const msWasmRoaring = measureMs(
    () => {
      const citiesBm = bmAth.or(bmLar);
      const step1 = citiesBm.and(bmPro);
      const step2 = step1.and(bmPaid);
      const finalBm = step2.andNot(bmFraud);
      sink += finalBm.cardinality();
    },
    40,
    5,
  );

  // 4. Zero-Allocation Pairwise `SELECT COUNT(*) WHERE city = 'Αθήνα' AND tier = 'PRO'`
  const msWasmZeroAllocCount = measureMs(
    () => {
      sink += bmAth.andCount(bmPro);
    },
    80,
    10,
  );

  if (sink === -1) console.log(sink);

  // Σύγκριση συνολικής μνήμης όλων των 17 distinct τιμών (4.000.000 index entries!)
  const approxJsSetsBytes = 4 * NUM_ROWS * 36; // 4 στήλες * 1M entries * ~36 bytes/entry στο V8 Set
  const uncompressedBitmapsBytes = 17 * Math.ceil(NUM_ROWS / 8); // 17 distinct values * 125 KB
  const roaringTotalBytes = roaringIndex.totalIndexBytes();

  console.log(
    `\n📊 Πίνακας 1: Μνήμη Δεικτών για 4 Στήλες (1.000.000 Γραμμές = 4M Index Entries):`,
  );
  console.table([
    {
      Δομή: "JS Inverted Sets (Map<val, Set<rowId>>)",
      "Συνολική Μνήμη": `~${(approxJsSetsBytes / (1024 * 1024)).toFixed(1)} MB`,
      Σχόλιο: "Τεράστιο V8 Hash Table overhead",
    },
    {
      Δομή: "Uncompressed Bitmaps (17 values x 1M bits)",
      "Συνολική Μνήμη": `${(uncompressedBitmapsBytes / (1024 * 1024)).toFixed(2)} MB`,
      Σχόλιο: "Σπαταλά 125 KB ακόμα και για σπάνιες τιμές",
    },
    {
      Δομή: "Wasm Hybrid Roaring Bitmaps (Array + Bitset)",
      "Συνολική Μνήμη": `${(roaringTotalBytes / (1024 * 1024)).toFixed(2)} MB (${(approxJsSetsBytes / roaringTotalBytes).toFixed(0)}x μικρότερο από JS Set!)`,
      Σχόλιο: "Αυτόματη επιλογή Array vs 8KB Bitset ανά 65k block",
    },
  ]);

  console.log(
    "⚡ Πίνακας 2: Ταχύτητα Multi-Column Filtering σε 1.000.000 Γραμμές:",
  );
  console.table([
    {
      Μέθοδος: "Full Table Scan (4-column filter σε 1M rows)",
      "Χρόνος (ms)": Number(msRowScan.toFixed(3)),
      Speedup: "1.0x",
    },
    {
      Μέθοδος: "JS Set<number> Index Intersection",
      "Χρόνος (ms)": Number(msJsSetFilter.toFixed(3)),
      Speedup: `${(msRowScan / msJsSetFilter).toFixed(1)}x`,
    },
    {
      Μέθοδος: "Wasm SIMD Roaring (OR + 2x AND + ANDNOT)",
      "Χρόνος (ms)": Number(msWasmRoaring.toFixed(4)),
      Speedup: `${(msRowScan / msWasmRoaring).toFixed(0)}x`,
    },
    {
      Μέθοδος: "Wasm Zero-Alloc Pairwise COUNT(*) (andCount)",
      "Χρόνος (ms)": Number(msWasmZeroAllocCount.toFixed(4)),
      Speedup: `${(msRowScan / msWasmZeroAllocCount).toFixed(0)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές των Wasm Roaring Bitmaps πέρασαν επιτυχώς!",
  );
}

runTests();
