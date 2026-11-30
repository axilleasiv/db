// Δημιουργεί ένα ρεαλιστικό dataset 40.000 διανυσμάτων 128 διαστάσεων(19.53 MB σε Float32)
// οργανωμένο σε σημασιολογικές συστάδες(όπως τα πραγματικά κειμενικά embeddings),
// εκπαιδεύει τρεις διαμορφώσεις PQ(16x, 32x, 64x συμπίεση) και μετρά:
// Το σφάλμα ανακατασκευής(MSE) καθώς αυξάνεται ο αριθμός υποχώρων $M$.
// Το Recall @1 και Recall @10 σε 100 ερωτήματα(καθώς και το Two - Stage Rerank).
// Την ταχύτητα εκτέλεσης(ms / query & QPS) απέναντι σε εξαντλητική σάρωση Float32Array.
//
// Θα δεις καθαρά την κλασική καμπύλη αντιστάθμισης των Vector Engines:

// Τα 19.53 MB των 40.000 διανυσμάτων πέφτουν στα 625 KB(PQ - 16, 32x συμπίεση)
// ή στα 313 KB(PQ - 8, 64x συμπίεση), συν μόλις 128 KB για το codebook.
// Η αναζήτηση ADC εκτελείται σε κλάσματα του χιλιοστού του δευτερολέπτου
// (πολλαπλάσια ταχύτερα από σάρωση Float32), ενώ με Two - Stage Reranking(Top - 60)
// το Recall @10 εκτοξεύεται κοντά στο 98 %–100 % διατηρώντας το 32x όφελος μνήμης στη RAM!

import assert from "node:assert/strict";
import { initWasmPqArena, WasmProductQuantizer } from "../host/wasm-pq.ts";

function measureMs(fn: () => void, runs = 30, warmup = 5): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

