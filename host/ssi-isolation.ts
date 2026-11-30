export type TxStatus = "ACTIVE" | "COMMITTED" | "ABORTED";

export class SerializationFailureError extends Error {
  readonly txId: number;
  readonly reason: string;

  constructor(txId: number, reason: string) {
    super(`SERIALIZATION_FAILURE (txId=${txId}): ${reason}`);
    this.name = "SerializationFailureError";
    this.txId = txId;
  }
}

interface RowVersion<T> {
  value: T | null; // null = deleted / tombstone
  createdByTx: number;
  beginTs: number; // Commit timestamp της συναλλαγής που δημιούργησε την έκδοση (0 = αρχικό state)
  endTs: number; // Commit timestamp της συναλλαγής που κατέστρεψε/αντικατέστησε την έκδοση (Infinity = ζωντανή)
}

interface SsiTransactionState {
  txId: number;
  startTs: number;
  commitTs: number;
  status: TxStatus;
  readOnly: boolean;
  // Κλειδιά που διάβασε η συναλλαγή (για καταγραφή SIREAD locks σε μεταγενέστερες εγγραφές)
  readKeys: Set<string>;
  // Εγγραφές που έκανε η συναλλαγή (key -> νέα τιμή ή null για delete)
  writeSet: Map<string, any>;
  // Τόξα rw-antidependency:
  // outRwTo: άλλες tx που η παρούσα tx έχει rw-σύγκρουση προς αυτές (this -rw-> other)
  outRwTo: Set<number>;
  // inRwFrom: άλλες tx που έχουν rw-σύγκρουση προς την παρούσα tx (other -rw-> this)
  inRwFrom: Set<number>;
}

export interface SsiMetrics {
  totalTransactions: number;
  committedCount: number;
  abortedWriteSkewCount: number;
  abortedFirstCommitterWinsCount: number;
  readOnlyFastPathCount: number;
}

export class SsiTransaction {
  readonly txId: number;
  readonly startTs: number;
  readonly readOnly: boolean;

  private readonly engine: SsiDatabaseEngine;
  private status: TxStatus = "ACTIVE";

  constructor(
    txId: number,
    startTs: number,
    readOnly: boolean,
    engine: SsiDatabaseEngine,
  ) {
    this.txId = txId;
    this.startTs = startTs;
    this.readOnly = readOnly;
    this.engine = engine;
  }

  get currentStatus(): TxStatus {
    return this.status;
  }

  /** Διαβάζει ένα κλειδί συνεπές με το snapshot της συναλλαγής & καταχωρεί SIREAD */
  read<T>(key: string): T | null {
    this.assertActive();
    return this.engine.readForTx<T>(this.txId, key);
  }

  /** Επιστρέφει όλα τα ζωντανά κλειδιά/τιμές στο snapshot της συναλλαγής */
  scanAll<T>(): Array<{ key: string; value: T }> {
    this.assertActive();
    return this.engine.scanAllForTx<T>(this.txId);
  }

  /** Γράφει ή ενημερώνει ένα κλειδί στο ιδιωτικό write-set της συναλλαγής */
  write<T>(key: string, value: T): void {
    this.assertActive();
    if (this.readOnly) {
      throw new Error(
        `READ_ONLY_TRANSACTION: Η συναλλαγή ${this.txId} είναι READ ONLY.`,
      );
    }
    this.engine.writeForTx(this.txId, key, value);
  }

  /** Διαγράφει ένα κλειδί στο ιδιωτικό write-set της συναλλαγής */
  delete(key: string): void {
    this.assertActive();
    if (this.readOnly) {
      throw new Error(
        `READ_ONLY_TRANSACTION: Η συναλλαγή ${this.txId} είναι READ ONLY.`,
      );
    }
    this.engine.writeForTx(this.txId, key, null);
  }

  /** Επιχειρεί δέσμευση (COMMIT) με έλεγχο First-Committer-Wins & SSI Dangerous Structures */
  commit(): number {
    this.assertActive();
    try {
      const cts = this.engine.commitTx(this.txId);
      this.status = "COMMITTED";
      return cts;
    } catch (err) {
      this.status = "ABORTED";
      throw err;
    }
  }

  /** Εκτελεί ρητή ακύρωση (ROLLBACK / ABORT) */
  abort(): void {
    if (this.status === "ACTIVE") {
      this.status = "ABORTED";
      this.engine.abortTx(this.txId);
    }
  }

