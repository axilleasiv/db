// S3-FIFO & LRU Buffer Poo
// Περιλαμβάνει πλήρη υποστήριξη pinCount(ώστε καμία σελίδα που χρησιμοποιείται ενεργά
// από νήμα εκτέλεσης να μην αποβάλλεται ποτέ), αυτόματο write - back για dirty σελίδες και
// 𝑂(1)δομές διπλά συνδεδεμένων κόμβων και για τους δύο αλγορίθμους:

export const BUFFER_PAGE_SIZE = 4096;

export interface DiskPageStore {
  readPage(pageId: number, out: Buffer): void;
  writePage(pageId: number, data: Buffer): void;
  allocatePage(): number;
  diskReads: number;
  diskWrites: number;
  resetIoCounters(): void;
}

/**
 * Προσομοιωτής δίσκου σταθερών σελίδων 4KB για ντετερμινιστικές μετρήσεις I/O.
 */
export class InMemoryDiskStore implements DiskPageStore {
  private readonly pages = new Map<number, Buffer>();
  private nextPageId = 0;

  diskReads = 0;
  diskWrites = 0;

  constructor(preallocatedPages = 0) {
    for (let id = 0; id < preallocatedPages; id++) {
      const buf = Buffer.allocUnsafe(BUFFER_PAGE_SIZE);
      buf.fill(id & 0xff);
      buf.writeUInt32LE(id, 0);
      this.pages.set(id, buf);
    }
    this.nextPageId = preallocatedPages;
  }

  allocatePage(): number {
    const id = this.nextPageId++;
    const buf = Buffer.alloc(BUFFER_PAGE_SIZE, 0);
    buf.writeUInt32LE(id, 0);
    this.pages.set(id, buf);
    return id;
  }

  readPage(pageId: number, out: Buffer): void {
    this.diskReads++;
    const stored = this.pages.get(pageId);
    if (stored) {
      stored.copy(out, 0, 0, BUFFER_PAGE_SIZE);
    } else {
      out.fill(0);
      out.writeUInt32LE(pageId, 0);
    }
  }

  writePage(pageId: number, data: Buffer): void {
    this.diskWrites++;
    let stored = this.pages.get(pageId);
    if (!stored) {
      stored = Buffer.allocUnsafe(BUFFER_PAGE_SIZE);
      this.pages.set(pageId, stored);
    }
    data.copy(stored, 0, 0, BUFFER_PAGE_SIZE);
    if (pageId >= this.nextPageId) {
      this.nextPageId = pageId + 1;
    }
  }

  resetIoCounters(): void {
    this.diskReads = 0;
    this.diskWrites = 0;
  }
}

export interface BufferPoolStats {
  policy: "LRU" | "S3-FIFO";
  capacity: number;
  residentPages: number;
  hits: number;
  misses: number;
  hitRatioPct: number;
  evictions: number;
  dirtyFlushes: number;
  diskReads: number;
  diskWrites: number;
  promotionsToMain?: number;
  ghostHits?: number;
}

export interface BufferPoolEngine {
  fetchPage(pageId: number): Buffer;
  newPage(): { pageId: number; data: Buffer };
  unpinPage(pageId: number, isDirty?: boolean): void;
  flushPage(pageId: number): boolean;
  flushAll(): void;
  hasPage(pageId: number): boolean;
  resetStats(): void;
  getStats(): BufferPoolStats;
}

// =====================================================================
// 1. ΚΛΑΣΙΚΟΣ O(1) LRU BUFFER POOL (Baseline αναφοράς)
// =====================================================================

interface LruFrame {
  pageId: number;
  data: Buffer;
  pinCount: number;
  isDirty: boolean;
  prev: LruFrame | null;
  next: LruFrame | null;
}

export class LruBufferPool implements BufferPoolEngine {
  readonly capacity: number;
  readonly disk: DiskPageStore;

  private readonly table = new Map<number, LruFrame>();
  // Head = MRU (πιο πρόσφατο), Tail = LRU (υποψήφιο προς αποβολή)
  private head: LruFrame | null = null;
  private tail: LruFrame | null = null;
  private pinnedFrames = 0;

  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private dirtyFlushes = 0;

