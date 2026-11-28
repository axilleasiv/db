// TypeScript Host: Storage Engine & Compaction
//
import { open, rename, type FileHandle } from "node:fs/promises";
import { encodeRecord, decodeHeader } from "../build/release.js";

const HEADER_SIZE = 9;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Κάθε εγγραφή στο Hash Index κρατά μόνο τη θέση (offset) και το συνολικό μέγεθος στον δίσκο
interface IndexEntry {
  offset: number;
  size: number;
}

export class BitcaskDB {
  private filePath: string;
  private fh: FileHandle | null = null;
  private writeOffset = 0; // Τρέχον τέλος αρχείου (append-only)
  private index = new Map<string, IndexEntry>();

  constructor(filePath = "data.wal") {
    this.filePath = filePath;
  }

  /**
   * Ανοίγει το αρχείο WAL και ανακατασκευάζει το Hash Index στη RAM (Crash Recovery).
   */
  async open(): Promise<void> {
    // "a+" ανοίγει για ανάγνωση/εγγραφή και δημιουργεί το αρχείο αν δεν υπάρχει
    this.fh = await open(this.filePath, "a+");
    const stats = await this.fh.stat();
    const fileSize = stats.size;

    let cursor = 0;
    const headerBuf = new Uint8Array(HEADER_SIZE);

    // Σάρωση του WAL από την αρχή μέχρι το τέλος
    while (cursor < fileSize) {
      await this.fh.read(headerBuf, 0, HEADER_SIZE, cursor);

      // Αποκωδικοποίηση της κεφαλίδας μέσω Wasm
      const [flags, keyLen, valLen] = decodeHeader(headerBuf);
      const recordSize = HEADER_SIZE + keyLen + valLen;

      // Διαβάζουμε μόνο το κλειδί (δεν χρειάζεται να φορτώσουμε τις τιμές στη RAM!)
      const keyBuf = new Uint8Array(keyLen);
      await this.fh.read(keyBuf, 0, keyLen, cursor + HEADER_SIZE);
      const key = decoder.decode(keyBuf);

      if (flags === 1) {
        // Tombstone: το κλειδί διαγράφηκε, το αφαιρούμε από το index
        this.index.delete(key);
      } else {
        // Ενημερώνουμε το index με το νεότερο offset στον δίσκο
        this.index.set(key, { offset: cursor, size: recordSize });
      }

      cursor += recordSize;
    }

    this.writeOffset = cursor;
  }

  /**
   * Προσθέτει ή ενημερώνει ένα ζεύγος key-value στο τέλος του αρχείου (O(1) σειριακή εγγραφή).
   */
  async set(key: string, value: string): Promise<void> {
    if (!this.fh) throw new Error("Η βάση δεν είναι ανοιχτή.");

    const keyBytes = encoder.encode(key);
    const valBytes = encoder.encode(value);

    // Κωδικοποίηση σε bytes μέσα στο Wasm
    const record = encodeRecord(keyBytes, valBytes, false);

    // Εγγραφή στο τέλος του αρχείου και fsync για εγγύηση ανθεκτικότητας
    const offset = this.writeOffset;
    await this.fh.write(record, 0, record.length, offset);
    await this.fh.sync();

    // Ενημέρωση του in-memory Hash Index
    this.index.set(key, { offset, size: record.length });
    this.writeOffset += record.length;
  }

  /**
   * Ανακτά την τιμή ενός κλειδιού με ένα μόνο disk seek (O(1)).
   */
  async get(key: string): Promise<string | null> {
    if (!this.fh) throw new Error("Η βάση δεν είναι ανοιχτή.");

    const entry = this.index.get(key);
    if (!entry) return null; // Το κλειδί δεν υπάρχει

    // Διαβάζουμε ακριβώς τα bytes της εγγραφής από το αποθηκευμένο offset
    const recordBuf = new Uint8Array(entry.size);
    await this.fh.read(recordBuf, 0, entry.size, entry.offset);

    const [, keyLen, valLen] = decodeHeader(recordBuf.subarray(0, HEADER_SIZE));
    const valStart = HEADER_SIZE + keyLen;
    const valBytes = recordBuf.subarray(valStart, valStart + valLen);

    return decoder.decode(valBytes);
  }

  /**
   * Διαγράφει ένα κλειδί γράφοντας ένα Tombstone record στο WAL.
   */
  async delete(key: string): Promise<void> {
    if (!this.fh) throw new Error("Η βάση δεν είναι ανοιχτή.");
    if (!this.index.has(key)) return;

    const keyBytes = encoder.encode(key);
    const emptyVal = new Uint8Array(0);

    // Tombstone εγγραφή (isTombstone = true)
    const record = encodeRecord(keyBytes, emptyVal, true);

    await this.fh.write(record, 0, record.length, this.writeOffset);
    await this.fh.sync();

    this.writeOffset += record.length;
    this.index.delete(key);
  }

  /**
   * Compaction: Καθαρίζει παλιές/διπλότυπες εγγραφές και tombstones,
   * γράφοντας μόνο τα ενεργά δεδομένα σε ένα νέο, μικρότερο αρχείο.
   */
  async compact(): Promise<void> {
    if (!this.fh) throw new Error("Η βάση δεν είναι ανοιχτή.");

    const tmpPath = `${this.filePath}.tmp`;
    const tmpFh = await open(tmpPath, "w+");
    const newIndex = new Map<string, IndexEntry>();
    let newOffset = 0;

    // Γράφουμε μόνο τις τρέχουσες, ενεργές εγγραφές του index
    for (const [key, entry] of this.index.entries()) {
      const recordBuf = new Uint8Array(entry.size);
      await this.fh.read(recordBuf, 0, entry.size, entry.offset);

      await tmpFh.write(recordBuf, 0, recordBuf.length, newOffset);
      newIndex.set(key, { offset: newOffset, size: recordBuf.length });
      newOffset += recordBuf.length;
    }

    await tmpFh.sync();
    await tmpFh.close();
    await this.fh.close();

    // Ατομική αντικατάσταση του παλιού αρχείου με το καθαρισμένο
    await rename(tmpPath, this.filePath);

    // Επαναφορά κατάστασης στο νέο αρχείο
    this.fh = await open(this.filePath, "a+");
    this.index = newIndex;
    this.writeOffset = newOffset;
  }

  async close(): Promise<void> {
    if (this.fh) {
      await this.fh.close();
      this.fh = null;
    }
  }

  /** Επιστρέφει το τρέχον μέγεθος του αρχείου σε bytes (χρήσιμο για έλεγχο του compaction) */
  getFileSize(): number {
    return this.writeOffset;
  }
}
