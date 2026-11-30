// Consistent Hashing Ring, VNodes & Bounded Loads
export interface PhysicalNodeConfig {
  nodeId: string;
  /** Σχετική ισχύς κόμβου (π.χ. 1 = standard, 3 = 3x μεγαλύτερη χωρητικότητα/vnodes) */
  weight?: number;
}

export interface RingBalanceReport {
  nodeCount: number;
  totalVnodes: number;
  totalKeys: number;
  minKeys: number;
  maxKeys: number;
  meanKeys: number;
  stdDev: number;
  coefficientOfVariationPct: number; // (stdDev / mean) * 100
  maxToMinRatio: number;
}

export interface BoundedRouteResult {
  nodeId: string;
  primaryNodeId: string;
  spilledOver: boolean;
  hops: number;
}

/**
 * MurmurHash3 (32-bit) πάνω σε UTF-8 strings:
 * Εξασφαλίζει άριστο avalanche effect (ομοιόμορφη κατανομή στον 32-bit δακτύλιο).
 */
export function murmurHash3_32(key: string, seed = 0x9747b28c): number {
  const bytes = Buffer.from(key, "utf8");
  const len = bytes.length;
  const nblocks = len >>> 2;

  let h1 = seed >>> 0;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;

  for (let i = 0; i < nblocks; i++) {
    const off = i << 2;
    let k1 =
      bytes[off] |
      (bytes[off + 1] << 8) |
      (bytes[off + 2] << 16) |
      (bytes[off + 3] << 24);

    k1 = Math.imul(k1, c1);
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2);

    h1 ^= k1;
    h1 = (h1 << 13) | (h1 >>> 19);
    h1 = (Math.imul(h1, 5) + 0xe6546b64) >>> 0;
  }

  let tail = 0;
  const tailStart = nblocks << 2;
  switch (len & 3) {
    case 3:
      tail ^= bytes[tailStart + 2] << 16;
    // fallthrough
    case 2:
      tail ^= bytes[tailStart + 1] << 8;
    // fallthrough
    case 1:
      tail ^= bytes[tailStart];
      tail = Math.imul(tail, c1);
      tail = (tail << 15) | (tail >>> 17);
      tail = Math.imul(tail, c2);
      h1 ^= tail;
  }

  h1 ^= len;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  return h1 >>> 0;
}

interface NodeState {
  nodeId: string;
  weight: number;
  activeLoad: number;
  vnodeHashes: number[];
}

export class ConsistentHashRing {
  readonly vnodesPerUnitWeight: number;
  readonly boundFactor: number;

  private readonly nodes = new Map<string, NodeState>();
  private totalWeight = 0;
  private totalActiveLoad = 0;

  // Συμπαγείς ταξινομημένοι πίνακες για ταχύτατο binary search στον δακτύλιο
  private ringHashes: Uint32Array = new Uint32Array(0);
  private ringOwners: string[] = [];
  private ringDirty = false;

  constructor(options?: {
    /** Εικονικοί κόμβοι ανά μονάδα βάρους (προεπιλογή: 150) */
    vnodesPerUnitWeight?: number;
    /** Συντελεστής Bounded Load c = 1 + ε (προεπιλογή: 1.25 = έως +25% πάνω από τον μέσο όρο) */
    boundFactor?: number;
  }) {
    this.vnodesPerUnitWeight = options?.vnodesPerUnitWeight ?? 150;
    this.boundFactor = options?.boundFactor ?? 1.25;
    if (this.vnodesPerUnitWeight < 1) {
      throw new Error("Το vnodesPerUnitWeight πρέπει να είναι >= 1.");
    }
    if (this.boundFactor <= 1.0) {
      throw new Error(
        "Το boundFactor πρέπει να είναι αυστηρά > 1.0 (π.χ. 1.25).",
      );
    }
  }

  get nodeCount(): number {
    return this.nodes.size;
  }

  get totalVnodes(): number {
    this.rebuildRingIfNeeded();
    return this.ringHashes.length;
  }