  constructor(capacity: number, disk: DiskPageStore) {
    if (capacity < 2)
      throw new Error("Το capacity πρέπει να είναι τουλάχιστον 2.");
    this.capacity = capacity;
    this.disk = disk;
  }

  private detach(frame: LruFrame): void {
    if (frame.prev) frame.prev.next = frame.next;
    else this.head = frame.next;

    if (frame.next) frame.next.prev = frame.prev;
    else this.tail = frame.prev;

    frame.prev = null;
    frame.next = null;
  }

  private pushFront(frame: LruFrame): void {
    frame.prev = null;
    frame.next = this.head;
    if (this.head) this.head.prev = frame;
    this.head = frame;
    if (!this.tail) this.tail = frame;
  }

  private evictIfNeeded(): Buffer | null {
    if (this.table.size < this.capacity) return null;
    if (this.pinnedFrames >= this.table.size) {
      throw new Error(
        "BUFFER_POOL_EXHAUSTED: Όλες οι σελίδες στο LRU Pool είναι pinned!",
      );
    }

    // Αναζήτηση από το Tail (LRU) προς το Head για την πρώτη unpinned σελίδα
    let victim = this.tail;
    while (victim && victim.pinCount > 0) {
      victim = victim.prev;
    }
    if (!victim) {
      throw new Error(
        "BUFFER_POOL_EXHAUSTED: Δεν βρέθηκε unpinned σελίδα προς αποβολή!",
      );
    }

    if (victim.isDirty) {
      this.disk.writePage(victim.pageId, victim.data);
      victim.isDirty = false;
      this.dirtyFlushes++;
    }

    this.detach(victim);
    this.table.delete(victim.pageId);
    this.evictions++;
    return victim.data; // Επαναχρησιμοποίηση του 4KB Buffer χωρίς νέο allocation!
  }

  fetchPage(pageId: number): Buffer {
    const existing = this.table.get(pageId);
    if (existing) {
      this.hits++;
      if (existing.pinCount === 0) this.pinnedFrames++;
      existing.pinCount++;
      // Κάθε cache hit στο LRU απαιτεί αποσύνδεση & επανεισαγωγή στην κορυφή της λίστας!
      if (this.head !== existing) {
        this.detach(existing);
        this.pushFront(existing);
      }
      return existing.data;
    }

    this.misses++;
    const reusedBuf = this.evictIfNeeded();
    const buf = reusedBuf ?? Buffer.allocUnsafe(BUFFER_PAGE_SIZE);
    this.disk.readPage(pageId, buf);

    const frame: LruFrame = {
      pageId,
      data: buf,
      pinCount: 1,
      isDirty: false,
      prev: null,
      next: null,
    };
    this.pinnedFrames++;
    this.table.set(pageId, frame);
    this.pushFront(frame);
    return buf;
  }

  newPage(): { pageId: number; data: Buffer } {
    const reusedBuf = this.evictIfNeeded();
    const pageId = this.disk.allocatePage();
    const buf = reusedBuf ?? Buffer.allocUnsafe(BUFFER_PAGE_SIZE);
    buf.fill(0);
    buf.writeUInt32LE(pageId, 0);

    const frame: LruFrame = {
      pageId,
      data: buf,
      pinCount: 1,
      isDirty: true,
      prev: null,
      next: null,
    };
    this.pinnedFrames++;
    this.table.set(pageId, frame);
    this.pushFront(frame);
    return { pageId, data: buf };
  }

  unpinPage(pageId: number, isDirty = false): void {
    const frame = this.table.get(pageId);
    if (!frame) return;
    if (isDirty) frame.isDirty = true;
    if (frame.pinCount > 0) {
      frame.pinCount--;
      if (frame.pinCount === 0) this.pinnedFrames--;
    }
  }

  flushPage(pageId: number): boolean {
    const frame = this.table.get(pageId);
    if (!frame || !frame.isDirty) return false;
    this.disk.writePage(frame.pageId, frame.data);
    frame.isDirty = false;
    this.dirtyFlushes++;
    return true;
  }

