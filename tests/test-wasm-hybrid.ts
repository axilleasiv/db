// Functional & Parity Tests: Επαληθεύει ότι το WasmHybridEngine παράγει ταυτόσημες
// κατατάξεις και scores με την Pure TypeScript έκδοση(HybridSearchEngine + BM25Index),
// τόσο σε ακριβή keyword queries(ERR_WAL_CRC32) όσο και σε semantic fallback queries.

// Benchmark(50.000 έγγραφα × 64D): Συγκρίνει την Pure TypeScript hybrid αναζήτηση
// απέναντι στο Zero - Copy Wasm Hybrid Pipeline(SIMD Cosine + Wasm BM25 + Wasm RRF).

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { VectorDB } from "../host/vector.ts";
import { HybridSearchEngine, tokenize } from "../host/hybrid.ts";
import { WasmHybridEngine, type WasmHybridDoc } from "../host/wasm-hybrid.ts";

const TEST_DIR = "wasm-hybrid-test-data";

function measure(fn: () => void, runs = 10, warmup = 2): number {
  for (let i = 0; i < warmup; i++) fn();
  const start = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - start) / runs;
}

// ------------------------------------------------------------------
// Pure TypeScript Hybrid Search σε μνήμη (για δίκαιη σύγκριση 50k docs
// χωρίς disk I/O overhead στο upsert)
// ------------------------------------------------------------------
class PureTsHybridBenchmark {
  private docs: WasmHybridDoc[];
  private dim: number;
  private flatMatrix: Float32Array;
  private postings = new Map<string, Array<{ docIdx: number; tf: number }>>();
  private docLengths: Int32Array;
  private avgdl = 0;