  /** Προσθέτει έναν φυσικό κόμβο με τους αντίστοιχους εικονικούς κόμβους στον δακτύλιο */
  addNode(config: string | PhysicalNodeConfig): void {
    const nodeId = typeof config === "string" ? config : config.nodeId;
    const weight = typeof config === "string" ? 1 : (config.weight ?? 1);
    if (weight <= 0) throw new Error("Το weight πρέπει να είναι > 0.");
    if (this.nodes.has(nodeId)) {
      throw new Error(`Ο κόμβος "${nodeId}" υπάρχει ήδη στον δακτύλιο.`);
    }

    const vnodeCount = Math.max(
      1,
      Math.round(this.vnodesPerUnitWeight * weight),
    );
    const vnodeHashes: number[] = new Array(vnodeCount);

    for (let i = 0; i < vnodeCount; i++) {
      vnodeHashes[i] = murmurHash3_32(`${nodeId}#vnode-${i}`);
    }

    this.nodes.set(nodeId, {
      nodeId,
      weight,
      activeLoad: 0,
      vnodeHashes,
    });
    this.totalWeight += weight;
    this.ringDirty = true;
  }

  /** Αφαιρεί έναν φυσικό κόμβο και όλους τους εικονικούς κόμβους του */
  removeNode(nodeId: string): boolean {
    const state = this.nodes.get(nodeId);
    if (!state) return false;

    this.totalWeight -= state.weight;
    this.totalActiveLoad -= state.activeLoad;
    this.nodes.delete(nodeId);
    this.ringDirty = true;
    return true;
  }

  private rebuildRingIfNeeded(): void {
    if (!this.ringDirty) return;

    const entries: Array<{ hash: number; nodeId: string }> = [];
    for (const st of this.nodes.values()) {
      for (let i = 0; i < st.vnodeHashes.length; i++) {
        entries.push({ hash: st.vnodeHashes[i], nodeId: st.nodeId });
      }
    }

    // Ταξινόμηση κατά hash (και tie-break με nodeId για 100% ντετερμινισμό)
    entries.sort((a, b) =>
      a.hash !== b.hash
        ? a.hash - b.hash
        : a.nodeId < b.nodeId
          ? -1
          : a.nodeId > b.nodeId
            ? 1
            : 0,
    );

    const len = entries.length;
    this.ringHashes = new Uint32Array(len);
    this.ringOwners = new Array(len);
    for (let i = 0; i < len; i++) {
      this.ringHashes[i] = entries[i].hash;
      this.ringOwners[i] = entries[i].nodeId;
    }
    this.ringDirty = false;
  }

  /** Δυαδική αναζήτηση O(log V) για τον πρώτο εικονικό κόμβο δεξιόστροφα >= keyHash */
  private findStartVnodeIndex(keyHash: number): number {
    const hashes = this.ringHashes;
    let lo = 0;
    let hi = hashes.length;

    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (hashes[mid] < keyHash) lo = mid + 1;
      else hi = mid;
    }

