import { open, mkdir, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import {
  memory,
  SLOTTED_PAGE_SIZE as RAW_PAGE_SIZE,
  bptInitPool,
  bptFormatPage,
  bptIsLeaf,
  bptGetNumKeys,
  bptGetRightOrNext,
  bptSetRightOrNext,
  bptLeafSearch,
  bptInternalLookupChild,
  bptLeafInsert,
  bptInternalInsert,
  bptSplitLeaf,
  bptSplitInternal,
  bptLeafReadKeyAt,
  bptLeafReadValAt,
} from "../build/release.js";

const SLOTTED_PAGE_SIZE = RAW_PAGE_SIZE.value;
const MAGIC = 0x57425054; // "WBPT" (Wasm B+ Tree)
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface FrameMeta {
  frameIdx: number;
  pageId: number;
  dirty: boolean;
  pinCount: number;
}

/**
 * Zero-Copy LRU Buffer Pool:
 * Κάθε frame αντιστοιχεί σε 4096 bytes ΜΕΣΑ στη linear memory του WebAssembly.
 * Το Node.js κάνει disk read/write απευθείας σε εκείνη τη διεύθυνση μνήμης!
 */
export class WasmBufferPool {
  private fh!: FileHandle;
  readonly maxFrames: number;

  private poolBasePtr = 0;
  keyPtr = 0;
  valPtr = 0;

  // Map<pageId, FrameMeta> με σειρά εισαγωγής (πρώτο = LRU, τελευταίο = MRU)
  private activeFrames = new Map<number, FrameMeta>();
  private freeFrameIndices: number[] = [];

  hits = 0;
  misses = 0;
  diskReads = 0;
  diskWrites = 0;
  evictions = 0;

  constructor(maxFrames = 32) {
    this.maxFrames = maxFrames;
  }

  async init(filePath: string): Promise<number> {
    const ptrs = bptInitPool(this.maxFrames);
    this.poolBasePtr = ptrs[0];
    this.keyPtr = ptrs[1];
    this.valPtr = ptrs[2];

    this.freeFrameIndices = [];
    for (let i = this.maxFrames - 1; i >= 0; i--) {
      this.freeFrameIndices.push(i);
    }

    await mkdir(dirname(filePath), { recursive: true });
    try {
      this.fh = await open(filePath, "r+");
    } catch {
      this.fh = await open(filePath, "w+");
    }
    const stat = await this.fh.stat();
    return Math.floor(stat.size / SLOTTED_PAGE_SIZE);
  }

  /** Επιστρέφει ένα live Uint8Array view 4KB απευθείας πάνω στη μνήμη του Wasm */
  getFrameView(frameIdx: number): Uint8Array {
    return new Uint8Array(
      memory.buffer,
      this.poolBasePtr + frameIdx * SLOTTED_PAGE_SIZE,
      SLOTTED_PAGE_SIZE,
    );
  }

  getKeyScratchView(): Uint8Array {
    return new Uint8Array(memory.buffer, this.keyPtr, 2048);
  }

  getValScratchView(): Uint8Array {
    return new Uint8Array(memory.buffer, this.valPtr, 2048);
  }

  /** Φέρνει τη σελίδα σε ένα Wasm frame (αν δεν είναι ήδη) και επιστρέφει το frameIdx */
  async pinPage(pageId: number): Promise<number> {
    const existing = this.activeFrames.get(pageId);
    if (existing) {
      this.hits++;
      existing.pinCount++;
      this.activeFrames.delete(pageId);
      this.activeFrames.set(pageId, existing);
      return existing.frameIdx;
    }

    this.misses++;
    const frameIdx = await this.acquireFrameSlot();
    const view = this.getFrameView(frameIdx);

    // Zero-Copy Disk Read: από το αρχείο κατευθείαν στη linear memory του Wasm!
    await this.fh.read(view, 0, SLOTTED_PAGE_SIZE, pageId * SLOTTED_PAGE_SIZE);
    this.diskReads++;

    this.activeFrames.set(pageId, {
      frameIdx,
      pageId,
      dirty: false,
      pinCount: 1,
    });
    return frameIdx;
  }

  /** Δεσμεύει ένα Wasm frame για ολοκαίνουργια σελίδα χωρίς disk read */
  async allocatePageFrame(pageId: number): Promise<number> {
    const frameIdx = await this.acquireFrameSlot();
    this.activeFrames.set(pageId, {
      frameIdx,
      pageId,
      dirty: true,
      pinCount: 1,
    });
    return frameIdx;
  }

  unpinPage(pageId: number, isDirty = false): void {
    const meta = this.activeFrames.get(pageId);
    if (!meta) return;
    if (isDirty) meta.dirty = true;
    if (meta.pinCount > 0) meta.pinCount--;
  }

  private async acquireFrameSlot(): Promise<number> {
    if (this.freeFrameIndices.length > 0) {
      return this.freeFrameIndices.pop()!;
    }
    // LRU Eviction: βρίσκουμε την παλαιότερη σελίδα με pinCount === 0
    for (const [pageId, meta] of this.activeFrames.entries()) {
      if (meta.pinCount === 0) {
        if (meta.dirty) {
          await this.writeFrame(meta);
        }
        this.activeFrames.delete(pageId);
        this.evictions++;
        return meta.frameIdx;
      }
    }
    throw new Error(
      "WasmBufferPool Out of Memory: όλα τα frames είναι pinned!",
    );
  }

  private async writeFrame(meta: FrameMeta): Promise<void> {
    const view = this.getFrameView(meta.frameIdx);
    await this.fh.write(
      view,
      0,
      SLOTTED_PAGE_SIZE,
      meta.pageId * SLOTTED_PAGE_SIZE,
    );
    meta.dirty = false;
    this.diskWrites++;
  }

  async flushAll(): Promise<void> {
    for (const meta of this.activeFrames.values()) {
      if (meta.dirty) await this.writeFrame(meta);
    }
    await this.fh.datasync();
  }

  async close(): Promise<void> {
    await this.flushAll();
    await this.fh.close();
  }
}

interface WasmSplitResult {
  promotedKeyLen: number; // Τα bytes βρίσκονται ΗΔΗ μέσα στο keyScratch του Wasm!
  rightPageId: number;
}

/**
 * Υβριδικό Wasm + TypeScript B+ Tree πάνω σε Slotted Pages 4KB.
 */
export class WasmBPlusTree {
  readonly pool: WasmBufferPool;
  private readonly filePath: string;
  private rootPageId = 1;
  private nextPageId = 2;

  constructor(filePath: string, bufferPoolFrames = 32) {
    this.filePath = filePath;
    this.pool = new WasmBufferPool(bufferPoolFrames);
  }

  async init(): Promise<void> {
    const existingPages = await this.pool.init(this.filePath);

    if (existingPages === 0) {
      this.rootPageId = 1;
      this.nextPageId = 2;

      const metaFrame = await this.pool.allocatePageFrame(0);
      this.writeMetaFrame(metaFrame);
      this.pool.unpinPage(0, true);

      const rootFrame = await this.pool.allocatePageFrame(1);
      bptFormatPage(rootFrame, true);
      this.pool.unpinPage(1, true);

      await this.pool.flushAll();
    } else {
      const metaFrame = await this.pool.pinPage(0);
      const view = this.pool.getFrameView(metaFrame);
      const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
      if (dv.getUint32(0, true) !== MAGIC) {
        this.pool.unpinPage(0, false);
        throw new Error("Μη έγκυρο αρχείο WasmBPlusTree!");
      }
      this.rootPageId = dv.getInt32(4, true);
      this.nextPageId = dv.getInt32(8, true);
      this.pool.unpinPage(0, false);
    }
  }

  private writeMetaFrame(frameIdx: number): void {
    const view = this.pool.getFrameView(frameIdx);
    view.fill(0);
    const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
    dv.setUint32(0, MAGIC, true);
    dv.setInt32(4, this.rootPageId, true);
    dv.setInt32(8, this.nextPageId, true);
  }

  private async syncMeta(): Promise<void> {
    const metaFrame = await this.pool.pinPage(0);
    this.writeMetaFrame(metaFrame);
    this.pool.unpinPage(0, true);
  }

  private writeKeyToScratch(key: string): number {
    const { written } = encoder.encodeInto(key, this.pool.getKeyScratchView());
    return written;
  }

  private writeValToScratch(val: string): number {
    const { written } = encoder.encodeInto(val, this.pool.getValScratchView());
    return written;
  }

  /**
   * Αναζήτηση O(log_B N):
   * Το κλειδί γράφεται ΜΙΑ φορά στο keyScratch και όλες οι συγκρίσεις
   * σε Internal & Leaf σελίδες γίνονται με binary search πάνω στα ωμά bytes στο Wasm!
   */
  async get(key: string): Promise<string | null> {
    const kLen = this.writeKeyToScratch(key);
    let currPageId = this.rootPageId;

    while (true) {
      const frameIdx = await this.pool.pinPage(currPageId);
      if (bptIsLeaf(frameIdx)) {
        const vLen = bptLeafSearch(frameIdx, kLen);
        this.pool.unpinPage(currPageId, false);
        if (vLen < 0) return null;
        return decoder.decode(this.pool.getValScratchView().subarray(0, vLen));
      }

      const nextChild = bptInternalLookupChild(frameIdx, kLen);
      this.pool.unpinPage(currPageId, false);
      currPageId = nextChild;
    }
  }

  /** Εισαγωγή/Ενημέρωση με αυτόματα Slotted Page Splits μέσα στο Wasm */
  async set(key: string, value: string): Promise<void> {
    const kLen = this.writeKeyToScratch(key);
    const vLen = this.writeValToScratch(value);

    const split = await this.insertRecursive(
      this.rootPageId,
      key,
      value,
      kLen,
      vLen,
    );

    if (split) {
      // Η ρίζα έσπασε: φτιάχνουμε νέα Internal ρίζα με 1 κλειδί (ήδη στο keyScratch!)
      const newRootId = this.nextPageId++;
      const rootFrame = await this.pool.allocatePageFrame(newRootId);
      bptFormatPage(rootFrame, false);
      // Αρχικά θέτουμε το παλιό root ως μοναδικό (δεξιό) παιδί, και το bptInternalInsert
      // το μετατρέπει αυτόματα σε leftChild του promotedKey με rightChild = split.rightPageId!
      bptSetRightOrNext(rootFrame, this.rootPageId);
      bptInternalInsert(rootFrame, split.promotedKeyLen, split.rightPageId);
      this.pool.unpinPage(newRootId, true);

      this.rootPageId = newRootId;
      await this.syncMeta();
    }
  }

  private async insertRecursive(
    pageId: number,
    key: string,
    value: string,
    kLen: number,
    vLen: number,
  ): Promise<WasmSplitResult | null> {
    const frameIdx = await this.pool.pinPage(pageId);

    if (bptIsLeaf(frameIdx)) {
      // Προσπάθεια απευθείας εγγραφής στη Slotted Page
      if (bptLeafInsert(frameIdx, kLen, vLen) === 1) {
        this.pool.unpinPage(pageId, true);
        return null;
      }

      // Η σελίδα 4KB γέμισε πραγματικά σε bytes! Κάνουμε Leaf Split στο Wasm
      const rightPageId = this.nextPageId++;
      const rightFrame = await this.pool.allocatePageFrame(rightPageId);
      const promotedKeyLen = bptSplitLeaf(frameIdx, rightFrame, rightPageId);

      // Φυλάμε προσωρινά το promotedKey (γιατί τώρα θα ξαναγράψουμε το νέο key/value)
      const promotedKeyCopy = this.pool
        .getKeyScratchView()
        .slice(0, promotedKeyLen);
      const promotedKeyStr = decoder.decode(promotedKeyCopy);

      // Εισάγουμε το νέο στοιχείο στο αριστερό ή στο δεξί φύλλο
      const targetFrame = key < promotedKeyStr ? frameIdx : rightFrame;
      const newKLen = this.writeKeyToScratch(key);
      const newVLen = this.writeValToScratch(value);
      bptLeafInsert(targetFrame, newKLen, newVLen);

      // Επαναφέρουμε το promotedKey στο keyScratch για τον γονέα
      this.pool.getKeyScratchView().set(promotedKeyCopy, 0);

      this.pool.unpinPage(rightPageId, true);
      this.pool.unpinPage(pageId, true);
      await this.syncMeta();

      return { promotedKeyLen, rightPageId };
    }

    // Internal Node: βρίσκουμε σε ποιο παιδί κατεβαίνουμε (και ξεκαρφιτσώνουμε τον γονέα!)
    const childPageId = bptInternalLookupChild(frameIdx, kLen);
    this.pool.unpinPage(pageId, false);

    const childSplit = await this.insertRecursive(
      childPageId,
      key,
      value,
      kLen,
      vLen,
    );
    if (!childSplit) return null;

    // Ξανακαρφιτσώνουμε τον γονέα για να εισάγουμε το promotedKey (βρίσκεται ήδη στο keyScratch!)
    const parentFrame = await this.pool.pinPage(pageId);
    if (
      bptInternalInsert(
        parentFrame,
        childSplit.promotedKeyLen,
        childSplit.rightPageId,
      ) === 1
    ) {
      this.pool.unpinPage(pageId, true);
      return null;
    }

    // Internal Split: κρατάμε αντίγραφο του child promotedKey πριν το split
    const childPromotedCopy = this.pool
      .getKeyScratchView()
      .slice(0, childSplit.promotedKeyLen);
    const childPromotedStr = decoder.decode(childPromotedCopy);

    const rightInternalId = this.nextPageId++;
    const rightInternalFrame =
      await this.pool.allocatePageFrame(rightInternalId);
    const upPromotedLen = bptSplitInternal(parentFrame, rightInternalFrame);

    const upPromotedCopy = this.pool
      .getKeyScratchView()
      .slice(0, upPromotedLen);
    const upPromotedStr = decoder.decode(upPromotedCopy);

    // Εισάγουμε το childPromotedKey στο σωστό μισό (αριστερό ή δεξί internal)
    this.pool.getKeyScratchView().set(childPromotedCopy, 0);
    const targetInternal =
      childPromotedStr < upPromotedStr ? parentFrame : rightInternalFrame;
    bptInternalInsert(
      targetInternal,
      childSplit.promotedKeyLen,
      childSplit.rightPageId,
    );

    // Βάζουμε το upPromotedKey στο keyScratch για τον επόμενο πρόγονο
    this.pool.getKeyScratchView().set(upPromotedCopy, 0);

    this.pool.unpinPage(rightInternalId, true);
    this.pool.unpinPage(pageId, true);
    await this.syncMeta();

    return { promotedKeyLen: upPromotedLen, rightPageId: rightInternalId };
  }

  /** Γρήγορο Range Scan πάνω στην αλυσίδα των 4KB Slotted Leaf Pages */
  async rangeScan(
    startKey: string,
    endKey: string,
  ): Promise<Array<[string, string]>> {
    const startKLen = this.writeKeyToScratch(startKey);
    let currPageId = this.rootPageId;

    while (true) {
      const frameIdx = await this.pool.pinPage(currPageId);
      if (bptIsLeaf(frameIdx)) {
        this.pool.unpinPage(currPageId, false);
        break;
      }
      const next = bptInternalLookupChild(frameIdx, startKLen);
      this.pool.unpinPage(currPageId, false);
      currPageId = next;
    }

    const results: Array<[string, string]> = [];
    while (currPageId !== -1) {
      const frameIdx = await this.pool.pinPage(currPageId);
      const count = bptGetNumKeys(frameIdx);
      const nextLeaf = bptGetRightOrNext(frameIdx);

      for (let i = 0; i < count; i++) {
        const kLen = bptLeafReadKeyAt(frameIdx, i);
        const k = decoder.decode(
          this.pool.getKeyScratchView().subarray(0, kLen),
        );
        if (k > endKey) {
          this.pool.unpinPage(currPageId, false);
          return results;
        }
        if (k >= startKey) {
          const vLen = bptLeafReadValAt(frameIdx, i);
          const v = decoder.decode(
            this.pool.getValScratchView().subarray(0, vLen),
          );
          results.push([k, v]);
        }
      }

      this.pool.unpinPage(currPageId, false);
      currPageId = nextLeaf;
    }

    return results;
  }

  async getTreeInfo(): Promise<{
    height: number;
    totalPages: number;
    rootPageId: number;
  }> {
    let height = 1;
    let curr = this.rootPageId;
    while (true) {
      const frameIdx = await this.pool.pinPage(curr);
      const leaf = bptIsLeaf(frameIdx);
      let firstChild = -1;
      if (!leaf) {
        // Με άδειο κλειδί ("") το bptInternalLookupChild επιστρέφει το αριστερότερο παιδί!
        firstChild = bptInternalLookupChild(frameIdx, 0);
      }
      this.pool.unpinPage(curr, false);
      if (leaf) break;
      height++;
      curr = firstChild;
    }
    return { height, totalPages: this.nextPageId, rootPageId: this.rootPageId };
  }

  async close(): Promise<void> {
    await this.pool.close();
  }
}
