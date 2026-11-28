import { LSMTreeDB } from "./lsm.ts";

// Ειδικός δείκτης για διαγραφές στο MVCC (ώστε παλαιότερα snapshots να βλέπουν ακόμα την παλιά τιμή)
const MVCC_TOMBSTONE = "__MVCC_TOMBSTONE__";

// Μετατρέπει έναν αριθμό έκδοσης σε 10-ψήφιο string (π.χ. 5 -> "0000000005")
// ώστε η αλφαβητική ταξινόμηση του LSM-Tree να ταυτίζεται με τη χρονική σειρά
function padVersion(version: number): string {
  return String(version).padStart(10, "0");
}

export class Transaction {
  readonly readVersion: number;
  private db: TransactionalDB;
  // Ιδιωτικό buffer εγγραφών: οι αλλαγές δεν φαίνονται σε άλλους μέχρι το commit()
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
   * Ανάγνωση στο Snapshot της συναλλαγής:
   * 1. Ελέγχει πρώτα το ιδιωτικό writeBuffer (Read-Your-Own-Writes).
   * 2. Αλλιώς διαβάζει τη νεότερη έκδοση του κλειδιού με version <= readVersion.
   */
  async get(key: string): Promise<string | null> {
    this.ensureOpen();

    if (this.writeBuffer.has(key)) {
      return this.writeBuffer.get(key) ?? null;
    }

    return this.db.readAtVersion(key, this.readVersion);
  }

  /** Προσωρινή εγγραφή στο ιδιωτικό buffer της συναλλαγής */
  set(key: string, value: string): void {
    this.ensureOpen();
    this.writeBuffer.set(key, value);
  }

  /** Προσωρινή διαγραφή στο ιδιωτικό buffer της συναλλαγής */
  delete(key: string): void {
    this.ensureOpen();
    this.writeBuffer.set(key, null);
  }

  /**
   * Commit (Ατομική επικύρωση):
   * Ελέγχει για Write-Write conflicts και γράφει όλες τις αλλαγές με νέο commitVersion.
   */
  async commit(): Promise<number> {
    this.ensureOpen();
    this.closed = true;

    // Αν η συναλλαγή έκανε μόνο αναγνώσεις, δεν χρειάζεται εγγραφή στον δίσκο
    if (this.writeBuffer.size === 0) {
      return this.readVersion;
    }

    return this.db.commitTransaction(this.readVersion, this.writeBuffer);
  }

  /**
   * Rollback (Ακύρωση):
   * Πετάει το ιδιωτικό buffer χωρίς να αγγίξει καθόλου το LSM-Tree στον δίσκο.
   */
  rollback(): void {
    this.ensureOpen();
    this.writeBuffer.clear();
    this.closed = true;
  }
}

export class TransactionalDB {
  private lsm: LSMTreeDB;
  private currentVersion = 0;
  // Κρατά το τελευταίο commitVersion ανά κλειδί για γρήγορο εντοπισμό Write-Write conflicts
  private lastCommitVersion = new Map<string, number>();

  constructor(dir = "tx-data", memTableLimit = 10) {
    this.lsm = new LSMTreeDB(dir, memTableLimit);
  }

  async init(): Promise<void> {
    await this.lsm.init();
  }

  /** Ξεκινά μια νέα συναλλαγή με Snapshot στην τρέχουσα έκδοση της βάσης */
  begin(): Transaction {
    return new Transaction(this, this.currentVersion);
  }

  /**
   * Διαβάζει την πιο πρόσφατη έκδοση ενός κλειδιού που είναι <= readVersion
   * αξιοποιώντας το range scan του LSM-Tree.
   */
  async readAtVersion(
    key: string,
    readVersion: number,
  ): Promise<string | null> {
    if (readVersion === 0) return null;

    const startKey = `${key}@${padVersion(1)}`;
    const endKey = `${key}@${padVersion(readVersion)}`;
    const versions = await this.lsm.scan(startKey, endKey);

    if (versions.length === 0) return null;

    // Το τελευταίο στοιχείο είναι η νεότερη έκδοση <= readVersion
    const [, latestValue] = versions[versions.length - 1];
    return latestValue === MVCC_TOMBSTONE ? null : latestValue;
  }

  /**
   * Επικυρώνει ατομικά μια συναλλαγή (First-Committer-Wins).
   */
  async commitTransaction(
    readVersion: number,
    writeBuffer: Map<string, string | null>,
  ): Promise<number> {
    // 1. Έλεγχος Write-Write Conflict:
    // Αν κάποια άλλη συναλλαγή άλλαξε ένα από τα κλειδιά μας ΑΦΟΥ ξεκινήσαμε, ακυρώνουμε!
    for (const key of writeBuffer.keys()) {
      const lastVer = this.lastCommitVersion.get(key) ?? 0;
      if (lastVer > readVersion) {
        throw new Error(
          `❌ Write-Write Conflict στο κλειδί "${key}" (τροποποιήθηκε στην έκδοση ${lastVer}, ενώ το snapshot σου ήταν στην ${readVersion}).`,
        );
      }
    }

    // 2. Ανάθεση νέου μοναδικού commitVersion
    const commitVersion = ++this.currentVersion;
    const suffix = `@${padVersion(commitVersion)}`;

    // 3. Εγγραφή όλων των αλλαγών στο LSM-Tree με το νέο version
    for (const [key, value] of writeBuffer.entries()) {
      const storedValue = value === null ? MVCC_TOMBSTONE : value;
      await this.lsm.set(`${key}${suffix}`, storedValue);
      this.lastCommitVersion.set(key, commitVersion);
    }

    return commitVersion;
  }

  async close(): Promise<void> {
    await this.lsm.close();
  }
}
