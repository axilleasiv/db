import { cosineSimilarity } from "../build/release.js";

interface HNSWNode {
  id: string;
  vector: Float32Array;
  metadata?: Record<string, unknown>;
  level: number;
  // neighbors[l] = λίστα από IDs γειτόνων στο επίπεδο l
  neighbors: string[][];
}

export interface HNSWSearchResult {
  results: Array<{
    id: string;
    score: number;
    metadata?: Record<string, unknown>;
  }>;
  visitedCount: number; // Πόσους κόμβους αξιολόγησε (απόδειξη υπο-γραμμικής αναζήτησης)
}

export class HNSWIndex {
  readonly dim: number;
  readonly M: number; // Μέγιστος αριθμός συνδέσεων ανά κόμβο (επίπεδα > 0)
  readonly maxM0: number; // Μέγιστος αριθμός συνδέσεων στο επίπεδο 0 (συνήθως 2 * M)
  readonly efConstruction: number; // Μέγεθος beam κατά την εισαγωγή
  private readonly mL: number; // Παράγοντας επιλογής επιπέδου: 1 / ln(M)

  private nodes = new Map<string, HNSWNode>();
  private entryPointId: string | null = null;
  private maxLevel = -1;

  constructor(dim: number, M = 8, efConstruction = 32) {
    this.dim = dim;
    this.M = M;
    this.maxM0 = M * 2;
    this.efConstruction = efConstruction;
    this.mL = 1 / Math.log(M);
  }

  /** Υπολογισμός Cosine Distance (0 = ταυτόσημα, 2 = αντίθετα) μέσω Wasm */
  private distance(a: Float32Array, b: Float32Array): number {
    return 1 - cosineSimilarity(a, b);
  }

  /**
   * Επιλέγει τυχαία το μέγιστο επίπεδο ενός νέου κόμβου με εκθετική κατανομή
   * (οι περισσότεροι μένουν στο επίπεδο 0, ελάχιστοι ανεβαίνουν ψηλά).
   */
  private randomLevel(): number {
    const r = Math.max(Math.random(), 1e-9);
    return Math.floor(-Math.log(r) * this.mL);
  }

  /**
   * Εισαγωγή νέου διανύσματος στον γράφο HNSW.
   */
  insert(
    id: string,
    vector: number[] | Float32Array,
    metadata?: Record<string, unknown>,
  ): void {
    if (vector.length !== this.dim) {
      throw new Error(
        `Αναμενόταν διάνυσμα ${this.dim} διαστάσεων, δόθηκε ${vector.length}.`,
      );
    }

    const vec =
      vector instanceof Float32Array ? vector : new Float32Array(vector);
    const level = this.randomLevel();

    const newNode: HNSWNode = {
      id,
      vector: vec,
      metadata,
      level,
      neighbors: Array.from({ length: level + 1 }, () => []),
    };

    // Πρώτος κόμβος στον γράφο
    if (this.entryPointId === null) {
      this.nodes.set(id, newNode);
      this.entryPointId = id;
      this.maxLevel = level;
      return;
    }

    let currObj = this.entryPointId;
    let currDist = this.distance(vec, this.nodes.get(currObj)!.vector);

    // Φάση 1: Κατέβασμα από το maxLevel έως το level + 1 με greedy search (ef = 1)
    for (let l = this.maxLevel; l > level; l--) {
      const closest = this.searchLayerGreedy(vec, currObj, currDist, l);
      currObj = closest.id;
      currDist = closest.dist;
    }

    // Καταχωρούμε τον νέο κόμβο στο Map ΠΡΙΝ το pruning της Φάσης 2
    this.nodes.set(id, newNode);

    // Φάση 2: Από το min(level, maxLevel) έως το επίπεδο 0,
    // βρίσκουμε efConstruction υποψηφίους και συνδέουμε αμφίδρομα με τους M πλησιέστερους
    const topLayer = Math.min(level, this.maxLevel);
    for (let l = topLayer; l >= 0; l--) {
      const { results: candidates } = this.searchLayer(
        vec,
        currObj,
        this.efConstruction,
        l,
      );
      const maxConnections = l === 0 ? this.maxM0 : this.M;

      // Επιλογή των πλησιέστερων γειτόνων
      const selected = candidates.slice(0, maxConnections);
      newNode.neighbors[l] = selected.map((c) => c.id);

      // Αμφίδρομη σύνδεση + κλάδεμα (pruning) αν κάποιος γείτονας ξεπεράσει το maxConnections
      for (const neighbor of selected) {
        const neighborNode = this.nodes.get(neighbor.id)!;
        neighborNode.neighbors[l].push(id);

        if (neighborNode.neighbors[l].length > maxConnections) {
          neighborNode.neighbors[l] = neighborNode.neighbors[l]
            .map((nId) => ({
              id: nId,
              dist: this.distance(
                neighborNode.vector,
                this.nodes.get(nId)!.vector,
              ),
            }))
            .sort((a, b) => a.dist - b.dist)
            .slice(0, maxConnections)
            .map((x) => x.id);
        }
      }

      if (candidates.length > 0) {
        currObj = candidates[0].id;
      }
    }

    // Αν ο νέος κόμβος ανέβηκε σε υψηλότερο επίπεδο, γίνεται το νέο entry point
    if (level > this.maxLevel) {
      this.maxLevel = level;
      this.entryPointId = id;
    }
  }

