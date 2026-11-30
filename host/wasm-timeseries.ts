// Οργανώνει κάθε μετρική σε Gorilla Chunks σταθερού μεγέθους
// (π.χ. 4.096 σημεία ανά chunk, όπως το Prometheus TSDB) κρατώντας
// Zone Map metadata(minTs, maxTs) ώστε τα χρονικά ερωτήματα να προσπερνούν
// ακαριαία όσα chunks βρίσκονται εκτός παραθύρου:

import {
  memory,
  tsInitArena,
  tsResetArena,
  tsAllocAligned,
  gorillaEncodeBlock,
  gorillaDecodeBlock,
  gorillaAccumulateRangeAgg,
  gorillaInitBuckets,
  gorillaAccumulateBuckets,
} from "../build/release.js";

export interface GorillaChunkMeta {
  blockPtr: number;
  byteLength: number;
  count: number;
  minTs: number;
  maxTs: number;
}

export interface RangeAggResult {
  count: number;
  sum: number;
  min: number;
  max: number;
  avg: number;
  chunksScanned: number;
  chunksSkipped: number;
}

export interface TimeBucketRow {
  bucketStartTs: number;
  count: number;
  avg: number;
  min: number;
  max: number;
}

/**
 * Time-Series Storage Engine με Gorilla Chunks στη μνήμη του Wasm & Zone Map Pruning.
 */
export class WasmTimeSeriesEngine {
  readonly chunkCapacity: number;
  private readonly maxBuckets: number;

  // Κοινόχρηστα staging buffers στη linear memory του Wasm
  private readonly tsStagePtr: number;
  private readonly valStagePtr: number;
  private readonly scratchCompressPtr: number;
  private readonly statsPtr: number;

  private readonly bCountsPtr: number;
  private readonly bSumsPtr: number;
  private readonly bMinsPtr: number;
  private readonly bMaxsPtr: number;

  private readonly seriesChunks = new Map<string, GorillaChunkMeta[]>();

  constructor(
    arenaBytes = 16 * 1024 * 1024,
    chunkCapacity = 4096,
    maxBuckets = 4096,
  ) {
    this.chunkCapacity = chunkCapacity;
    this.maxBuckets = maxBuckets;

    tsInitArena(arenaBytes);
    tsResetArena();

    this.tsStagePtr = tsAllocAligned(chunkCapacity * 8);
    this.valStagePtr = tsAllocAligned(chunkCapacity * 8);
    // Worst-case Gorilla μέγεθος (~18 bytes/point + 32 header)
    this.scratchCompressPtr = tsAllocAligned(chunkCapacity * 20 + 64);
    this.statsPtr = tsAllocAligned(32);

    this.bCountsPtr = tsAllocAligned(maxBuckets * 4);
    this.bSumsPtr = tsAllocAligned(maxBuckets * 8);
    this.bMinsPtr = tsAllocAligned(maxBuckets * 8);
    this.bMaxsPtr = tsAllocAligned(maxBuckets * 8);
  }

  /**
   * Καταχωρεί μαζικά σημεία (timestamps, values) για μια χρονοσειρά,
   * χωρίζοντάς τα αυτόματα σε συμπιεσμένα Gorilla Chunks.
   */
  ingestBatch(
    series: string,
    timestamps: Float64Array | number[],
    values: Float64Array | number[],
  ): void {
    if (timestamps.length !== values.length) {
      throw new Error(
        "Τα timestamps και τα values πρέπει να έχουν ίδιο μήκος.",
      );
    }

    let chunks = this.seriesChunks.get(series);
    if (!chunks) {
      chunks = [];
      this.seriesChunks.set(series, chunks);
    }

    const total = timestamps.length;
    let offset = 0;

    while (offset < total) {
      const len = Math.min(this.chunkCapacity, total - offset);
      const tsView = new Float64Array(memory.buffer, this.tsStagePtr, len);
      const valView = new Float64Array(memory.buffer, this.valStagePtr, len);

      let minTs = Infinity;
      let maxTs = -Infinity;

      for (let i = 0; i < len; i++) {
        const t = timestamps[offset + i];
        tsView[i] = t;
        valView[i] = values[offset + i];
        if (t < minTs) minTs = t;
        if (t > maxTs) maxTs = t;
      }

      const compBytes = gorillaEncodeBlock(
        this.tsStagePtr,
        this.valStagePtr,
        len,
        this.scratchCompressPtr,
      );

      // Δέσμευση ακριβούς χώρου στο Wasm Arena μόνο για τα συμπιεσμένα bytes!
      const permanentPtr = tsAllocAligned(compBytes);
      new Uint8Array(memory.buffer, permanentPtr, compBytes).set(
        new Uint8Array(memory.buffer, this.scratchCompressPtr, compBytes),
      );

      chunks.push({
        blockPtr: permanentPtr,
        byteLength: compBytes,
        count: len,
        minTs,
        maxTs,
      });

      offset += len;
    }
  }

