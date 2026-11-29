export interface ShardStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del?(key: string): Promise<void>;
}

export interface TxOperation {
  shardId: string;
  key: string;
  value: string;
}

export type TxStatus = "PREPARING" | "COMMITTED" | "ABORTED";

export interface CoordinatorLogEntry {
  txId: string;
  status: TxStatus;
  participants: string[];
  reason?: string;
}

/**
 * Participant (Κόμβος / Shard που συμμετέχει σε 2PC συναλλαγές).
 * Κρατά key-level locks και staging buffer μέχρι να έρθει η τελική απόφαση (COMMIT / ABORT).
 */
export class TwoPhaseParticipant {
  readonly shardId: string;
  readonly storage: ShardStorage;

  // key -> txId που κρατάει το lock αυτή τη στιγμή
  private locks = new Map<string, string>();
  // txId -> προσωρινές εγγραφές (staging) που περιμένουν COMMIT
  private stagedOps = new Map<string, TxOperation[]>();

  // Διακόπτης προσομοίωσης βλάβης για τα tests
  simulatePrepareFailure = false;

  constructor(shardId: string, storage: ShardStorage) {
    this.shardId = shardId;
    this.storage = storage;
  }

  /**
   * Phase 1 (PREPARE): Ελέγχει locks, προετοιμάζει τις εγγραφές και ψηφίζει YES / NO.
   */
  async prepare(
    txId: string,
    ops: TxOperation[],
  ): Promise<{ vote: "YES" | "NO"; reason?: string }> {
    if (this.simulatePrepareFailure) {
      return {
        vote: "NO",
        reason: `Προσομοιωμένη βλάβη στον κόμβο ${this.shardId}`,
      };
    }

    // 1. Έλεγχος αν κάποιο κλειδί είναι ήδη κλειδωμένο από άλλη ενεργή συναλλαγή
    for (const op of ops) {
      const holder = this.locks.get(op.key);
      if (holder && holder !== txId) {
        return {
          vote: "NO",
          reason: `Lock conflict στο κλειδί "${op.key}" (κλειδωμένο από ${holder})`,
        };
      }
    }

    // 2. Απόκτηση locks και αποθήκευση στο staging buffer (σε πραγματική βάση γράφεται και στο WAL)
    for (const op of ops) {
      this.locks.set(op.key, txId);
    }
    this.stagedOps.set(txId, ops);

    return { vote: "YES" };
  }

  /**
   * Phase 2a (COMMIT): Εφαρμόζει οριστικά τις αλλαγές στο storage και ελευθερώνει τα locks.
   */
  async commit(txId: string): Promise<void> {
    const ops = this.stagedOps.get(txId);
    if (!ops) return;

    for (const op of ops) {
      await this.storage.set(op.key, op.value);
      if (this.locks.get(op.key) === txId) {
        this.locks.delete(op.key);
      }
    }
    this.stagedOps.delete(txId);
  }

  /**
   * Phase 2b (ABORT / ROLLBACK): Πετάει το staging buffer και ελευθερώνει τα locks.
   */
  async abort(txId: string): Promise<void> {
    const ops = this.stagedOps.get(txId);
    if (ops) {
      for (const op of ops) {
        if (this.locks.get(op.key) === txId) {
          this.locks.delete(op.key);
        }
      }
      this.stagedOps.delete(txId);
    }
  }

  getActiveLockCount(): number {
    return this.locks.size;
  }
}

/**
 * Transaction Coordinator: Συντονίζει ατομικές συναλλαγές σε πολλαπλά Shards.
 */
export class TransactionCoordinator {
  private participants = new Map<string, TwoPhaseParticipant>();
  private txCounter = 0;

  // Καταγραφή αποφάσεων (Coordinator WAL) για έλεγχο & recovery
  readonly log: CoordinatorLogEntry[] = [];

  registerParticipant(participant: TwoPhaseParticipant): void {
    this.participants.set(participant.shardId, participant);
  }

  /**
   * Εκτελεί μια κατανεμημένη συναλλαγή με Two-Phase Commit.
   */
  async executeTransaction(
    ops: TxOperation[],
  ): Promise<{ txId: string; committed: boolean; reason?: string }> {
    const txId = `tx-${++this.txCounter}`;

    // Ομαδοποίηση λειτουργιών ανά shardId
    const byShard = new Map<string, TxOperation[]>();
    for (const op of ops) {
      if (!this.participants.has(op.shardId)) {
        throw new Error(`Άγνωστο shard: ${op.shardId}`);
      }
      const list = byShard.get(op.shardId) ?? [];
      list.push(op);
      byShard.set(op.shardId, list);
    }

    const involvedIds = Array.from(byShard.keys());
    const logEntry: CoordinatorLogEntry = {
      txId,
      status: "PREPARING",
      participants: involvedIds,
    };
    this.log.push(logEntry);

    // ================================================================
    // PHASE 1: PREPARE (Παράλληλη ψηφοφορία από όλα τα εμπλεκόμενα shards)
    // ================================================================
    const prepareResults = await Promise.all(
      involvedIds.map(async (shardId) => {
        const participant = this.participants.get(shardId)!;
        const res = await participant.prepare(txId, byShard.get(shardId)!);
        return { shardId, ...res };
      }),
    );

    const rejected = prepareResults.find((r) => r.vote === "NO");

    // ================================================================
    // PHASE 2: COMMIT ή ABORT
    // ================================================================
    if (!rejected) {
      logEntry.status = "COMMITTED";
      await Promise.all(
        involvedIds.map((shardId) =>
          this.participants.get(shardId)!.commit(txId),
        ),
      );
      return { txId, committed: true };
    } else {
      logEntry.status = "ABORTED";
      logEntry.reason = rejected.reason;
      await Promise.all(
        involvedIds.map((shardId) =>
          this.participants.get(shardId)!.abort(txId),
        ),
      );
      return { txId, committed: false, reason: rejected.reason };
    }
  }
}
