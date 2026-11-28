import { batchCosineSimilarity } from "../build/release.js";

export interface IVFEntry {
  id: string;
  vector: Float32Array;
  metadata?: Record<string, unknown>;
}

export interface IVFSearchResult {
  results: Array<{
    id: string;
    score: number;
    metadata?: Record<string, unknown>;
  }>;
  scannedCount: number; // Πόσα διανύσματα σάρωσε τελικά (για μέτρηση επιτάχυνσης)
}

export class IVFIndex {
  readonly dim: number;
  readonly numClusters: number; // K

  // Επίπεδος πίνακας με τα K centroids (μήκος = K * dim) για άμεσο πέρασμα στο Wasm
  private centroids: Float32Array = new Float32Array(0);
  // Inverted Lists: clusterId -> λίστα διανυσμάτων που ανήκουν σε αυτό το cluster
  private buckets = new Map<number, IVFEntry[]>();
  private trained = false;

  constructor(dim: number, numClusters = 4) {
    this.dim = dim;
    this.numClusters = numClusters;
  }

  /**
   * Εκπαίδευση του ευρετηρίου με τον αλγόριθμο k-means clustering.
   * Υπολογίζει τα K centroids που αντιπροσωπεύουν καλύτερα τα δεδομένα.
   */
  train(trainingVectors: Float32Array[], iterations = 15): void {
    if (trainingVectors.length < this.numClusters) {
      throw new Error(
        `Χρειάζονται τουλάχιστον ${this.numClusters} διανύσματα για εκπαίδευση (δόθηκαν ${trainingVectors.length}).`,
      );
    }

    // 1. Αρχικοποίηση centroids: επιλέγουμε K ισαπέχοντα διανύσματα από το training set
    this.centroids = new Float32Array(this.numClusters * this.dim);
    const step = Math.floor(trainingVectors.length / this.numClusters);
    for (let c = 0; c < this.numClusters; c++) {
      this.centroids.set(trainingVectors[c * step], c * this.dim);
    }

    // 2. Επαναλήψεις k-means (Assignment -> Update)
    for (let iter = 0; iter < iterations; iter++) {
      const sums = new Float32Array(this.numClusters * this.dim);
      const counts = new Int32Array(this.numClusters);

      // Assignment step: κάθε διάνυσμα ανατίθεται στο πλησιέστερο centroid (μέσω Wasm)
      for (const vec of trainingVectors) {
        const bestCluster = this.findNearestCentroid(vec);
        counts[bestCluster]++;
        const offset = bestCluster * this.dim;
        for (let d = 0; d < this.dim; d++) {
          sums[offset + d] += vec[d];
        }
      }

      // Update step: κάθε centroid γίνεται ο μέσος όρος των διανυσμάτων του
      for (let c = 0; c < this.numClusters; c++) {
        if (counts[c] === 0) continue;
        const offset = c * this.dim;
        for (let d = 0; d < this.dim; d++) {
          this.centroids[offset + d] = sums[offset + d] / counts[c];
        }
      }
    }

    // Αρχικοποίηση άδειων buckets
    this.buckets.clear();
    for (let c = 0; c < this.numClusters; c++) {
      this.buckets.set(c, []);
    }
    this.trained = true;
  }

  /** Βρίσκει το index του πιο κοντινού centroid για ένα διάνυσμα (μέσω Wasm) */
  private findNearestCentroid(vec: Float32Array): number {
    const scores = batchCosineSimilarity(vec, this.centroids, this.dim);
    let bestIdx = 0;
    let bestScore = scores[0];
    for (let i = 1; i < scores.length; i++) {
      if (scores[i] > bestScore) {
        bestScore = scores[i];
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  /** Προσθέτει ένα διάνυσμα στον κουβά (bucket) του πλησιέστερου centroid */
  add(
    id: string,
    vector: number[] | Float32Array,
    metadata?: Record<string, unknown>,
  ): number {
    if (!this.trained) {
      throw new Error("Το IVFIndex πρέπει πρώτα να εκπαιδευτεί με train().");
    }
    const vec =
      vector instanceof Float32Array ? vector : new Float32Array(vector);
    const clusterId = this.findNearestCentroid(vec);
    this.buckets.get(clusterId)!.push({ id, vector: vec, metadata });
    return clusterId;
  }

  /**
   * Γρήγορη ANN αναζήτηση:
   * 1. Βρίσκει τα `nprobe` πιο κοντινά centroids (Wasm).
   * 2. Σαρώνει ΜΟΝΟ τα διανύσματα μέσα σε αυτά τα `nprobe` buckets (Wasm).
   */
  search(
    query: number[] | Float32Array,
    topK = 3,
    nprobe = 1,
  ): IVFSearchResult {
    if (!this.trained) {
      throw new Error("Το IVFIndex πρέπει πρώτα να εκπαιδευτεί με train().");
    }

    const queryVec =
      query instanceof Float32Array ? query : new Float32Array(query);

    // 1. Βαθμολόγηση όλων των K centroids
    const centroidScores = batchCosineSimilarity(
      queryVec,
      this.centroids,
      this.dim,
    );
    const rankedClusters = Array.from(centroidScores, (score, clusterId) => ({
      clusterId,
      score,
    })).sort((a, b) => b.score - a.score);

    // Επιλογή των top `nprobe` clusters
    const probeClusters = rankedClusters.slice(
      0,
      Math.min(nprobe, this.numClusters),
    );

    // 2. Συλλογή υποψήφιων διανυσμάτων μόνο από τα επιλεγμένα buckets
    const candidates: IVFEntry[] = [];
    for (const { clusterId } of probeClusters) {
      const bucket = this.buckets.get(clusterId);
      if (bucket) candidates.push(...bucket);
    }

    if (candidates.length === 0) {
      return { results: [], scannedCount: 0 };
    }

    // 3. Batch scoring των υποψηφίων μέσα στο Wasm
    const flatMatrix = new Float32Array(candidates.length * this.dim);
    for (let i = 0; i < candidates.length; i++) {
      flatMatrix.set(candidates[i].vector, i * this.dim);
    }
    const scores = batchCosineSimilarity(queryVec, flatMatrix, this.dim);

    const results = candidates
      .map((entry, i) => ({
        id: entry.id,
        score: scores[i],
        metadata: entry.metadata,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    return { results, scannedCount: candidates.length };
  }

  /** Επιστρέφει πόσα διανύσματα βρίσκονται σε κάθε cluster (για έλεγχο κατανομής) */
  getBucketSizes(): number[] {
    const sizes: number[] = [];
    for (let c = 0; c < this.numClusters; c++) {
      sizes.push(this.buckets.get(c)?.length ?? 0);
    }
    return sizes;
  }
}
