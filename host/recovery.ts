import {
  open,
  readFile,
  writeFile,
  mkdir,
  appendFile,
  type FileHandle,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

export type WalRecordType = "BEGIN" | "UPDATE" | "COMMIT" | "ABORT";

export interface WalRecord {
  lsn: number; // Log Sequence Number (αύξων αριθμός)
  txId: string;
  type: WalRecordType;
  key?: string;
  beforeValue?: string | null; // Παλιά τιμή (για UNDO)
  afterValue?: string | null; // Νέα τιμή (για REDO)
}

export interface RecoveryReport {
  totalLogRecords: number;
  corruptedTailLines: number;
  committedTxs: string[];
  abortedTxs: string[];
  redoApplied: number;
  undoApplied: number;
}

function checksum(payload: string): string {
  return createHash("sha256").update(payload).digest("hex").slice(0, 8);
}

/**
 * Εκπαιδευτική βάση δεδομένων με Write-Ahead Log (WAL) και ARIES Recovery (Analysis -> Redo -> Undo).
 */
export class RecoverableDB {
  private readonly dir: string;
  private readonly walPath: string;
  private readonly dataPath: string;

  private walFh: FileHandle | null = null;
  private data = new Map<string, string>();
  private lsn = 0;

  constructor(dir: string) {
    this.dir = dir;
    this.walPath = join(dir, "wal.log");
    this.dataPath = join(dir, "data.json");
  }

  /** Άνοιγμα βάσης + αυτόματη εκτέλεση ARIES Recovery αν υπάρχει WAL */
  async open(): Promise<RecoveryReport> {
    await mkdir(this.dir, { recursive: true });

    // 1. Φόρτωση τελευταίου αποθηκευμένου snapshot (Data File) από τον δίσκο
    try {
      const raw = await readFile(this.dataPath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, string>;
      this.data = new Map(Object.entries(parsed));
    } catch {
      this.data = new Map();
    }

    // 2. Εκτέλεση ARIES Recovery (Analysis -> Redo -> Undo) πάνω στο WAL
    const report = await this.recover();

    // 3. Άνοιγμα του WAL σε append mode για νέες εγγραφές
    this.walFh = await open(this.walPath, "a+");
    return report;
  }

  /** Γράφει ένα WAL record με checksum (fsync πριν επιστρέψει) */
  private async appendWal(rec: Omit<WalRecord, "lsn">): Promise<WalRecord> {
    if (!this.walFh) throw new Error("Η βάση δεν είναι ανοιχτή!");
    const fullRec: WalRecord = { lsn: ++this.lsn, ...rec };
    const payload = JSON.stringify(fullRec);
    const line = `${checksum(payload)}|${payload}\n`;
    await this.walFh.write(line);
    await this.walFh.datasync(); // Εγγύηση ότι το WAL έφτασε στον δίσκο (Write-Ahead!)
    return fullRec;
  }

  async beginTx(txId: string): Promise<void> {
    await this.appendWal({ txId, type: "BEGIN" });
  }

  /**
   * Ενημέρωση κλειδιού μέσα σε συναλλαγή:
   * - Γράφει ΠΡΩΤΑ το beforeValue & afterValue στο WAL.
   * - Ενημερώνει τη RAM (και προαιρετικά κάνει flush στον δίσκο για να δοκιμάσουμε Steal/Undo).
   */
  async update(
    txId: string,
    key: string,
    newValue: string,
    forceStealFlush = false,
  ): Promise<void> {
    const oldValue = this.data.get(key) ?? null;
    await this.appendWal({
      txId,
      type: "UPDATE",
      key,
      beforeValue: oldValue,
      afterValue: newValue,
    });

    this.data.set(key, newValue);

    // Steal Policy simulation: η dirty σελίδα της uncommitted tx γράφτηκε πρόωρα στον δίσκο!
    if (forceStealFlush) {
      await this.flushDataFile();
    }
  }

  async commitTx(txId: string): Promise<void> {
    await this.appendWal({ txId, type: "COMMIT" });
    // Σημείωση: ΔΕΝ κάνουμε υποχρεωτικά flush το data.json εδώ (No-Force policy).
    // Αν πέσει το ρεύμα τώρα, το REDO θα ανακτήσει τη συναλλαγή από το WAL!
  }

  async abortTx(txId: string): Promise<void> {
    await this.appendWal({ txId, type: "ABORT" });
  }

  get(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  /** Checkpoint: γράφει τη RAM στο data.json */
  async flushDataFile(): Promise<void> {
    const obj = Object.fromEntries(this.data.entries());
    await writeFile(this.dataPath, JSON.stringify(obj, null, 2), "utf8");
  }

  /**
   * Προσομοίωση απότομου Crash (διακοπή ρεύματος / SIGKILL):
   * Χάνονται όλα τα δεδομένα στη RAM χωρίς flush στο data.json!
   */
  async simulateCrash(): Promise<void> {
    if (this.walFh) {
      await this.walFh.close();
      this.walFh = null;
    }
    this.data.clear();
  }

  /** Προσομοίωση Torn Write (μισογραμμένη γραμμή στο τέλος του WAL λόγω crash) */
  async injectCorruptedWalTail(garbage: string): Promise<void> {
    await appendFile(this.walPath, garbage, "utf8");
  }

  /**
   * ARIES Recovery Algorithm (Analysis -> Redo -> Undo)
   */
  private async recover(): Promise<RecoveryReport> {
    const report: RecoveryReport = {
      totalLogRecords: 0,
      corruptedTailLines: 0,
      committedTxs: [],
      abortedTxs: [],
      redoApplied: 0,
      undoApplied: 0,
    };

    let rawWal = "";
    try {
      rawWal = await readFile(this.walPath, "utf8");
    } catch {
      return report; // Δεν υπάρχει ακόμα WAL
    }

    const lines = rawWal.split("\n").filter((l) => l.length > 0);
    const validRecords: WalRecord[] = [];

    // ----------------------------------------------------------------
    // ΦΑΣΗ 1: ANALYSIS (Έλεγχος ακεραιότητας checksum + ταξινόμηση Txs)
    // ----------------------------------------------------------------
    const txStatus = new Map<string, "ACTIVE" | "COMMITTED" | "ABORTED">();

    for (const line of lines) {
      const sep = line.indexOf("|");
      if (sep === -1) {
        report.corruptedTailLines++;
        continue;
      }
      const expectedSum = line.slice(0, sep);
      const payload = line.slice(sep + 1);

      if (checksum(payload) !== expectedSum) {
        report.corruptedTailLines++;
        continue; // Torn write ή corrupted εγγραφή -> αγνοείται με ασφάλεια!
      }

      const rec = JSON.parse(payload) as WalRecord;
      validRecords.push(rec);
      this.lsn = Math.max(this.lsn, rec.lsn);

      if (rec.type === "BEGIN") txStatus.set(rec.txId, "ACTIVE");
      if (rec.type === "COMMIT") txStatus.set(rec.txId, "COMMITTED");
      if (rec.type === "ABORT") txStatus.set(rec.txId, "ABORTED");
    }

    report.totalLogRecords = validRecords.length;

    const committedSet = new Set<string>();
    const uncommittedSet = new Set<string>();

    for (const [txId, status] of txStatus.entries()) {
      if (status === "COMMITTED") {
        committedSet.add(txId);
        report.committedTxs.push(txId);
      } else {
        uncommittedSet.add(txId);
        report.abortedTxs.push(txId);
      }
    }

    // ----------------------------------------------------------------
    // ΦΑΣΗ 2: REDO (Επανάληψη όλων των COMMITTED updates με σειρά LSN)
    // ----------------------------------------------------------------
    for (const rec of validRecords) {
      if (
        rec.type === "UPDATE" &&
        committedSet.has(rec.txId) &&
        rec.key !== undefined
      ) {
        if (rec.afterValue === null || rec.afterValue === undefined) {
          this.data.delete(rec.key);
        } else {
          this.data.set(rec.key, rec.afterValue);
        }
        report.redoApplied++;
      }
    }

    // ----------------------------------------------------------------
    // ΦΑΣΗ 3: UNDO (Αναίρεση όλων των UNCOMMITTED updates ανάποδα!)
    // ----------------------------------------------------------------
    for (let i = validRecords.length - 1; i >= 0; i--) {
      const rec = validRecords[i];
      if (
        rec.type === "UPDATE" &&
        uncommittedSet.has(rec.txId) &&
        rec.key !== undefined
      ) {
        if (rec.beforeValue === null || rec.beforeValue === undefined) {
          this.data.delete(rec.key);
        } else {
          this.data.set(rec.key, rec.beforeValue);
        }
        report.undoApplied++;
      }
    }

    // Επαναφορά καθαρού state στον δίσκο μετά την ανάκτηση
    if (report.redoApplied > 0 || report.undoApplied > 0) {
      await this.flushDataFile();
    }

    return report;
  }

  async close(): Promise<void> {
    await this.flushDataFile();
    if (this.walFh) {
      await this.walFh.close();
      this.walFh = null;
    }
  }
}
