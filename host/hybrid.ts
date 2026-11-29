import { VectorDB } from "./vector.ts";

export interface HybridDocument {
  id: string;
  text: string;
  vector: number[] | Float32Array;
  metadata?: Record<string, unknown>;
}

export interface RankedItem {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface HybridSearchResult {
  id: string;
  rrfScore: number;
  bm25Rank: number | null;
  vectorRank: number | null;
  bm25Score: number;
  vectorScore: number;
  text?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Κανονικοποίηση & Tokenization (υποστηρίζει Ελληνικά + Λατινικά, αφαίρεση τόνων/στίξης).
 */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // Αφαίρεση τόνων (π.χ. "βάση" -> "βαση")
    .replace(/[^a-z0-9α-ω]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/**
 * Κλασικός Inverted Index με βαθμολόγηση Okapi BM25.
 */
export class BM25Index {
  private readonly k1: number;
  private readonly b: number;

  // term -> Map<docId, termFrequency>
  private postings = new Map<string, Map<string, number>>();
  // docId -> πλήθος tokens του εγγράφου
  private docLengths = new Map<string, number>();
  private docTexts = new Map<string, string>();
  private docMeta = new Map<string, Record<string, unknown> | undefined>();
  private totalTokens = 0;

  constructor(k1 = 1.5, b = 0.75) {
    this.k1 = k1;
    this.b = b;
  }

  /** Προσθήκη ή ενημέρωση εγγράφου στον Inverted Index */
  upsert(id: string, text: string, metadata?: Record<string, unknown>): void {
    // Αν υπάρχει ήδη, αφαιρούμε τα παλιά postings
    if (this.docLengths.has(id)) {
      this.remove(id);
    }

    const tokens = tokenize(text);
    this.docLengths.set(id, tokens.length);
    this.docTexts.set(id, text);
    this.docMeta.set(id, metadata);
    this.totalTokens += tokens.length;

    // Μέτρηση συχνότητας κάθε όρου (TF) στο έγγραφο
    const tfMap = new Map<string, number>();
    for (const token of tokens) {
      tfMap.set(token, (tfMap.get(token) ?? 0) + 1);
    }

    for (const [term, tf] of tfMap.entries()) {
      let bucket = this.postings.get(term);
      if (!bucket) {
        bucket = new Map<string, number>();
        this.postings.set(term, bucket);
      }
      bucket.set(id, tf);
    }
  }

  remove(id: string): void {
    const oldLen = this.docLengths.get(id);
    if (oldLen === undefined) return;
    this.totalTokens -= oldLen;
    this.docLengths.delete(id);
    this.docTexts.delete(id);
    this.docMeta.delete(id);

    for (const [term, bucket] of this.postings.entries()) {
      bucket.delete(id);
      if (bucket.size === 0) this.postings.delete(term);
    }
  }

  /** Αναζήτηση με τύπο Okapi BM25 */
  search(queryText: string, topK = 10): RankedItem[] {
    const N = this.docLengths.size;
    if (N === 0) return [];

    const avgdl = this.totalTokens / N;
    const queryTerms = tokenize(queryText);
    const scores = new Map<string, number>();

    for (const term of queryTerms) {
      const bucket = this.postings.get(term);
      if (!bucket) continue;

      const df = bucket.size; // Document Frequency
      // Inverse Document Frequency (Robertson-Spärck Jones formula)
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

      for (const [docId, tf] of bucket.entries()) {
        const dl = this.docLengths.get(docId)!;
        const numerator = tf * (this.k1 + 1);
        const denominator = tf + this.k1 * (1 - this.b + this.b * (dl / avgdl));
        const termScore = idf * (numerator / denominator);

        scores.set(docId, (scores.get(docId) ?? 0) + termScore);
      }
    }

    return Array.from(scores.entries())
      .map(([id, score]) => ({ id, score, metadata: this.docMeta.get(id) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  getText(id: string): string | undefined {
    return this.docTexts.get(id);
  }
}

/**
 * Υβριδική Μηχανή Αναζήτησης: Συνδυάζει BM25 + VectorDB (Wasm) μέσω Reciprocal Rank Fusion (RRF).
 */
export class HybridSearchEngine {
  readonly bm25: BM25Index;
  readonly vectorDb: VectorDB;

  constructor(vectorDb: VectorDB) {
    this.bm25 = new BM25Index();
    this.vectorDb = vectorDb;
  }

  async upsert(doc: HybridDocument): Promise<void> {
    this.bm25.upsert(doc.id, doc.text, doc.metadata);
    await this.vectorDb.upsert(doc.id, doc.vector, doc.metadata);
  }

  /**
   * Εκτελεί ταυτόχρονα Lexical (BM25) και Semantic (Vector) αναζήτηση
   * και συγχωνεύει τις κατατάξεις με RRF (k = 60).
   */
  search(
    queryText: string,
    queryVector: number[] | Float32Array,
    topK = 5,
    rrfK = 60,
    weights: { bm25: number; vector: number } = { bm25: 1.0, vector: 1.0 },
  ): HybridSearchResult[] {
    const candidatePoolSize = Math.max(topK * 3, 15);

    const bm25Results = this.bm25.search(queryText, candidatePoolSize);
    const vectorResults = this.vectorDb.search(queryVector, candidatePoolSize);

    const merged = new Map<string, HybridSearchResult>();

    const ensureEntry = (
      id: string,
      metadata?: Record<string, unknown>,
    ): HybridSearchResult => {
      let item = merged.get(id);
      if (!item) {
        item = {
          id,
          rrfScore: 0,
          bm25Rank: null,
          vectorRank: null,
          bm25Score: 0,
          vectorScore: 0,
          text: this.bm25.getText(id),
          metadata,
        };
        merged.set(id, item);
      }
      return item;
    };

    // 1. Ενσωμάτωση BM25 Ranks (1-based rank)
    bm25Results.forEach((res, idx) => {
      const rank = idx + 1;
      const entry = ensureEntry(res.id, res.metadata);
      entry.bm25Rank = rank;
      entry.bm25Score = res.score;
      entry.rrfScore += weights.bm25 * (1 / (rrfK + rank));
    });

    // 2. Ενσωμάτωση Vector Ranks (1-based rank)
    vectorResults.forEach((res, idx) => {
      const rank = idx + 1;
      const entry = ensureEntry(res.id, res.metadata);
      entry.vectorRank = rank;
      entry.vectorScore = res.score;
      entry.rrfScore += weights.vector * (1 / (rrfK + rank));
    });

    return Array.from(merged.values())
      .sort((a, b) => b.rrfScore - a.rrfScore)
      .slice(0, topK);
  }
}
