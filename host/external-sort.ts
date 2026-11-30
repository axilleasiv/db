import { open, mkdir, rm, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";

export type SortComparator<T> = (a: T, b: T) => number;

export interface RecordCodec<T> {
  encode(item: T): Buffer;
  decode(buf: Buffer): T;
}

export const JsonCodec = <T>(): RecordCodec<T> => ({
  encode: (item: T) => Buffer.from(JSON.stringify(item), "utf8"),
  decode: (buf: Buffer) => JSON.parse(buf.toString("utf8")) as T,
});

export interface ExternalSortOptions<T> {
  /** Φάκελος προσωρινών Sorted Runs στον δίσκο */
  tempDir: string;
  /** Αυστηρό όριο μνήμης (σε bytes) για τη συλλογή εγγραφών και τα buffers συγχώνευσης */
  workMemBytes: number;
  /** Συνάρτηση σύγκρισης (< 0 αν το a προηγείται του b) */
  compare: SortComparator<T>;
  /** Μέγιστος αριθμός αρχείων που ενώνονται ταυτόχρονα ανά πέρασμα (προεπιλογή: αυτόματα από το workMemBytes) */
  maxFanIn?: number;
  /** Μέγεθος buffer ανάγνωσης/εγγραφής ανά ανοιχτό αρχείο (προεπιλογή: 8 KB) */
  ioPageBytes?: number;
  /** Σειριοποιητής εγγραφών (προεπιλογή: UTF-8 JSON) */
  codec?: RecordCodec<T>;
}

export interface ExternalSortStats {
  totalRecordsIn: number;
  totalRecordsOut: number;
  totalPayloadBytes: number;
  workMemBudgetBytes: number;
  peakRunBufferBytes: number;
  peakMergeBufferBytes: number;
  initialRunsSpilled: number;
  mergePasses: number;
  diskBytesWritten: number;
  diskBytesRead: number;
  usedInMemoryFastPath: boolean;
}

// =====================================================================
// 1. BINARY MIN-HEAP ΓΙΑ K-WAY MERGE ΣΕ O(log K) ΑΝΑ ΕΓΓΡΑΦΗ
// =====================================================================

interface HeapEntry<T> {
  value: T;
  runIndex: number; // Tie-breaker για σταθερότητα ταξινόμησης
  reader: BufferedRunReader<T>;
}

class BinaryMinHeap<T> {
  private readonly data: HeapEntry<T>[] = [];
  private readonly compare: SortComparator<T>;

  constructor(compare: SortComparator<T>) {
    this.compare = compare;
  }

  get size(): number {
    return this.data.length;
  }

  private lessThan(a: HeapEntry<T>, b: HeapEntry<T>): boolean {
    const cmp = this.compare(a.value, b.value);
    return cmp !== 0 ? cmp < 0 : a.runIndex < b.runIndex;
  }

  push(entry: HeapEntry<T>): void {
    this.data.push(entry);
    this.siftUp(this.data.length - 1);
  }

  pop(): HeapEntry<T> | undefined {
    const n = this.data.length;
    if (n === 0) return undefined;
    const top = this.data[0];
    const last = this.data.pop()!;
    if (n > 1) {
      this.data[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  /** Αντικαθιστά την κορυφή σε 1 μόνο siftDown (πιο γρήγορο από pop + push) */
  replaceTop(entry: HeapEntry<T>): void {
    this.data[0] = entry;
    this.siftDown(0);
  }

  peek(): HeapEntry<T> | undefined {
    return this.data[0];
  }

  private siftUp(idx: number): void {
    while (idx > 0) {
      const parent = (idx - 1) >>> 1;
      if (this.lessThan(this.data[idx], this.data[parent])) {
        const tmp = this.data[idx];
        this.data[idx] = this.data[parent];
        this.data[parent] = tmp;
        idx = parent;
      } else {
        break;
      }
    }
  }

  private siftDown(idx: number): void {
    const n = this.data.length;
    while (true) {
      let smallest = idx;
      const left = (idx << 1) + 1;
      const right = left + 1;

      if (left < n && this.lessThan(this.data[left], this.data[smallest])) {
        smallest = left;
      }
      if (right < n && this.lessThan(this.data[right], this.data[smallest])) {
        smallest = right;
      }
      if (smallest === idx) break;

      const tmp = this.data[idx];
      this.data[idx] = this.data[smallest];
      this.data[smallest] = tmp;
      idx = smallest;
    }
  }
}

// =====================================================================
// 2. STREAMING RUN READER & WRITER (Binary Framed: [u32LE len][bytes])
// =====================================================================

class BufferedRunWriter<T> {
  private readonly filePath: string;
  private readonly codec: RecordCodec<T>;
  private handle: FileHandle | null = null;
  private buf: Buffer;
  private offset = 0;
  private filePos = 0;

  constructor(filePath: string, pageBytes: number, codec: RecordCodec<T>) {
    this.filePath = filePath;
    this.codec = codec;
    this.buf = Buffer.allocUnsafe(pageBytes);
  }

  async open(): Promise<void> {
    this.handle = await open(this.filePath, "w");
  }

  async writeRecord(item: T): Promise<number> {
    const payload = this.codec.encode(item);
    const frameBytes = 4 + payload.length;

    if (this.offset + frameBytes > this.buf.length) {
      await this.flushBuffer();
      // Αν μία μεμονωμένη εγγραφή είναι μεγαλύτερη από το page size, μεγαλώνουμε το buffer
      if (frameBytes > this.buf.length) {
        this.buf = Buffer.allocUnsafe(frameBytes);
      }
    }

    this.buf.writeUInt32LE(payload.length, this.offset);
    payload.copy(this.buf, this.offset + 4);
    this.offset += frameBytes;
    return frameBytes;
  }

  private async flushBuffer(): Promise<void> {
    if (this.offset === 0 || !this.handle) return;
    await this.handle.write(this.buf, 0, this.offset, this.filePos);
    this.filePos += this.offset;
    this.offset = 0;
  }

  async close(): Promise<number> {
    try {
      await this.flushBuffer();
    } finally {
      if (this.handle) {
        await this.handle.close();
        this.handle = null;
      }
    }
    return this.filePos;
  }
}

class BufferedRunReader<T> {
  readonly filePath: string;
  private readonly codec: RecordCodec<T>;
  private readonly statsSink: { diskBytesRead: number };
  private handle: FileHandle | null = null;
  private buf: Buffer;
  private pos = 0;
  private filled = 0;
  private fileOffset = 0;
  private eof = false;

  constructor(
    filePath: string,
    pageBytes: number,
    codec: RecordCodec<T>,
    statsSink: { diskBytesRead: number },
  ) {
    this.filePath = filePath;
    this.codec = codec;
    this.statsSink = statsSink;
    this.buf = Buffer.allocUnsafe(pageBytes);
  }

  get bufferByteLength(): number {
    return this.buf.length;
  }

  async open(): Promise<void> {
    this.handle = await open(this.filePath, "r");
  }

  private async ensureAvailable(neededBytes: number): Promise<boolean> {
    if (this.filled - this.pos >= neededBytes) return true;
    if (this.eof || !this.handle) return false;

    // Μετακίνηση των αδιάβαστων bytes στην αρχή του page buffer
    const unread = this.filled - this.pos;
    if (this.pos > 0 && unread > 0) {
      this.buf.copyWithin(0, this.pos, this.filled);
    }
    this.pos = 0;
    this.filled = unread;

    if (neededBytes > this.buf.length) {
      const bigger = Buffer.allocUnsafe(neededBytes);
      if (this.filled > 0) this.buf.copy(bigger, 0, 0, this.filled);
      this.buf = bigger;
    }

    while (this.filled < neededBytes && !this.eof) {
      const { bytesRead } = await this.handle.read(
        this.buf,
        this.filled,
        this.buf.length - this.filled,
        this.fileOffset,
      );
      if (bytesRead === 0) {
        this.eof = true;
        break;
      }
      this.filled += bytesRead;
      this.fileOffset += bytesRead;
      this.statsSink.diskBytesRead += bytesRead;
    }

    return this.filled >= neededBytes;
  }

  async nextRecord(): Promise<T | null> {
    const hasHeader = await this.ensureAvailable(4);
    if (!hasHeader) {
      if (this.filled - this.pos === 0) {
        await this.close();
        return null;
      }
      throw new Error(`Κατεστραμμένο header στο Sorted Run: ${this.filePath}`);
    }

    const payloadLen = this.buf.readUInt32LE(this.pos);
    const totalFrame = 4 + payloadLen;

    const hasFrame = await this.ensureAvailable(totalFrame);
    if (!hasFrame) {
      throw new Error(`Απρόσμενο EOF στη μέση εγγραφής στο: ${this.filePath}`);
    }

    const slice = this.buf.subarray(this.pos + 4, this.pos + totalFrame);
    const decoded = this.codec.decode(slice);
    this.pos += totalFrame;
    return decoded;
  }

  async close(): Promise<void> {
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
  }
}

// =====================================================================
// 3. EXTERNAL K-WAY MERGE SORTER (Με Multi-Pass & Streaming Top-K)
// =====================================================================

export class ExternalMergeSorter<T> {
  private readonly tempDir: string;
  private readonly workMemBytes: number;
  private readonly compare: SortComparator<T>;
  private readonly ioPageBytes: number;
  private readonly maxFanIn: number;
  private readonly codec: RecordCodec<T>;

  private runCounter = 0;
  private lastStats: ExternalSortStats;

  constructor(options: ExternalSortOptions<T>) {
    if (options.workMemBytes < 8192) {
      throw new Error(
        "Το workMemBytes πρέπει να είναι τουλάχιστον 8 KB (8192 bytes).",
      );
    }

    this.tempDir = options.tempDir;
    this.workMemBytes = options.workMemBytes;
    this.compare = options.compare;
    this.codec = options.codec ?? JsonCodec<T>();

    // Προσαρμογή page size ώστε να χωράνε τουλάχιστον 4 input streams + 1 output buffer μέσα στο workMemBytes!
    const defaultPage = Math.min(
      8192,
      Math.max(1024, Math.floor(options.workMemBytes / 8)),
    );
    this.ioPageBytes = options.ioPageBytes ?? defaultPage;

    const autoFanIn = Math.max(
      2,
      Math.floor(this.workMemBytes / this.ioPageBytes) - 1,
    );
    this.maxFanIn = options.maxFanIn
      ? Math.max(2, Math.min(options.maxFanIn, autoFanIn))
      : autoFanIn;

    this.lastStats = this.emptyStats();
  }

  private emptyStats(): ExternalSortStats {
    return {
      totalRecordsIn: 0,
      totalRecordsOut: 0,
      totalPayloadBytes: 0,
      workMemBudgetBytes: this.workMemBytes,
      peakRunBufferBytes: 0,
      peakMergeBufferBytes: 0,
      initialRunsSpilled: 0,
      mergePasses: 0,
      diskBytesWritten: 0,
      diskBytesRead: 0,
      usedInMemoryFastPath: false,
    };
  }

  getStats(): ExternalSortStats {
    return { ...this.lastStats };
  }

  private nextRunFilePath(prefix: string): string {
    const id = String(this.runCounter++).padStart(5, "0");
    return path.join(this.tempDir, `${prefix}_${id}.run`);
  }

  private async writeSortedChunkToRun(
    records: Array<{ item: T; encoded: Buffer }>,
    prefix: string,
  ): Promise<{ filePath: string; bytesWritten: number }> {
    records.sort((a, b) => this.compare(a.item, b.item));

    const filePath = this.nextRunFilePath(prefix);
    const handle = await open(filePath, "w");
    let filePos = 0;

    try {
      const outBuf = Buffer.allocUnsafe(this.ioPageBytes);
      let offset = 0;

      for (let i = 0; i < records.length; i++) {
        const payload = records[i].encoded;
        const frameLen = 4 + payload.length;

        if (offset + frameLen > outBuf.length) {
          if (offset > 0) {
            await handle.write(outBuf, 0, offset, filePos);
            filePos += offset;
            offset = 0;
          }
          if (frameLen > outBuf.length) {
            const single = Buffer.allocUnsafe(frameLen);
            single.writeUInt32LE(payload.length, 0);
            payload.copy(single, 4);
            await handle.write(single, 0, frameLen, filePos);
            filePos += frameLen;
            continue;
          }
        }

        outBuf.writeUInt32LE(payload.length, offset);
        payload.copy(outBuf, offset + 4);
        offset += frameLen;
      }

      if (offset > 0) {
        await handle.write(outBuf, 0, offset, filePos);
        filePos += offset;
      }
    } finally {
      await handle.close();
    }

    return { filePath, bytesWritten: filePos };
  }

  /**
   * Ενώνει μια ομάδα έως `maxFanIn` αρχείων σε 1 νέο Sorted Run στον δίσκο
   * (χρησιμοποιείται όταν χρειάζονται πολλαπλά περάσματα συγχώνευσης).
   */
  private async mergeRunsToFile(
    runFiles: string[],
    stats: ExternalSortStats,
  ): Promise<string> {
    const outPath = this.nextRunFilePath("merged");
    const writer = new BufferedRunWriter<T>(
      outPath,
      this.ioPageBytes,
      this.codec,
    );
    const readers = runFiles.map(
      (fp) => new BufferedRunReader<T>(fp, this.ioPageBytes, this.codec, stats),
    );

    try {
      await writer.open();
      const heap = new BinaryMinHeap<T>(this.compare);

      for (let i = 0; i < readers.length; i++) {
        await readers[i].open();
        const first = await readers[i].nextRecord();
        if (first !== null) {
          heap.push({ value: first, runIndex: i, reader: readers[i] });
        }
      }

      const memNow =
        this.ioPageBytes +
        readers.reduce((sum, r) => sum + r.bufferByteLength, 0);
      if (memNow > stats.peakMergeBufferBytes) {
        stats.peakMergeBufferBytes = memNow;
      }

      while (heap.size > 0) {
        const top = heap.peek()!;
        await writer.writeRecord(top.value);

        const nextVal = await top.reader.nextRecord();
        if (nextVal !== null) {
          heap.replaceTop({
            value: nextVal,
            runIndex: top.runIndex,
            reader: top.reader,
          });
        } else {
          heap.pop();
        }
      }
    } finally {
      await Promise.all(readers.map((r) => r.close()));
      const written = await writer.close();
      stats.diskBytesWritten += written;
    }

    // Άμεση διαγραφή των παλιών runs ώστε να μη διπλασιάζεται άσκοπα ο χώρος στον δίσκο
    await Promise.all(runFiles.map((fp) => unlink(fp).catch(() => {})));
    return outPath;
  }

  /**
   * Ταξινομεί οποιοδήποτε Sync ή Async Iterable με αυστηρό memory budget,
   * αποδίδοντας τα αποτελέσματα streaming (ιδανικό και για ORDER BY ... LIMIT K!).
   */
  async *sortStream(
    source: Iterable<T> | AsyncIterable<T>,
    options?: { offset?: number; limit?: number },
  ): AsyncGenerator<T, void, unknown> {
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? Infinity;

    const stats = this.emptyStats();
    this.lastStats = stats;

    if (limit <= 0) return;

    let dirCreated = false;
    const activeRuns: string[] = [];
    let openFinalReaders: BufferedRunReader<T>[] = [];

    try {
      // ---------------- ΦΑΣΗ 1: RUN GENERATION ----------------
      let memChunk: Array<{ item: T; encoded: Buffer }> = [];
      let currentChunkBytes = 0;

      for await (const item of source) {
        const encoded = this.codec.encode(item);
        const frameBytes = 4 + encoded.length;

        stats.totalRecordsIn++;
        stats.totalPayloadBytes += frameBytes;

        // Αν η νέα εγγραφή ξεπερνά το workMemBytes, κάνουμε Spill στον δίσκο!
        if (
          memChunk.length > 0 &&
          currentChunkBytes + frameBytes > this.workMemBytes
        ) {
          if (!dirCreated) {
            await mkdir(this.tempDir, { recursive: true });
            dirCreated = true;
          }
          if (currentChunkBytes > stats.peakRunBufferBytes) {
            stats.peakRunBufferBytes = currentChunkBytes;
          }

          const { filePath, bytesWritten } = await this.writeSortedChunkToRun(
            memChunk,
            "run",
          );
          activeRuns.push(filePath);
          stats.initialRunsSpilled++;
          stats.diskBytesWritten += bytesWritten;

          memChunk = [];
          currentChunkBytes = 0;
        }

        memChunk.push({ item, encoded });
        currentChunkBytes += frameBytes;
        if (currentChunkBytes > stats.peakRunBufferBytes) {
          stats.peakRunBufferBytes = currentChunkBytes;
        }
      }

      // Fast-Path: Αν δεν έγινε ΚΑΝΕΝΑ spill στον δίσκο, ταξινομούμε κατευθείαν στη RAM!
      if (activeRuns.length === 0) {
        stats.usedInMemoryFastPath = true;
        memChunk.sort((a, b) => this.compare(a.item, b.item));

        const end = Math.min(memChunk.length, offset + limit);
        for (let i = offset; i < end; i++) {
          stats.totalRecordsOut++;
          yield memChunk[i].item;
        }
        memChunk = [];
        return;
      }

      // Αλλιώς γράφουμε και το τελευταίο υπόλοιπο buffer ως Sorted Run
      if (memChunk.length > 0) {
        const { filePath, bytesWritten } = await this.writeSortedChunkToRun(
          memChunk,
          "run",
        );
        activeRuns.push(filePath);
        stats.initialRunsSpilled++;
        stats.diskBytesWritten += bytesWritten;
        memChunk = [];
        currentChunkBytes = 0;
      }

      // ---------------- ΦΑΣΗ 2: MULTI-PASS MERGE (αν runs > maxFanIn) ----------------
      while (activeRuns.length > this.maxFanIn) {
        stats.mergePasses++;
        const nextGeneration: string[] = [];

        for (let i = 0; i < activeRuns.length; i += this.maxFanIn) {
          const batch = activeRuns.slice(i, i + this.maxFanIn);
          if (batch.length === 1) {
            nextGeneration.push(batch[0]);
          } else {
            const mergedPath = await this.mergeRunsToFile(batch, stats);
            nextGeneration.push(mergedPath);
          }
        }

        activeRuns.length = 0;
        activeRuns.push(...nextGeneration);
      }

      // ---------------- ΦΑΣΗ 3: ΤΕΛΙΚΟ STREAMING K-WAY MERGE ----------------
      stats.mergePasses++;
      openFinalReaders = activeRuns.map(
        (fp) =>
          new BufferedRunReader<T>(fp, this.ioPageBytes, this.codec, stats),
      );

      const heap = new BinaryMinHeap<T>(this.compare);
      for (let i = 0; i < openFinalReaders.length; i++) {
        await openFinalReaders[i].open();
        const first = await openFinalReaders[i].nextRecord();
        if (first !== null) {
          heap.push({
            value: first,
            runIndex: i,
            reader: openFinalReaders[i],
          });
        }
      }

      const finalMergeMem = openFinalReaders.reduce(
        (sum, r) => sum + r.bufferByteLength,
        0,
      );
      if (finalMergeMem > stats.peakMergeBufferBytes) {
        stats.peakMergeBufferBytes = finalMergeMem;
      }

      let skipped = 0;
      let emitted = 0;

      while (heap.size > 0 && emitted < limit) {
        const top = heap.peek()!;
        const currentItem = top.value;

        const nextVal = await top.reader.nextRecord();
        if (nextVal !== null) {
          heap.replaceTop({
            value: nextVal,
            runIndex: top.runIndex,
            reader: top.reader,
          });
        } else {
          heap.pop();
        }

        if (skipped < offset) {
          skipped++;
          continue;
        }

        emitted++;
        stats.totalRecordsOut++;
        yield currentItem;
      }
    } finally {
      // Εγγυημένο κλείσιμο FileHandles & καθαρισμός temp αρχείων ακόμα και σε πρόωρο `break`!
      await Promise.all(openFinalReaders.map((r) => r.close().catch(() => {})));
      if (dirCreated) {
        await rm(this.tempDir, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    }
  }

  /** Βοηθητική μέθοδος που επιστρέφει πίνακα (για μικρότερα αποτελέσματα ή LIMIT queries) */
  async sortToArray(
    source: Iterable<T> | AsyncIterable<T>,
    options?: { offset?: number; limit?: number },
  ): Promise<T[]> {
    const out: T[] = [];
    for await (const item of this.sortStream(source, options)) {
      out.push(item);
    }
    return out;
  }
}
