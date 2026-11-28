import { join } from "node:path";
import { LSMTreeDB } from "./lsm.ts";
import { fnv1a32, findRingIndex } from "../build/release.js";

const encoder = new TextEncoder();

interface RingEntry {
  hash: number;
  nodeId: string;
}

// Κάθε τιμή αποθηκεύεται με timestamp για επίλυση συγκρούσεων (Last-Write-Wins)
interface VersionedValue {
  v: string | null; // null = tombstone (διαγραφή)
  ts: number;
}

export class ShardedCluster {
  private baseDir: string;
  private virtualNodes: number;
  private nodes = new Map<string, LSMTreeDB>();
  private deadNodes = new Set<string>(); // Προσομοίωση πεσμένων κόμβων

  // Παράμετροι Replication & Quorum (W + R > N για ισχυρή συνέπεια)
  readonly replicationFactor: number; // N
  readonly writeQuorum: number; // W
  readonly readQuorum: number; // R
  private logicalClock = 0;

  // Ο δακτύλιος (Ring) του Consistent Hashing
  private ringHashes: Uint32Array = new Uint32Array(0);
  private ringNodeIds: string[] = [];

  constructor(
    baseDir = "cluster-data",
    virtualNodes = 50,
    replicationFactor = 3,
    writeQuorum = 2,
    readQuorum = 2,
  ) {
    this.baseDir = baseDir;
    this.virtualNodes = virtualNodes;
    this.replicationFactor = replicationFactor;
    this.writeQuorum = writeQuorum;
    this.readQuorum = readQuorum;
  }

  /** Προσθέτει έναν κόμβο στο cluster και ανακατασκευάζει τον δακτύλιο */
  async addNode(nodeId: string): Promise<void> {
    if (this.nodes.has(nodeId)) return;

    const db = new LSMTreeDB(join(this.baseDir, nodeId), 20);
    await db.init();
    this.nodes.set(nodeId, db);
    this.rebuildRing();
  }

  /** Προσομοιώνει πτώση κόμβου (Node Crash) */
  killNode(nodeId: string): void {
    this.deadNodes.add(nodeId);
  }

  /** Επαναφέρει έναν πεσμένο κόμβο στο cluster */
  reviveNode(nodeId: string): void {
    this.deadNodes.delete(nodeId);
  }

  private rebuildRing(): void {
    const entries: RingEntry[] = [];
    for (const nodeId of this.nodes.keys()) {
      for (let i = 0; i < this.virtualNodes; i++) {
        const hash = fnv1a32(encoder.encode(`${nodeId}#${i}`));
        entries.push({ hash, nodeId });
      }
    }
    entries.sort((a, b) => a.hash - b.hash);
    this.ringHashes = new Uint32Array(entries.map((e) => e.hash));
    this.ringNodeIds = entries.map((e) => e.nodeId);
  }

  /**
   * Επιστρέφει τους N διαφορετικούς φυσικούς κόμβους (preference list)
   * δεξιόστροφα στον δακτύλιο για ένα κλειδί.
   */
  getNodesForKey(key: string): string[] {
    if (this.ringHashes.length === 0) {
      throw new Error("Δεν υπάρχουν κόμβοι στο cluster.");
    }

    const targetCount = Math.min(this.replicationFactor, this.nodes.size);
    const keyHash = fnv1a32(encoder.encode(key));
    const startIdx = findRingIndex(this.ringHashes, keyHash);

    const selected: string[] = [];
    const seen = new Set<string>();

    // Περπατάμε δεξιόστροφα στον δακτύλιο μέχρι να βρούμε N ξεχωριστούς φυσικούς κόμβους
    for (
      let i = 0;
      i < this.ringNodeIds.length && selected.length < targetCount;
      i++
    ) {
      const nodeId = this.ringNodeIds[(startIdx + i) % this.ringNodeIds.length];
      if (!seen.has(nodeId)) {
        seen.add(nodeId);
        selected.push(nodeId);
      }
    }

    return selected;
  }

  /**
   * Quorum Write: Γράφει το κλειδί σε όλους τους ζωντανούς replicas από τους N.
   * Επιτυγχάνει μόνο αν απαντήσουν τουλάχιστον W κόμβοι.
   */
  async set(key: string, value: string): Promise<string[]> {
    return this.writeQuorumValue(key, value);
  }

  /** Quorum Delete: Γράφει Tombstone (v: null) με νέο timestamp */
  async delete(key: string): Promise<string[]> {
    return this.writeQuorumValue(key, null);
  }

