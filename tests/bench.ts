// Περιλαμβάνει warmup(ώστε να προθερμανθούν τόσο ο V8 JIT compiler όσο και το Wasm)
// και μετράει 4 πραγματικά workloads: 100.000 Διανύσματα(Float32 vs Int8):
// Pure JS vs Wasm Float32 vs Wasm Int8(ταχύτητα + κατανάλωση RAM).
// Brute - Force vs IVF(100.000 Διανύσματα): Πόσο κόβει τον χρόνο αναζήτησης
// το nprobe = 1 και nprobe = 2.CRC32 Checksum(10.000 εγγραφές × 1KB):
// Pure JS vs Wasm verifyRecord.Bloom Filter(50.000 lookups): Pure JS vs Wasm bloomMayContain
// — εδώ θα δεις στην πράξη και το JS $\leftrightarrow$ Wasm boundary overhead σε πολύ μικρές κλήσεις.

import {
  encodeRecord,
  verifyRecord,
  bloomAdd,
  bloomMayContain,
  batchCosineSimilarity,
  quantizeInt8,
  batchCosineSimilarityInt8,
  initSimdBuffers,
  simdSearchZeroCopy,
  // __getArrayView, // ή απευθείας μέσω του memory export αν χρειάζεται
} from "../build/release.js";

// Πιο καθαρά και σίγουρα με τα ESM bindings της AssemblyScript:
// αν κάνουμε import * as wasmModule from "../build/release.js";
// έχουμε πρόσβαση και στο wasmModule.memory.buffer:

import { IVFIndex } from "../host/ivf.ts";

// Βοηθητική συνάρτηση μέτρησης μέσου χρόνου (με warmup για δίκαιη σύγκριση V8 JIT vs Wasm)
function measure(fn: () => void, runs = 5, warmup = 1): number {
  for (let i = 0; i < warmup; i++) fn();
  const start = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - start) / runs;
}

// ------------------------------------------------------------------
// Pure JS υλοποιήσεις για δίκαιη σύγκριση με το Wasm
// ------------------------------------------------------------------
function batchCosineSimilarityJS(
  query: Float32Array,
  flatMatrix: Float32Array,
  dim: number,
): Float32Array {
  const count = flatMatrix.length / dim;
  const scores = new Float32Array(count);

  let qNormSq = 0;
  for (let d = 0; d < dim; d++) qNormSq += query[d] * query[d];
  const qNorm = Math.sqrt(qNormSq);
  if (qNorm === 0) return scores;

  for (let i = 0; i < count; i++) {
    const offset = i * dim;
    let dot = 0;
    let vNormSq = 0;
    for (let d = 0; d < dim; d++) {
      const v = flatMatrix[offset + d];
      dot += query[d] * v;
      vNormSq += v * v;
    }
    const denom = qNorm * Math.sqrt(vNormSq);
    scores[i] = denom === 0 ? 0 : dot / denom;
  }
  return scores;
}

