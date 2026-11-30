// Υποστηρίζει τόσο ονοματισμένους κόμβους (string IDs για εύκολη χρήση σε εφαρμογές)
// όσο και απευθείας αριθμητικούς πίνακες Int32Array για εκατομμύρια ακμές:

import {
  memory,
  graphInitArena,
  graphResetArena,
  graphAllocAligned,
  graphBuildCsr,
  graphBfsShortestPath,
  graphReconstructPath,
  graphKHopCount,
  graphPageRank,
} from "../build/release.js";

export interface ShortestPathResult {
  distance: number;
  path: number[];
}

export interface NamedShortestPathResult {
  distance: number;
  path: string[];
}

export interface RankedNode {
  id: number;
  name?: string;
  score: number;
}

/**
 * Zero-Copy CSR Graph Engine στη γραμμική μνήμη του WebAssembly.
 */
export class WasmCsrGraph {
  readonly numVertices: number;
  readonly numEdges: number;

  private readonly rowOffsetsPtr: number;
  private readonly colIndicesPtr: number;
  private readonly distPtr: number;
  private readonly parentPtr: number;
  private readonly queuePtr: number;
  private readonly pathOutPtr: number;
  private readonly ranksPtr: number;
  private readonly nextRanksPtr: number;

  private readonly nameToId = new Map<string, number>();
  private readonly idToName: string[] = [];

  private constructor(
    numVertices: number,
    srcEdges: Int32Array | number[],
    dstEdges: Int32Array | number[],
    names?: string[],
  ) {
    if (srcEdges.length !== dstEdges.length) {
      throw new Error(
        "Οι πίνακες srcEdges και dstEdges πρέπει να έχουν ίδιο μήκος.",
      );
    }

    this.numVertices = numVertices;
    this.numEdges = srcEdges.length;

    if (names) {
      this.idToName = names;
      for (let i = 0; i < names.length; i++) {
        this.nameToId.set(names[i], i);
      }
    }

    // Υπολογισμός ακριβούς μνήμης Arena (CSR + staging ακμών + BFS/PageRank workspaces)
    const vBytes4 = (numVertices + 2) * 4;
    const eBytes4 = Math.max(16, this.numEdges * 4);
    const vBytes8 = Math.max(16, numVertices * 8);
    const totalArenaBytes = vBytes4 * 6 + eBytes4 * 3 + vBytes8 * 2 + 4096;

    graphInitArena(totalArenaBytes);
    graphResetArena();

    this.rowOffsetsPtr = graphAllocAligned((numVertices + 1) * 4);
    this.colIndicesPtr = graphAllocAligned(Math.max(4, this.numEdges * 4));

    this.distPtr = graphAllocAligned(Math.max(4, numVertices * 4));
    this.parentPtr = graphAllocAligned(Math.max(4, numVertices * 4));
    this.queuePtr = graphAllocAligned(Math.max(4, numVertices * 4));
    this.pathOutPtr = graphAllocAligned(Math.max(4, numVertices * 4));
    this.ranksPtr = graphAllocAligned(Math.max(8, numVertices * 8));
    this.nextRanksPtr = graphAllocAligned(Math.max(8, numVertices * 8));

    // Προσωρινά buffers κατασκευής CSR
    const srcStagePtr = graphAllocAligned(Math.max(4, this.numEdges * 4));
    const dstStagePtr = graphAllocAligned(Math.max(4, this.numEdges * 4));
    const cursorScratchPtr = graphAllocAligned((numVertices + 1) * 4);

    if (this.numEdges > 0) {
      new Int32Array(memory.buffer, srcStagePtr, this.numEdges).set(srcEdges);
      new Int32Array(memory.buffer, dstStagePtr, this.numEdges).set(dstEdges);
    }

    graphBuildCsr(
      numVertices,
      this.numEdges,
      srcStagePtr,
      dstStagePtr,
      this.rowOffsetsPtr,
      this.colIndicesPtr,
      cursorScratchPtr,
    );
  }

  /** Κατασκευάζει CSR γράφο απευθείας από αριθμητικές ακμές [0 .. numVertices - 1] */
  static fromEdges(
    numVertices: number,
    srcEdges: Int32Array | number[],
    dstEdges: Int32Array | number[],
  ): WasmCsrGraph {
    return new WasmCsrGraph(numVertices, srcEdges, dstEdges);
  }

