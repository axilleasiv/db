import {
  open,
  mkdir,
  readdir,
  unlink,
  readFile,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { encodeRecord, decodeHeader, verifyRecord } from "../build/release.js";

const HEADER_SIZE = 13;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Πλέον το Index κρατά και σε ποιο segment (fileId) βρίσκεται η εγγραφή
interface IndexEntry {
  fileId: number;
  offset: number;
  size: number;
}

export class BitcaskDB {
  private dir: string;
  private maxSegmentSize: number;
  private activeFileId = 1;
  private activeFh: FileHandle | null = null;
  private writeOffset = 0;
  private index = new Map<string, IndexEntry>();

  constructor(dir = "bitcask-data", maxSegmentSize = 128) {
    this.dir = dir;
    this.maxSegmentSize = maxSegmentSize; // Μικρό όριο (128B) για εκπαιδευτική δοκιμή
  }

  private walPath(fileId: number): string {
    return join(this.dir, `${String(fileId).padStart(4, "0")}.wal`);
  }

  private hintPath(fileId: number): string {
    return join(this.dir, `${String(fileId).padStart(4, "0")}.hint`);
  }

  /**
   * Ανοίγει τον φάκελο, φορτώνει όλα τα segments με τη σειρά (χρησιμοποιώντας Hint Files αν υπάρχουν)
   * και ετοιμάζει το ενεργό segment για νέες εγγραφές.
   */
  async open(): Promise<void> {
    await mkdir(this.dir, { recursive: true });

    const files = await readdir(this.dir);
    const walIds = files
      .filter((f) => f.endsWith(".wal"))
      .map((f) => parseInt(f.replace(".wal", ""), 10))
      .sort((a, b) => a - b);

    for (const fileId of walIds) {
      // Αν υπάρχει Hint File για αυτό το segment, το φορτώνουμε αστραπιαία!
      if (files.includes(`${String(fileId).padStart(4, "0")}.hint`)) {
        await this.loadFromHint(fileId);
      } else {
        await this.recoverFromWal(fileId);
      }
    }

    // Συνεχίζουμε από το τελευταίο segment (ή ξεκινάμε το 1 αν ο φάκελος είναι άδειος)
    this.activeFileId = walIds.length > 0 ? walIds[walIds.length - 1] : 1;
    this.activeFh = await open(this.walPath(this.activeFileId), "a+");
    const stats = await this.activeFh.stat();
    this.writeOffset = stats.size;
  }

  /** Γρήγορη φόρτωση index από Hint File (χωρίς ανάγνωση του .wal) */
  private async loadFromHint(fileId: number): Promise<void> {
    const raw = await readFile(this.hintPath(fileId), "utf-8");
    const entries: Array<[string, number, number]> = JSON.parse(raw);
    for (const [key, offset, size] of entries) {
      this.index.set(key, { fileId, offset, size });
    }
  }

  /** Πλήρης σάρωση ενός .wal αρχείου με έλεγχο CRC32 για κάθε εγγραφή */
  private async recoverFromWal(fileId: number): Promise<void> {
    const fh = await open(this.walPath(fileId), "r");
    const { size } = await fh.stat();
    let cursor = 0;
    const headerBuf = new Uint8Array(HEADER_SIZE);

    try {
      while (cursor + HEADER_SIZE <= size) {
        await fh.read(headerBuf, 0, HEADER_SIZE, cursor);
        const [, flags, keyLen, valLen] = decodeHeader(headerBuf);
        const recordSize = HEADER_SIZE + keyLen + valLen;

        // Αν το αρχείο κόπηκε απότομα (torn write), σταματάμε με ασφάλεια
        if (cursor + recordSize > size) {
          console.warn(
            `⚠️ Εντοπίστηκε ημιτελής εγγραφή στο segment ${fileId} (offset ${cursor})`,
          );
          break;
        }

        const recordBuf = new Uint8Array(recordSize);
        await fh.read(recordBuf, 0, recordSize, cursor);

        // Έλεγχος ακεραιότητας CRC32 μέσα στο Wasm
        if (!verifyRecord(recordBuf)) {
          throw new Error(
            `❌ Κατεστραμμένη εγγραφή (CRC mismatch) στο segment ${fileId}, offset ${cursor}`,
          );
        }

        const key = decoder.decode(
          recordBuf.subarray(HEADER_SIZE, HEADER_SIZE + keyLen),
        );
        if (flags === 1) {
          this.index.delete(key);
        } else {
          this.index.set(key, { fileId, offset: cursor, size: recordSize });
        }
        cursor += recordSize;
      }
    } finally {
      await fh.close();
    }
  }

  /** Κύλιση (rotation) σε νέο segment όταν γεμίσει το τρέχον */
  private async rotateIfNeeded(nextRecordSize: number): Promise<void> {
    if (this.writeOffset + nextRecordSize <= this.maxSegmentSize) return;

    await this.activeFh?.close();
    this.activeFileId++;
    this.activeFh = await open(this.walPath(this.activeFileId), "a+");
    this.writeOffset = 0;
  }

  async set(key: string, value: string): Promise<void> {
    if (!this.activeFh) throw new Error("Η βάση δεν είναι ανοιχτή.");

    const record = encodeRecord(
      encoder.encode(key),
      encoder.encode(value),
      false,
    );
    await this.rotateIfNeeded(record.length);

    const offset = this.writeOffset;
    await this.activeFh.write(record, 0, record.length, offset);
    await this.activeFh.sync();

    this.index.set(key, {
      fileId: this.activeFileId,
      offset,
      size: record.length,
    });
    this.writeOffset += record.length;
  }

  async get(key: string): Promise<string | null> {
    const entry = this.index.get(key);
    if (!entry) return null;

    const fh = await open(this.walPath(entry.fileId), "r");
    const recordBuf = new Uint8Array(entry.size);
    try {
      await fh.read(recordBuf, 0, entry.size, entry.offset);
    } finally {
      await fh.close();
    }

    // Επαλήθευση CRC32 κατά την ανάγνωση
    if (!verifyRecord(recordBuf)) {
      throw new Error(
        `❌ Εντοπίστηκε αλλοίωση δεδομένων (CRC error) για το κλειδί "${key}"`,
      );
    }

    const [, , keyLen, valLen] = decodeHeader(
      recordBuf.subarray(0, HEADER_SIZE),
    );
    const valStart = HEADER_SIZE + keyLen;
    return decoder.decode(recordBuf.subarray(valStart, valStart + valLen));
  }

  async delete(key: string): Promise<void> {
    if (!this.activeFh || !this.index.has(key)) return;

    const record = encodeRecord(encoder.encode(key), new Uint8Array(0), true);
    await this.rotateIfNeeded(record.length);

    await this.activeFh.write(record, 0, record.length, this.writeOffset);
    await this.activeFh.sync();

    this.writeOffset += record.length;
    this.index.delete(key);
  }

  /**
   * Compaction όλων των segments σε ένα νέο καθαρό segment + δημιουργία Hint File.
   */
  async compact(): Promise<void> {
    if (!this.activeFh) throw new Error("Η βάση δεν είναι ανοιχτή.");

    const oldFiles = await readdir(this.dir);
    const compactedId = this.activeFileId + 1;
    const compactedFh = await open(this.walPath(compactedId), "w+");

    const newIndex = new Map<string, IndexEntry>();
    const hintEntries: Array<[string, number, number]> = [];
    let newOffset = 0;

    for (const [key, entry] of this.index.entries()) {
      const srcFh = await open(this.walPath(entry.fileId), "r");
      const recordBuf = new Uint8Array(entry.size);
      await srcFh.read(recordBuf, 0, entry.size, entry.offset);
      await srcFh.close();

      await compactedFh.write(recordBuf, 0, recordBuf.length, newOffset);
      newIndex.set(key, {
        fileId: compactedId,
        offset: newOffset,
        size: recordBuf.length,
      });
      hintEntries.push([key, newOffset, recordBuf.length]);
      newOffset += recordBuf.length;
    }

    await compactedFh.sync();
    await compactedFh.close();

    // Εγγραφή του Hint File για αστραπιαία εκκίνηση στο μέλλον
    await writeFile(this.hintPath(compactedId), JSON.stringify(hintEntries));

    // Κλείσιμο και διαγραφή όλων των παλιών segments & hint files
    await this.activeFh.close();
    for (const f of oldFiles) {
      if (f.endsWith(".wal") || f.endsWith(".hint")) {
        await unlink(join(this.dir, f));
      }
    }

    // Το νέο segment γίνεται το ενεργό
    this.activeFileId = compactedId;
    this.activeFh = await open(this.walPath(compactedId), "a+");
    this.index = newIndex;
    this.writeOffset = newOffset;
  }

  async close(): Promise<void> {
    await this.activeFh?.close();
    this.activeFh = null;
  }
}