function crc32JS(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function bloomMayContainJS(
  bitset: Uint8Array,
  key: Uint8Array,
  k: number,
): boolean {
  const m = bitset.length * 8;
  let h1 = 2166136261;
  let h2 = 5381;
  for (let i = 0; i < key.length; i++) {
    h1 = Math.imul(h1 ^ key[i], 16777619) >>> 0;
    h2 = (Math.imul(h2, 33) ^ key[i]) >>> 0;
  }
  for (let i = 0; i < k; i++) {
    const bit = ((h1 + Math.imul(i, h2)) >>> 0) % m;
    if ((bitset[bit >>> 3] & (1 << (bit & 7))) === 0) return false;
  }
  return true;
}

// ------------------------------------------------------------------
// Κύρια Εκτέλεση Benchmarks
// ------------------------------------------------------------------
async function runBenchmarks() {
  console.log("⚡ Εκκίνηση Benchmark Suite (JS vs Wasm)...\n");

  // ==================================================================
  // 1. 100.000 Διανύσματα: Float32 (JS vs Wasm) vs Int8 (Wasm)
  // ==================================================================
  const VECTOR_COUNT = 100_000;
  const DIM = 64;
  console.log(
    `📦 Προετοιμασία ${VECTOR_COUNT.toLocaleString()} διανυσμάτων (${DIM}D)...`,
  );

  const flatF32 = new Float32Array(VECTOR_COUNT * DIM);
  const flatI8 = new Int8Array(VECTOR_COUNT * DIM);

  for (let i = 0; i < VECTOR_COUNT * DIM; i++) {
    const val = Math.sin(i * 0.17) + Math.cos(i * 0.07);
    flatF32[i] = val;
    // Γρήγορη προ-κβαντοποίηση για τη δημιουργία του dataset
    flatI8[i] = Math.max(-127, Math.min(127, Math.round(val * 63)));
  }

  const queryF32 = flatF32.slice(0, DIM);
  const queryI8 = quantizeInt8(queryF32);

  const msJsF32 = measure(
    () => batchCosineSimilarityJS(queryF32, flatF32, DIM),
    5,
    2,
  );
  const msWasmF32 = measure(
    () => batchCosineSimilarity(queryF32, flatF32, DIM),
    5,
    2,
  );
  const msWasmI8 = measure(
    () => batchCosineSimilarityInt8(queryI8, flatI8, DIM),
    5,
    2,
  );

  console.log("\n1️⃣  Batch Cosine Similarity (100.000 διανύσματα × 64D):");
  console.table([
    {
      Engine: "Pure JS (Float32)",
      "Μέσος Χρόνος (ms)": Number(msJsF32.toFixed(2)),
      "RAM (MB)": Number((flatF32.byteLength / 1e6).toFixed(2)),
      Speedup: "1.00x",
    },
    {
      Engine: "Wasm (Float32)",
      "Μέσος Χρόνος (ms)": Number(msWasmF32.toFixed(2)),
      "RAM (MB)": Number((flatF32.byteLength / 1e6).toFixed(2)),
      Speedup: `${(msJsF32 / msWasmF32).toFixed(2)}x`,
    },
    {
      Engine: "Wasm (Int8 Quantized)",
      "Μέσος Χρόνος (ms)": Number(msWasmI8.toFixed(2)),
      "RAM (MB)": Number((flatI8.byteLength / 1e6).toFixed(2)),
      Speedup: `${(msJsF32 / msWasmI8).toFixed(2)}x`,
    },
  ]);

  const rawPtrs = initSimdBuffers(VECTOR_COUNT, DIM) as unknown as number[];
  const [matrixPtr, queryPtr, scoresPtr] = rawPtrs;

  const wasmMemBuf = (await import("../build/release.js")).memory.buffer;
  const zcMatrixView = new Float32Array(
    wasmMemBuf,
    matrixPtr,
    VECTOR_COUNT * DIM,
  );
  const zcQueryView = new Float32Array(wasmMemBuf, queryPtr, DIM);
  const zcScoresView = new Float32Array(wasmMemBuf, scoresPtr, VECTOR_COUNT);

  // Αντιγραφή των 25.6 MB ΜΙΑ ΜΟΝΟ ΦΟΡΑ (εκτός μέτρησης search)
  zcMatrixView.set(flatF32);

  const msZeroCopySimd = measure(
    () => {
      zcQueryView.set(queryF32); // Αντιγράφει μόνο 64 floats (256 bytes)!
      simdSearchZeroCopy(VECTOR_COUNT, DIM);
    },
    5,
    2,
  );

  // Έλεγχος ότι τα scores της SIMD ταυτίζονται με την Pure JS
  const jsScoresCheck = batchCosineSimilarityJS(queryF32, flatF32, DIM);
  const maxSimdDiff = Math.max(
    ...Array.from({ length: 100 }, (_, i) =>
      Math.abs(zcScoresView[i] - jsScoresCheck[i]),
    ),
  );

  console.log("\n1️⃣b Zero-Copy + Wasm SIMD (100.000 διανύσματα × 64D):");
  console.table([
    {
      Engine: "Pure JS (Float32)",
      "Χρόνος Search (ms)": Number(msJsF32.toFixed(2)),
      Speedup: "1.00x",
    },
    {
      Engine: "Wasm Copy (Float32)",
      "Χρόνος Search (ms)": Number(msWasmF32.toFixed(2)),
      Speedup: `${(msJsF32 / msWasmF32).toFixed(2)}x`,
    },
    {
      Engine: "Wasm Zero-Copy + SIMD (f32x4)",
      "Χρόνος Search (ms)": Number(msZeroCopySimd.toFixed(2)),
      Speedup: `${(msJsF32 / msZeroCopySimd).toFixed(2)}x`,
    },
  ]);
  console.log(
    `   Μέγιστη διαφορά score vs Pure JS: ${maxSimdDiff.toExponential(2)}`,
  );

  // ==================================================================
  // 2. Brute-Force vs IVF Index (100.000 Διανύσματα, K=16 Clusters)
  // ==================================================================
  const CLUSTERS = 16;
  console.log(
    `🔧 Εκπαίδευση IVF (K=${CLUSTERS}) & εισαγωγή ${VECTOR_COUNT.toLocaleString()} διανυσμάτων...`,
  );

  const ivf = new IVFIndex(DIM, CLUSTERS);
  // Εκπαίδευση k-means σε δείγμα 1.000 διανυσμάτων (όπως σε FAISS / Milvus)
  const sample: Float32Array[] = [];
  for (let i = 0; i < 1000; i++) {
    sample.push(flatF32.subarray(i * DIM, (i + 1) * DIM));
  }
  ivf.train(sample, 10);

  for (let i = 0; i < VECTOR_COUNT; i++) {
    ivf.add(`v:${i}`, flatF32.subarray(i * DIM, (i + 1) * DIM));
  }

  let scannedProbe1 = 0;
  let scannedProbe2 = 0;
  const msIvf1 = measure(
    () => {
      scannedProbe1 = ivf.search(queryF32, 5, 1).scannedCount;
    },
    5,
    1,
  );
  const msIvf2 = measure(
    () => {
      scannedProbe2 = ivf.search(queryF32, 5, 2).scannedCount;
    },
    5,
    1,
  );

  console.log("\n2️⃣  Brute-Force vs IVF Index (100.000 διανύσματα):");
  console.table([
    {
      Μέθοδος: "Brute-Force (Wasm Float32)",
      "Σαρωμένα Διανύσματα": VECTOR_COUNT,
      "Μέσος Χρόνος (ms)": Number(msWasmF32.toFixed(2)),
      Speedup: "1.00x",
    },
    {
      Μέθοδος: "IVF (nprobe=1)",
      "Σαρωμένα Διανύσματα": scannedProbe1,
      "Μέσος Χρόνος (ms)": Number(msIvf1.toFixed(2)),
      Speedup: `${(msWasmF32 / msIvf1).toFixed(2)}x`,
    },
    {
      Μέθοδος: "IVF (nprobe=2)",
      "Σαρωμένα Διανύσματα": scannedProbe2,
      "Μέσος Χρόνος (ms)": Number(msIvf2.toFixed(2)),
      Speedup: `${(msWasmF32 / msIvf2).toFixed(2)}x`,
    },
  ]);

  // ==================================================================
  // 3. CRC32 Checksum (10.000 επαληθεύσεις εγγραφών 1KB)
  // ==================================================================
  const encoder = new TextEncoder();
  const keyBytes = encoder.encode("user:benchmark:12345");
  const valBytes = new Uint8Array(1024).fill(65); // 1KB payload
  const encodedRecord = encodeRecord(keyBytes, valBytes, false);
  const CRC_ITERS = 10_000;

  const msCrcJs = measure(
    () => {
      for (let i = 0; i < CRC_ITERS; i++) crc32JS(encodedRecord);
    },
    3,
    1,
  );

  const msCrcWasm = measure(
    () => {
      for (let i = 0; i < CRC_ITERS; i++) verifyRecord(encodedRecord);
    },
    3,
    1,
  );

  console.log(
    `\n3️⃣  CRC32 Checksum (${CRC_ITERS.toLocaleString()} εγγραφές × 1KB):`,
  );
  console.table([
    {
      Engine: "Pure JS (CRC32)",
      "Χρόνος (ms)": Number(msCrcJs.toFixed(2)),
      Speedup: "1.00x",
    },
    {
      Engine: "Wasm (verifyRecord)",
      "Χρόνος (ms)": Number(msCrcWasm.toFixed(2)),
      Speedup: `${(msCrcJs / msCrcWasm).toFixed(2)}x`,
    },
  ]);

  // ==================================================================
  // 4. Bloom Filter (50.000 lookups σε 10KB bitset)
  // ==================================================================
  const bitset = new Uint8Array(10_240); // 10KB
  const sampleKey = encoder.encode("product:998877");
  bloomAdd(bitset, sampleKey, 3);
  const BLOOM_ITERS = 50_000;

  const msBloomJs = measure(
    () => {
      for (let i = 0; i < BLOOM_ITERS; i++)
        bloomMayContainJS(bitset, sampleKey, 3);
    },
    3,
    1,
  );

  const msBloomWasm = measure(
    () => {
      for (let i = 0; i < BLOOM_ITERS; i++)
        bloomMayContain(bitset, sampleKey, 3);
    },
    3,
    1,
  );

  console.log(`\n4️⃣  Bloom Filter (${BLOOM_ITERS.toLocaleString()} lookups):`);
  console.table([
    {
      Engine: "Pure JS",
      "Χρόνος (ms)": Number(msBloomJs.toFixed(2)),
      Speedup: "1.00x",
    },
    {
      Engine: "Wasm (bloomMayContain)",
      "Χρόνος (ms)": Number(msBloomWasm.toFixed(2)),
      Speedup: `${(msBloomJs / msBloomWasm).toFixed(2)}x`,
    },
  ]);

  console.log(
    "\n💡 Σημείωση: Στο Bloom Filter (πολύ μικρές κλήσεις) το JS μπορεί να είναι ταχύτερο επειδή\n" +
      "   η αντιγραφή του bitset (10KB) από JS -> Wasm μνήμη σε κάθε κλήση κοστίζει περισσότερο από το ίδιο το hash.\n" +
      "   Αντίθετα, στα μεγάλα batches (100k διανύσματα) το Wasm + Int8 κερδίζει καθαρά!",
  );
}

runBenchmarks().catch((err) => {
  console.error("❌ Σφάλμα benchmark:", err);
  process.exit(1);
});

// Αυτά τα αποτελέσματα είναι χρυσάφι — δείχνουν στην πράξη τους 3 πιο σημαντικούς κανόνες απόδοσης στο WebAssembly
//   (πράγματα που δεν φαίνονται στη θεωρία, μόνο στο benchmark):

// Γιατί έχασε το Wasm στο Batch Cosine (14.56ms vs 6.6ms JS):
// Τα default bindings της AssemblyScript(build / release.js) αντιγράφουν
// ολόκληρο τον πίνακα των 25.6 MB από τη μνήμη της V8 στη linear memory του Wasm σε κάθε κλήση!
// Η ίδια η αντιγραφή τρώει ~8–10ms — περισσότερο από ολόκληρο τον υπολογισμό της V8.
//   Σε production Wasm βάσεις(π.χ.DuckDB - Wasm), η μήτρα μένει μόνιμα μέσα στη μνήμη του Wasm(Zero - Copy)
// και περνάς ανά query μόνο το query των 256 bytes.

// Γιατί το Bloom Filter ήταν 50x πιο αργό στο Wasm (38.11ms vs 0.76ms):
// Το ίδιο φαινόμενο σε ακραία μορφή: αντέγραψε το 10KB bitset 50.000 φορές = 500 MB αντιγραφής μόνο για να ελέγξει 3 bits.

// Γιατί το CRC32 κέρδισε καθαρά στο Wasm (1.69x ταχύτερο):
// Το payload είναι μικρό(1KB, αμελητέα αντιγραφή), ενώ ο υπολογισμός
// είναι βαρύς σε 32 - bit bitwise πράξεις(u32), όπου το Wasm υπερέχει της JS.

// Αλγόριθμος > Micro-optimization (IVF 5.08x ταχύτερο):
// Το IVF με nprobe=1 έριξε τον χρόνο στα 2.87ms γιατί σάρωσε 6.521 αντί για 100.000 διανύσματα.

// Αν θέλεις, μπορούμε να μετατρέψουμε το 14.56ms του Wasm σε ~1–2ms(3x–5x ταχύτερο από την Pure JS)
// με δύο κινήσεις: Zero - Copy(μόνιμη μήτρα στο Wasm) + Wasm SIMD(v128 / f32x4).
//

// ==================================================================
// 1b. Zero-Copy + Wasm SIMD (v128 / f32x4) σε 100.000 διανύσματα
// ==================================================================
// Σημείωση: ανάλογα με τα bindings του asc, τα StaticArray pointers μπορεί να είναι
// ήδη lifted σε JS array ή να χρειάζονται __liftStaticArray.
// Αν το `initSimdBuffers` επιστρέφει [matrixPtr, queryPtr, scoresPtr] ως αριθμούς:
