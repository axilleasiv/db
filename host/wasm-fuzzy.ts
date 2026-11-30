// Αφαιρεί αυτόματα τόνους / διαλυτικά και πεζοποιεί το κλειδί αναζήτησης
// (ώστε το "λαρισα" ή "θσεσαλονικη" να βρίσκει "Λάρισα" και "Θεσσαλονίκη"),
// επιστρέφοντας όμως την αυθεντική λέξη εμφάνισης

import {
  memory,
  fuzzyInitArena,
  fuzzyResetTrie,
  fuzzyGetWordScratchPtr,
  fuzzyGetWordBScratchPtr,
  fuzzyGetOutIdsPtr,
  fuzzyGetOutDistsPtr,
  fuzzyGetOutWeightsPtr,
  fuzzyGetStatsPtr,
  fuzzyActiveTrieBytes,
  trieInsert,
  trieAutocomplete,
  trieFuzzySearch,
  fuzzyEditDistanceU16,
} from "../build/release.js";

export interface AutocompleteHit {
  termId: number;
  term: string;
  weight: number;
}

export interface FuzzySearchHit {
  termId: number;
  term: string;
  distance: number;
  weight: number;
}

export interface FuzzyQueryReport<T> {
  hits: T[];
  statesVisited: number;
  totalTrieNodes: number;
  prunedRatio: number;
}

/**
 * Κανονικοποιεί ελληνικά & λατινικά strings (πεζά + αφαίρεση τόνων/διαλυτικών + τελικό ς -> σ).
 */
export function normalizeSearchTerm(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/ς/g, "σ");
}

export class WasmFuzzyTrieIndex {
  private readonly wordPtr: number;
  private readonly wordBPtr: number;
  private readonly outIdsPtr: number;
  private readonly outDistsPtr: number;
  private readonly outWeightsPtr: number;
  private readonly statsPtr: number;
  private readonly normalizeTerms: boolean;

  private readonly terms: string[] = [];
  private readonly normalizedTerms: string[] = [];

  constructor(options?: {
    maxNodes?: number;
    maxResults?: number;
    normalize?: boolean;
  }) {
    const maxNodes = options?.maxNodes ?? 450_000;
    const maxResults = options?.maxResults ?? 16_384;
    this.normalizeTerms = options?.normalize ?? true;

    fuzzyInitArena(maxNodes, maxResults);
    fuzzyResetTrie();

    this.wordPtr = fuzzyGetWordScratchPtr();
    this.wordBPtr = fuzzyGetWordBScratchPtr();
    this.outIdsPtr = fuzzyGetOutIdsPtr();
    this.outDistsPtr = fuzzyGetOutDistsPtr();
    this.outWeightsPtr = fuzzyGetOutWeightsPtr();
    this.statsPtr = fuzzyGetStatsPtr();
  }

  private writeUtf16(ptr: number, str: string): number {
    const len = Math.min(str.length, 63);
    const view = new Uint16Array(memory.buffer, ptr, len);
    for (let i = 0; i < len; i++) {
      view[i] = str.charCodeAt(i);
    }
    return len;
  }

  /** Προσθέτει έναν όρο στο Wasm Prefix Trie και επιστρέφει το `termId` του */
  addTerm(term: string, weight = 1): number {
    const id = this.terms.length;
    const key = this.normalizeTerms ? normalizeSearchTerm(term) : term;
    this.terms.push(term);
    this.normalizedTerms.push(key);

    const len = this.writeUtf16(this.wordPtr, key);
    trieInsert(len, id, Math.max(0, Math.trunc(weight)));
    return id;
  }

  getNormalizedVocabulary(): string[] {
    return this.normalizedTerms;
  }

  nodeCount(): number {
    return new Int32Array(memory.buffer, this.statsPtr, 2)[0];
  }

  byteSize(): number {
    return fuzzyActiveTrieBytes();
  }

  /** Στιγμιαίο Prefix Autocomplete ταξινομημένο κατά βάρος (weight DESC) */
  autocomplete(prefix: string, limit = 10): FuzzyQueryReport<AutocompleteHit> {
    const key = this.normalizeTerms ? normalizeSearchTerm(prefix) : prefix;
    const len = this.writeUtf16(this.wordPtr, key);
    const count = trieAutocomplete(len, limit);

    const ids = new Int32Array(memory.buffer, this.outIdsPtr, count);
    const weights = new Int32Array(memory.buffer, this.outWeightsPtr, count);
    const stats = new Int32Array(memory.buffer, this.statsPtr, 2);

    const hits: AutocompleteHit[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const id = ids[i];
      hits[i] = {
        termId: id,
        term: this.terms[id],
        weight: weights[i],
      };
    }

    const totalNodes = stats[0];
    const visited = stats[1];
    return {
      hits,
      statesVisited: visited,
      totalTrieNodes: totalNodes,
      prunedRatio: totalNodes > 0 ? 1 - visited / totalNodes : 0,
    };
  }

  /**
   * Αναζήτηση με ανοχή ορθογραφικών λαθών (Levenshtein / Damerau-Levenshtein Automaton).
   */
  fuzzySearch(
    query: string,
    maxEdits = 2,
    options?: { damerau?: boolean; limit?: number },
  ): FuzzyQueryReport<FuzzySearchHit> {
    const damerau = options?.damerau ?? true;
    const limit = options?.limit ?? 10;

    const key = this.normalizeTerms ? normalizeSearchTerm(query) : query;
    const len = this.writeUtf16(this.wordPtr, key);
    const count = trieFuzzySearch(len, maxEdits, damerau ? 1 : 0, limit);

    const ids = new Int32Array(memory.buffer, this.outIdsPtr, count);
    const dists = new Int32Array(memory.buffer, this.outDistsPtr, count);
    const weights = new Int32Array(memory.buffer, this.outWeightsPtr, count);
    const stats = new Int32Array(memory.buffer, this.statsPtr, 2);

    const hits: FuzzySearchHit[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const id = ids[i];
      hits[i] = {
        termId: id,
        term: this.terms[id],
        distance: dists[i],
        weight: weights[i],
      };
    }

    const totalNodes = stats[0];
    const visited = stats[1];
    return {
      hits,
      statesVisited: visited,
      totalTrieNodes: totalNodes,
      prunedRatio: totalNodes > 0 ? 1 - visited / totalNodes : 0,
    };
  }

  /** Άμεσος υπολογισμός απόστασης μεταξύ 2 λέξεων στο Wasm */
  editDistance(a: string, b: string, damerau = true): number {
    const normA = this.normalizeTerms ? normalizeSearchTerm(a) : a;
    const normB = this.normalizeTerms ? normalizeSearchTerm(b) : b;
    const lenA = this.writeUtf16(this.wordPtr, normA);
    const lenB = this.writeUtf16(this.wordBPtr, normB);
    return fuzzyEditDistanceU16(lenA, lenB, damerau ? 1 : 0);
  }
}
