import {
  memory,
  merkleInit,
  merkleReset,
  merkleHashScratch,
  merkleInsertEntry,
  merkleBuildTree,
} from "../build/release.js";

export interface ReplicaStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  scan(startKey: string, endKey: string): Promise<Array<[string, string]>>;
}

export interface SyncReport {
  totalKeysScanned: number;
  treeNodesCompared: number;
  differingBuckets: number[];
  keysExchanged: number;
  inSyncAfter: boolean;
}

/**
 * Wrapper γύρω από το Wasm Merkle Tree για ένα Replica.
 */
export class WasmMerkleTree {
  readonly numBuckets: number;
  private readonly maxStrBytes: number;
  private treeSnapshot: Uint32Array;

  // Αντιστοίχιση bucketId -> Map<key, value> ώστε να ξέρουμε ποια κλειδιά
  // ανήκουν σε ένα bucket όταν εντοπιστεί διαφορά.
  private buckets: Map<string, string>[];

  constructor(numBuckets = 64, maxStrBytes = 4096) {
    if ((numBuckets & (numBuckets - 1)) !== 0 || numBuckets < 2) {
      throw new Error(
        "Το numBuckets πρέπει να είναι δύναμη του 2 (π.χ. 16, 64, 256).",
      );
    }
    this.numBuckets = numBuckets;
    this.maxStrBytes = maxStrBytes;
    this.treeSnapshot = new Uint32Array(numBuckets * 4);
    this.buckets = Array.from({ length: numBuckets }, () => new Map());
  }

  private hashStringWasm(text: string, strPtr: number): number {
    const encoded = Buffer.from(text, "utf8");
    const len = Math.min(encoded.length, this.maxStrBytes);
    // Φρέσκο view πάνω στο τρέχον memory.buffer (ασφαλές σε memory.grow())
    new Uint8Array(memory.buffer, strPtr, len).set(encoded.subarray(0, len));

    return merkleHashScratch(len) >>> 0;
  }

  /** Χτίζει το Merkle Tree από όλα τα (key, value) ζεύγη του replica */
  buildFromEntries(entries: Iterable<[string, string]>): void {
    const ptrs = merkleInit(this.numBuckets, this.maxStrBytes);
    const treePtr = ptrs[0];
    const strPtr = ptrs[1];

    merkleReset(this.numBuckets);
    this.buckets = Array.from({ length: this.numBuckets }, () => new Map());

    const mask = this.numBuckets - 1;
    for (const [key, val] of entries) {
      const kHash = this.hashStringWasm(key, strPtr);
      const vHash = this.hashStringWasm(val, strPtr);
      merkleInsertEntry(this.numBuckets, kHash, vHash);

      const bucketId = kHash & mask;
      this.buckets[bucketId].set(key, val);
    }

    merkleBuildTree(this.numBuckets);

    // Ανεξάρτητο JS αντίγραφο του δέντρου ώστε επόμενα build/memory.grow να μην το αλλοιώνουν
    this.treeSnapshot = new Uint32Array(
      memory.buffer,
      treePtr,
      this.numBuckets * 4,
    ).slice();
  }

  /** Επιστρέφει το 64-bit hex hash οποιασδήποτε θέσης του δέντρου (1 = Root) */
  getNodeHash(nodeIdx: number): string {
    const lo = this.treeSnapshot[nodeIdx * 2] >>> 0;
    const hi = this.treeSnapshot[nodeIdx * 2 + 1] >>> 0;
    return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
  }

  getRootHash(): string {
    return this.getNodeHash(1);
  }

  getBucketEntries(bucketId: number): Map<string, string> {
    return this.buckets[bucketId];
  }
}

/**
 * Anti-Entropy Synchronizer:
 * Συγκρίνει δύο Merkle Trees από πάνω προς τα κάτω (Root -> Leaves),
 * παραλείποντας ολόκληρα υποδέντρα που έχουν ίδιο hash.
 */
