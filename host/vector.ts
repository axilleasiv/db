import { LSMTreeDB } from "./lsm.ts";
import { batchCosineSimilarity } from "../build/release.js";

export interface VectorRecord {
  id: string;
  vector: number[];
  metadata?: Record<string, unknown>;
}

export interface SearchResult {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export class VectorDB {
  private lsm: LSMTreeDB;
  readonly dim: number;

  // In-memory cache των διανυσμάτων για γρήγορο batch scoring στο Wasm
  private records = new Map<
    string,
    { vector: Float32Array; metadata?: Record<string, unknown> }
  >();

  constructor(dir = "vector-data", dim = 4) {
    this.lsm = new LSMTreeDB(dir, 20);
    this.dim = dim;
  }

  /**
   * Εκκίνηση & Recovery: Φορτώνει όλα τα αποθηκευμένα embeddings από το LSM-Tree στη RAM.
   */
  async init(): Promise<void> {
    await this.lsm.init();

    const entries = await this.lsm.scan("", "\uffff");
    for (const [id, raw] of entries) {
      const parsed: { vector: number[]; metadata?: Record<string, unknown> } =
        JSON.parse(raw);
      this.records.set(id, {
        vector: new Float32Array(parsed.vector),
        metadata: parsed.metadata,
      });
    }
  }

  /**
   * Εισαγωγή ή ενημέρωση διανύσματος (με έλεγχο διαστάσεων) σε LSM-Tree + RAM cache.
   */
  async upsert(
    id: string,
    vector: number[] | Float32Array,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    if (vector.length !== this.dim) {
      throw new Error(
        `Αναμενόταν διάνυσμα ${this.dim} διαστάσεων, δόθηκε ${vector.length}.`,
      );
    }

    const vecArray = Array.from(vector);
    await this.lsm.set(id, JSON.stringify({ vector: vecArray, metadata }));
    this.records.set(id, { vector: new Float32Array(vecArray), metadata });
  }

  /** Διαγραφή διανύσματος από δίσκο και μνήμη */
  async delete(id: string): Promise<void> {
    await this.lsm.delete(id);
    this.records.delete(id);
  }

  /**
   * Top-K Αναζήτηση (Exact Nearest Neighbor) μέσω Wasm batchCosineSimilarity.
   */
  search(query: number[] | Float32Array, topK = 3): SearchResult[] {
    if (query.length !== this.dim) {
      throw new Error(`Το query πρέπει να έχει ${this.dim} διαστάσεις.`);
    }

    const count = this.records.size;
    if (count === 0) return [];

    // 1. Πακετάρουμε όλα τα διανύσματα σε έναν ενιαίο επίπεδο Float32Array (N * dim)
    const ids: string[] = [];
    const flatMatrix = new Float32Array(count * this.dim);
    let idx = 0;

    for (const [id, entry] of this.records.entries()) {
      ids.push(id);
      flatMatrix.set(entry.vector, idx * this.dim);
      idx++;
    }

    // 2. Υπολογισμός όλων των scores με μία κλήση στο Wasm
    const queryVec =
      query instanceof Float32Array ? query : new Float32Array(query);
    const scores = batchCosineSimilarity(queryVec, flatMatrix, this.dim);

    // 3. Συνδυασμός με IDs/metadata, ταξινόμηση φθίνουσα και επιστροφή Top-K
    const results: SearchResult[] = [];
    for (let i = 0; i < count; i++) {
      const id = ids[i];
      results.push({
        id,
        score: scores[i],
        metadata: this.records.get(id)?.metadata,
      });
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, topK);
  }

  async close(): Promise<void> {
    await this.lsm.close();
  }
}