    return lo === hashes.length ? 0 : lo;
  }

  /** Επιστρέφει τον κύριο φυσικό κόμβο (Primary Owner) για ένα κλειδί */
  getNodeForKey(key: string): string {
    this.rebuildRingIfNeeded();
    if (this.ringHashes.length === 0) {
      throw new Error("Ο δακτύλιος Consistent Hashing είναι άδειος.");
    }
    const idx = this.findStartVnodeIndex(murmurHash3_32(key));
    return this.ringOwners[idx];
  }

  /**
   * Επιστρέφει `replicationFactor` ΔΙΑΚΡΙΤΟΥΣ φυσικούς κόμβους δεξιόστροφα
   * (Preference List τύπου Dynamo / Cassandra, ώστε τα αντίγραφα να μη πέφτουν στον ίδιο server).
   */
  getNodesForKey(key: string, replicationFactor: number): string[] {
    this.rebuildRingIfNeeded();
    const n = this.nodes.size;
    if (n === 0)
      throw new Error("Ο δακτύλιος Consistent Hashing είναι άδειος.");

    const rf = Math.min(Math.max(1, replicationFactor), n);
    const startIdx = this.findStartVnodeIndex(murmurHash3_32(key));
    const totalV = this.ringOwners.length;

    const chosen: string[] = [];
    const seen = new Set<string>();

    for (let step = 0; step < totalV && chosen.length < rf; step++) {
      const owner = this.ringOwners[(startIdx + step) % totalV];
      if (!seen.has(owner)) {
        seen.add(owner);
        chosen.push(owner);
      }
    }

    return chosen;
  }

  /**
   * Υπολογίζει το τρέχον άνω όριο φορτίου (Bounded Load Cap) ενός κόμβου:
   *   cap_i = ceil(c * ((totalActiveLoad + reqCost) / totalWeight) * weight_i)
   */
  getNodeLoadCap(nodeId: string, incomingCost = 1): number {
    const st = this.nodes.get(nodeId);
    if (!st || this.totalWeight === 0) return 0;
    const avgPerWeight =
      (this.totalActiveLoad + incomingCost) / this.totalWeight;
    return Math.ceil(this.boundFactor * avgPerWeight * st.weight);
  }

  /**
   * Δρομολογεί ένα αίτημα με Consistent Hashing + Bounded Loads:
   * - Ξεκινά από τον κύριο κόμβο του κλειδιού.
   * - Αν ο κόμβος έχει φτάσει το cap του (`activeLoad + cost > cap`), προχωρά δεξιόστροφα
   *   στον επόμενο διακριτό φυσικό κόμβο με διαθέσιμη χωρητικότητα!
   */
  routeWithBoundedLoad(key: string, cost = 1): BoundedRouteResult {
    this.rebuildRingIfNeeded();
    if (this.ringHashes.length === 0) {
      throw new Error("Ο δακτύλιος Consistent Hashing είναι άδειος.");
    }

    const startIdx = this.findStartVnodeIndex(murmurHash3_32(key));
    const primaryNodeId = this.ringOwners[startIdx];
    const totalV = this.ringOwners.length;

    const seen = new Set<string>();
    let hops = 0;

    for (let step = 0; step < totalV && seen.size < this.nodes.size; step++) {
      const candidateId = this.ringOwners[(startIdx + step) % totalV];
      if (seen.has(candidateId)) continue;
      seen.add(candidateId);

      const st = this.nodes.get(candidateId)!;
      const cap = this.getNodeLoadCap(candidateId, cost);

      if (st.activeLoad + cost <= cap) {
        st.activeLoad += cost;
        this.totalActiveLoad += cost;
        return {
          nodeId: candidateId,
          primaryNodeId,
          spilledOver: candidateId !== primaryNodeId,
          hops,
        };
      }
      hops++;
    }

    // Fallback για περιπτώσεις όπου reqCost >> 1 (για cost = 1 το pigeonhole εγγυάται εύρεση παραπάνω)
    let leastLoaded: NodeState | null = null;
    for (const st of this.nodes.values()) {
      if (
        !leastLoaded ||
        st.activeLoad / st.weight < leastLoaded.activeLoad / leastLoaded.weight
      ) {
        leastLoaded = st;
      }
    }
    leastLoaded!.activeLoad += cost;
    this.totalActiveLoad += cost;
    return {
      nodeId: leastLoaded!.nodeId,
      primaryNodeId,
      spilledOver: leastLoaded!.nodeId !== primaryNodeId,
      hops,
    };
  }

  /** Αποδεσμεύει το φορτίο μόλις ολοκληρωθεί το αίτημα στον κόμβο */
  releaseLoad(nodeId: string, cost = 1): void {
    const st = this.nodes.get(nodeId);
    if (!st) return;
    const dec = Math.min(st.activeLoad, cost);
    st.activeLoad -= dec;
    this.totalActiveLoad -= dec;
  }

  resetLoads(): void {
    for (const st of this.nodes.values()) {
      st.activeLoad = 0;
    }
    this.totalActiveLoad = 0;
  }

  getLoadSnapshot(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [id, st] of this.nodes.entries()) {
      out.set(id, st.activeLoad);
    }
    return out;
  }

  /** Υπολογίζει στατιστικά ισορροπίας κατανομής για ένα σύνολο κλειδιών */
  measureBalance(keys: string[]): RingBalanceReport {
    const counts = new Map<string, number>();
    for (const id of this.nodes.keys()) counts.set(id, 0);

    for (let i = 0; i < keys.length; i++) {
      const owner = this.getNodeForKey(keys[i]);
      counts.set(owner, (counts.get(owner) ?? 0) + 1);
    }

    const vals = Array.from(counts.values());
    const mean = keys.length / vals.length;
    let minK = Infinity;
    let maxK = -Infinity;
    let sqDiffSum = 0;

    for (const v of vals) {
      if (v < minK) minK = v;
      if (v > maxK) maxK = v;
      const d = v - mean;
      sqDiffSum += d * d;
    }

    const stdDev = Math.sqrt(sqDiffSum / vals.length);
    return {
      nodeCount: this.nodes.size,
      totalVnodes: this.totalVnodes,
      totalKeys: keys.length,
      minKeys: minK,
      maxKeys: maxK,
      meanKeys: mean,
      stdDev,
      coefficientOfVariationPct: (stdDev / mean) * 100,
      maxToMinRatio: minK > 0 ? maxK / minK : Infinity,
    };
  }
}