  constructor(docs: WasmHybridDoc[], dim: number) {
    this.docs = docs;
    this.dim = dim;
    const N = docs.length;
    this.flatMatrix = new Float32Array(N * dim);
    this.docLengths = new Int32Array(N);

    let totalTokens = 0;
    for (let i = 0; i < N; i++) {
      this.flatMatrix.set(docs[i].vector, i * dim);
      const tokens = tokenize(docs[i].text);
      this.docLengths[i] = tokens.length;
      totalTokens += tokens.length;

      const tfMap = new Map<string, number>();
      for (const t of tokens) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);

      for (const [term, tf] of tfMap.entries()) {
        let list = this.postings.get(term);
        if (!list) {
          list = [];
          this.postings.set(term, list);
        }
        list.push({ docIdx: i, tf });
      }
    }
    this.avgdl = totalTokens / N;
  }

  search(queryText: string, queryVec: Float32Array, topK = 5, rrfK = 60) {
    const N = this.docs.length;
    const poolSize = Math.min(N, topK * 3);

    // 1. Pure JS Cosine Similarity
    let qNormSq = 0;
    for (let d = 0; d < this.dim; d++) qNormSq += queryVec[d] * queryVec[d];
    const qNorm = Math.sqrt(qNormSq);

    const vecScored = new Array<{ docIdx: number; score: number }>(N);
    for (let i = 0; i < N; i++) {
      const off = i * this.dim;
      let dot = 0;
      let vNormSq = 0;
      for (let d = 0; d < this.dim; d++) {
        const v = this.flatMatrix[off + d];
        dot += queryVec[d] * v;
        vNormSq += v * v;
      }
      const denom = qNorm * Math.sqrt(vNormSq);
      vecScored[i] = { docIdx: i, score: denom === 0 ? 0 : dot / denom };
    }
    vecScored.sort((a, b) => b.score - a.score);

    // 2. Pure JS BM25
    const bm25Scores = new Float32Array(N);
    for (const term of tokenize(queryText)) {
      const list = this.postings.get(term);
      if (!list) continue;
      const df = list.length;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const { docIdx, tf } of list) {
        const dl = this.docLengths[docIdx];
        bm25Scores[docIdx] +=
          idf * ((tf * 2.5) / (tf + 1.5 * (0.25 + 0.75 * (dl / this.avgdl))));
      }
    }

    const bm25Scored: Array<{ docIdx: number; score: number }> = [];
    for (let i = 0; i < N; i++) {
      if (bm25Scores[i] > 0)
        bm25Scored.push({ docIdx: i, score: bm25Scores[i] });
    }
    bm25Scored.sort((a, b) => b.score - a.score);

    // 3. RRF Fusion
    const rrfMap = new Map<number, number>();
    for (let r = 0; r < Math.min(poolSize, bm25Scored.length); r++) {
      const id = bm25Scored[r].docIdx;
      rrfMap.set(id, (rrfMap.get(id) ?? 0) + 1 / (rrfK + r + 1));
    }
    for (let r = 0; r < Math.min(poolSize, vecScored.length); r++) {
      const id = vecScored[r].docIdx;
      rrfMap.set(id, (rrfMap.get(id) ?? 0) + 1 / (rrfK + r + 1));
    }

    return Array.from(rrfMap.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, topK)
      .map(([docIdx, rrfScore]) => ({
        id: this.docs[docIdx].id,
        rrfScore,
      }));
  }
}

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmark: WasmHybridEngine (SIMD + BM25 + RRF)...\n",
  );

  // ==================================================================
  // 1. Ορθότητα & Parity Test vs Pure TypeScript HybridSearchEngine
  // ==================================================================
  const sampleDocs: WasmHybridDoc[] = [
    {
      id: "doc:wal-crc",
      text: "Αντιμετώπιση σφάλματος ERR_WAL_CRC32 κατά την ανάκτηση δίσκου",
      vector: new Float32Array([0.92, 0.05, 0.1, 0.0]),
      metadata: { category: "storage" },
    },
    {
      id: "doc:lsm-compaction",
      text: "Βελτιστοποίηση εγγραφών με LSM-Tree compaction και Bloom filters",
      vector: new Float32Array([0.96, 0.05, 0.0, 0.0]),
      metadata: { category: "storage" },
    },
    {
      id: "doc:raft-election",
      text: "Εκλογή Leader στον αλγόριθμο συναίνεσης Raft με heartbeats",
      vector: new Float32Array([0.05, 0.98, 0.05, 0.0]),
      metadata: { category: "distributed" },
    },
    {
      id: "doc:wal-generic",
      text: "Γενικός οδηγός αποθήκευσης δεδομένων και προστασίας ακεραιότητας",
      vector: new Float32Array([0.94, 0.05, 0.2, 0.0]),
      metadata: { category: "storage" },
    },
  ];

  // Α. Reference Pure TS Engine
  const vecDb = new VectorDB(TEST_DIR, 4);
  await vecDb.init();
  const tsHybrid = new HybridSearchEngine(vecDb);
  for (const d of sampleDocs) await tsHybrid.upsert(d);

  // Β. Zero-Copy Wasm Hybrid Engine
  const wasmHybrid = new WasmHybridEngine(4);
  wasmHybrid.buildIndex(sampleDocs);

  const qVec = new Float32Array([0.95, 0.05, 0.05, 0.0]);
  const tsRes = tsHybrid.search("σφάλμα ERR_WAL_CRC32", qVec, 4);
  const wasmRes = wasmHybrid.search("σφάλμα ERR_WAL_CRC32", qVec, 4);

  assert.equal(
    wasmRes[0].id,
    "doc:wal-crc",
    "Το WasmHybridEngine έπρεπε να φέρει 1ο το doc:wal-crc!",
  );
  for (let i = 0; i < tsRes.length; i++) {
    assert.equal(wasmRes[i].id, tsRes[i].id, `Διαφορά κατάταξης στη θέση ${i}`);
    assert.ok(
      Math.abs(wasmRes[i].rrfScore - tsRes[i].rrfScore) < 1e-6,
      `Διαφορά RRF score: Wasm=${wasmRes[i].rrfScore} vs TS=${tsRes[i].rrfScore}`,
    );
  }
  console.log(
    "✅ 1. Parity Test (100% ταύτιση κατάταξης & RRF scores με Pure TS): OK",
  );

  // Έλεγχος Semantic Fallback (μηδενικά BM25 hits)
  const fallbackRes = wasmHybrid.search(
    "ανύπαρκτες λέξεις κλειδιά",
    new Float32Array([0.0, 0.99, 0.0, 0.0]),
    2,
  );
  assert.equal(fallbackRes[0].id, "doc:raft-election");
  assert.equal(fallbackRes[0].bm25Score, 0);
  console.log(
    "✅ 2. Semantic Fallback όταν δεν ταιριάζει κανένας όρος BM25: OK",
  );

  await vecDb.close();
  await rm(TEST_DIR, { recursive: true, force: true });

  // ==================================================================
  // 2. Benchmark: 50.000 Έγγραφα × 64 Διαστάσεις (Pure TS vs Wasm Zero-Copy)
  // ==================================================================
  const DOC_COUNT = 50_000;
  const DIM = 64;
  const VOCAB = [
    "database",
    "wasm",
    "simd",
    "vector",
    "index",
    "raft",
    "consensus",
    "storage",
    "bptree",
    "lsm",
    "compaction",
    "bloom",
    "filter",
    "wal",
    "recovery",
    "sharding",
    "quorum",
    "mvcc",
    "snapshot",
    "query",
  ];

  console.log(
    `\n📦 Δημιουργία ${DOC_COUNT.toLocaleString()} εγγράφων (${DIM}D + 8 tokens/doc)...`,
  );
  const bigDocs: WasmHybridDoc[] = new Array(DOC_COUNT);

  for (let i = 0; i < DOC_COUNT; i++) {
    const vec = new Float32Array(DIM);
    for (let d = 0; d < DIM; d++) {
      vec[d] = Math.sin(i * 0.13 + d * 0.29) + Math.cos(i * 0.05 - d * 0.11);
    }

    // 8 λέξεις από το λεξιλόγιο + 1 μοναδικός κωδικός ανά έγγραφο
    const words: string[] = [];
    for (let w = 0; w < 8; w++) {
      words.push(VOCAB[(i * 7 + w * 13) % VOCAB.length]);
    }
    words.push(`err_code_${i}`);

    bigDocs[i] = {
      id: `doc:${i}`,
      text: words.join(" "),
      vector: vec,
    };
  }

  const tsBench = new PureTsHybridBenchmark(bigDocs, DIM);
  const wasmBench = new WasmHybridEngine(DIM);
  wasmBench.buildIndex(bigDocs);

  const benchQueryText = "wasm simd vector err_code_42199";
  const benchQueryVec = bigDocs[42199].vector as Float32Array;

  // Επαλήθευση ότι και στα 50.000 έγγραφα βρίσκουν το ίδιο Top-1
  const topTs = tsBench.search(benchQueryText, benchQueryVec, 5);
  const topWasm = wasmBench.search(benchQueryText, benchQueryVec, 5);
  assert.equal(topWasm[0].id, "doc:42199");
  assert.equal(topTs[0].id, "doc:42199");

  const msTs = measure(
    () => tsBench.search(benchQueryText, benchQueryVec, 5),
    10,
    2,
  );
  const msWasm = measure(
    () => wasmBench.search(benchQueryText, benchQueryVec, 5),
    10,
    2,
  );

  console.log(
    `\n⚡ Benchmark Hybrid Search (${DOC_COUNT.toLocaleString()} docs × ${DIM}D):`,
  );
  console.table([
    {
      Engine: "Pure TypeScript (JS Cosine + JS BM25 + JS RRF)",
      "Μέσος Χρόνος (ms)": Number(msTs.toFixed(2)),
      Speedup: "1.00x",
    },
    {
      Engine: "Wasm Zero-Copy (SIMD Cosine + Wasm BM25 + Wasm RRF)",
      "Μέσος Χρόνος (ms)": Number(msWasm.toFixed(2)),
      Speedup: `${(msTs / msWasm).toFixed(2)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές & benchmarks του WasmHybridEngine ολοκληρώθηκαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
