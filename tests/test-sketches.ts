// Ελέγχει σε ροή 1.500.000 events (1.000.000 μοναδικά στοιχεία + 500.000 διπλότυπα):

// 1. Την ακρίβεια και μνήμη του WasmHyperLogLog(τόσο στα 4 KB όσο και στα 16 KB)
//    σε μικρά και μεγάλα σύνολα.
// 2. Το Distributed SIMD Merge (i8x16.max_u) δύο επικαλυπτόμενων shards χωρίς διπλομέτρηση.
// 3. Την εγγύηση μηδενικής υποεκτίμησης και την ακρίβεια Heavy Hitters του
//    WasmCountMinSketch(64 KB) σε skewed(Zipf - like) κίνηση, μαζί με SIMD Merge(i32x4.add).
// 4. Benchmark Ταχύτητας & Μνήμης απέναντι στα κλασικά JS Set και Map.

import assert from "node:assert/strict";
import {
  initWasmSketchArena,
  WasmHyperLogLog,
  WasmCountMinSketch,
  allocWasmU32Buffer,
} from "../host/wasm-sketches.ts";

function measureMs(fn: () => void, runs = 15, warmup = 3): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm Probabilistic Data Structures (HLL & CMS)...\n",
  );

  initWasmSketchArena(24 * 1024 * 1024);

  // ==================================================================
  // 1. HyperLogLog: Small-Range (LinearCounting) & 1.000.000 Distinct
  // ==================================================================
  const hllSmall = new WasmHyperLogLog(14); // 16 KB
  for (let i = 0; i < 250; i++) {
    hllSmall.addString(`session:gr:${i}`);
    hllSmall.addString(`session:gr:${i}`); // Διπλότυπα -> δεν επηρεάζουν το HLL!
  }
  const smallEst = hllSmall.count();
  const smallErrPct = (Math.abs(smallEst - 250) / 250) * 100;
  assert.ok(
    smallErrPct < 3.0,
    `Υπερβολικό σφάλμα στο small-range HLL: ${smallErrPct.toFixed(2)}%`,
  );
  console.log(
    `✅ 1. HLL Small-Range LinearCounting (Exact: 250, Est: ${smallEst}, Error: ${smallErrPct.toFixed(2)}%): OK`,
  );

  // Ροή 1.500.000 events με ακριβώς 1.000.000 μοναδικά IDs
  const EXACT_DISTINCT = 1_000_000;
  const STREAM_LEN = 1_500_000;
  const streamBuf = allocWasmU32Buffer(STREAM_LEN);

  for (let i = 0; i < EXACT_DISTINCT; i++) {
    streamBuf.view[i] = i + 1;
  }
  for (let i = 0; i < 500_000; i++) {
    streamBuf.view[EXACT_DISTINCT + i] = ((i * 7) % EXACT_DISTINCT) + 1; // Επαναλήψεις!
  }

  const hll12 = new WasmHyperLogLog(12); // 4 KB RAM
  const hll14 = new WasmHyperLogLog(14); // 16 KB RAM

  hll12.addBatchFromPtr(streamBuf.ptr, STREAM_LEN);
  hll14.addBatchFromPtr(streamBuf.ptr, STREAM_LEN);

  const est12 = hll12.count();
  const est14 = hll14.count();
  const err12 = (Math.abs(est12 - EXACT_DISTINCT) / EXACT_DISTINCT) * 100;
  const err14 = (Math.abs(est14 - EXACT_DISTINCT) / EXACT_DISTINCT) * 100;

  assert.ok(err12 < 5.0, `Σφάλμα HLL-12 εκτός ορίων: ${err12.toFixed(2)}%`);
  assert.ok(err14 < 2.5, `Σφάλμα HLL-14 εκτός ορίων: ${err14.toFixed(2)}%`);
  console.log(
    `✅ 2. HLL 1M Distinct (16 KB Est: ${est14.toLocaleString()}, Σφάλμα: ${err14.toFixed(2)}%): OK`,
  );

  // ==================================================================
  // 2. Distributed HLL SIMD Merge (`i8x16.max_u`) σε επικαλυπτόμενα Shards
  //    Shard A: [1 .. 650,000], Shard B: [350,001 .. 1,000,000] -> Union = 1,000,000!
  // ==================================================================
  const shardAHll = new WasmHyperLogLog(14);
  const shardBHll = new WasmHyperLogLog(14);

  shardAHll.addBatchFromPtr(streamBuf.ptr, 650_000);
  shardBHll.addBatchFromPtr(streamBuf.ptr + 350_000 * 4, 650_000);

  shardAHll.merge(shardBHll);
  const mergedEst = shardAHll.count();
  const mergedErr =
    (Math.abs(mergedEst - EXACT_DISTINCT) / EXACT_DISTINCT) * 100;
  assert.ok(
    mergedErr < 2.5,
    "Το SIMD merge των 2 shards έπρεπε να υπολογίσει το ακριβές Union (1M)!",
  );
  console.log(
    `✅ 3. Distributed HLL SIMD Merge 2 επικαλυπτόμενων Shards (Union Est: ${mergedEst.toLocaleString()}, Σφάλμα: ${mergedErr.toFixed(2)}%): OK`,
  );

  // ==================================================================
  // 3. Count-Min Sketch: Heavy Hitters (Skewed Traffic) & SIMD Merge
  // ==================================================================
  const cmsA = new WasmCountMinSketch(4, 4096); // 64 KB
  const cmsB = new WasmCountMinSketch(4, 4096); // 64 KB
  const exactFreq = new Map<string, number>();

  const recordEvent = (shard: "A" | "B", endpoint: string, times = 1) => {
    exactFreq.set(endpoint, (exactFreq.get(endpoint) ?? 0) + times);
    if (shard === "A") cmsA.addString(endpoint, times);
    else cmsB.addString(endpoint, times);
  };

  // 3 Heavy Hitters (Hot Keys) μοιρασμένα στα 2 shards
  recordEvent("A", "POST /api/orders", 120_000);
  recordEvent("B", "POST /api/orders", 80_000); // Σύνολο = 200.000

  recordEvent("A", "GET /api/products", 95_000);
  recordEvent("B", "GET /api/products", 55_000); // Σύνολο = 150.000

  recordEvent("B", "GET /api/search", 75_000); // Σύνολο = 75.000

  // 20.000 "long-tail" σπάνια κλειδιά θορύβου (1-3 εμφανίσεις το καθένα)
  for (let i = 0; i < 20_000; i++) {
    const cnt = (i % 3) + 1;
    recordEvent(i % 2 === 0 ? "A" : "B", `GET /item/${i}`, cnt);
  }

  // SIMD Merge των 2 Count-Min Sketches
  cmsA.merge(cmsB);

  // Έλεγχος μαθηματικής εγγύησης: estimate >= exact ΠΑΝΤΑ (Zero Underestimation!)
  for (const [key, exact] of exactFreq.entries()) {
    const est = cmsA.estimateString(key);
    assert.ok(
      est >= exact,
      `Αδύνατη υποεκτίμηση στο CMS για ${key}: ${est} < ${exact}`,
    );
  }

  const estOrders = cmsA.estimateString("POST /api/orders");
  const estProducts = cmsA.estimateString("GET /api/products");
  const estSearch = cmsA.estimateString("GET /api/search");

  assert.ok(
    estOrders - 200_000 < 50,
    "Ελάχιστο overestimation για τους Heavy Hitters!",
  );
  console.log(
    `✅ 4. Count-Min Sketch (Zero Underestimation σε 20.003 κλειδιά, Heavy Hitter Exact=200,000 -> Est=${estOrders}): OK`,
  );

  // ==================================================================
  // 4. BENCHMARKS: Μνήμη & Ταχύτητα (JS Set/Map vs Wasm HLL/CMS)
  // ==================================================================
  const rawIds = streamBuf.view;

  const msJsSet = measureMs(
    () => {
      const s = new Set<number>();
      for (let i = 0; i < STREAM_LEN; i++) s.add(rawIds[i]);
      if (s.size === 0) console.log("");
    },
    5,
    1,
  );

  const benchHll = new WasmHyperLogLog(14);
  const msWasmHll = measureMs(
    () => {
      benchHll.addBatchFromPtr(streamBuf.ptr, STREAM_LEN);
    },
    15,
    3,
  );

  const msJsMap = measureMs(
    () => {
      const m = new Map<number, number>();
      for (let i = 0; i < STREAM_LEN; i++) {
        const k = rawIds[i];
        m.set(k, (m.get(k) ?? 0) + 1);
      }
      if (m.size === 0) console.log("");
    },
    5,
    1,
  );

  const benchCms = new WasmCountMinSketch(4, 4096);
  const msWasmCms = measureMs(
    () => {
      benchCms.addBatchFromPtr(streamBuf.ptr, STREAM_LEN);
    },
    15,
    3,
  );

  // Benchmark 500x Distributed Merges (16,384 registers HLL)
  const jsRegsA = new Uint8Array(16384).fill(7);
  const jsRegsB = new Uint8Array(16384).fill(9);
  const msJsMerge = measureMs(
    () => {
      for (let r = 0; r < 500; r++) {
        for (let i = 0; i < 16384; i++) {
          if (jsRegsB[i] > jsRegsA[i]) jsRegsA[i] = jsRegsB[i];
        }
      }
    },
    15,
    3,
  );

  const msSimdMerge = measureMs(
    () => {
      for (let r = 0; r < 500; r++) {
        hll14.merge(shardBHll);
      }
    },
    15,
    3,
  );

  console.log(
    `\n📊 Πίνακας 1: Σύγκριση Μνήμης & Ακρίβειας (1.5M stream / 1,000,000 Distinct Keys):`,
  );
  console.table([
    {
      Δομή: "Exact JS Set<number>",
      Μνήμη: "~40.0 MB (V8 Hash Table)",
      "Εκτίμηση / Τιμή": "1,000,000",
      "Σχετικό Σφάλμα": "0.00%",
    },
    {
      Δομή: "Wasm HyperLogLog (p=14)",
      Μνήμη: `${(hll14.byteSize() / 1024).toFixed(0)} KB (2,500x μικρότερο!)`,
      "Εκτίμηση / Τιμή": est14.toLocaleString(),
      "Σχετικό Σφάλμα": `${err14.toFixed(2)}% (θεωρητικό ~0.81%)`,
    },
    {
      Δομή: "Wasm HyperLogLog (p=12)",
      Μνήμη: `${(hll12.byteSize() / 1024).toFixed(0)} KB (10,000x μικρότερο!)`,
      "Εκτίμηση / Τιμή": est12.toLocaleString(),
      "Σχετικό Σφάλμα": `${err12.toFixed(2)}% (θεωρητικό ~1.62%)`,
    },
    {
      Δομή: "Wasm Count-Min Sketch (4x4096)",
      Μνήμη: `${(cmsA.byteSize() / 1024).toFixed(0)} KB (Σταθερό μέγεθος)`,
      "Εκτίμηση / Τιμή": `${estOrders.toLocaleString()} (Exact: 200,000)`,
      "Σχετικό Σφάλμα": `${(((estOrders - 200_000) / 200_000) * 100).toFixed(3)}%`,
    },
  ]);

  console.log(
    `⚡ Πίνακας 2: Ταχύτητα Επεξεργασίας 1.500.000 Events & Distributed SIMD Merge:`,
  );
  console.table([
    {
      Λειτουργία: "COUNT(DISTINCT) σε 1.5M events",
      Baseline: `JS Set (${msJsSet.toFixed(2)} ms)`,
      Wasm: `Wasm HLL i64.clz (${msWasmHll.toFixed(2)} ms)`,
      Speedup: `${(msJsSet / msWasmHll).toFixed(1)}x`,
    },
    {
      Λειτουργία: "Frequency Tracking σε 1.5M events",
      Baseline: `JS Map (${msJsMap.toFixed(2)} ms)`,
      Wasm: `Wasm Count-Min Sketch (${msWasmCms.toFixed(2)} ms)`,
      Speedup: `${(msJsMap / msWasmCms).toFixed(1)}x`,
    },
    {
      Λειτουργία: "500x Shard HLL Merges (16,384 regs)",
      Baseline: `JS Uint8Array Loop (${msJsMerge.toFixed(3)} ms)`,
      Wasm: `Wasm SIMD i8x16.max_u (${msSimdMerge.toFixed(3)} ms)`,
      Speedup: `${(msJsMerge / msSimdMerge).toFixed(1)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές Wasm Probabilistic Data Structures πέρασαν επιτυχώς!",
  );
}

runTests();
