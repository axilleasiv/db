import {
  open,
  mkdir,
  readdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import {
  encodeRecord,
  decodeHeader,
  verifyRecord,
  bloomAdd,
  bloomMayContain,
} from "../build/release.js";

const HEADER_SIZE = 13; // 4B (crc32) + 1B (flags) + 4B (keyLen) + 4B (valLen)
const BLOOM_BYTES = 64; // 512 bits ανά SSTable
const BLOOM_HASHES = 3; // 3 hash συναρτήσεις
const SPARSE_STEP = 3; // Κρατάμε στο Sparse Index 1 ανά 3 κλειδιά

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Μεταδεδομένα ενός SSTable στον δίσκο
interface SSTableMeta {
  id: number;
  filePath: string;
  bloom: Uint8Array;
  sparseIndex: Array<{ key: string; offset: number }>;
}

export class LSMTreeDB {
  private dir: string;
  private memTableLimit: number;
  // null τιμή στο MemTable σημαίνει Tombstone (διαγραφή)
  private memTable = new Map<string, string | null>();
  private sstables: SSTableMeta[] = []; // Παλαιότερο στην αρχή, νεότερο στο τέλος
  private tableCounter = 0;

  // Write-Ahead Log (WAL) για προστασία του MemTable σε περίπτωση crash
  private walPath: string;
  private walFh: FileHandle | null = null;
  private walOffset = 0;

  constructor(dir = "lsm-data", memTableLimit = 5) {
    this.dir = dir;
    this.memTableLimit = memTableLimit;
    this.walPath = join(this.dir, "memtable.wal");
  }

  /**
   * Εκκίνηση & Recovery:
   * 1. Εντοπίζει όλα τα υπάρχοντα SSTables στον δίσκο και ανακατασκευάζει Bloom Filters + Sparse Indexes.
   * 2. Αναπαράγει το memtable.wal για να ανακτήσει εγγραφές που δεν είχαν γίνει ακόμα flush.
   */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });

    // 1. Φόρτωση υπαρχόντων SSTables με αύξουσα σειρά (παλαιότερο -> νεότερο)
    const files = await readdir(this.dir);
    const sstableIds = files
      .filter((f) => /^sstable-\d+\.db$/.test(f))
      .map((f) => parseInt(f.replace("sstable-", "").replace(".db", ""), 10))
      .sort((a, b) => a - b);

    this.sstables = [];
    for (const id of sstableIds) {
      const filePath = join(this.dir, `sstable-${id}.db`);
      const meta = await this.loadSSTableMeta(id, filePath);
      this.sstables.push(meta);
      if (id > this.tableCounter) this.tableCounter = id;
    }

    // 2. Άνοιγμα και Recovery του MemTable WAL
    this.walFh = await open(this.walPath, "a+");
    await this.recoverMemTableFromWal();
  }

  /**
   * Σαρώνει ένα SSTable στον δίσκο για να ξαναχτίσει το Bloom Filter και το Sparse Index του.
   */
  private async loadSSTableMeta(
    id: number,
    filePath: string,
  ): Promise<SSTableMeta> {
    const fh = await open(filePath, "r");
    const { size } = await fh.stat();
    let bloom: Uint8Array = new Uint8Array(BLOOM_BYTES);
    const sparseIndex: Array<{ key: string; offset: number }> = [];

    let cursor = 0;
    let index = 0;
    const headerBuf = new Uint8Array(HEADER_SIZE);

    try {
      while (cursor + HEADER_SIZE <= size) {
        await fh.read(headerBuf, 0, HEADER_SIZE, cursor);
        const [, , keyLen, valLen] = decodeHeader(headerBuf);
        const recordSize = HEADER_SIZE + keyLen + valLen;

        const recordBuf = new Uint8Array(recordSize);
        await fh.read(recordBuf, 0, recordSize, cursor);

        // Έλεγχος ακεραιότητας CRC32 μέσα στο Wasm
        if (!verifyRecord(recordBuf)) {
          throw new Error(
            `❌ Κατεστραμμένη εγγραφή στο ${filePath} (offset ${cursor})`,
          );
        }

        const keyBytes = recordBuf.subarray(HEADER_SIZE, HEADER_SIZE + keyLen);
        bloom = bloomAdd(bloom, keyBytes, BLOOM_HASHES);

        if (index % SPARSE_STEP === 0) {
          sparseIndex.push({ key: decoder.decode(keyBytes), offset: cursor });
        }

        cursor += recordSize;
        index++;
      }
    } finally {
      await fh.close();
    }

    return { id, filePath, bloom, sparseIndex };
  }

  /**
   * Αναπαράγει το memtable.wal κατά την εκκίνηση για ανάκτηση δεδομένων μετά από crash.
   */
  private async recoverMemTableFromWal(): Promise<void> {
    if (!this.walFh) return;
    const { size } = await this.walFh.stat();
    let cursor = 0;
    const headerBuf = new Uint8Array(HEADER_SIZE);

    while (cursor + HEADER_SIZE <= size) {
      await this.walFh.read(headerBuf, 0, HEADER_SIZE, cursor);
      const [, flags, keyLen, valLen] = decodeHeader(headerBuf);
      const recordSize = HEADER_SIZE + keyLen + valLen;

      // Αν η τελευταία εγγραφή κόπηκε στη μέση (torn write), σταματάμε με ασφάλεια
      if (cursor + recordSize > size) {
        console.warn(
          `⚠️ Εντοπίστηκε ημιτελής εγγραφή στο memtable.wal (offset ${cursor})`,
        );
        break;
      }

      const recordBuf = new Uint8Array(recordSize);
      await this.walFh.read(recordBuf, 0, recordSize, cursor);

      if (!verifyRecord(recordBuf)) {
        console.warn(
          `⚠️ CRC mismatch στο memtable.wal (offset ${cursor}), διακοπή recovery.`,
        );
        break;
      }

      const key = decoder.decode(
        recordBuf.subarray(HEADER_SIZE, HEADER_SIZE + keyLen),
      );
      if (flags === 1) {
        this.memTable.set(key, null); // Tombstone
      } else {
        const valStart = HEADER_SIZE + keyLen;
        const val = decoder.decode(
          recordBuf.subarray(valStart, valStart + valLen),
        );
        this.memTable.set(key, val);
      }

      cursor += recordSize;
    }

    this.walOffset = cursor;
  }

  /**
   * Γράφει πρώτα στο WAL (με fsync) και έπειτα ενημερώνει το MemTable.
   */
  private async writeToWal(key: string, value: string | null): Promise<void> {
    if (!this.walFh)
      throw new Error("Η βάση δεν έχει αρχικοποιηθεί (κάλεσε init()).");

    const keyBytes = encoder.encode(key);
    const valBytes = value === null ? new Uint8Array(0) : encoder.encode(value);
    const record = encodeRecord(keyBytes, valBytes, value === null);

    await this.walFh.write(record, 0, record.length, this.walOffset);
    await this.walFh.sync();
    this.walOffset += record.length;
  }

  /**
   * Εγγραφή στο WAL + MemTable. Αν γεμίσει το MemTable, γίνεται αυτόματα flush σε SSTable.
   */
  async set(key: string, value: string): Promise<void> {
    await this.writeToWal(key, value);
    this.memTable.set(key, value);

    if (this.memTable.size >= this.memTableLimit) {
      await this.flush();
    }
  }

  /**
   * Διαγραφή: γράφει Tombstone στο WAL + MemTable.
   */
  async delete(key: string): Promise<void> {
    await this.writeToWal(key, null);
    this.memTable.set(key, null);

    if (this.memTable.size >= this.memTableLimit) {
      await this.flush();
    }
  }

  /**
   * Flush: Γράφει το MemTable ταξινομημένο σε νέο SSTable και αδειάζει το WAL.
   */
  async flush(): Promise<void> {
    if (this.memTable.size === 0) return;

    const sortedEntries = Array.from(this.memTable.entries()).sort(([a], [b]) =>
      a.localeCompare(b),
    );

    const meta = await this.writeSSTable(sortedEntries);
    this.sstables.push(meta);
    this.memTable.clear();

    // Εφόσον τα δεδομένα είναι πλέον ασφαλή στο SSTable, μηδενίζουμε το WAL
    if (this.walFh) {
      await this.walFh.truncate(0);
      await this.walFh.sync();
      this.walOffset = 0;
    }
  }

  /**
   * Βοηθητική συνάρτηση που γράφει μια ταξινομημένη λίστα εγγραφών σε νέο SSTable.
   */
  private async writeSSTable(
    sortedEntries: Array<[string, string | null]>,
  ): Promise<SSTableMeta> {
    const id = ++this.tableCounter;
    const filePath = join(this.dir, `sstable-${id}.db`);
    const fh = await open(filePath, "w");

    let bloom: Uint8Array = new Uint8Array(BLOOM_BYTES);
    const sparseIndex: Array<{ key: string; offset: number }> = [];
    let offset = 0;

    try {
      for (let i = 0; i < sortedEntries.length; i++) {
        const [key, val] = sortedEntries[i];
        const keyBytes = encoder.encode(key);
        const valBytes = val === null ? new Uint8Array(0) : encoder.encode(val);

        bloom = bloomAdd(bloom, keyBytes, BLOOM_HASHES);

        if (i % SPARSE_STEP === 0) {
          sparseIndex.push({ key, offset });
        }

        const record = encodeRecord(keyBytes, valBytes, val === null);
        await fh.write(record, 0, record.length, offset);
        offset += record.length;
      }
      await fh.sync();
    } finally {
      await fh.close();
    }

    return { id, filePath, bloom, sparseIndex };
  }

  /**
   * Ανάγνωση: MemTable -> SSTables (από το νεότερο προς το παλαιότερο).
   */
  async get(key: string): Promise<string | null> {
    if (this.memTable.has(key)) {
      return this.memTable.get(key) ?? null;
    }

    const keyBytes = encoder.encode(key);

    for (let i = this.sstables.length - 1; i >= 0; i--) {
      const table = this.sstables[i];

      // Γρήγορος έλεγχος με Bloom Filter (Wasm)
      if (!bloomMayContain(table.bloom, keyBytes, BLOOM_HASHES)) {
        continue;
      }

      const result = await this.searchSSTable(table, key);
      if (result.found) {
        return result.value;
      }
    }

    return null;
  }

  /**
   * Αναζήτηση κλειδιού σε ένα SSTable ξεκινώντας από το πλησιέστερο Sparse Index offset.
   */
  private async searchSSTable(
    table: SSTableMeta,
    targetKey: string,
  ): Promise<{ found: boolean; value: string | null }> {
    let startOffset = 0;
    for (const entry of table.sparseIndex) {
      if (entry.key <= targetKey) {
        startOffset = entry.offset;
      } else {
        break;
      }
    }

    const fh = await open(table.filePath, "r");
    const { size } = await fh.stat();
    let cursor = startOffset;
    const headerBuf = new Uint8Array(HEADER_SIZE);

    try {
      while (cursor + HEADER_SIZE <= size) {
        await fh.read(headerBuf, 0, HEADER_SIZE, cursor);
        const [, flags, keyLen, valLen] = decodeHeader(headerBuf);
        const recordSize = HEADER_SIZE + keyLen + valLen;

        const keyBuf = new Uint8Array(keyLen);
        await fh.read(keyBuf, 0, keyLen, cursor + HEADER_SIZE);
        const currentKey = decoder.decode(keyBuf);

        if (currentKey === targetKey) {
          const recordBuf = new Uint8Array(recordSize);
          await fh.read(recordBuf, 0, recordSize, cursor);
          if (!verifyRecord(recordBuf)) {
            throw new Error(
              `❌ CRC error για το κλειδί "${targetKey}" στο ${table.filePath}`,
            );
          }

          if (flags === 1) return { found: true, value: null };
          const valStart = HEADER_SIZE + keyLen;
          return {
            found: true,
            value: decoder.decode(
              recordBuf.subarray(valStart, valStart + valLen),
            ),
          };
        }

        if (currentKey > targetKey) break;
        cursor += recordSize;
      }
    } finally {
      await fh.close();
    }

    return { found: false, value: null };
  }

  /**
   * Merge Compaction:
   * Συγχωνεύει όλα τα υπάρχοντα SSTables σε ένα νέο, καθαρό SSTable.
   * Κρατά μόνο τη νεότερη τιμή κάθε κλειδιού και πετάει οριστικά τα tombstones.
   * (Σημείωση: σε production βάσεις γίνεται streaming K-Way Merge με Min-Heap για χαμηλή RAM.)
   */
  async compact(): Promise<void> {
    if (this.sstables.length === 0) return;

    const merged = new Map<string, string | null>();
    const oldTables = [...this.sstables];

    // Διαβάζουμε από το παλαιότερο προς το νεότερο ώστε οι νεότερες εγγραφές να υπερισχύουν
    for (const table of oldTables) {
      await this.readAllFromSSTable(table, merged);
    }

    // Πετάμε τα tombstones (null) αφού δεν υπάρχουν παλαιότερα SSTables από κάτω
    const liveEntries = Array.from(merged.entries())
      .filter((entry): entry is [string, string] => entry[1] !== null)
      .sort(([a], [b]) => a.localeCompare(b));

    // Γράφουμε το νέο συγχωνευμένο SSTable (αν υπάρχουν ενεργές εγγραφές)
    const newTables: SSTableMeta[] = [];
    if (liveEntries.length > 0) {
      const compactedMeta = await this.writeSSTable(liveEntries);
      newTables.push(compactedMeta);
    }

    // Ενημερώνουμε τη λίστα και διαγράφουμε τα παλιά αρχεία από τον δίσκο
    this.sstables = newTables;
    for (const old of oldTables) {
      await unlink(old.filePath);
    }
  }

  /** Βοηθητική: διαβάζει όλες τις εγγραφές ενός SSTable μέσα σε ένα Map */
  private async readAllFromSSTable(
    table: SSTableMeta,
    target: Map<string, string | null>,
  ): Promise<void> {
    const fh = await open(table.filePath, "r");
    const { size } = await fh.stat();
    let cursor = 0;
    const headerBuf = new Uint8Array(HEADER_SIZE);

    try {
      while (cursor + HEADER_SIZE <= size) {
        await fh.read(headerBuf, 0, HEADER_SIZE, cursor);
        const [, flags, keyLen, valLen] = decodeHeader(headerBuf);
        const recordSize = HEADER_SIZE + keyLen + valLen;

        const recordBuf = new Uint8Array(recordSize);
        await fh.read(recordBuf, 0, recordSize, cursor);

        const key = decoder.decode(
          recordBuf.subarray(HEADER_SIZE, HEADER_SIZE + keyLen),
        );
        if (flags === 1) {
          target.set(key, null);
        } else {
          const valStart = HEADER_SIZE + keyLen;
          target.set(
            key,
            decoder.decode(recordBuf.subarray(valStart, valStart + valLen)),
          );
        }
        cursor += recordSize;
      }
    } finally {
      await fh.close();
    }
  }

  /**
   * Range Query: Επιστρέφει όλα τα ενεργά ζεύγη με startKey <= key <= endKey.
   */
  async scan(
    startKey: string,
    endKey: string,
  ): Promise<Array<[string, string]>> {
    const merged = new Map<string, string | null>();

    for (const table of this.sstables) {
      await this.readAllFromSSTable(table, merged);
    }

    for (const [key, val] of this.memTable.entries()) {
      merged.set(key, val);
    }

    return Array.from(merged.entries())
      .filter(
        (entry): entry is [string, string] =>
          entry[1] !== null && entry[0] >= startKey && entry[0] <= endKey,
      )
      .sort(([a], [b]) => a.localeCompare(b));
  }

  /** Κλείνει καθαρά το WAL file handle */
  async close(): Promise<void> {
    if (this.walFh) {
      await this.walFh.close();
      this.walFh = null;
    }
  }
}