  private async writeQuorumValue(
    key: string,
    value: string | null,
  ): Promise<string[]> {
    const replicas = this.getNodesForKey(key);
    const payload: VersionedValue = { v: value, ts: ++this.logicalClock };
    const serialized = JSON.stringify(payload);

    const ackedNodes: string[] = [];

    for (const nodeId of replicas) {
      if (this.deadNodes.has(nodeId)) continue; // Ο κόμβος είναι πεσμένος
      await this.nodes.get(nodeId)!.set(key, serialized);
      ackedNodes.push(nodeId);
    }

    if (ackedNodes.length < this.writeQuorum) {
      throw new Error(
        `❌ Αποτυχία Write Quorum για "${key}": απάντησαν ${ackedNodes.length}/${this.writeQuorum} κόμβοι.`,
      );
    }

    return ackedNodes;
  }

  /**
   * Quorum Read + Read Repair:
   * Διαβάζει από τους ζωντανούς replicas, απαιτεί τουλάχιστον R απαντήσεις,
   * επιλέγει την τιμή με το μεγαλύτερο timestamp και επιδιορθώνει τυχόν παλιούς κόμβους.
   */
  async get(key: string): Promise<string | null> {
    const replicas = this.getNodesForKey(key);
    const responses: Array<{ nodeId: string; data: VersionedValue | null }> =
      [];

    for (const nodeId of replicas) {
      if (this.deadNodes.has(nodeId)) continue;
      const raw = await this.nodes.get(nodeId)!.get(key);
      const data: VersionedValue | null = raw ? JSON.parse(raw) : null;
      responses.push({ nodeId, data });
    }

    if (responses.length < this.readQuorum) {
      throw new Error(
        `❌ Αποτυχία Read Quorum για "${key}": απάντησαν ${responses.length}/${this.readQuorum} κόμβοι.`,
      );
    }

    // Βρίσκουμε τη νεότερη έκδοση (μεγαλύτερο timestamp)
    let latest: VersionedValue | null = null;
    for (const res of responses) {
      if (res.data && (!latest || res.data.ts > latest.ts)) {
        latest = res.data;
      }
    }

    if (!latest) return null;

    // Read Repair: ενημερώνουμε όσους ζωντανούς replicas είχαν παλιότερη έκδοση (ή null)
    const latestSerialized = JSON.stringify(latest);
    for (const res of responses) {
      if (!res.data || res.data.ts < latest.ts) {
        await this.nodes.get(res.nodeId)!.set(key, latestSerialized);
      }
    }

    return latest.v;
  }

  /** Βοηθητική για το test: διαβάζει απευθείας από έναν συγκεκριμένο κόμβο (χωρίς quorum) */
  async getRawFromNode(nodeId: string, key: string): Promise<string | null> {
    const raw = await this.nodes.get(nodeId)!.get(key);
    if (!raw) return null;
    const parsed: VersionedValue = JSON.parse(raw);
    return parsed.v;
  }

  /**
   * Rebalancing: Μετακινεί κλειδιά στους νέους υπεύθυνους κόμβους (replicas)
   * μετά την προσθήκη κόμβου και τα διαγράφει από όσους δεν είναι πλέον υπεύθυνοι.
   */
  async rebalance(): Promise<number> {
    let movedCount = 0;

    for (const [currentNodeId, db] of this.nodes.entries()) {
      const allEntries = await db.scan("", "\uffff");

      for (const [key, rawValue] of allEntries) {
        const targetNodes = this.getNodesForKey(key);

        // Αντιγραφή σε όποιον νέο υπεύθυνο κόμβο δεν έχει ακόμα το κλειδί
        for (const targetId of targetNodes) {
          if (targetId === currentNodeId) continue;
          const targetDb = this.nodes.get(targetId)!;
          if ((await targetDb.get(key)) === null) {
            await targetDb.set(key, rawValue);
          }
        }

        // Αν ο τρέχων κόμβος δεν ανήκει πλέον στους N υπεύθυνους, το διαγράφουμε
        if (!targetNodes.includes(currentNodeId)) {
          await db.delete(key);
          movedCount++;
        }
      }
    }

    return movedCount;
  }

  /** Επιστρέφει πόσα ενεργά (μη-διαγραμμένα) κλειδιά κρατάει κάθε κόμβος */
  async getDistribution(): Promise<Record<string, number>> {
    const dist: Record<string, number> = {};
    for (const [nodeId, db] of this.nodes.entries()) {
      const entries = await db.scan("", "\uffff");
      let activeCount = 0;
      for (const [, raw] of entries) {
        const parsed: VersionedValue = JSON.parse(raw);
        if (parsed.v !== null) activeCount++;
      }
      dist[nodeId] = activeCount;
    }
    return dist;
  }

  async close(): Promise<void> {
    for (const db of this.nodes.values()) {
      await db.close();
    }
  }
}
