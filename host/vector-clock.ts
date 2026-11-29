export type ClockRelation = "EQUAL" | "BEFORE" | "AFTER" | "CONCURRENT";

/**
 * Vector Clock: αναπαριστά την αιτιακή ιστορία (causal history) μιας εγγραφής
 * ως map { nodeId -> monotonic counter }.
 */
export class VectorClock {
  private readonly entries: Map<string, number>;

  constructor(initial?: Record<string, number> | Map<string, number>) {
    if (initial instanceof Map) {
      this.entries = new Map(initial);
    } else if (initial) {
      this.entries = new Map(Object.entries(initial));
    } else {
      this.entries = new Map();
    }
  }

  /** Επιστρέφει νέο VectorClock με αυξημένο τον μετρητή του `nodeId` κατά 1 */
  increment(nodeId: string): VectorClock {
    const next = new Map(this.entries);
    next.set(nodeId, (next.get(nodeId) ?? 0) + 1);
    return new VectorClock(next);
  }

  /** Συγχωνεύει δύο Vector Clocks κρατώντας το max() για κάθε nodeId */
  merge(other: VectorClock): VectorClock {
    const merged = new Map(this.entries);
    for (const [nodeId, count] of other.entries.entries()) {
      merged.set(nodeId, Math.max(merged.get(nodeId) ?? 0, count));
    }
    return new VectorClock(merged);
  }

  /**
   * Συγκρίνει `this` με `other`:
   * - "BEFORE": this -> other (this είναι πρόγονος του other)
   * - "AFTER":  other -> this (this είναι απόγονος του other)
   * - "EQUAL":  ίδια έκδοση
   * - "CONCURRENT": σύγκρουση (ανεξάρτητες ταυτόχρονες εγγραφές)
   */
  compare(other: VectorClock): ClockRelation {
    const allNodes = new Set([...this.entries.keys(), ...other.entries.keys()]);
    let thisHasSmaller = false;
    let thisHasGreater = false;

    for (const nodeId of allNodes) {
      const a = this.entries.get(nodeId) ?? 0;
      const b = other.entries.get(nodeId) ?? 0;
      if (a < b) thisHasSmaller = true;
      if (a > b) thisHasGreater = true;
    }

    if (!thisHasSmaller && !thisHasGreater) return "EQUAL";
    if (thisHasSmaller && !thisHasGreater) return "BEFORE";
    if (!thisHasSmaller && thisHasGreater) return "AFTER";
    return "CONCURRENT";
  }

  clone(): VectorClock {
    return new VectorClock(this.entries);
  }

  toRecord(): Record<string, number> {
    return Object.fromEntries(this.entries.entries());
  }

