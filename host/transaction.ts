import { LSMTreeDB } from "./lsm.ts";

// Ειδικός δείκτης για διαγραφές στο MVCC
const MVCC_TOMBSTONE = "__MVCC_TOMBSTONE__";

function padVersion(version: number): string {
  return String(version).padStart(10, "0");
}

// Διαχωρίζει ένα MVCC κλειδί (π.χ. "user:1@0000000005") σε { baseKey, version }
function parseMvccKey(
  fullKey: string,
): { baseKey: string; version: number } | null {
  const idx = fullKey.lastIndexOf("@");
  if (idx === -1) return null;
  const baseKey = fullKey.slice(0, idx);
  const version = parseInt(fullKey.slice(idx + 1), 10);
  if (Number.isNaN(version)) return null;
  return { baseKey, version };
}

export class Transaction {
  readonly readVersion: number;
  private db: TransactionalDB;
  // Κλειδιά που διάβασε η συναλλαγή (για εντοπισμό Write Skew - Serializable Isolation)
  private readSet = new Set<string>();
  // Ιδιωτικό buffer εγγραφών
  private writeBuffer = new Map<string, string | null>();
  private closed = false;

  constructor(db: TransactionalDB, readVersion: number) {
    this.db = db;
    this.readVersion = readVersion;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error(
        "Η συναλλαγή έχει ήδη ολοκληρωθεί (committed ή rolled back).",
      );
    }
  }

  /**
   * Ανάγνωση στο Snapshot της συναλλαγής + καταγραφή στο readSet.
   */
  async get(key: string): Promise<string | null> {
    this.ensureOpen();
    this.readSet.add(key);

    if (this.writeBuffer.has(key)) {
      return this.writeBuffer.get(key) ?? null;
    }

    return this.db.readAtVersion(key, this.readVersion);
  }

  set(key: string, value: string): void {
    this.ensureOpen();
    this.writeBuffer.set(key, value);
  }

  delete(key: string): void {
    this.ensureOpen();
    this.writeBuffer.set(key, null);
  }

  /**
   * Commit με έλεγχο Write-Write Conflict & Write Skew (Serializable Isolation).
   */
  async commit(): Promise<number> {
    this.ensureOpen();
    this.closed = true;

    try {
      if (this.writeBuffer.size === 0) {
        return this.readVersion;
      }
      return await this.db.commitTransaction(
        this.readVersion,
        this.writeBuffer,
        this.readSet,
      );
    } finally {
      // Απελευθερώνουμε πάντα τη συναλλαγή (ακόμα και σε conflict) για να μην μπλοκάρει το GC
      this.db.releaseTransaction(this);
    }
  }

  rollback(): void {
    this.ensureOpen();
    this.writeBuffer.clear();
    this.readSet.clear();
    this.closed = true;
    this.db.releaseTransaction(this);
  }
}

export class TransactionalDB {
  private lsm: LSMTreeDB;
  private currentVersion = 0;
  private lastCommitVersion = new Map<string, number>();
  // Ενεργές συναλλαγές για τον υπολογισμό του Low Watermark στο MVCC GC
  private activeTxs = new Set<Transaction>();

  constructor(dir = "tx-data", memTableLimit = 10) {
    this.lsm = new LSMTreeDB(dir, memTableLimit);
  }

  /**
   * Εκκίνηση & Persistent Version Recovery:
   * Ανακτά το μέγιστο version της βάσης και το τελευταίο commitVersion ανά κλειδί από τον δίσκο.
   */
  async init(): Promise<void> {
    await this.lsm.init();

    const allEntries = await this.lsm.scan("", "\uffff");
    for (const [fullKey] of allEntries) {
      const parsed = parseMvccKey(fullKey);
      if (!parsed) continue;

      if (parsed.version > this.currentVersion) {
        this.currentVersion = parsed.version;
      }
      const prev = this.lastCommitVersion.get(parsed.baseKey) ?? 0;
      if (parsed.version > prev) {
        this.lastCommitVersion.set(parsed.baseKey, parsed.version);
      }
    }
  }

  getCurrentVersion(): number {
    return this.currentVersion;
  }

  /** Ξεκινά νέα συναλλαγή και την καταχωρεί στις ενεργές (για το GC watermark) */
  begin(): Transaction {
    const tx = new Transaction(this, this.currentVersion);
    this.activeTxs.add(tx);
    return tx;
  }

  /** Αφαιρεί μια ολοκληρωμένη συναλλαγή από τις ενεργές */
  releaseTransaction(tx: Transaction): void {
    this.activeTxs.delete(tx);
  }

