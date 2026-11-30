export type LockMode = "S" | "X";

export class DeadlockError extends Error {
  readonly victimTxId: string;
  readonly cycle: string[];

  constructor(victimTxId: string, cycle: string[]) {
    super(
      `DEADLOCK_DETECTED: Κύκλος [${cycle.join(" -> ")}] — επιλέχθηκε ως θύμα η νεότερη συναλλαγή (${victimTxId})`,
    );
    this.name = "DeadlockError";
    this.victimTxId = victimTxId;
    this.cycle = cycle;
  }
}

interface WaitRequest {
  txId: string;
  mode: LockMode;
  isUpgrade: boolean;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface LockBucket {
  holders: Map<string, LockMode>; // txId -> "S" | "X"
  waitQueue: WaitRequest[];
}

interface TxMeta {
  txId: string;
  startSeq: number; // Μονοτονικός αριθμός έναρξης (μεγαλύτερο = νεότερη συναλλαγή)
  heldKeys: Set<string>;
}

/**
 * Strict Two-Phase Locking (2PL) Manager με δυναμικό Wait-For Graph (WFG)
 * και αυτόματο εντοπισμό αδιεξόδων (DFS Cycle Detection + Youngest-Victim Abort).
 */
export class LockManager {
  private readonly buckets = new Map<string, LockBucket>();
  private readonly transactions = new Map<string, TxMeta>();
  private seqCounter = 0;
  private readonly onBeforeVictimAbort?: (
    victimTxId: string,
    cycle: string[],
  ) => void;

  readonly deadlockHistory: Array<{ cycle: string[]; victimTxId: string }> = [];

  constructor(
    onBeforeVictimAbort?: (victimTxId: string, cycle: string[]) => void,
  ) {
    this.onBeforeVictimAbort = onBeforeVictimAbort;
  }

  beginTx(txId: string): void {
    if (!this.transactions.has(txId)) {
      this.transactions.set(txId, {
        txId,
        startSeq: ++this.seqCounter,
        heldKeys: new Set(),
      });
    }
  }

  private ensureBucket(key: string): LockBucket {
    let b = this.buckets.get(key);
    if (!b) {
      b = { holders: new Map(), waitQueue: [] };
      this.buckets.set(key, b);
    }
    return b;
  }

  /**
   * Ελέγχει αν η `txId` μπορεί να πάρει αμέσως κλείδωμα `mode` στο `bucket`.
   */
  private canGrantImmediately(
    bucket: LockBucket,
    txId: string,
    mode: LockMode,
    ignoreQueueHeadForSelf = false,
  ): boolean {
    const existing = bucket.holders.get(txId);

    // Έχει ήδη επαρκές κλείδωμα (X καλύπτει και S και X, S καλύπτει S)
    if (existing === "X" || (existing === "S" && mode === "S")) {
      return true;
    }

    // Περίπτωση Lock Upgrade (S -> X): επιτρέπεται μόνο αν είμαστε ο ΜΟΝΑΔΙΚΟΣ holder!
    if (existing === "S" && mode === "X") {
      return bucket.holders.size === 1;
    }

    // Νέο αίτημα: αν υπάρχουν άλλοι στην ουρά αναμονής μπροστά μας, περιμένουμε (αποφυγή writer starvation)
    if (!ignoreQueueHeadForSelf && bucket.waitQueue.length > 0) {
      return false;
    }

    if (mode === "S") {
      for (const [holderId, holderMode] of bucket.holders.entries()) {
        if (holderId !== txId && holderMode === "X") return false;
      }
      return true;
    }

    // mode === "X"
    return bucket.holders.size === 0;
  }

  /**
   * Ζητά κλείδωμα `S` ή `X` για το `key`. Αν υπάρχει σύγκρουση, μπλοκάρει ασύγχρονα
   * και εκτελεί έλεγχο κύκλου στον Wait-For Graph.
   */
  acquire(txId: string, key: string, mode: LockMode): Promise<void> {
    this.beginTx(txId);
    const tx = this.transactions.get(txId)!;
    const bucket = this.ensureBucket(key);

    if (this.canGrantImmediately(bucket, txId, mode)) {
      bucket.holders.set(txId, mode);
      tx.heldKeys.add(key);
      return Promise.resolve();
    }

    const isUpgrade = bucket.holders.get(txId) === "S" && mode === "X";

    return new Promise<void>((resolve, reject) => {
      const req: WaitRequest = { txId, mode, isUpgrade, resolve, reject };

      // Τα upgrades μπαίνουν στην αρχή της ουράς (πίσω μόνο από τυχόν άλλα upgrades)
      if (isUpgrade) {
        let insertIdx = 0;
        while (
          insertIdx < bucket.waitQueue.length &&
          bucket.waitQueue[insertIdx].isUpgrade
        ) {
          insertIdx++;
        }
        bucket.waitQueue.splice(insertIdx, 0, req);
      } else {
        bucket.waitQueue.push(req);
      }

      // Έλεγχος για Deadlock αμέσως μόλις προστεθεί νέα ακμή αναμονής!
      this.checkAndResolveDeadlocks();
    });
  }

