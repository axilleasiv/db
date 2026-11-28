import { join } from "node:path";
import { LSMTreeDB } from "./lsm.ts";
import { fnv1a32, findRingIndex } from "../build/release.js";

const encoder = new TextEncoder();

interface RingEntry {
  hash: number;
  nodeId: string;
}

export class ShardedCluster {
  private baseDir: string;
  private virtualNodes: number;
  private nodes = new Map<string, LSMTreeDB>();

  // Ο δακτύλιος (Ring): παράλληλοι πίνακες για γρήγορο πέρασμα στο Wasm
  private ringHashes: Uint32Array = new Uint32Array(0);
  private ringNodeIds: string[] = [];

  constructor(baseDir = "cluster-data", virtualNodes = 50) {
    this.baseDir = baseDir;
    this.virtualNodes = virtualNodes; // Πόσα virtual nodes ανά φυσικό κόμβο
  }

  /**
   * Προσθέτει έναν νέο κόμβο (shard) στο cluster και ανακατασκευάζει τον δακτύλιο.
   */
  async addNode(nodeId: string): Promise<void> {
    if (this.nodes.has(nodeId)) return;

    const db = new LSMTreeDB(join(this.baseDir, nodeId), 20);
    await db.init();
    this.nodes.set(nodeId, db);

    this.rebuildRing();
  }

  /**
   * Ξαναχτίζει ταξινομημένο τον δακτύλιο με όλα τα virtual nodes.
   */
  private rebuildRing(): void {
    const entries: RingEntry[] = [];

    for (const nodeId of this.nodes.keys()) {
      for (let i = 0; i < this.virtualNodes; i++) {
        const vnodeKey = encoder.encode(`${nodeId}#${i}`);
        const hash = fnv1a32(vnodeKey);
        entries.push({ hash, nodeId });
      }
    }

    // Ταξινόμηση δεξιόστροφα πάνω στον κύκλο
    entries.sort((a, b) => a.hash - b.hash);

    this.ringHashes = new Uint32Array(entries.map((e) => e.hash));
    this.ringNodeIds = entries.map((e) => e.nodeId);
  }

  /**
   * Βρίσκει ποιος κόμβος είναι υπεύθυνος για ένα κλειδί μέσω Wasm (FNV-1a + Binary Search).
   */
  getNodeForKey(key: string): string {
    if (this.ringHashes.length === 0) {
      throw new Error("Δεν υπάρχουν κόμβοι στο cluster.");
    }
    const keyHash = fnv1a32(encoder.encode(key));
    const idx = findRingIndex(this.ringHashes, keyHash);
    return this.ringNodeIds[idx];
  }

  /** Δρομολογεί την εγγραφή στον σωστό κόμβο */
  async set(key: string, value: string): Promise<string> {
    const nodeId = this.getNodeForKey(key);
    await this.nodes.get(nodeId)!.set(key, value);
    return nodeId;
  }

  /** Δρομολογεί την ανάγνωση στον σωστό κόμβο */
  async get(key: string): Promise<string | null> {
    const nodeId = this.getNodeForKey(key);
    return this.nodes.get(nodeId)!.get(key);
  }

  /** Δρομολογεί τη διαγραφή στον σωστό κόμβο */
  async delete(key: string): Promise<void> {
    const nodeId = this.getNodeForKey(key);
    await this.nodes.get(nodeId)!.delete(key);
  }

  /**
   * Rebalancing: Μετά την προσθήκη νέου κόμβου, μετακινεί μόνο τα κλειδιά
   * των οποίων άλλαξε ο υπεύθυνος κόμβος στον δακτύλιο.
   * Επιστρέφει πόσα κλειδιά μετακινήθηκαν.
   */
  async rebalance(): Promise<number> {
    let movedCount = 0;

    for (const [currentNodeId, db] of this.nodes.entries()) {
      const allEntries = await db.scan("", "\uffff");

      for (const [key, value] of allEntries) {
        const targetNodeId = this.getNodeForKey(key);
        if (targetNodeId !== currentNodeId) {
          // Μεταφορά στον νέο υπεύθυνο κόμβο και διαγραφή από τον παλιό
          await this.nodes.get(targetNodeId)!.set(key, value);
          await db.delete(key);
          movedCount++;
        }
      }
    }

    return movedCount;
  }

  /** Επιστρέφει πόσα ενεργά κλειδιά κρατάει κάθε κόμβος (για έλεγχο κατανομής) */
  async getDistribution(): Promise<Record<string, number>> {
    const dist: Record<string, number> = {};
    for (const [nodeId, db] of this.nodes.entries()) {
      const entries = await db.scan("", "\uffff");
      dist[nodeId] = entries.length;
    }
    return dist;
  }

  async close(): Promise<void> {
    for (const db of this.nodes.values()) {
      await db.close();
    }
  }
}