  async readAtVersion(
    key: string,
    readVersion: number,
  ): Promise<string | null> {
    if (readVersion === 0) return null;

    const startKey = `${key}@${padVersion(1)}`;
    const endKey = `${key}@${padVersion(readVersion)}`;
    const versions = await this.lsm.scan(startKey, endKey);

    if (versions.length === 0) return null;

    const [, latestValue] = versions[versions.length - 1];
    return latestValue === MVCC_TOMBSTONE ? null : latestValue;
  }

  /**
   * Ατομική επικύρωση με:
   * 1. Έλεγχο Write-Write Conflict (First-Committer-Wins)
   * 2. Έλεγχο Read-Write Conflict / Write Skew (Serializable Isolation)
   */
  async commitTransaction(
    readVersion: number,
    writeBuffer: Map<string, string | null>,
    readSet: Set<string>,
  ): Promise<number> {
    // 1. Write-Write Conflict check
    for (const key of writeBuffer.keys()) {
      const lastVer = this.lastCommitVersion.get(key) ?? 0;
      if (lastVer > readVersion) {
        throw new Error(
          `❌ Write-Write Conflict στο κλειδί "${key}" (v${lastVer} > snapshot v${readVersion}).`,
        );
      }
    }

    // 2. Serializable Isolation check (Προστασία από Write Skew)
    // Αν κάποιο κλειδί που ΔΙΑΒΑΣΑΜΕ τροποποιήθηκε από άλλη συναλλαγή αφού ξεκινήσαμε, ακυρώνουμε!
    for (const key of readSet) {
      const lastVer = this.lastCommitVersion.get(key) ?? 0;
      if (lastVer > readVersion) {
        throw new Error(
          `❌ Serializable Conflict (Write Skew) στο κλειδί "${key}" (v${lastVer} > snapshot v${readVersion}).`,
        );
      }
    }

    // 3. Εγγραφή όλων των αλλαγών με νέο commitVersion
    const commitVersion = ++this.currentVersion;
    const suffix = `@${padVersion(commitVersion)}`;

    for (const [key, value] of writeBuffer.entries()) {
      const storedValue = value === null ? MVCC_TOMBSTONE : value;
      await this.lsm.set(`${key}${suffix}`, storedValue);
      this.lastCommitVersion.set(key, commitVersion);
    }

    return commitVersion;
  }

  /**
   * MVCC Garbage Collection (Low Watermark):
   * Διαγράφει παλιές εκδόσεις κλειδιών που δεν είναι πλέον ορατές από καμία ανοιχτή συναλλαγή.
   * Επιστρέφει τον αριθμό των παλιών εκδόσεων που καθαρίστηκαν.
   */
  async gc(): Promise<number> {
    // Υπολογισμός Low Watermark: το μικρότερο readVersion μεταξύ των ενεργών συναλλαγών
    let watermark = this.currentVersion;
    for (const tx of this.activeTxs) {
      if (tx.readVersion < watermark) {
        watermark = tx.readVersion;
      }
    }

    // Ομαδοποίηση όλων των εκδόσεων ανά baseKey
    const allEntries = await this.lsm.scan("", "\uffff");
    const byKey = new Map<
      string,
      Array<{ fullKey: string; version: number }>
    >();

    for (const [fullKey] of allEntries) {
      const parsed = parseMvccKey(fullKey);
      if (!parsed) continue;
      const list = byKey.get(parsed.baseKey) ?? [];
      list.push({ fullKey, version: parsed.version });
      byKey.set(parsed.baseKey, list);
    }

    let deletedCount = 0;

    for (const versions of byKey.values()) {
      // Ταξινόμηση από την παλαιότερη στην νεότερη έκδοση
      versions.sort((a, b) => a.version - b.version);

      // Βρίσκουμε τη νεότερη έκδοση που είναι <= watermark (αυτή ΠΡΕΠΕΙ να κρατηθεί!)
      let keepVersion = -1;
      for (const item of versions) {
        if (item.version <= watermark) {
          keepVersion = item.version;
        }
      }

      // Οτιδήποτε είναι αυστηρά παλαιότερο από το keepVersion είναι πλέον άχρηστο
      for (const item of versions) {
        if (item.version < keepVersion) {
          await this.lsm.delete(item.fullKey);
          deletedCount++;
        }
      }
    }

    // Flush + Compaction ώστε οι διαγραμμένες εκδόσεις να σβηστούν φυσικά από τον δίσκο
    if (deletedCount > 0) {
      await this.lsm.flush();
      await this.lsm.compact();
    }

    return deletedCount;
  }

  async close(): Promise<void> {
    await this.lsm.close();
  }
}
