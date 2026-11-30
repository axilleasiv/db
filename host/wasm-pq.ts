// Υποστηρίζει εκπαίδευση codebooks, batch κωδικοποίηση, ανακατασκευή διανύσματος,
// καθαρό ADC Search, αλλά και Two - Stage ADC + Exact Reranking(η τεχνική με την οποία
// οι βάσεις κρατούν τους κωδικούς PQ στη RAM και διαβάζουν από τον δίσκο / buffer
// μόνο τους π.χ. 50 κορυφαίους υποψηφίους για 99 % + Recall):

import {
  memory,
  pqInitArena,
  pqResetArena,
  pqAllocAligned,
  pqTrainSubspace,
  pqEncodeBatch,
  pqDecodeVector,
  pqComputeDistanceTable,
  pqSearchAdcTopK,
} from "../build/release.js";

export interface PqSearchHit {
  id: number;
  distanceSq: number;
}

export interface PqMemoryStats {
  numVectors: number;
  dim: number;
  numSubspaces: number;
  subDim: number;
  rawFloat32Bytes: number;
  codesBytes: number;
  codebookBytes: number;
  totalPqBytes: number;
  vectorCompressionRatio: number;
  totalCompressionRatio: number;
}

/**
 * Αρχικοποιεί το κοινόχρηστο Wasm Arena για ένα ή περισσότερα PQ Indexes.
 */
export function initWasmPqArena(totalBytes = 32 * 1024 * 1024): void {
  pqInitArena(totalBytes);
  pqResetArena();
}

export class WasmProductQuantizer {
  readonly dim: number;
  readonly numSubspaces: number;
  readonly subDim: number;
  readonly kCentroids = 256;
  readonly maxVectors: number;
  private readonly batchCap: number;
  private readonly maxTopK: number;

  private readonly codebookPtr: number;
  private readonly codesPtr: number;
  private readonly distTablePtr: number;
  private readonly queryPtr: number;
  private readonly decodeOutPtr: number;
  private readonly outIdsPtr: number;
  private readonly outDistsPtr: number;
  private readonly stageVecsPtr: number;
  private readonly sumsScratchPtr: number;
  private readonly countsScratchPtr: number;

  private _count = 0;
  private _trained = false;

  constructor(options: {
    dim: number;
    numSubspaces: number;
    maxVectors: number;
    batchCapacity?: number;
    maxTopK?: number;
  }) {
    if (options.dim <= 0 || options.dim % options.numSubspaces !== 0) {
      throw new Error(
        `Η διάσταση dim (${options.dim}) πρέπει να διαιρείται ακριβώς με το numSubspaces (${options.numSubspaces}).`,
      );
    }

    this.dim = options.dim;
    this.numSubspaces = options.numSubspaces;
    this.subDim = options.dim / options.numSubspaces;
    this.maxVectors = options.maxVectors;
    this.batchCap = options.batchCapacity ?? 4096;
    this.maxTopK = options.maxTopK ?? 1024;

    // Codebook: M * 256 * subDim * 4 bytes (= 256 * dim * 4 bytes!)
    this.codebookPtr = pqAllocAligned(
      this.numSubspaces * this.kCentroids * this.subDim * 4,
    );
    // Συμπιεσμένοι κωδικοί: maxVectors * M bytes
    this.codesPtr = pqAllocAligned(this.maxVectors * this.numSubspaces);
    // ADC Lookup Table: M * 256 * 4 bytes
    this.distTablePtr = pqAllocAligned(this.numSubspaces * this.kCentroids * 4);

    this.queryPtr = pqAllocAligned(this.dim * 4);
    this.decodeOutPtr = pqAllocAligned(this.dim * 4);
    this.outIdsPtr = pqAllocAligned(this.maxTopK * 4);
    this.outDistsPtr = pqAllocAligned(this.maxTopK * 4);

    this.stageVecsPtr = pqAllocAligned(this.batchCap * this.dim * 4);
    this.sumsScratchPtr = pqAllocAligned(this.kCentroids * this.subDim * 4);
    this.countsScratchPtr = pqAllocAligned(this.kCentroids * 4);
  }

  get size(): number {
    return this._count;
  }

  /**
   * Εκπαιδεύει τα M codebooks των 256 κεντροειδών πάνω σε επίπεδο Float32Array δείγματος.
   */
  train(flatTrainVectors: Float32Array, iterations = 12): void {
    const numTrain = Math.floor(flatTrainVectors.length / this.dim);
    if (numTrain < 16) {
      throw new Error("Απαιτούνται τουλάχιστον 16 διανύσματα εκπαίδευσης.");
    }
    if (numTrain > this.batchCap) {
      throw new Error(
        `Το δείγμα εκπαίδευσης (${numTrain}) υπερβαίνει το batchCapacity (${this.batchCap}).`,
      );
    }

    new Float32Array(memory.buffer, this.stageVecsPtr, numTrain * this.dim).set(
      flatTrainVectors.subarray(0, numTrain * this.dim),
    );

    const subCodebookBytes = this.kCentroids * this.subDim * 4;
    for (let m = 0; m < this.numSubspaces; m++) {
      pqTrainSubspace(
        this.stageVecsPtr,
        numTrain,
        this.dim,
        m,
        this.subDim,
        this.kCentroids,
        iterations,
        this.codebookPtr + m * subCodebookBytes,
        this.sumsScratchPtr,
        this.countsScratchPtr,
      );
    }

    this._trained = true;
  }