  /**
   * Γρήγορο Greedy Search (ef = 1) για τα ανώτερα επίπεδα:
   * προχωράει πάντα στον πιο κοντινό γείτονα μέχρι να μην υπάρχει βελτίωση.
   */
  private searchLayerGreedy(
    query: Float32Array,
    entryId: string,
    entryDist: number,
    level: number,
  ): { id: string; dist: number; visited: number } {
    let currId = entryId;
    let currDist = entryDist;
    let visited = 0;
    let improved = true;

    while (improved) {
      improved = false;
      const node = this.nodes.get(currId)!;
      for (const neighborId of node.neighbors[level]) {
        const d = this.distance(query, this.nodes.get(neighborId)!.vector);
        visited++;
        if (d < currDist) {
          currDist = d;
          currId = neighborId;
          improved = true;
        }
      }
    }

    return { id: currId, dist: currDist, visited };
  }

  /**
   * Beam Search σε ένα συγκεκριμένο επίπεδο με πλάτος `ef`.
   * (Σε production βάσεις τα candidates & results υλοποιούνται με Min/Max Heap.)
   */
  private searchLayer(
    query: Float32Array,
    entryId: string,
    ef: number,
    level: number,
  ): { results: Array<{ id: string; dist: number }>; visitedCount: number } {
    const visited = new Set<string>([entryId]);
    const entryDist = this.distance(query, this.nodes.get(entryId)!.vector);

    // Ταξινομημένες λίστες (μικρότερη απόσταση πρώτα)
    const candidates: Array<{ id: string; dist: number }> = [
      { id: entryId, dist: entryDist },
    ];
    const results: Array<{ id: string; dist: number }> = [
      { id: entryId, dist: entryDist },
    ];

    while (candidates.length > 0) {
      // Παίρνουμε τον πιο κοντινό υποψήφιο
      const curr = candidates.shift()!;
      const furthestDist = results[results.length - 1].dist;

      // Αν ο καλύτερος υποψήφιος είναι πιο μακριά από τον χειρότερο στα results, σταματάμε
      if (curr.dist > furthestDist && results.length >= ef) {
        break;
      }

      const currNode = this.nodes.get(curr.id)!;
      for (const neighborId of currNode.neighbors[level]) {
        if (visited.has(neighborId)) continue;
        visited.add(neighborId);

        const d = this.distance(query, this.nodes.get(neighborId)!.vector);
        const worstDist = results[results.length - 1].dist;

        if (results.length < ef || d < worstDist) {
          candidates.push({ id: neighborId, dist: d });
          candidates.sort((a, b) => a.dist - b.dist);

          results.push({ id: neighborId, dist: d });
          results.sort((a, b) => a.dist - b.dist);
          if (results.length > ef) {
            results.pop();
          }
        }
      }
    }

    return { results, visitedCount: visited.size };
  }

  /**
   * Top-K ANN αναζήτηση στον γράφο HNSW.
   */
  search(
    query: number[] | Float32Array,
    topK = 5,
    efSearch = 32,
  ): HNSWSearchResult {
    if (this.entryPointId === null) {
      return { results: [], visitedCount: 0 };
    }

    const queryVec =
      query instanceof Float32Array ? query : new Float32Array(query);
    let currObj = this.entryPointId;
    let currDist = this.distance(queryVec, this.nodes.get(currObj)!.vector);
    let totalVisited = 1;

    // 1. Γρήγορη κατάβαση από το maxLevel έως το επίπεδο 1
    for (let l = this.maxLevel; l >= 1; l--) {
      const closest = this.searchLayerGreedy(queryVec, currObj, currDist, l);
      currObj = closest.id;
      currDist = closest.dist;
      totalVisited += closest.visited;
    }

    // 2. Αναλυτική αναζήτηση στο επίπεδο 0 με beam width = max(efSearch, topK)
    const ef = Math.max(efSearch, topK);
    const layer0 = this.searchLayer(queryVec, currObj, ef, 0);
    totalVisited += layer0.visitedCount;

    const results = layer0.results.slice(0, topK).map((r) => ({
      id: r.id,
      score: 1 - r.dist, // Επιστροφή σε Cosine Similarity
      metadata: this.nodes.get(r.id)?.metadata,
    }));

    return { results, visitedCount: totalVisited };
  }

  /** Στατιστικά δομής του γράφου (πόσοι κόμβοι ανά επίπεδο) */
  getStats(): {
    totalNodes: number;
    maxLevel: number;
    levelCounts: Record<number, number>;
  } {
    const levelCounts: Record<number, number> = {};
    for (const node of this.nodes.values()) {
      for (let l = 0; l <= node.level; l++) {
        levelCounts[l] = (levelCounts[l] ?? 0) + 1;
      }
    }
    return {
      totalNodes: this.nodes.size,
      maxLevel: this.maxLevel,
      levelCounts,
    };
  }
}
