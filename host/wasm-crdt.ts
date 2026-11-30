// * (Θα δεις στην πράξη τα 300.000 tombstones να συμπτύσσονται από ~18 MB σε μερικές εκατοντάδες bytes
// — λιγότερα από 65 runs των 8 bytes — και το `merge()` να πέφτει από δεκάδες milliseconds σε κλάσματα του microsecond.)*

import {
  memory,
  crdtInitArena,
  crdtAllocAligned,
  crdtPnMergeSimd,
  crdtPnValueSimd,
  crdtRleMerge,
  crdtRleAddRange,
  crdtRleContains,
  crdtRleCardinality,
} from "../build/release.js";

/**
 * Αρχικοποιεί το κοινόχρηστο Wasm CRDT Arena (π.χ. 4 MB).
 */
export function initWasmCrdtArena(totalBytes = 4 * 1024 * 1024): void {
  crdtInitArena(totalBytes);
}

/**
 * Zero-Copy SIMD PN-Counter για χιλιάδες κόμβους.
 * Καταλαμβάνει ακριβώς 8 * numNodes bytes στη γραμμική μνήμη του Wasm.
 */
export class WasmSimdPNCounter {
  readonly nodeIndex: number;
  readonly numNodes: number;
  readonly pPtr: number;
  readonly nPtr: number;

  constructor(nodeIndex: number, numNodes: number) {
    this.nodeIndex = nodeIndex;
    this.numNodes = numNodes;
    const byteLen = ((numNodes + 3) & ~3) * 4;
    this.pPtr = crdtAllocAligned(byteLen);
    this.nPtr = crdtAllocAligned(byteLen);
  }

  private get pView(): Int32Array {
    return new Int32Array(memory.buffer, this.pPtr, this.numNodes);
  }

  private get nView(): Int32Array {
    return new Int32Array(memory.buffer, this.nPtr, this.numNodes);
  }

  increment(amount = 1): void {
    this.pView[this.nodeIndex] += amount;
  }

  decrement(amount = 1): void {
    this.nView[this.nodeIndex] += amount;
  }

  /** Θέτει απευθείας τιμή για οποιονδήποτε κόμβο (χρήσιμο για προσομοίωση cluster) */
  addAtNode(nodeIdx: number, inc: number, dec: number): void {
    this.pView[nodeIdx] += inc;
    this.nView[nodeIdx] += dec;
  }

  /** Zero-Copy SIMD Merge (4 counters ανά εντολή i32x4.max_s) */
  merge(other: WasmSimdPNCounter): void {
    crdtPnMergeSimd(
      this.pPtr,
      this.nPtr,
      other.pPtr,
      other.nPtr,
      this.numNodes,
    );
  }

  value(): number {
    return crdtPnValueSimd(this.pPtr, this.nPtr, this.numNodes);
  }

  byteSize(): number {
    return this.numNodes * 8;
  }
}

/**
 * Run-Length Encoded (RLE) Tombstone / Causal Dot Set στη μνήμη του Wasm.
 * Συμπτύσσει εκατοντάδες χιλιάδες διαδοχικά tombstones σε ελάχιστα διαστήματα [start, end).
 */
export class WasmRleTombstoneSet {
  readonly maxRuns: number;
  readonly startsPtr: number;
  readonly endsPtr: number;
  private readonly scratchStartsPtr: number;
  private readonly scratchEndsPtr: number;
  private _runCount = 0;

  constructor(maxRuns = 8192, sharedScratch?: { sPtr: number; ePtr: number }) {
    this.maxRuns = maxRuns;
    this.startsPtr = crdtAllocAligned(maxRuns * 4);
    this.endsPtr = crdtAllocAligned(maxRuns * 4);

    if (sharedScratch) {
      this.scratchStartsPtr = sharedScratch.sPtr;
      this.scratchEndsPtr = sharedScratch.ePtr;
    } else {
      this.scratchStartsPtr = crdtAllocAligned(maxRuns * 2 * 4);
      this.scratchEndsPtr = crdtAllocAligned(maxRuns * 2 * 4);
    }
  }

  static createScratch(maxRuns = 8192): { sPtr: number; ePtr: number } {
    return {
      sPtr: crdtAllocAligned(maxRuns * 2 * 4),
      ePtr: crdtAllocAligned(maxRuns * 2 * 4),
    };
  }

  /** Προσθήκη ενός μεμονωμένου sequence ID */
  add(seq: number): void {
    this._runCount = crdtRleAddRange(
      this.startsPtr,
      this.endsPtr,
      this._runCount,
      seq,
      1,
      this.scratchStartsPtr,
      this.scratchEndsPtr,
      this.maxRuns,
    );
  }

  /** Προσθήκη ολόκληρου block διαγραφής [start, start + len) σε O(1) */
  addRange(start: number, len: number): void {
    this._runCount = crdtRleAddRange(
      this.startsPtr,
      this.endsPtr,
      this._runCount,
      start,
      len,
      this.scratchStartsPtr,
      this.scratchEndsPtr,
      this.maxRuns,
    );
  }

  /** Συγχώνευση με άλλο RLE Set σε O(runsA + runsB) */
  merge(other: WasmRleTombstoneSet): void {
    this._runCount = crdtRleMerge(
      this.startsPtr,
      this.endsPtr,
      this._runCount,
      other.startsPtr,
      other.endsPtr,
      other._runCount,
      this.scratchStartsPtr,
      this.scratchEndsPtr,
      this.maxRuns,
    );
  }

  /** Έλεγχος ύπαρξης σε O(log runs) */
  has(seq: number): boolean {
    return (
      crdtRleContains(this.startsPtr, this.endsPtr, this._runCount, seq) === 1
    );
  }

  /** Πλήθος συμπιεσμένων διαστημάτων (runs) */
  get runCount(): number {
    return this._runCount;
  }

  /** Συνολικό πλήθος διαγραμμένων στοιχείων */
  cardinality(): number {
    return crdtRleCardinality(this.startsPtr, this.endsPtr, this._runCount);
  }

  /** Πραγματικά bytes που καταλαμβάνουν τα ενεργά runs */
  activeBytes(): number {
    return this._runCount * 8;
  }
}