  toString(): string {
    const parts = Array.from(this.entries.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`);
    return `{${parts.join(", ")}}`;
  }
}

export interface VersionedValue<T> {
  value: T;
  clock: VectorClock;
}

/**
 * Leaderless Dynamo-style κόμβος που αποθηκεύει siblings (πολλαπλές concurrent εκδόσεις)
 * ανά κλειδί και τις καθαρίζει αυτόματα όταν έρθει μια νεότερη αιτιακή έκδοση.
 */
export class DynamoVCNode<T = unknown> {
  readonly nodeId: string;
  private store = new Map<string, VersionedValue<T>[]>();

  constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  /**
   * Τοπική εγγραφή στον κόμβο:
   * Αν ο client δώσει `contextClock` (από προηγούμενο read), ο κόμβος το αυξάνει
   * για το δικό του `nodeId` και αντικαθιστά όσες παλιές εκδόσεις είναι BEFORE.
   */
  put(key: string, value: T, contextClock?: VectorClock): VersionedValue<T> {
    const baseClock = contextClock ? contextClock.clone() : new VectorClock();
    const newClock = baseClock.increment(this.nodeId);
    const incoming: VersionedValue<T> = { value, clock: newClock };

    this.reconcile(key, incoming);
    return incoming;
  }

  /**
   * Ενσωματώνει μια εισερχόμενη έκδοση (από local put ή replication/read-repair):
   * - Αν είναι BEFORE/EQUAL από κάποια υπάρχουσα -> αγνοείται (stale).
   * - Όσες υπάρχουσες είναι BEFORE από την εισερχόμενη -> διαγράφονται.
   * - Όσες είναι CONCURRENT -> διατηρούνται ως siblings!
   */
  reconcile(key: string, incoming: VersionedValue<T>): void {
    const current = this.store.get(key) ?? [];
    const survivors: VersionedValue<T>[] = [];

    for (const existing of current) {
      const rel = existing.clock.compare(incoming.clock);
      if (rel === "AFTER" || rel === "EQUAL") {
        // Η εισερχόμενη είναι παλαιότερη ή ίδια -> δεν χρειάζεται αλλαγή
        return;
      }
      if (rel === "CONCURRENT") {
        // Σύγκρουση! Κρατάμε το existing ως sibling
        survivors.push(existing);
      }
      // Αν rel === "BEFORE", το existing αντικαθίσταται από το incoming
    }

    survivors.push({ value: incoming.value, clock: incoming.clock.clone() });
    this.store.set(key, survivors);
  }

  get(key: string): VersionedValue<T>[] {
    return (this.store.get(key) ?? []).map((v) => ({
      value: v.value,
      clock: v.clock.clone(),
    }));
  }
}

/**
 * Μικρό Dynamo-style Cluster με υποστήριξη προσομοίωσης Network Partition
 * και Read-Repair / Sibling Detection.
 */
export class DynamoVCCluster<T = unknown> {
  readonly nodes = new Map<string, DynamoVCNode<T>>();
  // Ζεύγη κόμβων που δεν επικοινωνούν ("nodeA|nodeB")
  private blockedLinks = new Set<string>();

  constructor(nodeIds: string[]) {
    for (const id of nodeIds) {
      this.nodes.set(id, new DynamoVCNode<T>(id));
    }
  }

  private linkKey(a: string, b: string): string {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  partition(a: string, b: string): void {
    this.blockedLinks.add(this.linkKey(a, b));
  }

  healAll(): void {
    this.blockedLinks.clear();
  }

  canCommunicate(a: string, b: string): boolean {
    if (a === b) return true;
    return !this.blockedLinks.has(this.linkKey(a, b));
  }

  /**
   * Γράφει στον `coordinatorId` και κάνει replicate σε όσους κόμβους είναι προσβάσιμοι.
   */
  write(
    coordinatorId: string,
    key: string,
    value: T,
    contextClock?: VectorClock,
  ): VersionedValue<T> {
    const coord = this.nodes.get(coordinatorId);
    if (!coord) throw new Error(`Άγνωστος κόμβος: ${coordinatorId}`);

    const written = coord.put(key, value, contextClock);

    for (const [peerId, peer] of this.nodes.entries()) {
      if (
        peerId !== coordinatorId &&
        this.canCommunicate(coordinatorId, peerId)
      ) {
        peer.reconcile(key, written);
      }
    }
    return written;
  }

  /**
   * Διαβάζει από όλους τους προσβάσιμους κόμβους, συγχωνεύει τις απαντήσεις
   * (φιλτράροντας παλιές εκδόσεις) και επιστρέφει τα τελικά siblings + το merged context clock.
   */
  read(
    coordinatorId: string,
    key: string,
  ): { siblings: VersionedValue<T>[]; mergedClock: VectorClock } {
    const temp = new DynamoVCNode<T>("_read_aggregator");

    for (const [peerId, peer] of this.nodes.entries()) {
      if (this.canCommunicate(coordinatorId, peerId)) {
        for (const version of peer.get(key)) {
          temp.reconcile(key, version);
        }
      }
    }

    const siblings = temp.get(key);
    let mergedClock = new VectorClock();
    for (const s of siblings) {
      mergedClock = mergedClock.merge(s.clock);
    }

    // Read-Repair: ενημερώνουμε τους προσβάσιμους κόμβους με τις νεότερες εκδόσεις
    for (const [peerId, peer] of this.nodes.entries()) {
      if (this.canCommunicate(coordinatorId, peerId)) {
        for (const s of siblings) {
          peer.reconcile(key, s);
        }
      }
    }

    return { siblings, mergedClock };
  }
}