  /**
   * Κωδικοποιεί και προσθέτει μαζικά διανύσματα (flat Float32Array μήκους count * dim).
   */
  addBatch(flatVectors: Float32Array): void {
    if (!this._trained) {
      throw new Error(
        "Πρέπει να προηγηθεί κλήση της train() πριν την κωδικοποίηση.",
      );
    }

    const totalVecs = Math.floor(flatVectors.length / this.dim);
    if (this._count + totalVecs > this.maxVectors) {
      throw new Error("Υπέρβαση maxVectors στο WasmProductQuantizer.");
    }

    let offset = 0;
    while (offset < totalVecs) {
      const chunk = Math.min(this.batchCap, totalVecs - offset);
      const floatLen = chunk * this.dim;
      const srcStart = offset * this.dim;

      new Float32Array(memory.buffer, this.stageVecsPtr, floatLen).set(
        flatVectors.subarray(srcStart, srcStart + floatLen),
      );

      pqEncodeBatch(
        this.stageVecsPtr,
        chunk,
        this.dim,
        this.numSubspaces,
        this.kCentroids,
        this.codebookPtr,
        this.codesPtr + (this._count + offset) * this.numSubspaces,
      );

      offset += chunk;
    }

    this._count += totalVecs;
  }

  /** Επιστρέφει τους M κωδικούς (1 byte έκαστος) ενός αποθηκευμένου διανύσματος */
  getCodes(id: number): Uint8Array {
    const start = this.codesPtr + id * this.numSubspaces;
    return new Uint8Array(memory.buffer, start, this.numSubspaces).slice();
  }

  /** Ανακατασκευάζει προσεγγιστικά το διάνυσμα f32 από τα κεντροειδή του */
  reconstruct(id: number): Float32Array {
    pqDecodeVector(
      this.codesPtr + id * this.numSubspaces,
      this.dim,
      this.numSubspaces,
      this.kCentroids,
      this.codebookPtr,
      this.decodeOutPtr,
    );
    return new Float32Array(memory.buffer, this.decodeOutPtr, this.dim).slice();
  }

  /**
   * Αναζήτηση Top-K μέσω Asymmetric Distance Computation (ADC) απευθείας πάνω στους u8 κωδικούς.
   */
  searchAdc(query: Float32Array, k = 10): PqSearchHit[] {
    const limit = Math.min(k, this.maxTopK);
    new Float32Array(memory.buffer, this.queryPtr, this.dim).set(query);

    pqComputeDistanceTable(
      this.queryPtr,
      this.dim,
      this.numSubspaces,
      this.kCentroids,
      this.codebookPtr,
      this.distTablePtr,
    );

    const found = pqSearchAdcTopK(
      this.codesPtr,
      this._count,
      this.numSubspaces,
      this.distTablePtr,
      limit,
      this.outIdsPtr,
      this.outDistsPtr,
    );

    const ids = new Int32Array(memory.buffer, this.outIdsPtr, found);
    const dists = new Float32Array(memory.buffer, this.outDistsPtr, found);

    const hits: PqSearchHit[] = new Array(found);
    for (let i = 0; i < found; i++) {
      hits[i] = { id: ids[i], distanceSq: dists[i] };
    }
    return hits;
  }

  /**
   * Two-Stage Search (Production pattern π.χ. DiskANN / Qdrant):
   * 1. Βρίσκει τα `oversample` (π.χ. 50) κοντινότερα μέσω ταχύτατου PQ ADC στη RAM.
   * 2. Υπολογίζει ακριβές L2^2 μόνο γι' αυτά τα 50 διανύσματα!
   */
  searchAdcWithRerank(
    query: Float32Array,
    k: number,
    oversample: number,
    flatFullVectors: Float32Array,
  ): PqSearchHit[] {
    const candidates = this.searchAdc(query, Math.max(k, oversample));
    const dim = this.dim;

    for (let i = 0; i < candidates.length; i++) {
      const id = candidates[i].id;
      const base = id * dim;
      let exactSq = 0;
      for (let d = 0; d < dim; d++) {
        const diff = query[d] - flatFullVectors[base + d];
        exactSq += diff * diff;
      }
      candidates[i].distanceSq = exactSq;
    }

    candidates.sort((a, b) => a.distanceSq - b.distanceSq || a.id - b.id);
    return candidates.slice(0, k);
  }

  getMemoryStats(): PqMemoryStats {
    const rawFloat32Bytes = this._count * this.dim * 4;
    const codesBytes = this._count * this.numSubspaces;
    const codebookBytes = this.numSubspaces * this.kCentroids * this.subDim * 4;
    const totalPqBytes = codesBytes + codebookBytes;

    return {
      numVectors: this._count,
      dim: this.dim,
      numSubspaces: this.numSubspaces,
      subDim: this.subDim,
      rawFloat32Bytes,
      codesBytes,
      codebookBytes,
      totalPqBytes,
      vectorCompressionRatio: codesBytes > 0 ? rawFloat32Bytes / codesBytes : 0,
      totalCompressionRatio:
        totalPqBytes > 0 ? rawFloat32Bytes / totalPqBytes : 0,
    };
  }
}