  flushAll(): void {
    for (const frame of this.table.values()) {
      if (frame.isDirty) {
        this.disk.writePage(frame.pageId, frame.data);
        frame.isDirty = false;
        this.dirtyFlushes++;
      }
    }
  }

  hasPage(pageId: number): boolean {
    return this.table.has(pageId);
  }

  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.dirtyFlushes = 0;
    this.disk.resetIoCounters();
  }

  getStats(): BufferPoolStats {
    const total = this.hits + this.misses;
    return {
      policy: "LRU",
      capacity: this.capacity,
      residentPages: this.table.size,
      hits: this.hits,
      misses: this.misses,
      hitRatioPct:
        total > 0 ? Number(((this.hits / total) * 100).toFixed(2)) : 0,
      evictions: this.evictions,
      dirtyFlushes: this.dirtyFlushes,
      diskReads: this.disk.diskReads,
      diskWrites: this.disk.diskWrites,
    };
  }
}

// =====================================================================
// 2. SCAN-RESISTANT S3-FIFO BUFFER POOL (Small 10% + Main 90% + Ghost)
// =====================================================================

type QueueTag = "S" | "M";

interface S3Frame {
  pageId: number;
  data: Buffer;
  pinCount: number;
  isDirty: boolean;
  freq: number; // 2-bit saturating counter [0..3]
  queue: QueueTag;
  prev: S3Frame | null;
  next: S3Frame | null;
}

class FrameFifo {
  // Head = νεότερη εισαγωγή, Tail = παλαιότερο στοιχείο (προς έλεγχο/αποβολή)
  head: S3Frame | null = null;
  tail: S3Frame | null = null;
  size = 0;
  pinnedCount = 0;

  pushHead(frame: S3Frame): void {
    frame.prev = null;
    frame.next = this.head;
    if (this.head) this.head.prev = frame;
    this.head = frame;
    if (!this.tail) this.tail = frame;
    this.size++;
    if (frame.pinCount > 0) this.pinnedCount++;
  }

  popTail(): S3Frame | null {
    const victim = this.tail;
    if (!victim) return null;
    this.remove(victim);
    return victim;
  }

  remove(frame: S3Frame): void {
    if (frame.prev) frame.prev.next = frame.next;
    else this.head = frame.next;

    if (frame.next) frame.next.prev = frame.prev;
    else this.tail = frame.prev;

    frame.prev = null;
    frame.next = null;
    this.size--;
    if (frame.pinCount > 0) this.pinnedCount--;
  }

  hasUnpinned(): boolean {
    return this.size > this.pinnedCount;
  }
}

export class S3FifoBufferPool implements BufferPoolEngine {
  readonly capacity: number;
  readonly smallCapacity: number;
  readonly mainCapacity: number;
  readonly ghostCapacity: number;
  readonly disk: DiskPageStore;

  private readonly table = new Map<number, S3Frame>();
  private readonly smallQ = new FrameFifo();
  private readonly mainQ = new FrameFifo();

  // Το Set στη V8 διατηρεί σειρά εισαγωγής (FIFO) με O(1) add/has/delete!
  private readonly ghostQ = new Set<number>();

  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private dirtyFlushes = 0;
  private promotionsToMain = 0;
  private ghostHits = 0;

  constructor(capacity: number, disk: DiskPageStore, smallRatio = 0.1) {
    if (capacity < 2)
      throw new Error("Το capacity πρέπει να είναι τουλάχιστον 2.");
    this.capacity = capacity;
    this.smallCapacity = Math.min(
      capacity - 1,
      Math.max(1, Math.floor(capacity * smallRatio)),
    );
    this.mainCapacity = capacity - this.smallCapacity;
    this.ghostCapacity = this.mainCapacity;
    this.disk = disk;
  }

