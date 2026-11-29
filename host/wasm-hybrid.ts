// Το TypeScript κρατάει μόνο το λεξικό(id < -> docIdx και term -> Int32Array postings)
// και εκτελεί ολόκληρη την αναζήτηση(SIMD Cosine + BM25 + RRF) μέσα στη μνήμη του Wasm:

import {
  memory,
  initSimdBuffers,
  simdSearchZeroCopy,
  hybridInitBuffers,
  hybridResetQuery,
  bm25AccumulateTerm,
  hybridComputeRRF,
} from "../build/release.js";
import { tokenize } from "./hybrid.ts";

export interface WasmHybridDoc {
  id: string;
  text: string;
  vector: number[] | Float32Array;
  metadata?: Record<string, unknown>;
}

export class WasmHybridEngine {
  readonly dim: number;
  private docs: WasmHybridDoc[] = [];
  private postings = new Map<string, { docIds: Int32Array; tfs: Int32Array }>();
  private avgdl = 0;

  private matrixPtr = 0;
  private queryPtr = 0;
  private vecScoresPtr = 0;
  private docLengthsPtr = 0;
  private bm25ScoresPtr = 0;
  private rrfScoresPtr = 0;

  constructor(dim: number) {
    this.dim = dim;
  }

  /**
   * Χτίζει το Inverted Index και φορτώνει διανύσματα + μήκη εγγράφων
   * μόνιμα στη linear memory του Wasm (Zero-Copy).
   */
  buildIndex(documents: WasmHybridDoc[]): void {
    this.docs = documents;
    const N = documents.length;
    if (N === 0) return;

    // 1. Δέσμευση SIMD Vector buffers & Hybrid BM25/RRF buffers στο Wasm
    const vPtrs = initSimdBuffers(N, this.dim);
    this.matrixPtr = vPtrs[0];
    this.queryPtr = vPtrs[1];
    this.vecScoresPtr = vPtrs[2];

    const hPtrs = hybridInitBuffers(N);
    this.docLengthsPtr = hPtrs[0];
    this.bm25ScoresPtr = hPtrs[1];
    this.rrfScoresPtr = hPtrs[2];

    const matrixView = new Float32Array(
      memory.buffer,
      this.matrixPtr,
      N * this.dim,
    );
    const docLengthsView = new Int32Array(memory.buffer, this.docLengthsPtr, N);

    // 2. Συλλογή postings και αντιγραφή vectors στο Wasm
    const tempPostings = new Map<string, Array<[number, number]>>();
    let totalTokens = 0;

    for (let i = 0; i < N; i++) {
      const doc = documents[i];
      matrixView.set(doc.vector, i * this.dim);

      const tokens = tokenize(doc.text);
      docLengthsView[i] = tokens.length;
      totalTokens += tokens.length;

      const tfMap = new Map<string, number>();
      for (const t of tokens) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);

      for (const [term, tf] of tfMap.entries()) {
        let list = tempPostings.get(term);
        if (!list) {
          list = [];
          tempPostings.set(term, list);
        }
        list.push([i, tf]);
      }
    }

    this.avgdl = totalTokens / N;
    this.postings.clear();
    for (const [term, list] of tempPostings.entries()) {
      const docIds = new Int32Array(list.length);
      const tfs = new Int32Array(list.length);
      for (let j = 0; j < list.length; j++) {
        docIds[j] = list[j][0];
        tfs[j] = list[j][1];
      }
      this.postings.set(term, { docIds, tfs });
    }
  }

  /**
   * Πλήρης Hybrid Search στο Wasm:
   * 1. Zero-Copy SIMD Cosine Similarity (f32x4)
   * 2. Wasm BM25 accumulation
   * 3. Wasm Reciprocal Rank Fusion (RRF)
   */
  search(
    queryText: string,
    queryVector: number[] | Float32Array,
    topK = 5,
    rrfK = 60,
  ) {
    const N = this.docs.length;
    if (N === 0) return [];

    hybridResetQuery(N);

    // 1. Vector Search (Zero-Copy SIMD)
    const queryView = new Float32Array(memory.buffer, this.queryPtr, this.dim);
    queryView.set(queryVector);
    simdSearchZeroCopy(N, this.dim);

    // 2. BM25 στο Wasm για κάθε όρο του query
    for (const term of tokenize(queryText)) {
      const p = this.postings.get(term);
      if (p) {
        bm25AccumulateTerm(p.docIds, p.tfs, N, this.avgdl, 1.5, 0.75);
      }
    }

    // 3. RRF Fusion & Top-K μέσα στο Wasm
    const topIndices = hybridComputeRRF(
      N,
      this.vecScoresPtr,
      topK,
      rrfK,
      1.0,
      1.0,
    );

    const vecScores = new Float32Array(memory.buffer, this.vecScoresPtr, N);
    const bm25Scores = new Float32Array(memory.buffer, this.bm25ScoresPtr, N);
    const rrfScores = new Float32Array(memory.buffer, this.rrfScoresPtr, N);

    return Array.from(topIndices).map((docIdx) => ({
      id: this.docs[docIdx].id,
      text: this.docs[docIdx].text,
      rrfScore: rrfScores[docIdx],
      bm25Score: bm25Scores[docIdx],
      vectorScore: vecScores[docIdx],
      metadata: this.docs[docIdx].metadata,
    }));
  }
}
