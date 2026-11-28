// TypeScript Host: MemTable, SSTables & Range Scan
import { open, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  encodeRecord,
  decodeHeader,
  bloomAdd,
  bloomMayContain,
} from "../build/release.js";

const HEADER_SIZE = 13;
const BLOOM_BYTES = 64; // 512 bits ανά SSTable
const BLOOM_HASHES = 3; // 3 hash συναρτήσεις
const SPARSE_STEP = 3; // Κρατάμε στο Sparse Index 1 ανά 3 κλειδιά

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Μεταδεδομένα ενός SSTable στον δίσκο
interface SSTableMeta {
  filePath: string;
  bloom: Uint8Array;
  // Sparse Index: ταξινομημένη λίστα από [key, byteOffset]
  sparseIndex: Array<{ key: string; offset: number }>;
}

export class LSMTreeDB {
  private dir: string;
  private memTableLimit: number;
  // null τιμή στο MemTable σημαίνει Tombstone (διαγραφή)
  private memTable = new Map<string, string | null>();
  private sstables: SSTableMeta[] = []; // Νεότερο στο τέλος
  private tableCounter = 0;

  constructor(dir = "lsm-data", memTableLimit = 5) {
    this.dir = dir;
    this.memTableLimit = memTableLimit;
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  /**
   * Εγγραφή στο MemTable. Αν γεμίσει, γίνεται αυτόματα flush σε SSTable στον δίσκο.
   */
  async set(key: string, value: string): Promise<void> {
    this.memTable.set(key, value);
    if (this.memTable.size >= this.memTableLimit) {
      await this.flush();
    }
  }

  /**
   * Διαγραφή: βάζουμε Tombstone (null) στο MemTable.
   */
  async delete(key: string): Promise<void> {
    this.memTable.set(key, null);
    if (this.memTable.size >= this.memTableLimit) {
      await this.flush();
    }
  }

  /**
   * Flush: Ταξινομεί το MemTable και το γράφει ως αμετάβλητο SSTable στον δίσκο,
   * χτίζοντας ταυτόχρονα το Bloom Filter (Wasm) και το Sparse Index.
   */
  async flush(): Promise<void> {
    if (this.memTable.size === 0) return;

    // 1. Ταξινόμηση κλειδιών αλφαβητικά
    const sortedKeys = Array.from(this.memTable.keys()).sort();
    const filePath = join(this.dir, `sstable-${++this.tableCounter}.db`);
    const fh = await open(filePath, "w");

    const bloom = new Uint8Array(BLOOM_BYTES);
    const sparseIndex: Array<{ key: string; offset: number }> = [];
    let offset = 0;

    for (let i = 0; i < sortedKeys.length; i++) {
      const key = sortedKeys[i];
      const val = this.memTable.get(key) ?? null;
      const keyBytes = encoder.encode(key);
      const valBytes = val === null ? new Uint8Array(0) : encoder.encode(val);

      // Ενημέρωση του Bloom Filter μέσα στο Wasm
      bloomAdd(bloom, keyBytes, BLOOM_HASHES);

      // Αποθήκευση στο Sparse Index κάθε SPARSE_STEP εγγραφές
      if (i % SPARSE_STEP === 0) {
        sparseIndex.push({ key, offset });
      }

      const record = encodeRecord(keyBytes, valBytes, val === null);
      await fh.write(record, 0, record.length, offset);
      offset += record.length;
    }

    await fh.sync();
    await fh.close();

    this.sstables.push({ filePath, bloom, sparseIndex });
    this.memTable.clear();
  }

  /**
   * Ανάγνωση: MemTable -> SSTables (από το νεότερο προς το παλαιότερο).
   */
  async get(key: string): Promise<string | null> {
    // 1. Έλεγχος πρώτα στο MemTable (τα πιο πρόσφατα δεδομένα)
    if (this.memTable.has(key)) {
      return this.memTable.get(key) ?? null;
    }

    const keyBytes = encoder.encode(key);

    // 2. Έλεγχος στα SSTables από το νεότερο προς το παλαιότερο
    for (let i = this.sstables.length - 1; i >= 0; i--) {
      const table = this.sstables[i];

      // Γρήγορος έλεγχος με Bloom Filter (Wasm) — αποφεύγει άσκοπο disk I/O
      if (!bloomMayContain(table.bloom, keyBytes, BLOOM_HASHES)) {
        continue;
      }

      const result = await this.searchSSTable(table, key);
      if (result.found) {
        return result.value; // null αν ήταν tombstone
      }
    }

    return null;
  }

  /**
   * Ψάχνει ένα κλειδί μέσα σε ένα SSTable ξεκινώντας από το πλησιέστερο Sparse Index offset.
   */
  private async searchSSTable(
    table: SSTableMeta,
    targetKey: string,
  ): Promise<{ found: boolean; value: string | null }> {
    // Βρίσκουμε το μεγαλύτερο offset στο Sparse Index που έχει key <= targetKey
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
      while (cursor < size) {
        await fh.read(headerBuf, 0, HEADER_SIZE, cursor);
        const [, flags, keyLen, valLen] = decodeHeader(headerBuf);

        const keyBuf = new Uint8Array(keyLen);
        await fh.read(keyBuf, 0, keyLen, cursor + HEADER_SIZE);
        const currentKey = decoder.decode(keyBuf);

        if (currentKey === targetKey) {
          if (flags === 1) return { found: true, value: null }; // Tombstone
          const valBuf = new Uint8Array(valLen);
          await fh.read(valBuf, 0, valLen, cursor + HEADER_SIZE + keyLen);
          return { found: true, value: decoder.decode(valBuf) };
        }

        // Επειδή το SSTable είναι ταξινομημένο, αν περάσαμε το targetKey σταματάμε!
        if (currentKey > targetKey) break;

        cursor += HEADER_SIZE + keyLen + valLen;
      }
    } finally {
      await fh.close();
    }

    return { found: false, value: null };
  }