  /**
   * Κατασκευάζει τον κατευθυνόμενο γράφο αναμονής (Wait-For Graph):
   * Ακμή A -> B σημαίνει "η συναλλαγή A περιμένει να ελευθερώσει/ολοκληρώσει η B".
   */
  buildWaitForGraph(): Map<string, Set<string>> {
    const graph = new Map<string, Set<string>>();

    const addEdge = (from: string, to: string) => {
      if (from === to) return;
      let targets = graph.get(from);
      if (!targets) {
        targets = new Set();
        graph.set(from, targets);
      }
      targets.add(to);
    };

    for (const bucket of this.buckets.values()) {
      for (let i = 0; i < bucket.waitQueue.length; i++) {
        const waiter = bucket.waitQueue[i];

        // 1. Αναμονή από τρέχοντες ασύμβατους holders του κλειδιού
        for (const [holderId, holderMode] of bucket.holders.entries()) {
          if (holderId === waiter.txId) continue;
          const conflicts = waiter.mode === "X" || holderMode === "X";
          if (conflicts) {
            addEdge(waiter.txId, holderId);
          }
        }

        // 2. Αναμονή από προηγούμενα ασύμβατα αιτήματα στην ουρά (FIFO fairness)
        for (let j = 0; j < i; j++) {
          const earlier = bucket.waitQueue[j];
          if (waiter.mode === "X" || earlier.mode === "X") {
            addEdge(waiter.txId, earlier.txId);
          }
        }
      }
    }

    return graph;
  }

  /**
   * Εντοπίζει κύκλο στον Wait-For Graph με DFS (WHITE=0, GRAY=1, BLACK=2).
   * Επιστρέφει το μονοπάτι του κύκλου π.χ. ["tx-1", "tx-2", "tx-1"] ή null.
   */
  findCycle(): string[] | null {
    const graph = this.buildWaitForGraph();
    const color = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];

    const nodes = Array.from(graph.keys()).sort();

    const dfs = (u: string): string[] | null => {
      color.set(u, 1); // GRAY (στο τρέχον μονοπάτι αναδρομής)
      stack.push(u);

      const neighbors = graph.get(u);
      if (neighbors) {
        for (const v of neighbors) {
          const c = color.get(v) ?? 0;
          if (c === 1) {
            // Βρέθηκε back-edge σε GRAY κόμβο -> Κύκλος!
            const idx = stack.indexOf(v);
            return [...stack.slice(idx), v];
          }
          if (c === 0) {
            const found = dfs(v);
            if (found) return found;
          }
        }
      }

      stack.pop();
      color.set(u, 2); // BLACK (πλήρως εξερευνημένος)
      return null;
    };

    for (const node of nodes) {
      if ((color.get(node) ?? 0) === 0) {
        const cycle = dfs(node);
        if (cycle) return cycle;
      }
    }
    return null;
  }

  /**
   * Όσο υπάρχουν κύκλοι στον WFG, επιλέγει τη νεότερη συναλλαγή του κύκλου
   * ως θύμα (Youngest-Victim) και την ακυρώνει.
   */
  private checkAndResolveDeadlocks(): void {
    while (true) {
      const cycle = this.findCycle();
      if (!cycle) break;

      // Τα μοναδικά txIds του κύκλου (χωρίς την επανάληψη του πρώτου στο τέλος)
      const uniqueTxs = cycle.slice(0, -1);

      // Επιλογή της νεότερης συναλλαγής (μέγιστο startSeq)
      let victimId = uniqueTxs[0];
      let maxSeq = this.transactions.get(victimId)?.startSeq ?? -1;

      for (const id of uniqueTxs) {
        const seq = this.transactions.get(id)?.startSeq ?? -1;
        if (seq > maxSeq) {
          maxSeq = seq;
          victimId = id;
        }
      }

      this.deadlockHistory.push({ cycle, victimTxId: victimId });

      // 1. Εκτέλεση Undo Rollback ΠΡΙΝ ελευθερωθούν τα locks του θύματος!
      if (this.onBeforeVictimAbort) {
        this.onBeforeVictimAbort(victimId, cycle);
      }

      // 2. Απόρριψη των εκκρεμών wait requests του θύματος και απελευθέρωση των locks του
      this.abortVictimLocks(victimId, new DeadlockError(victimId, cycle));
    }
  }