// Reference Exact Top-K L2^2 Search πάνω σε επίπεδο Float32Array
function exactSearchTopK(
  flatDb: Float32Array,
  numVecs: number,
  dim: number,
  query: Float32Array,
  k: number,
): number[] {
  const scores = new Float64Array(numVecs);
  for (let i = 0; i < numVecs; i++) {
    const base = i * dim;
    let sum = 0;
    for (let d = 0; d < dim; d++) {
      const diff = query[d] - flatDb[base + d];
      sum += diff * diff;
    }
    scores[i] = sum;
  }

  // Επιλογή Top-K μικρότερων αποστάσεων
  const topIds: number[] = [];
  for (let i = 0; i < numVecs; i++) {
    if (topIds.length < k) {
      topIds.push(i);
      topIds.sort((a, b) => scores[a] - scores[b]);
    } else if (scores[i] < scores[topIds[k - 1]]) {
      topIds[k - 1] = i;
      topIds.sort((a, b) => scores[a] - scores[b]);
    }
  }
  return topIds;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm Product Quantization (PQ + ADC)...\n",
  );

  initWasmPqArena(32 * 1024 * 1024);

  const NUM_VECS = 40_000;
  const DIM = 128; // 512 bytes ανά ασυμπίεστο διάνυσμα (19.53 MB σύνολο)
  const NUM_CLUSTERS = 64;
  const NUM_QUERIES = 100;
  const TRAIN_SIZE = 2_048;

  // Ντετερμινιστική γεννήτρια Xorshift32
  let seed = 314159265;
  const nextUniform = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };

  // 1. Παραγωγή ρεαλιστικών Multi-Head Semantic Embeddings (10 global factors + 32 4D sub-blocks)
  const GLOBAL_FACTORS = 10;
  const zLatent = new Float32Array(GLOBAL_FACTORS);

  const sampleManifoldVector = (out: Float32Array, baseOffset: number) => {
    for (let f = 0; f < GLOBAL_FACTORS; f++) {
      zLatent[f] = (nextUniform() - 0.5) * 3.0; // [-1.5, +1.5]
    }
    for (let b = 0; b < 32; b++) {
      const u = zLatent[b % GLOBAL_FACTORS];
      const v = (nextUniform() - 0.5) * 0.9; // Ανεξάρτητη τοπική λεπτομέρεια ανά 4D head
      const off = baseOffset + b * 4;
      out[off + 0] = Math.cos(u) + 0.5 * v;
      out[off + 1] = Math.sin(u) - 0.5 * v;
      out[off + 2] = 0.8 * Math.cos(2 * u) + 0.4 * v;
      out[off + 3] = 0.8 * Math.sin(2 * u) + 0.4 * Math.cos(3 * v);
    }
  };

  const dbVectors = new Float32Array(NUM_VECS * DIM);
  for (let i = 0; i < NUM_VECS; i++) {
    sampleManifoldVector(dbVectors, i * DIM);
  }

  const queries: Float32Array[] = new Array(NUM_QUERIES);
  for (let q = 0; q < NUM_QUERIES; q++) {
    const vec = new Float32Array(DIM);
    sampleManifoldVector(vec, 0);
    queries[q] = vec;
  }

  // Δείγμα εκπαίδευσης 2.048 διανυσμάτων
  const trainSample = dbVectors.subarray(0, TRAIN_SIZE * DIM);

  // ==================================================================
  // 2. Εκπαίδευση 3 διαμορφώσεων PQ:
  //    - PQ-32 (M=32, subDim=4)  -> 32 bytes/vec (16x συμπίεση)
  //    - PQ-16 (M=16, subDim=8)  -> 16 bytes/vec (32x συμπίεση)
  //    - PQ-8  (M=8,  subDim=16) ->  8 bytes/vec (64x συμπίεση)
  // ==================================================================
  const pq32 = new WasmProductQuantizer({
    dim: DIM,
    numSubspaces: 32,
    maxVectors: NUM_VECS,
  });
  const pq16 = new WasmProductQuantizer({
    dim: DIM,
    numSubspaces: 16,
    maxVectors: NUM_VECS,
  });
  const pq8 = new WasmProductQuantizer({
    dim: DIM,
    numSubspaces: 8,
    maxVectors: NUM_VECS,
  });

  const tTrain0 = performance.now();
  pq32.train(trainSample, 10);
  pq16.train(trainSample, 10);
  pq8.train(trainSample, 10);
  const trainMs = performance.now() - tTrain0;

  pq32.addBatch(dbVectors);
  pq16.addBatch(dbVectors);
  pq8.addBatch(dbVectors);

  assert.equal(pq16.size, NUM_VECS);
  assert.equal(pq16.getCodes(0).length, 16);

  // Έλεγχος μονοτονίας σφάλματος ανακατασκευής (MSE): MSE(PQ-32) < MSE(PQ-16) < MSE(PQ-8)
  const calcMse = (pq: WasmProductQuantizer, sampleCount = 200) => {
    let errSum = 0;
    for (let i = 0; i < sampleCount; i++) {
      const rec = pq.reconstruct(i);
      const base = i * DIM;
      for (let d = 0; d < DIM; d++) {
        const diff = dbVectors[base + d] - rec[d];
        errSum += diff * diff;
      }
    }
    return errSum / (sampleCount * DIM);
  };

  const mse32 = calcMse(pq32);
  const mse16 = calcMse(pq16);
  const mse8 = calcMse(pq8);

  assert.ok(
    mse32 < mse16 && mse16 < mse8,
    `Το MSE πρέπει να μειώνεται όσο αυξάνονται τα subspaces: ${mse32} < ${mse16} < ${mse8}`,
  );
  console.log(
    `✅ 1. Εκπαίδευση 3x Wasm SIMD K-Means Codebooks σε ${trainMs.toFixed(0)} ms (MSE: PQ32=${mse32.toFixed(4)}, PQ16=${mse16.toFixed(4)}, PQ8=${mse8.toFixed(4)}): OK`,
  );

  // ==================================================================
  // 3. Μέτρηση Ακρίβειας (Recall@1 & Recall@10) σε 100 Ερωτήματα
  // ==================================================================
  const K = 10;
  const groundTruthTop10: number[][] = new Array(NUM_QUERIES);
  for (let q = 0; q < NUM_QUERIES; q++) {
    groundTruthTop10[q] = exactSearchTopK(
      dbVectors,
      NUM_VECS,
      DIM,
      queries[q],
      K,
    );
  }

  const evaluateRecall = (
    runner: (qVec: Float32Array) => number[],
  ): { recallAt1: number; recallAt10: number } => {
    let hits1 = 0;
    let hits10 = 0;

    for (let q = 0; q < NUM_QUERIES; q++) {
      const truth = groundTruthTop10[q];
      const truthSet = new Set(truth);
      const pred = runner(queries[q]);

      if (pred[0] === truth[0]) hits1++;
      for (const id of pred) {
        if (truthSet.has(id)) hits10++;
      }
    }

    return {
      recallAt1: (hits1 / NUM_QUERIES) * 100,
      recallAt10: (hits10 / (NUM_QUERIES * K)) * 100,
    };
  };

  const acc32 = evaluateRecall((q) => pq32.searchAdc(q, K).map((h) => h.id));
  const acc16 = evaluateRecall((q) => pq16.searchAdc(q, K).map((h) => h.id));
  const acc8 = evaluateRecall((q) => pq8.searchAdc(q, K).map((h) => h.id));
  const acc16Rerank = evaluateRecall((q) =>
    pq16.searchAdcWithRerank(q, K, 60, dbVectors).map((h) => h.id),
  );

  assert.ok(
    acc32.recallAt10 > 80,
    `Χαμηλό Recall@10 για PQ-32: ${acc32.recallAt10}%`,
  );
  assert.ok(
    acc16.recallAt10 > 65,
    `Χαμηλό Recall@10 για PQ-16: ${acc16.recallAt10}%`,
  );
  assert.ok(
    acc16Rerank.recallAt10 > 95,
    `Το Two-Stage ADC+Rerank έπρεπε να ξεπερνά το 95% Recall@10 (βρέθηκε ${acc16Rerank.recallAt10}%)`,
  );

  console.log(
    `✅ 2. Ακρίβεια Αναζήτησης (PQ-16 32x Compression Recall@10 = ${acc16.recallAt10.toFixed(1)}%, με Top-60 Rerank = ${acc16Rerank.recallAt10.toFixed(1)}%): OK`,
  );

  // ==================================================================
  // 4. BENCHMARKS: Brute-Force Float32 vs Wasm PQ + ADC
  // ==================================================================
  let sink = 0;
  const sampleQuery = queries[0];

  const msExactJs = measureMs(
    () => {
      const res = exactSearchTopK(dbVectors, NUM_VECS, DIM, sampleQuery, K);
      sink += res[0];
    },
    20,
    4,
  );

  const msPq32 = measureMs(
    () => {
      const res = pq32.searchAdc(sampleQuery, K);
      sink += res[0].id;
    },
    50,
    8,
  );

  const msPq16 = measureMs(
    () => {
      const res = pq16.searchAdc(sampleQuery, K);
      sink += res[0].id;
    },
    50,
    8,
  );

  const msPq8 = measureMs(
    () => {
      const res = pq8.searchAdc(sampleQuery, K);
      sink += res[0].id;
    },
    50,
    8,
  );

  const msPq16Rerank = measureMs(
    () => {
      const res = pq16.searchAdcWithRerank(sampleQuery, K, 60, dbVectors);
      sink += res[0].id;
    },
    50,
    8,
  );

  if (sink === -999999) console.log(sink);

  const st32 = pq32.getMemoryStats();
  const st16 = pq16.getMemoryStats();
  const st8 = pq8.getMemoryStats();

  const fmtMem = (bytes: number) =>
    bytes >= 1024 * 1024
      ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
      : `${(bytes / 1024).toFixed(0)} KB`;

  console.log(
    `\n📊 Πίνακας 1: Συμπίεση, Ακρίβεια & Ταχύτητα (${NUM_VECS.toLocaleString()} vectors × ${DIM}D Float32):`,
  );
  console.table([
    {
      Μέθοδος: "Exact Float32 Scan (Baseline)",
      "Μνήμη Κωδικών": fmtMem(st16.rawFloat32Bytes),
      Συμπίεση: "1.0x (512 B/vec)",
      "Recall@1": "100.0%",
      "Recall@10": "100.0%",
      "Latency (ms)": Number(msExactJs.toFixed(3)),
      Speedup: "1.0x",
    },
    {
      Μέθοδος: "Wasm PQ-32 + ADC (M=32, d=4)",
      "Μνήμη Κωδικών": fmtMem(st32.codesBytes),
      Συμπίεση: `${st32.vectorCompressionRatio.toFixed(0)}x (32 B/vec)`,
      "Recall@1": `${acc32.recallAt1.toFixed(1)}%`,
      "Recall@10": `${acc32.recallAt10.toFixed(1)}%`,
      "Latency (ms)": Number(msPq32.toFixed(3)),
      Speedup: `${(msExactJs / msPq32).toFixed(1)}x`,
    },
    {
      Μέθοδος: "Wasm PQ-16 + ADC (M=16, d=8)",
      "Μνήμη Κωδικών": fmtMem(st16.codesBytes),
      Συμπίεση: `${st16.vectorCompressionRatio.toFixed(0)}x (16 B/vec)`,
      "Recall@1": `${acc16.recallAt1.toFixed(1)}%`,
      "Recall@10": `${acc16.recallAt10.toFixed(1)}%`,
      "Latency (ms)": Number(msPq16.toFixed(3)),
      Speedup: `${(msExactJs / msPq16).toFixed(1)}x`,
    },
    {
      Μέθοδος: "Wasm PQ-8 + ADC (M=8, d=16)",
      "Μνήμη Κωδικών": fmtMem(st8.codesBytes),
      Συμπίεση: `${st8.vectorCompressionRatio.toFixed(0)}x (8 B/vec)`,
      "Recall@1": `${acc8.recallAt1.toFixed(1)}%`,
      "Recall@10": `${acc8.recallAt10.toFixed(1)}%`,
      "Latency (ms)": Number(msPq8.toFixed(3)),
      Speedup: `${(msExactJs / msPq8).toFixed(1)}x`,
    },
    {
      Μέθοδος: "Wasm PQ-16 ADC + Exact Rerank (Top-60)",
      "Μνήμη Κωδικών": `${fmtMem(st16.codesBytes)} (RAM) + Disk`,
      Συμπίεση: "32x in-RAM index",
      "Recall@1": `${acc16Rerank.recallAt1.toFixed(1)}%`,
      "Recall@10": `${acc16Rerank.recallAt10.toFixed(1)}%`,
      "Latency (ms)": Number(msPq16Rerank.toFixed(3)),
      Speedup: `${(msExactJs / msPq16Rerank).toFixed(1)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές Wasm Product Quantization (PQ + ADC) πέρασαν επιτυχώς!",
  );
}

runTests();