  /** Κατασκευάζει CSR γράφο από ζεύγη ονομάτων (π.χ. ["Αθήνα", "Λάρισα"]) */
  static fromNamedEdges(
    edges: Array<[string, string]>,
    bidirectional = false,
  ): WasmCsrGraph {
    const nameMap = new Map<string, number>();
    const names: string[] = [];

    const getId = (name: string): number => {
      let id = nameMap.get(name);
      if (id === undefined) {
        id = names.length;
        nameMap.set(name, id);
        names.push(name);
      }
      return id;
    };

    const src: number[] = [];
    const dst: number[] = [];

    for (const [uName, vName] of edges) {
      const u = getId(uName);
      const v = getId(vName);
      src.push(u);
      dst.push(v);
      if (bidirectional && u !== v) {
        src.push(v);
        dst.push(u);
      }
    }

    return new WasmCsrGraph(names.length, src, dst, names);
  }

  /** Επιστρέφει Zero-Copy views των πινάκων CSR */
  getCsrViews(): { rowOffsets: Int32Array; colIndices: Int32Array } {
    return {
      rowOffsets: new Int32Array(
        memory.buffer,
        this.rowOffsetsPtr,
        this.numVertices + 1,
      ),
      colIndices: new Int32Array(
        memory.buffer,
        this.colIndicesPtr,
        this.numEdges,
      ),
    };
  }

  /** Μέγεθος καθαρής δομής CSR σε bytes: (V + 1)*4 + E*4 */
  csrByteSize(): number {
    return (this.numVertices + 1) * 4 + this.numEdges * 4;
  }

  /** Βρίσκει το συντομότερο μονοπάτι (BFS) μεταξύ δύο αριθμητικών IDs */
  shortestPath(source: number, target: number): ShortestPathResult {
    const dist = graphBfsShortestPath(
      this.numVertices,
      this.rowOffsetsPtr,
      this.colIndicesPtr,
      source,
      target,
      this.distPtr,
      this.parentPtr,
      this.queuePtr,
    );

    if (dist < 0) {
      return { distance: -1, path: [] };
    }

    const pathLen = graphReconstructPath(
      source,
      target,
      this.parentPtr,
      this.pathOutPtr,
      this.numVertices,
    );

    const pathSlice = new Int32Array(memory.buffer, this.pathOutPtr, pathLen);
    return {
      distance: dist,
      path: Array.from(pathSlice),
    };
  }

  /** Πλήρες Single-Source BFS (επιστρέφει το πλήθος όλων των προσβάσιμων κορυφών) */
  bfsTraverseAll(source: number): number {
    return graphBfsShortestPath(
      this.numVertices,
      this.rowOffsetsPtr,
      this.colIndicesPtr,
      source,
      -1,
      this.distPtr,
      this.parentPtr,
      this.queuePtr,
    );
  }

  /** Βρίσκει το συντομότερο μονοπάτι με βάση τα ονόματα των κόμβων */
  shortestPathNamed(
    sourceName: string,
    targetName: string,
  ): NamedShortestPathResult {
    const u = this.nameToId.get(sourceName);
    const v = this.nameToId.get(targetName);
    if (u === undefined || v === undefined) {
      return { distance: -1, path: [] };
    }
    const res = this.shortestPath(u, v);
    return {
      distance: res.distance,
      path: res.path.map((id) => this.idToName[id]),
    };
  }

  /** Πλήθος μοναδικών γειτόνων σε ακτίνα 1..maxDepth βημάτων */
  kHopCount(source: number, maxDepth: number): number {
    return graphKHopCount(
      this.numVertices,
      this.rowOffsetsPtr,
      this.colIndicesPtr,
      source,
      maxDepth,
      this.distPtr,
      this.queuePtr,
    );
  }

  /** Εκτελεί SIMD PageRank στη μνήμη του Wasm */
  pageRank(
    damping = 0.85,
    maxIterations = 50,
    tolerance = 1e-7,
  ): { ranks: Float64Array; iterations: number } {
    const iterations = graphPageRank(
      this.numVertices,
      this.rowOffsetsPtr,
      this.colIndicesPtr,
      damping,
      maxIterations,
      tolerance,
      this.ranksPtr,
      this.nextRanksPtr,
    );

    return {
      ranks: new Float64Array(memory.buffer, this.ranksPtr, this.numVertices),
      iterations,
    };
  }

  /** Επιστρέφει τους K σημαντικότερους κόμβους σύμφωνα με το PageRank */
  topKPageRank(
    k = 5,
    damping = 0.85,
    maxIterations = 50,
    tolerance = 1e-7,
  ): RankedNode[] {
    const { ranks } = this.pageRank(damping, maxIterations, tolerance);
    const items: RankedNode[] = new Array(this.numVertices);
    for (let i = 0; i < this.numVertices; i++) {
      items[i] = {
        id: i,
        name: this.idToName[i],
        score: ranks[i],
      };
    }
    items.sort((a, b) => b.score - a.score);
    return items.slice(0, k);
  }
}
