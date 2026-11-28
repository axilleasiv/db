import { open, mkdir, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

export const PAGE_SIZE = 4096; // Κλασικό μέγεθος σελίδας 4KB (όπως SQLite / OS page)
const MAGIC = 0x42505431; // "BPT1" για επαλήθευση header σελίδας 0

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface BufferPoolStats {
  hits: number;
  misses: number;
  diskReads: number;
  diskWrites: number;
  evictions: number;
  cachedPages: number;
}

interface Frame {
  pageId: number;
  data: Uint8Array;
  dirty: boolean;
  pinCount: number;
}

/**
 * Buffer Pool Manager με πολιτική αντικατάστασης LRU (Least Recently Used).
 * Διαχειρίζεται σταθερό αριθμό σελίδων 4KB στη RAM πάνω από ένα αρχείο δίσκου.
 */
export class BufferPool {
  private fh!: FileHandle;
  private maxFrames: number;
  // Στη JS το Map διατηρεί τη σειρά εισαγωγής: το πρώτο στοιχείο είναι πάντα το LRU!
  private frames = new Map<number, Frame>();

  hits = 0;
  misses = 0;
  diskReads = 0;
  diskWrites = 0;
  evictions = 0;

  constructor(maxFrames = 16) {
    this.maxFrames = maxFrames;
  }

  async openFile(filePath: string): Promise<number> {
    await mkdir(dirname(filePath), { recursive: true });
    // Άνοιγμα υπάρχοντος αρχείου (r+) ή δημιουργία νέου (w+)
    try {
      this.fh = await open(filePath, "r+");
    } catch {
      this.fh = await open(filePath, "w+");
    }
    const stat = await this.fh.stat();
    return Math.floor(stat.size / PAGE_SIZE);
  }

  /** Φέρνει μια σελίδα στη RAM (αν δεν υπάρχει ήδη) και αυξάνει το pinCount της */
  async fetchPage(pageId: number): Promise<Uint8Array> {
    const existing = this.frames.get(pageId);
    if (existing) {
      this.hits++;
      existing.pinCount++;
      // Ανανέωση θέσης στο τέλος του Map (Most Recently Used)
      this.frames.delete(pageId);
      this.frames.set(pageId, existing);
      return existing.data;
    }

    this.misses++;
    if (this.frames.size >= this.maxFrames) {
      await this.evictLRU();
    }

    const data = new Uint8Array(PAGE_SIZE);
    await this.fh.read(data, 0, PAGE_SIZE, pageId * PAGE_SIZE);
    this.diskReads++;

    const frame: Frame = { pageId, data, dirty: false, pinCount: 1 };
    this.frames.set(pageId, frame);
    return data;
  }

  /** Δεσμεύει μια νέα άδεια σελίδα 4KB στο Buffer Pool (dirty = true, pinCount = 1) */
  async allocatePage(pageId: number): Promise<Uint8Array> {
    if (this.frames.size >= this.maxFrames) {
      await this.evictLRU();
    }
    const data = new Uint8Array(PAGE_SIZE);
    const frame: Frame = { pageId, data, dirty: true, pinCount: 1 };
    this.frames.set(pageId, frame);
    return data;
  }

  /** Ξεκαρφιτσώνει τη σελίδα ώστε να επιτρέπεται να γίνει evict στο μέλλον */
  unpinPage(pageId: number, isDirty = false): void {
    const frame = this.frames.get(pageId);
    if (!frame) return;
    if (isDirty) frame.dirty = true;
    if (frame.pinCount > 0) frame.pinCount--;
  }

  /** Διώχνει την παλαιότερη (LRU) σελίδα που έχει pinCount === 0 */
  private async evictLRU(): Promise<void> {
    for (const [pageId, frame] of this.frames.entries()) {
      if (frame.pinCount === 0) {
        if (frame.dirty) {
          await this.writeFrameToDisk(frame);
        }
        this.frames.delete(pageId);
        this.evictions++;
        return;
      }
    }
    throw new Error(
      "Buffer Pool Out of Memory: όλες οι σελίδες στη RAM είναι pinned!",
    );
  }

  private async writeFrameToDisk(frame: Frame): Promise<void> {
    await this.fh.write(frame.data, 0, PAGE_SIZE, frame.pageId * PAGE_SIZE);
    frame.dirty = false;
    this.diskWrites++;
  }

  /** Γράφει όλες τις dirty σελίδες στον δίσκο + fsync */
  async flushAll(): Promise<void> {
    for (const frame of this.frames.values()) {
      if (frame.dirty) {
        await this.writeFrameToDisk(frame);
      }
    }
    await this.fh.datasync();
  }

  async close(): Promise<void> {
    await this.flushAll();
    await this.fh.close();
  }

  getStats(): BufferPoolStats {
    return {
      hits: this.hits,
      misses: this.misses,
      diskReads: this.diskReads,
      diskWrites: this.diskWrites,
      evictions: this.evictions,
      cachedPages: this.frames.size,
    };
  }

  /** Επιστρέφει τα frames στη RAM με σειρά LRU -> MRU για οπτικοποίηση */
  inspectFrames(): Array<{ pageId: number; dirty: boolean; pinCount: number }> {
    return Array.from(this.frames.values()).map((f) => ({
      pageId: f.pageId,
      dirty: f.dirty,
      pinCount: f.pinCount,
    }));
  }

  /** Διαβάζει μια σελίδα χωρίς να επηρεάσει τα στατιστικά ή τη σειρά LRU (μόνο για το UI) */
  async peekPage(
    pageId: number,
  ): Promise<{ data: Uint8Array; inRam: boolean }> {
    const existing = this.frames.get(pageId);
    if (existing) {
      return { data: existing.data, inRam: true };
    }
    const data = new Uint8Array(PAGE_SIZE);
    await this.fh.read(data, 0, PAGE_SIZE, pageId * PAGE_SIZE);
    return { data, inRam: false };
  }
}

// =====================================================================
// Δομή Κόμβου B+ Tree & Δυαδικό Serialization σε 4KB Σελίδες
// =====================================================================

interface BPlusNode {
  isLeaf: boolean;
  keys: string[];
  values: string[]; // Χρησιμοποιείται ΜΟΝΟ αν isLeaf === true
  children: number[]; // Page IDs παιδιών (μήκος = keys.length + 1) αν isLeaf === false
  nextLeafPageId: number; // Δείκτης στο επόμενο φύλλο (-1 αν δεν υπάρχει)
}

interface SplitResult {
  promotedKey: string;
  rightPageId: number;
}

/**
 * Δυαδική κωδικοποίηση κόμβου μέσα σε 4096 bytes:
 * [0]: u8 isLeaf | [2..3]: u16 numKeys | [4..7]: i32 nextLeafPageId | [8..]: payload
 */
function encodeNode(node: BPlusNode, buf: Uint8Array): void {
  buf.fill(0);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint8(0, node.isLeaf ? 1 : 0);
  view.setUint16(2, node.keys.length, true);
  view.setInt32(4, node.nextLeafPageId, true);

  let offset = 8;

  if (node.isLeaf) {
    for (let i = 0; i < node.keys.length; i++) {
      const kBytes = encoder.encode(node.keys[i]);
      const vBytes = encoder.encode(node.values[i]);
      if (offset + 4 + kBytes.length + vBytes.length > PAGE_SIZE) {
        throw new Error(
          "Page Overflow: το μέγεθος του κόμβου ξεπέρασε τα 4096 bytes!",
        );
      }
      view.setUint16(offset, kBytes.length, true);
      offset += 2;
      buf.set(kBytes, offset);
      offset += kBytes.length;

      view.setUint16(offset, vBytes.length, true);
      offset += 2;
      buf.set(vBytes, offset);
      offset += vBytes.length;
    }
  } else {
    // Internal node: πρώτα τα (numKeys + 1) child page IDs, μετά τα numKeys κλειδιά
    for (let i = 0; i < node.children.length; i++) {
      view.setInt32(offset, node.children[i], true);
      offset += 4;
    }
    for (let i = 0; i < node.keys.length; i++) {
      const kBytes = encoder.encode(node.keys[i]);
      if (offset + 2 + kBytes.length > PAGE_SIZE) {
        throw new Error("Page Overflow σε Internal Node!");
      }
      view.setUint16(offset, kBytes.length, true);
      offset += 2;
      buf.set(kBytes, offset);
      offset += kBytes.length;
    }
  }
}

function decodeNode(buf: Uint8Array): BPlusNode {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const isLeaf = view.getUint8(0) === 1;
  const numKeys = view.getUint16(2, true);
  const nextLeafPageId = view.getInt32(4, true);

  const keys: string[] = [];
  const values: string[] = [];
  const children: number[] = [];
  let offset = 8;

  if (isLeaf) {
    for (let i = 0; i < numKeys; i++) {
      const kLen = view.getUint16(offset, true);
      offset += 2;
      keys.push(decoder.decode(buf.subarray(offset, offset + kLen)));
      offset += kLen;

      const vLen = view.getUint16(offset, true);
      offset += 2;
      values.push(decoder.decode(buf.subarray(offset, offset + vLen)));
      offset += vLen;
    }
  } else {
    for (let i = 0; i < numKeys + 1; i++) {
      children.push(view.getInt32(offset, true));
      offset += 4;
    }
    for (let i = 0; i < numKeys; i++) {
      const kLen = view.getUint16(offset, true);
      offset += 2;
      keys.push(decoder.decode(buf.subarray(offset, offset + kLen)));
      offset += kLen;
    }
  }

  return { isLeaf, keys, values, children, nextLeafPageId };
}

// =====================================================================
// Persistent B+ Tree πάνω στο BufferPool
// =====================================================================

export class BPlusTree {
  readonly pool: BufferPool;
  private readonly filePath: string;
  private readonly maxKeys: number; // Μέγιστος αριθμός κλειδιών ανά σελίδα πριν γίνει split

  private rootPageId = 1;
  private nextPageId = 2;

  constructor(filePath: string, maxKeys = 8, bufferPoolFrames = 8) {
    this.filePath = filePath;
    this.maxKeys = maxKeys;
    this.pool = new BufferPool(bufferPoolFrames);
  }

  /** Αρχικοποίηση ή φόρτωση υπάρχοντος B+ Tree από τον δίσκο */
  async init(): Promise<void> {
    const existingPages = await this.pool.openFile(this.filePath);

    if (existingPages === 0) {
      // Νέο αρχείο: Σελίδα 0 = Meta Header, Σελίδα 1 = Αρχικό Άδειο Root Leaf
      this.rootPageId = 1;
      this.nextPageId = 2;

      const metaPage = await this.pool.allocatePage(0);
      this.writeMetaToBuffer(metaPage);
      this.pool.unpinPage(0, true);

      const rootPage = await this.pool.allocatePage(1);
      encodeNode(
        {
          isLeaf: true,
          keys: [],
          values: [],
          children: [],
          nextLeafPageId: -1,
        },
        rootPage,
      );
      this.pool.unpinPage(1, true);
      await this.pool.flushAll();
    } else {
      // Ανάκτηση rootPageId & nextPageId από τη Σελίδα 0
      const metaPage = await this.pool.fetchPage(0);
      const view = new DataView(
        metaPage.buffer,
        metaPage.byteOffset,
        metaPage.byteLength,
      );
      const magic = view.getUint32(0, true);
      if (magic !== MAGIC) {
        this.pool.unpinPage(0, false);
        throw new Error("Μη έγκυρο αρχείο B+ Tree (Magic mismatch)!");
      }
      this.rootPageId = view.getInt32(4, true);
      this.nextPageId = view.getInt32(8, true);
      this.pool.unpinPage(0, false);
    }
  }

  private writeMetaToBuffer(buf: Uint8Array): void {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    view.setUint32(0, MAGIC, true);
    view.setInt32(4, this.rootPageId, true);
    view.setInt32(8, this.nextPageId, true);
  }

  private async syncMeta(): Promise<void> {
    const metaPage = await this.pool.fetchPage(0);
    this.writeMetaToBuffer(metaPage);
    this.pool.unpinPage(0, true);
  }

  private async readNode(pageId: number): Promise<BPlusNode> {
    const buf = await this.pool.fetchPage(pageId);
    try {
      return decodeNode(buf);
    } finally {
      this.pool.unpinPage(pageId, false);
    }
  }

  private async writeNode(
    pageId: number,
    node: BPlusNode,
    isNew = false,
  ): Promise<void> {
    const buf = isNew
      ? await this.pool.allocatePage(pageId)
      : await this.pool.fetchPage(pageId);
    try {
      encodeNode(node, buf);
    } finally {
      this.pool.unpinPage(pageId, true);
    }
  }

  /** Επιστρέφει το index του παιδιού που οδηγεί στο searchKey */
  private findChildIndex(keys: string[], searchKey: string): number {
    let i = 0;
    while (i < keys.length && searchKey >= keys[i]) {
      i++;
    }
    return i;
  }

  /** Αναζήτηση κλειδιού σε O(log_B N) αναγνώσεις σελίδων */
  async get(key: string): Promise<string | null> {
    let currPageId = this.rootPageId;

    while (true) {
      const node = await this.readNode(currPageId);
      if (node.isLeaf) {
        const idx = node.keys.indexOf(key);
        return idx !== -1 ? node.values[idx] : null;
      }
      const childIdx = this.findChildIndex(node.keys, key);
      currPageId = node.children[childIdx];
    }
  }

  /** Εισαγωγή ή ενημέρωση κλειδιού (με αυτόματο Page Split αν γεμίσει η σελίδα) */
  async set(key: string, value: string): Promise<void> {
    const split = await this.insertRecursive(this.rootPageId, key, value);

    // Αν έσπασε η ίδια η ρίζα (Root Split), το δέντρο ψηλώνει κατά 1 επίπεδο!
    if (split) {
      const newRootId = this.nextPageId++;
      const newRoot: BPlusNode = {
        isLeaf: false,
        keys: [split.promotedKey],
        values: [],
        children: [this.rootPageId, split.rightPageId],
        nextLeafPageId: -1,
      };
      await this.writeNode(newRootId, newRoot, true);
      this.rootPageId = newRootId;
      await this.syncMeta();
    }
  }

  private async insertRecursive(
    pageId: number,
    key: string,
    value: string,
  ): Promise<SplitResult | null> {
    const node = await this.readNode(pageId);

    if (node.isLeaf) {
      // Binary/linear εύρεση θέσης ταξινομημένης εισαγωγής
      let pos = 0;
      while (pos < node.keys.length && node.keys[pos] < key) pos++;

      if (pos < node.keys.length && node.keys[pos] === key) {
        // Update υπάρχοντος κλειδιού
        node.values[pos] = value;
        await this.writeNode(pageId, node);
        return null;
      }

      node.keys.splice(pos, 0, key);
      node.values.splice(pos, 0, value);

      // Χωράει στη σελίδα -> απλή εγγραφή
      if (node.keys.length <= this.maxKeys) {
        await this.writeNode(pageId, node);
        return null;
      }

      // Leaf Split: το μεσαίο κλειδί ΑΝΤΙΓΡΑΦΕΤΑΙ προς τα πάνω (μένει και στο δεξί φύλλο!)
      const mid = Math.floor(node.keys.length / 2);
      const rightPageId = this.nextPageId++;

      const rightLeaf: BPlusNode = {
        isLeaf: true,
        keys: node.keys.splice(mid),
        values: node.values.splice(mid),
        children: [],
        nextLeafPageId: node.nextLeafPageId,
      };
      node.nextLeafPageId = rightPageId;

      await this.writeNode(rightPageId, rightLeaf, true);
      await this.writeNode(pageId, node);
      await this.syncMeta();

      return { promotedKey: rightLeaf.keys[0], rightPageId };
    }

    // Internal Node: κατεβαίνουμε στο κατάλληλο παιδί
    const childIdx = this.findChildIndex(node.keys, key);
    const childSplit = await this.insertRecursive(
      node.children[childIdx],
      key,
      value,
    );

    if (!childSplit) return null;

    // Ενσωμάτωση του promotedKey στον τρέχοντα Internal Node
    node.keys.splice(childIdx, 0, childSplit.promotedKey);
    node.children.splice(childIdx + 1, 0, childSplit.rightPageId);

    if (node.keys.length <= this.maxKeys) {
      await this.writeNode(pageId, node);
      return null;
    }

    // Internal Split: το μεσαίο κλειδί ΑΝΕΒΑΙΝΕΙ στον γονέα (ΔΕΝ επαναλαμβάνεται δεξιά!)
    const mid = Math.floor(node.keys.length / 2);
    const promotedKey = node.keys[mid];
    const rightPageId = this.nextPageId++;

    const rightInternal: BPlusNode = {
      isLeaf: false,
      keys: node.keys.slice(mid + 1),
      values: [],
      children: node.children.slice(mid + 1),
      nextLeafPageId: -1,
    };

    node.keys = node.keys.slice(0, mid);
    node.children = node.children.slice(0, mid + 1);

    await this.writeNode(rightPageId, rightInternal, true);
    await this.writeNode(pageId, node);
    await this.syncMeta();

    return { promotedKey, rightPageId };
  }

  /**
   * Γρήγορο Range Scan [startKey, endKey]:
   * Κατεβαίνει μία μόνο φορά στο πρώτο φύλλο και μετά ακολουθεί την αλυσίδα nextLeafPageId!
   */
  async rangeScan(
    startKey: string,
    endKey: string,
  ): Promise<Array<[string, string]>> {
    let currPageId = this.rootPageId;

    // 1. Κατάβαση στο φύλλο όπου ξεκινά το startKey
    while (true) {
      const node = await this.readNode(currPageId);
      if (node.isLeaf) break;
      currPageId = node.children[this.findChildIndex(node.keys, startKey)];
    }

    // 2. Οριζόντια διάσχιση της αλυσίδας των φύλλων
    const results: Array<[string, string]> = [];
    while (currPageId !== -1) {
      const leaf = await this.readNode(currPageId);
      for (let i = 0; i < leaf.keys.length; i++) {
        const k = leaf.keys[i];
        if (k > endKey) return results;
        if (k >= startKey) {
          results.push([k, leaf.values[i]]);
        }
      }
      currPageId = leaf.nextLeafPageId;
    }

    return results;
  }

  /** Επιστρέφει το ύψος του δέντρου και το σύνολο σελίδων στον δίσκο */
  async getTreeInfo(): Promise<{
    height: number;
    totalPages: number;
    rootPageId: number;
  }> {
    let height = 1;
    let curr = this.rootPageId;
    while (true) {
      const node = await this.readNode(curr);
      if (node.isLeaf) break;
      height++;
      curr = node.children[0];
    }
    return { height, totalPages: this.nextPageId, rootPageId: this.rootPageId };
  }

  /** Εξάγει όλα τα επίπεδα του δέντρου (BFS) χωρίς να αλλοιώνει το LRU Buffer Pool */
  async dumpLevels(): Promise<
    Array<
      Array<{
        pageId: number;
        isLeaf: boolean;
        inRam: boolean;
        keys: string[];
        values: string[];
        children: number[];
        nextLeafPageId: number;
      }>
    >
  > {
    const levels: Array<Array<any>> = [];
    let currentLevelIds = [this.rootPageId];

    while (currentLevelIds.length > 0) {
      const levelNodes: any[] = [];
      const nextLevelIds: number[] = [];

      for (const pageId of currentLevelIds) {
        const { data, inRam } = await this.pool.peekPage(pageId);
        const node = decodeNode(data);
        levelNodes.push({
          pageId,
          isLeaf: node.isLeaf,
          inRam,
          keys: node.keys,
          values: node.values,
          children: node.children,
          nextLeafPageId: node.nextLeafPageId,
        });
        if (!node.isLeaf) {
          nextLevelIds.push(...node.children);
        }
      }

      levels.push(levelNodes);
      currentLevelIds = nextLevelIds;
    }

    return levels;
  }

  async close(): Promise<void> {
    await this.pool.close();
  }
}