  private assertActive(): void {
    if (this.status !== "ACTIVE") {
      throw new Error(
        `Η συναλλαγή ${this.txId} έχει ήδη ολοκληρωθεί (${this.status}).`,
      );
    }
  }
}

export class SsiDatabaseEngine {
  private nextTxId = 1;
  private clockTs = 1;

  // MVCC αλυσίδες εκδόσεων ανά κλειδί (νεότερες εκδόσεις πρώτες ή στο τέλος)
  private readonly chains = new Map<string, RowVersion<any>[]>();
  private readonly txs = new Map<number, SsiTransactionState>();

  private readonly metrics: SsiMetrics = {
    totalTransactions: 0,
    committedCount: 0,
    abortedWriteSkewCount: 0,
    abortedFirstCommitterWinsCount: 0,
    readOnlyFastPathCount: 0,
  };

  /** Αρχικοποιεί αρχική κατάσταση βάσης (committed στο ts = 0) */
  seedInitialData(entries: Record<string, any>): void {
    for (const [key, val] of Object.entries(entries)) {
      this.chains.set(key, [
        {
          value: structuredClone(val),
          createdByTx: 0,
          beginTs: 0,
          endTs: Infinity,
        },
      ]);
    }
  }

  beginTransaction(options?: { readOnly?: boolean }): SsiTransaction {
    const readOnly = options?.readOnly ?? false;
    const txId = this.nextTxId++;
    const startTs = this.clockTs;

    const state: SsiTransactionState = {
      txId,
      startTs,
      commitTs: Infinity,
      status: "ACTIVE",
      readOnly,
      readKeys: new Set(),
      writeSet: new Map(),
      outRwTo: new Set(),
      inRwFrom: new Set(),
    };

    this.txs.set(txId, state);
    this.metrics.totalTransactions++;
    if (readOnly) {
      this.metrics.readOnlyFastPathCount++;
    }

    return new SsiTransaction(txId, startTs, readOnly, this);
  }

  /**
   * Βοηθητικός εκτελεστής με αυτόματο retry σε `SerializationFailureError`
   * (το τυπικό μοτίβο εφαρμογής πάνω σε SERIALIZABLE βάση).
   */
  executeSerializable<R>(
    fn: (tx: SsiTransaction) => R,
    options?: { readOnly?: boolean; maxRetries?: number },
  ): { result: R; attempts: number } {
    const maxRetries = options?.maxRetries ?? 10;
    let attempts = 0;

    while (true) {
      attempts++;
      const tx = this.beginTransaction({ readOnly: options?.readOnly });
      try {
        const res = fn(tx);
        if (tx.currentStatus === "ACTIVE") {
          tx.commit();
        }
        return { result: res, attempts };
      } catch (err) {
        if (
          err instanceof SerializationFailureError &&
          attempts <= maxRetries
        ) {
          continue;
        }
        throw err;
      }
    }
  }

  private visibleVersionAt(
    chain: RowVersion<any>[],
    snapTs: number,
  ): RowVersion<any> | null {
    for (let i = chain.length - 1; i >= 0; i--) {
      const v = chain[i];
      if (v.beginTs <= snapTs && snapTs < v.endTs) {
        return v;
      }
    }
    return null;
  }

  readForTx<T>(txId: number, key: string): T | null {
    const st = this.txs.get(txId)!;

    // 1. Αν η ίδια η συναλλαγή έχει ήδη γράψει το κλειδί, βλέπει τη δική της αλλαγή (Read-Your-Own-Writes)
    if (!st.readOnly && st.writeSet.has(key)) {
      const own = st.writeSet.get(key);
      return own === null ? null : (structuredClone(own) as T);
    }

    // 2. Καταγραφή SIREAD για μη read-only συναλλαγές
    if (!st.readOnly) {
      st.readKeys.add(key);
    }

    const chain = this.chains.get(key);
    if (!chain) return null;

    const ver = this.visibleVersionAt(chain, st.startTs);

    // 3. Έλεγχος αν άλλη συναλλαγή W2 έχει ήδη κάνει COMMIT έκδοση αυτού του κλειδιού
    //    μετά το startTs της `st` (ή έχει δημιουργήσει νεότερη έκδοση):
    //    Τότε `st -rw-> W2` (η `st` διάβασε παλιότερο snapshot απ' ό,τι παρήγαγε η `W2`)!
    if (!st.readOnly) {
      for (const v of chain) {
        if (
          v.createdByTx !== 0 &&
          v.createdByTx !== txId &&
          v.beginTs > st.startTs
        ) {
          this.recordRwEdge(txId, v.createdByTx);
        }
      }
    }

    if (!ver || ver.value === null) return null;
    return structuredClone(ver.value) as T;
  }