  /** Επιστρέφει στατιστικά συμπίεσης για μια χρονοσειρά */
  getCompressionStats(series: string): {
    totalPoints: number;
    numChunks: number;
    rawBytes: number;
    compressedBytes: number;
    bytesPerPoint: number;
    compressionRatio: number;
  } {
    const chunks = this.seriesChunks.get(series) ?? [];
    let totalPoints = 0;
    let compressedBytes = 0;
    for (const c of chunks) {
      totalPoints += c.count;
      compressedBytes += c.byteLength;
    }
    const rawBytes = totalPoints * 16; // 8 bytes timestamp + 8 bytes float64
    return {
      totalPoints,
      numChunks: chunks.length,
      rawBytes,
      compressedBytes,
      bytesPerPoint: totalPoints > 0 ? compressedBytes / totalPoints : 0,
      compressionRatio: compressedBytes > 0 ? rawBytes / compressedBytes : 0,
    };
  }

  /** Πλήρης αποσυμπίεση όλων των σημείων μιας χρονοσειράς */
  decodeAll(series: string): {
    timestamps: Float64Array;
    values: Float64Array;
  } {
    const chunks = this.seriesChunks.get(series) ?? [];
    const total = chunks.reduce((acc, c) => acc + c.count, 0);
    const outTs = new Float64Array(total);
    const outVal = new Float64Array(total);

    let pos = 0;
    for (const c of chunks) {
      const n = gorillaDecodeBlock(
        c.blockPtr,
        this.tsStagePtr,
        this.valStagePtr,
      );
      outTs.set(new Float64Array(memory.buffer, this.tsStagePtr, n), pos);
      outVal.set(new Float64Array(memory.buffer, this.valStagePtr, n), pos);
      pos += n;
    }
    return { timestamps: outTs, values: outVal };
  }

  /**
   * Εκτελεί Range Aggregation [startTs, endTs] με Zone Map Chunk Pruning
   * και streaming Gorilla αποκωδικοποίηση μέσα στο Wasm.
   */
  queryRange(series: string, startTs: number, endTs: number): RangeAggResult {
    const chunks = this.seriesChunks.get(series) ?? [];
    const statsView = new Float64Array(memory.buffer, this.statsPtr, 4);
    statsView[0] = 0; // count
    statsView[1] = 0; // sum
    statsView[2] = Infinity; // min
    statsView[3] = -Infinity; // max

    let chunksScanned = 0;
    let chunksSkipped = 0;

    for (const c of chunks) {
      // Zone Map Pruning: αν το chunk είναι εξ ολοκλήρου εκτός παραθύρου, το προσπερνάμε σε O(1)!
      if (c.maxTs < startTs || c.minTs > endTs) {
        chunksSkipped++;
        continue;
      }
      chunksScanned++;
      gorillaAccumulateRangeAgg(c.blockPtr, startTs, endTs, this.statsPtr);
    }

    const finalView = new Float64Array(memory.buffer, this.statsPtr, 4);
    const count = finalView[0];
    const sum = finalView[1];
    return {
      count,
      sum,
      min: count > 0 ? finalView[2] : NaN,
      max: count > 0 ? finalView[3] : NaN,
      avg: count > 0 ? sum / count : NaN,
      chunksScanned,
      chunksSkipped,
    };
  }

  /**
   * Time-Window Downsampling (π.χ. ανά 60s = ανά λεπτό):
   * Επιστρέφει μη κενά χρονικά buckets με (count, avg, min, max).
   */
  downsample(
    series: string,
    startTs: number,
    bucketWidth: number,
    numBuckets: number,
  ): TimeBucketRow[] {
    if (numBuckets > this.maxBuckets) {
      throw new Error(
        `Το numBuckets υπερβαίνει το maxBuckets (${this.maxBuckets})`,
      );
    }

    gorillaInitBuckets(
      numBuckets,
      this.bCountsPtr,
      this.bSumsPtr,
      this.bMinsPtr,
      this.bMaxsPtr,
    );

    const endExclusive = startTs + bucketWidth * numBuckets;
    const chunks = this.seriesChunks.get(series) ?? [];

    for (const c of chunks) {
      if (c.maxTs < startTs || c.minTs >= endExclusive) continue;
      gorillaAccumulateBuckets(
        c.blockPtr,
        startTs,
        bucketWidth,
        numBuckets,
        this.bCountsPtr,
        this.bSumsPtr,
        this.bMinsPtr,
        this.bMaxsPtr,
      );
    }

    const counts = new Int32Array(memory.buffer, this.bCountsPtr, numBuckets);
    const sums = new Float64Array(memory.buffer, this.bSumsPtr, numBuckets);
    const mins = new Float64Array(memory.buffer, this.bMinsPtr, numBuckets);
    const maxs = new Float64Array(memory.buffer, this.bMaxsPtr, numBuckets);

    const rows: TimeBucketRow[] = [];
    for (let b = 0; b < numBuckets; b++) {
      const cnt = counts[b];
      if (cnt > 0) {
        rows.push({
          bucketStartTs: startTs + b * bucketWidth,
          count: cnt,
          avg: sums[b] / cnt,
          min: mins[b],
          max: maxs[b],
        });
      }
    }
    return rows;
  }
}