  /** Εισάγει pageId στην Ghost FIFO (κρατώντας μόνο 4-byte ID, χωρίς Buffer δεδομένων) */
  private recordGhost(pageId: number): void {
    if (this.ghostQ.has(pageId)) {
      this.ghostQ.delete(pageId);
    } else if (this.ghostQ.size >= this.ghostCapacity) {
      const oldestGhost = this.ghostQ.values().next().value;
      if (oldestGhost !== undefined) {
        this.ghostQ.delete(oldestGhost);
      }
    }
    this.ghostQ.add(pageId);
  }

  private finalizeEviction(victim: S3Frame, addToGhost: boolean): Buffer {
    if (victim.isDirty) {
      this.disk.writePage(victim.pageId, victim.data);
      victim.isDirty = false;
      this.dirtyFlushes++;
    }
    this.table.delete(victim.pageId);
    if (addToGhost) {
      this.recordGhost(victim.pageId);
    }
    this.evictions++;
    return victim.data;
  }

  /**
   * Αποβάλλει 1 σελίδα από την Main FIFO με 2-bit Clock / FIFO-Reinsertion.
   */
  private evictFromMain(): Buffer {
    while (true) {
      const candidate = this.mainQ.popTail();
      if (!candidate) {
        throw new Error("Εσωτερικό σφάλμα: Η Main FIFO είναι άδεια.");
      }

      // Αν η σελίδα χρησιμοποιείται ενεργά (pinned), την επανατοποθετούμε στην αρχή
      if (candidate.pinCount > 0) {
        this.mainQ.pushHead(candidate);
        continue;
      }

      if (candidate.freq > 0) {
        candidate.freq--;
        this.mainQ.pushHead(candidate);
      } else {
        // Οι σελίδες που φεύγουν από την Main ΔΕΝ μπαίνουν στην Ghost Queue
        return this.finalizeEviction(candidate, false);
      }
    }
  }

  /**
   * Καρδιά του S3-FIFO Eviction:
   * - Αν η Small FIFO υπερβαίνει το 10% budget της (και έχει unpinned σελίδα), ελέγχουμε την ουρά της:
   *   * Αν `freq > 0`: προάγεται στην Main FIFO (με `freq = 0`)!
   *   * Αν `freq === 0` (π.χ. sequential scan!): αποβάλλεται αμέσως και το ID της μπαίνει στην Ghost!
   * - Αλλιώς αποβάλλουμε από την Main FIFO.
   */
  private ensureFreeSlot(): Buffer | null {
    if (this.table.size < this.capacity) return null;

    if (!this.smallQ.hasUnpinned() && !this.mainQ.hasUnpinned()) {
      throw new Error(
        "BUFFER_POOL_EXHAUSTED: Όλες οι σελίδες στο S3-FIFO Pool είναι pinned!",
      );
    }

    while (this.table.size >= this.capacity) {
      const shouldCheckSmall =
        this.smallQ.hasUnpinned() &&
        (this.smallQ.size >= this.smallCapacity || !this.mainQ.hasUnpinned());

      if (shouldCheckSmall) {
        let scansLeft = this.smallQ.size;
        while (scansLeft > 0) {
          scansLeft--;
          const tail = this.smallQ.popTail()!;

          if (tail.pinCount > 0) {
            this.smallQ.pushHead(tail);
            continue;
          }

          if (tail.freq > 0) {
            // Η σελίδα χτυπήθηκε >1 φορά στην Small -> Προαγωγή στην Main!
            tail.freq = 0;
            tail.queue = "M";
            this.mainQ.pushHead(tail);
            this.promotionsToMain++;

            if (
              this.mainQ.size > this.mainCapacity &&
              this.mainQ.hasUnpinned()
            ) {
              return this.evictFromMain();
            }
            break;
          } else {
            // One-hit wonder (Sequential Scan!) -> Άμεση αποβολή από την Small!
            return this.finalizeEviction(tail, true);
          }
        }
      } else {
        return this.evictFromMain();
      }
    }

    return null;
  }

