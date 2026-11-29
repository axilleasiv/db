// Global buffers (GC roots) στη linear memory του Wasm
let docLengthsBuf: ArrayBuffer = new ArrayBuffer(0);
let bm25ScoresBuf: ArrayBuffer = new ArrayBuffer(0);
let bm25RanksBuf: ArrayBuffer = new ArrayBuffer(0);
let vecRanksBuf: ArrayBuffer = new ArrayBuffer(0);
let rrfScoresBuf: ArrayBuffer = new ArrayBuffer(0);

let docLengthsPtr: usize = 0;
let bm25ScoresPtr: usize = 0;
let bm25RanksPtr: usize = 0;
let vecRanksPtr: usize = 0;
let rrfScoresPtr: usize = 0;

/**
 * Δεσμεύει μόνιμους buffers για `numDocs` έγγραφα στη μνήμη του Wasm.
 * Επιστρέφει [docLengthsPtr, bm25ScoresPtr, rrfScoresPtr].
 */
export function hybridInitBuffers(numDocs: i32): Uint32Array {
  docLengthsBuf = new ArrayBuffer(numDocs * 4);
  bm25ScoresBuf = new ArrayBuffer(numDocs * 4);
  bm25RanksBuf = new ArrayBuffer(numDocs * 4);
  vecRanksBuf = new ArrayBuffer(numDocs * 4);
  rrfScoresBuf = new ArrayBuffer(numDocs * 4);

  docLengthsPtr = changetype<usize>(docLengthsBuf);
  bm25ScoresPtr = changetype<usize>(bm25ScoresBuf);
  bm25RanksPtr = changetype<usize>(bm25RanksBuf);
  vecRanksPtr = changetype<usize>(vecRanksBuf);
  rrfScoresPtr = changetype<usize>(rrfScoresBuf);

  const ptrs = new Uint32Array(3);
  ptrs[0] = docLengthsPtr as u32;
  ptrs[1] = bm25ScoresPtr as u32;
  ptrs[2] = rrfScoresPtr as u32;
  return ptrs;
}

/** Μηδενίζει τους συσσωρευτές πριν από ένα νέο Hybrid Query */
export function hybridResetQuery(numDocs: i32): void {
  memory.fill(bm25ScoresPtr, 0, <usize>(numDocs * 4));
  memory.fill(bm25RanksPtr, 0, <usize>(numDocs * 4));
  memory.fill(vecRanksPtr, 0, <usize>(numDocs * 4));
  memory.fill(rrfScoresPtr, 0, <usize>(numDocs * 4));
}

/**
 * Προσθέτει τη συνεισφορά BM25 ενός query term στο `bm25Scores` buffer.
 * Δέχεται τα flat posting arrays (docIds, tfs) του όρου.
 */
export function bm25AccumulateTerm(
  postingDocIds: Int32Array,
  postingTfs: Int32Array,
  numDocs: i32,
  avgdl: f32,
  k1: f32,
  b: f32,
): void {
  const df = postingDocIds.length;
  if (df == 0 || numDocs == 0) return;

  const nF = numDocs as f32;
  const dfF = df as f32;
  // IDF: ln(1 + (N - df + 0.5) / (df + 0.5))
  const idf: f32 = Mathf.log(
    (1.0 as f32) + (nF - dfF + (0.5 as f32)) / (dfF + (0.5 as f32)),
  );

  for (let i = 0; i < df; i++) {
    const docIdx = postingDocIds[i];
    const tf = postingTfs[i] as f32;
    const dl = load<i32>(docLengthsPtr + ((<usize>docIdx) << 2)) as f32;

    const num = tf * (k1 + (1.0 as f32));
    const denom = tf + k1 * ((1.0 as f32) - b + b * (dl / avgdl));
    const score = idf * (num / denom);

    const scoreAddr = bm25ScoresPtr + ((<usize>docIdx) << 2);
    store<f32>(scoreAddr, load<f32>(scoreAddr) + score);
  }
}

/**
 * Υπολογίζει τα 1-based ranks και συγχωνεύει BM25 + Vector Scores μέσω RRF
 * απευθείας στη μνήμη του Wasm, επιστρέφοντας τα top-K doc indices!
 */
export function hybridComputeRRF(
  numDocs: i32,
  vectorScoresPtr: usize,
  topK: i32,
  rrfK: f32,
  wBm25: f32,
  wVec: f32,
): Int32Array {
  const poolSize = numDocs < topK * 3 ? numDocs : topK * 3;

  // 1. Εύρεση Top-poolSize ranks για BM25 (μόνο όσα έχουν score > 0)
  for (let r = 1; r <= poolSize; r++) {
    let bestIdx: i32 = -1;
    let bestScore: f32 = 0.0;
    for (let d = 0; d < numDocs; d++) {
      if (load<i32>(bm25RanksPtr + ((<usize>d) << 2)) != 0) continue;
      const s = load<f32>(bm25ScoresPtr + ((<usize>d) << 2));
      if (s > bestScore) {
        bestScore = s;
        bestIdx = d;
      }
    }
    if (bestIdx == -1) break;
    store<i32>(bm25RanksPtr + ((<usize>bestIdx) << 2), r);
    const rrfAddr = rrfScoresPtr + ((<usize>bestIdx) << 2);
    store<f32>(rrfAddr, load<f32>(rrfAddr) + wBm25 / (rrfK + (r as f32)));
  }

  // 2. Εύρεση Top-poolSize ranks για Vector Cosine Similarity
  for (let r = 1; r <= poolSize; r++) {
    let bestIdx: i32 = -1;
    let bestScore: f32 = -2.0;
    for (let d = 0; d < numDocs; d++) {
      if (load<i32>(vecRanksPtr + ((<usize>d) << 2)) != 0) continue;
      const s = load<f32>(vectorScoresPtr + ((<usize>d) << 2));
      if (s > bestScore) {
        bestScore = s;
        bestIdx = d;
      }
    }
    if (bestIdx == -1) break;
    store<i32>(vecRanksPtr + ((<usize>bestIdx) << 2), r);
    const rrfAddr = rrfScoresPtr + ((<usize>bestIdx) << 2);
    store<f32>(rrfAddr, load<f32>(rrfAddr) + wVec / (rrfK + (r as f32)));
  }

  // 3. Εξαγωγή τελικών Top-K doc indices με βάση το συνδυασμένο RRF score
  const kOut = numDocs < topK ? numDocs : topK;
  const topIndices = new Int32Array(kOut);
  const picked = new Uint8Array(numDocs);

  for (let k = 0; k < kOut; k++) {
    let bestIdx: i32 = -1;
    let bestRrf: f32 = -1.0;
    for (let d = 0; d < numDocs; d++) {
      if (picked[d] != 0) continue;
      const s = load<f32>(rrfScoresPtr + ((<usize>d) << 2));
      if (s > bestRrf) {
        bestRrf = s;
        bestIdx = d;
      }
    }
    if (bestIdx == -1) break;
    picked[bestIdx] = 1;
    topIndices[k] = bestIdx;
  }

  return topIndices;
}