  private abortVictimLocks(victimTxId: string, err: DeadlockError): void {
    const affectedKeys = new Set<string>();

    for (const [key, bucket] of this.buckets.entries()) {
      const remaining: WaitRequest[] = [];
      for (const req of bucket.waitQueue) {
        if (req.txId === victimTxId) {
          affectedKeys.add(key);
          req.reject(err);
        } else {
          remaining.push(req);
        }
      }
      bucket.waitQueue = remaining;
    }

    const tx = this.transactions.get(victimTxId);
    if (tx) {
      for (const key of tx.heldKeys) {
        const bucket = this.buckets.get(key);
        if (bucket) {
          bucket.holders.delete(victimTxId);
          affectedKeys.add(key);
        }
      }
      this.transactions.delete(victimTxId);
    }

    // Αφύπνιση όσων συναλλαγών περίμεναν στα απελευθερωμένα κλειδιά
    for (const key of affectedKeys) {
      this.processWaitQueue(key);
    }
  }

  /**
   * Shrinking Phase (καλείται στο COMMIT ή σε χειροκίνητο ABORT):
   * Ελευθερώνει όλα τα κλειδώματα της συναλλαγής και ξυπνά τις επόμενες στην ουρά.
   */
  releaseAll(txId: string): void {
    const tx = this.transactions.get(txId);
    const affectedKeys = new Set<string>();

    for (const [key, bucket] of this.buckets.entries()) {
      bucket.waitQueue = bucket.waitQueue.filter((r) => r.txId !== txId);
      if (bucket.holders.delete(txId)) {
        affectedKeys.add(key);
      }
    }

    if (tx) {
      for (const k of tx.heldKeys) affectedKeys.add(k);
      this.transactions.delete(txId);
    }

    for (const key of affectedKeys) {
      this.processWaitQueue(key);
    }
  }

  private processWaitQueue(key: string): void {
    const bucket = this.buckets.get(key);
    if (!bucket) return;

    while (bucket.waitQueue.length > 0) {
      const head = bucket.waitQueue[0];
      if (!this.canGrantImmediately(bucket, head.txId, head.mode, true)) {
        break;
      }

      bucket.waitQueue.shift();
      bucket.holders.set(head.txId, head.mode);
      this.transactions.get(head.txId)?.heldKeys.add(key);
      head.resolve();
    }

    if (bucket.holders.size === 0 && bucket.waitQueue.length === 0) {
      this.buckets.delete(key);
    }
  }
}

/**
 * Εκπαιδευτική Transactional Key-Value μηχανή πάνω από Strict 2PL + Undo Log.
 */
export class Transactional2PLStore {
  private readonly data = new Map<string, string>();
  // txId -> Map<key, originalValueBeforeTx> (για ακαριαίο Rollback σε Abort/Deadlock)
  private readonly undoLogs = new Map<
    string,
    Map<string, string | undefined>
  >();
  readonly lockManager: LockManager;

  constructor(initialData?: Record<string, string>) {
    if (initialData) {
      for (const [k, v] of Object.entries(initialData)) {
        this.data.set(k, v);
      }
    }
    this.lockManager = new LockManager((victimTxId) => {
      this.rollbackChanges(victimTxId);
    });
  }

  begin(txId: string): void {
    this.lockManager.beginTx(txId);
    if (!this.undoLogs.has(txId)) {
      this.undoLogs.set(txId, new Map());
    }
  }

  async read(txId: string, key: string): Promise<string | null> {
    this.begin(txId);
    await this.lockManager.acquire(txId, key, "S");
    return this.data.get(key) ?? null;
  }

  async write(txId: string, key: string, value: string): Promise<void> {
    this.begin(txId);
    await this.lockManager.acquire(txId, key, "X");

    const undo = this.undoLogs.get(txId)!;
    // Κρατάμε μόνο την ΑΡΧΙΚΗ τιμή πριν την πρώτη εγγραφή της συναλλαγής
    if (!undo.has(key)) {
      undo.set(key, this.data.get(key));
    }
    this.data.set(key, value);
  }

  commit(txId: string): void {
    this.undoLogs.delete(txId);
    this.lockManager.releaseAll(txId);
  }

  abort(txId: string): void {
    this.rollbackChanges(txId);
    this.lockManager.releaseAll(txId);
  }

  private rollbackChanges(txId: string): void {
    const undo = this.undoLogs.get(txId);
    if (!undo) return;
    for (const [key, prevVal] of undo.entries()) {
      if (prevVal === undefined) {
        this.data.delete(key);
      } else {
        this.data.set(key, prevVal);
      }
    }
    this.undoLogs.delete(txId);
  }

  peekRaw(key: string): string | null {
    return this.data.get(key) ?? null;
  }
}