  fetchPage(pageId: number): Buffer {
    const existing = this.table.get(pageId);
    if (existing) {
      this.hits++;
      if (existing.pinCount === 0) {
        if (existing.queue === "S") this.smallQ.pinnedCount++;
        else this.mainQ.pinnedCount++;
      }
      existing.pinCount++;
      // ΜΗΔΕΝ μετακινήσεις δεικτών! Μόνο saturating αύξηση 2-bit μετρητή!
      if (existing.freq < 3) {
        existing.freq++;
      }
      return existing.data;
    }

    this.misses++;
    const wasInGhost = this.ghostQ.delete(pageId);
    const reusedBuf = this.ensureFreeSlot();
    const buf = reusedBuf ?? Buffer.allocUnsafe(BUFFER_PAGE_SIZE);
    this.disk.readPage(pageId, buf);

    // Αν το pageId βρισκόταν στην Ghost FIFO, μπαίνει ΑΠΕΥΘΕΙΑΣ στην Main FIFO!
    const targetQueue: QueueTag = wasInGhost ? "M" : "S";
    if (wasInGhost) {
      this.ghostHits++;
      this.promotionsToMain++;
    }

    const frame: S3Frame = {
      pageId,
      data: buf,
      pinCount: 1,
      isDirty: false,
      freq: 0,
      queue: targetQueue,
      prev: null,
      next: null,
    };

    this.table.set(pageId, frame);
    if (targetQueue === "M") {
      this.mainQ.pushHead(frame);
    } else {
      this.smallQ.pushHead(frame);
    }
    return buf;
  }

  newPage(): { pageId: number; data: Buffer } {
    const reusedBuf = this.ensureFreeSlot();
    const pageId = this.disk.allocatePage();
    const buf = reusedBuf ?? Buffer.allocUnsafe(BUFFER_PAGE_SIZE);
    buf.fill(0);
    buf.writeUInt32LE(pageId, 0);

    const frame: S3Frame = {
      pageId,
      data: buf,
      pinCount: 1,
      isDirty: true,
      freq: 0,
      queue: "S",
      prev: null,
      next: null,
    };

    this.table.set(pageId, frame);
    this.smallQ.pushHead(frame);
    return { pageId, data: buf };
  }

  unpinPage(pageId: number, isDirty = false): void {
    const frame = this.table.get(pageId);
    if (!frame) return;
    if (isDirty) frame.isDirty = true;
    if (frame.pinCount > 0) {
      frame.pinCount--;
      if (frame.pinCount === 0) {
        if (frame.queue === "S") this.smallQ.pinnedCount--;
        else this.mainQ.pinnedCount--;
      }
    }
  }

  flushPage(pageId: number): boolean {
    const frame = this.table.get(pageId);
    if (!frame || !frame.isDirty) return false;
    this.disk.writePage(frame.pageId, frame.data);
    frame.isDirty = false;
    this.dirtyFlushes++;
    return true;
  }

  flushAll(): void {
    for (const frame of this.table.values()) {
      if (frame.isDirty) {
        this.disk.writePage(frame.pageId, frame.data);
        frame.isDirty = false;
        this.dirtyFlushes++;
      }
    }
  }

  hasPage(pageId: number): boolean {
    return this.table.has(pageId);
  }

  isInMainQueue(pageId: number): boolean {
    return this.table.get(pageId)?.queue === "M";
  }

  isInGhostQueue(pageId: number): boolean {
    return this.ghostQ.has(pageId);
  }

  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.dirtyFlushes = 0;
    this.promotionsToMain = 0;
    this.ghostHits = 0;
    this.disk.resetIoCounters();
  }

  getStats(): BufferPoolStats {
    const total = this.hits + this.misses;
    return {
      policy: "S3-FIFO",
      capacity: this.capacity,
      residentPages: this.table.size,
      hits: this.hits,
      misses: this.misses,
      hitRatioPct:
        total > 0 ? Number(((this.hits / total) * 100).toFixed(2)) : 0,
      evictions: this.evictions,
      dirtyFlushes: this.dirtyFlushes,
      diskReads: this.disk.diskReads,
      diskWrites: this.disk.diskWrites,
      promotionsToMain: this.promotionsToMain,
      ghostHits: this.ghostHits,
    };
  }
}