  scanAllForTx<T>(txId: number): Array<{ key: string; value: T }> {
    const st = this.txs.get(txId)!;
    const out: Array<{ key: string; value: T }> = [];

    for (const [key, chain] of this.chains.entries()) {
      if (!st.readOnly) {
        st.readKeys.add(key);
        for (const v of chain) {
          if (
            v.createdByTx !== 0 &&
            v.createdByTx !== txId &&
            v.beginTs > st.startTs
          ) {
            this.recordRwEdge(txId, v.createdByTx);
          }
        }
      }

      if (!st.readOnly && st.writeSet.has(key)) {
        const own = st.writeSet.get(key);
        if (own !== null) {
          out.push({ key, value: structuredClone(own) as T });
        }
        continue;
      }

      const ver = this.visibleVersionAt(chain, st.startTs);
      if (ver && ver.value !== null) {
        out.push({ key, value: structuredClone(ver.value) as T });
      }
    }

    return out;
  }

  writeForTx(txId: number, key: string, value: any): void {
    const st = this.txs.get(txId)!;
    st.writeSet.set(key, value === null ? null : structuredClone(value));
  }

  private recordRwEdge(readerTxId: number, writerTxId: number): void {
    if (readerTxId === writerTxId) return;
    const reader = this.txs.get(readerTxId);
    const writer = this.txs.get(writerTxId);
    if (!reader || !writer) return;
    if (reader.status === "ABORTED" || writer.status === "ABORTED") return;

    reader.outRwTo.add(writerTxId);
    writer.inRwFrom.add(readerTxId);
  }

  /**
   * Ελέγχει αν η συναλλαγή `txId` συμμετέχει σε Dangerous Structure:
   * Υπάρχει συναλλαγή `T_mid` με `txId -rw-> T_mid` και `T_mid -rw-> T_end`
   * (όπου τουλάχιστον μία από τις συνδεόμενες συναλλαγές δεν έχει ακόμα τερματίσει με ABORT,
   * και η αλυσίδα δεν έχει ήδη σπάσει λόγω ακυρωμένου κόμβου).
   */
  private hasDangerousStructure(st: SsiTransactionState): {
    dangerous: boolean;
    detail: string;
  } {
    for (const midId of st.outRwTo) {
      const mid = this.txs.get(midId);
      if (!mid || mid.status === "ABORTED") continue;

      // Άμεσος κύκλος 2-συναλλαγών (T1 -rw-> T2 και T2 -rw-> T1)
      if (mid.outRwTo.has(st.txId)) {
        return {
          dangerous: true,
          detail: `2-cycle rw-antidependency: Tx${st.txId} <-> Tx${midId}`,
        };
      }

      // Κλασικό Write Skew μοτίβο: Tx_reader -rw-> T_writer_1 -rw-> T_writer_2 (όπου T_writer_1 είναι άλλη συναλλαγή)
      for (const nextId of mid.outRwTo) {
        if (nextId === st.txId) continue;
        const nextTx = this.txs.get(nextId);
        if (!nextTx || nextTx.status === "ABORTED") continue;

        // Αν η παρούσα συναλλαγή `st` έχει ήδη `inRwFrom` από κάποιον ή είναι η ίδια μέρος του κύκλου
        if (st.inRwFrom.size > 0 || nextTx.outRwTo.has(st.txId)) {
          return {
            dangerous: true,
            detail: `Dangerous rw-chain: Tx${st.txId} -rw-> Tx${midId} -rw-> Tx${nextId}`,
          };
        }
      }
    }

    // Έλεγχος αντίστροφης κατεύθυνσης: αν άλλη συναλλαγή `R` έχει `R -rw-> st` και `st -rw-> W`
    // (δηλαδή η `st` είναι ο ενδιάμεσος κόμβος σε `R -rw-> st -rw-> W`!)
    if (st.inRwFrom.size > 0 && st.outRwTo.size > 0) {
      for (const rId of st.inRwFrom) {
        const rTx = this.txs.get(rId);
        if (!rTx || rTx.status === "ABORTED") continue;
        for (const wId of st.outRwTo) {
          const wTx = this.txs.get(wId);
          if (!wTx || wTx.status === "ABORTED") continue;
          if (rId !== wId) {
            return {
              dangerous: true,
              detail: `Pivot rw-structure: Tx${rId} -rw-> Tx${st.txId} -rw-> Tx${wId}`,
            };
          }
        }
      }
    }

    return { dangerous: false, detail: "" };
  }