export class AntiEntropySyncer {
  /**
   * Εντοπίζει ποια leaf buckets διαφέρουν ανάμεσα σε δύο Merkle Trees σε O(log N).
   */
  static findDifferingBuckets(
    treeA: WasmMerkleTree,
    treeB: WasmMerkleTree,
  ): { differingBuckets: number[]; nodesCompared: number } {
    if (treeA.numBuckets !== treeB.numBuckets) {
      throw new Error("Τα δύο Merkle Trees πρέπει να έχουν ίδιο numBuckets.");
    }

    const differingBuckets: number[] = [];
    let nodesCompared = 0;

    const traverse = (nodeIdx: number) => {
      nodesCompared++;
      // Αν τα hashes ταυτίζονται, ολόκληρο το υποδέντρο είναι 100% συγχρονισμένο!
      if (treeA.getNodeHash(nodeIdx) === treeB.getNodeHash(nodeIdx)) {
        return;
      }

      // Αν φτάσαμε σε φύλλο, καταγράφουμε το bucketId
      if (nodeIdx >= treeA.numBuckets) {
        differingBuckets.push(nodeIdx - treeA.numBuckets);
        return;
      }

      // Αλλιώς κατεβαίνουμε στα 2 παιδιά
      traverse(nodeIdx * 2);
      traverse(nodeIdx * 2 + 1);
    };

    traverse(1); // Ξεκινάμε από τη ρίζα (index 1)
    return { differingBuckets, nodesCompared };
  }

  /**
   * Εκτελεί πλήρες Anti-Entropy Sync ανάμεσα σε `replicaA` και `replicaB`.
   */
  static async sync(
    replicaA: ReplicaStore,
    replicaB: ReplicaStore,
    numBuckets = 64,
    resolveConflict: (key: string, valA: string, valB: string) => string = (
      _k,
      a,
      b,
    ) => (a > b ? a : b),
  ): Promise<SyncReport> {
    const entriesA = await replicaA.scan("", "\uffff");
    const entriesB = await replicaB.scan("", "\uffff");

    // Σημείωση: Επειδή το Wasm module κρατά 1 ενεργό tree buffer τη φορά,
    // χτίζουμε το treeA, αντιγράφουμε τα hashes του, και μετά χτίζουμε το treeB.
    const treeA = new WasmMerkleTree(numBuckets);
    treeA.buildFromEntries(entriesA);
    const snapshotA = new Array<string>(numBuckets * 2);
    for (let i = 1; i < numBuckets * 2; i++)
      snapshotA[i] = treeA.getNodeHash(i);

    const treeB = new WasmMerkleTree(numBuckets);
    treeB.buildFromEntries(entriesB);

    // Σύγκριση snapshotA με treeB
    const differingBuckets: number[] = [];
    let nodesCompared = 0;
    const traverse = (nodeIdx: number) => {
      nodesCompared++;
      if (snapshotA[nodeIdx] === treeB.getNodeHash(nodeIdx)) return;
      if (nodeIdx >= numBuckets) {
        differingBuckets.push(nodeIdx - numBuckets);
        return;
      }
      traverse(nodeIdx * 2);
      traverse(nodeIdx * 2 + 1);
    };
    traverse(1);

    // Ανταλλαγή & επιδιόρθωση ΜΟΝΟ των κλειδιών μέσα στα differingBuckets
    let keysExchanged = 0;
    for (const bId of differingBuckets) {
      const mapA = treeA.getBucketEntries(bId);
      const mapB = treeB.getBucketEntries(bId);
      const allBucketKeys = new Set([...mapA.keys(), ...mapB.keys()]);

      for (const key of allBucketKeys) {
        const valA = mapA.get(key);
        const valB = mapB.get(key);

        if (valA !== undefined && valB === undefined) {
          await replicaB.set(key, valA);
          keysExchanged++;
        } else if (valB !== undefined && valA === undefined) {
          await replicaA.set(key, valB);
          keysExchanged++;
        } else if (valA !== undefined && valB !== undefined && valA !== valB) {
          const winner = resolveConflict(key, valA, valB);
          if (winner !== valA) await replicaA.set(key, winner);
          if (winner !== valB) await replicaB.set(key, winner);
          keysExchanged++;
        }
      }
    }

    // Επαλήθευση νέων Root Hashes μετά το sync
    const verifyA = new WasmMerkleTree(numBuckets);
    verifyA.buildFromEntries(await replicaA.scan("", "\uffff"));
    const rootAfterA = verifyA.getRootHash();

    const verifyB = new WasmMerkleTree(numBuckets);
    verifyB.buildFromEntries(await replicaB.scan("", "\uffff"));
    const rootAfterB = verifyB.getRootHash();

    return {
      totalKeysScanned: entriesA.length + entriesB.length,
      treeNodesCompared: nodesCompared,
      differingBuckets,
      keysExchanged,
      inSyncAfter: rootAfterA === rootAfterB,
    };
  }
}