  /**
   * Range Query: Επιστρέφει όλα τα ενεργά ζεύγη με startKey <= key <= endKey.
   */
  async scan(
    startKey: string,
    endKey: string,
  ): Promise<Array<[string, string]>> {
    const merged = new Map<string, string | null>();

    // Διαβάζουμε από το παλαιότερο SSTable προς το νεότερο ώστε οι νεότερες τιμές να υπερισχύουν
    for (const table of this.sstables) {
      const fh = await open(table.filePath, "r");
      const { size } = await fh.stat();
      let cursor = 0;
      const headerBuf = new Uint8Array(HEADER_SIZE);

      try {
        while (cursor < size) {
          await fh.read(headerBuf, 0, HEADER_SIZE, cursor);
          const [, flags, keyLen, valLen] = decodeHeader(headerBuf);

          const keyBuf = new Uint8Array(keyLen);
          await fh.read(keyBuf, 0, keyLen, cursor + HEADER_SIZE);
          const key = decoder.decode(keyBuf);

          if (key > endKey) break; // Ταξινομημένο αρχείο -> τέλος αναζήτησης

          if (key >= startKey) {
            if (flags === 1) {
              merged.set(key, null);
            } else {
              const valBuf = new Uint8Array(valLen);
              await fh.read(valBuf, 0, valLen, cursor + HEADER_SIZE + keyLen);
              merged.set(key, decoder.decode(valBuf));
            }
          }
          cursor += HEADER_SIZE + keyLen + valLen;
        }
      } finally {
        await fh.close();
      }
    }

    // Εφαρμόζουμε τελευταίο το MemTable (οι πιο πρόσφατες αλλαγές)
    for (const [key, val] of this.memTable.entries()) {
      if (key >= startKey && key <= endKey) {
        merged.set(key, val);
      }
    }

    // Φιλτράρουμε τα tombstones και επιστρέφουμε ταξινομημένο αποτέλεσμα
    return Array.from(merged.entries())
      .filter((entry): entry is [string, string] => entry[1] !== null)
      .sort(([a], [b]) => a.localeCompare(b));
  }
}