  commitTx(txId: number): number {
    const st = this.txs.get(txId)!;
    if (st.status !== "ACTIVE") {
      throw new Error(`Η συναλλαγή ${txId} δεν είναι ACTIVE.`);
    }

    // 1. First-Committer-Wins (SI write-write conflict check)
    for (const key of st.writeSet.keys()) {
      const chain = this.chains.get(key);
      if (!chain) continue;
      for (const v of chain) {
        if (v.createdByTx !== txId && v.beginTs > st.startTs) {
          st.status = "ABORTED";
          this.cleanupEdgesOf(txId);
          this.metrics.abortedFirstCommitterWinsCount++;
          throw new SerializationFailureError(
            txId,
            `Write-write conflict στο κλειδί "${key}" (τροποποιήθηκε από Tx${v.createdByTx} στο ts=${v.beginTs} > startTs=${st.startTs}).`,
          );
        }
      }
    }

    // 2. Καταγραφή rw-antidependencies για επικαλυπτόμενες συναλλαγές:
    //    (α) st -rw-> other: η `st` διάβασε κλειδί που έγραψε η `other`
    //    (β) other -rw-> st: η `other` (παράλληλη) διάβασε κλειδί που τώρα γράφει η `st`
    const tentativeCommitTs = this.clockTs;
    for (const [otherId, other] of this.txs.entries()) {
      if (otherId === txId || other.status === "ABORTED" || other.readOnly)
        continue;

      const overlaps =
        other.status === "ACTIVE" ||
        (other.commitTs > st.startTs && other.startTs < tentativeCommitTs);
      if (!overlaps) continue;

      for (const wKey of other.writeSet.keys()) {
        if (st.readKeys.has(wKey)) {
          this.recordRwEdge(txId, otherId);
        }
      }

      for (const myKey of st.writeSet.keys()) {
        if (other.readKeys.has(myKey)) {
          this.recordRwEdge(otherId, txId);
        }
      }
    }

    // 3. SSI Dangerous Structure Check
    const danger = this.hasDangerousStructure(st);
    if (danger.dangerous) {
      st.status = "ABORTED";
      this.cleanupEdgesOf(txId);
      this.metrics.abortedWriteSkewCount++;
      throw new SerializationFailureError(
        txId,
        `Αποτροπή Write Skew (${danger.detail}).`,
      );
    }

    // 4. Επιτυχές Commit στο επόμενο timestamp
    const commitTs = this.clockTs++;
    st.commitTs = commitTs;
    st.status = "COMMITTED";

    for (const [key, newVal] of st.writeSet.entries()) {
      let chain = this.chains.get(key);
      if (!chain) {
        chain = [];
        this.chains.set(key, chain);
      }

      // Κλείνουμε την προηγούμενη ζωντανή έκδοση στο `commitTs`
      for (let i = chain.length - 1; i >= 0; i--) {
        if (chain[i].endTs === Infinity) {
          chain[i].endTs = commitTs;
          break;
        }
      }

      chain.push({
        value: newVal === null ? null : structuredClone(newVal),
        createdByTx: txId,
        beginTs: commitTs,
        endTs: Infinity,
      });
    }

    this.metrics.committedCount++;
    return commitTs;
  }

  abortTx(txId: number): void {
    const st = this.txs.get(txId);
    if (!st || st.status !== "ACTIVE") return;
    st.status = "ABORTED";
    this.cleanupEdgesOf(txId);
  }

  private cleanupEdgesOf(txId: number): void {
    const st = this.txs.get(txId);
    if (!st) return;
    for (const targetId of st.outRwTo) {
      this.txs.get(targetId)?.inRwFrom.delete(txId);
    }
    for (const srcId of st.inRwFrom) {
      this.txs.get(srcId)?.outRwTo.delete(txId);
    }
    st.outRwTo.clear();
    st.inRwFrom.clear();
  }

  /** Επιστρέφει την τρέχουσα δεσμευμένη κατάσταση όλων των κλειδιών */
  getCommittedState<T>(): Record<string, T> {
    const out: Record<string, T> = {};
    for (const [key, chain] of this.chains.entries()) {
      for (let i = chain.length - 1; i >= 0; i--) {
        if (chain[i].endTs === Infinity) {
          if (chain[i].value !== null) {
            out[key] = structuredClone(chain[i].value) as T;
          }
          break;
        }
      }
    }
    return out;
  }

  getMetrics(): SsiMetrics {
    return { ...this.metrics };
  }
}
