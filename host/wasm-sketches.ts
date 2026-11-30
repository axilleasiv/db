import {
  memory,
  sketchInitArena,
  sketchResetArena,
  sketchAllocAligned,
  hllAddU32,
  hllAddBytes,
  hllAddBatchU32,
  hllMergeSimd,
  hllEstimate,
  cmsAddU32,
  cmsAddBytes,
  cmsAddBatchU32,
  cmsEstimateU32,
  cmsEstimateBytes,
  cmsMergeSimd,
} from "../build/release.js";

let strScratchPtr = 0;
let strScratchCap = 0;

/**
 * Αρχικοποιεί το κοινόχρηστο Wasm Arena για τα Probabilistic Sketches.
 */
export function initWasmSketchArena(
  arenaBytes = 16 * 1024 * 1024,
  maxStringBytes = 4096,
): void {
  sketchInitArena(arenaBytes);
  sketchResetArena();
  strScratchCap = maxStringBytes;
  strScratchPtr = sketchAllocAligned(maxStringBytes);
}

function writeScratchUtf8(text: string): number {
  const buf = Buffer.from(text, "utf8");
  const len = Math.min(buf.length, strScratchCap);
  new Uint8Array(memory.buffer, strScratchPtr, len).set(buf.subarray(0, len));
  return len;
}

/**
 * Wasm HyperLogLog (HLL) για εκτίμηση `COUNT(DISTINCT)` με σταθερή μνήμη.
 * - precision = 12 -> 4 KB (τυπικό σφάλμα ~1.62%)
 * - precision = 14 -> 16 KB (τυπικό σφάλμα ~0.81%)
 */
export class WasmHyperLogLog {
  readonly precision: number;
  readonly numRegisters: number;
  readonly regPtr: number;

  constructor(precision = 14) {
    if (precision < 4 || precision > 18) {
      throw new Error(
        "Το precision του HyperLogLog πρέπει να είναι μεταξύ 4 και 18.",
      );
    }
    this.precision = precision;
    this.numRegisters = 1 << precision;
    this.regPtr = sketchAllocAligned(this.numRegisters);
  }

  addInt(value: number): void {
    hllAddU32(this.regPtr, this.precision, value >>> 0);
  }

  addString(value: string): void {
    const byteLen = writeScratchUtf8(value);
    hllAddBytes(this.regPtr, this.precision, strScratchPtr, byteLen);
  }

  /** Zero-Copy εισαγωγή από προ-δεσμευμένο buffer στη μνήμη του Wasm */
  addBatchFromPtr(keysPtr: number, count: number): void {
    hllAddBatchU32(this.regPtr, this.precision, keysPtr, count);
  }

  /** SIMD συγχώνευση (`i8x16.max_u`) με άλλο HyperLogLog ίδιου precision */
  merge(other: WasmHyperLogLog): void {
    if (this.precision !== other.precision) {
      throw new Error("Τα δύο HLL sketches πρέπει να έχουν το ίδιο precision.");
    }
    hllMergeSimd(this.regPtr, other.regPtr, this.numRegisters);
  }

  count(): number {
    return Math.round(hllEstimate(this.regPtr, this.precision));
  }

  theoreticalStandardError(): number {
    return 1.04 / Math.sqrt(this.numRegisters);
  }

  byteSize(): number {
    return this.numRegisters;
  }
}

/**
 * Wasm Count-Min Sketch (CMS) για εκτίμηση συχνοτήτων & Heavy Hitters.
 * - depth = 4, width = 4096 -> 64 KB (σφάλμα <= e*N / 4096 με πιθανότητα >= 98.2%)
 */
export class WasmCountMinSketch {
  readonly depth: number;
  readonly width: number;
  readonly totalCells: number;
  readonly tablePtr: number;

  constructor(depth = 4, width = 4096) {
    if (depth < 1 || (width & (width - 1)) !== 0) {
      throw new Error(
        "Το width πρέπει να είναι δύναμη του 2 (π.χ. 1024, 2048, 4096).",
      );
    }
    this.depth = depth;
    this.width = width;
    this.totalCells = depth * width;
    this.tablePtr = sketchAllocAligned(this.totalCells * 4);
  }

  addInt(key: number, count = 1): void {
    cmsAddU32(this.tablePtr, this.depth, this.width, key >>> 0, count >>> 0);
  }

  addString(key: string, count = 1): void {
    const byteLen = writeScratchUtf8(key);
    cmsAddBytes(
      this.tablePtr,
      this.depth,
      this.width,
      strScratchPtr,
      byteLen,
      count >>> 0,
    );
  }

  addBatchFromPtr(keysPtr: number, count: number): void {
    cmsAddBatchU32(this.tablePtr, this.depth, this.width, keysPtr, count);
  }

  estimateInt(key: number): number {
    return (
      cmsEstimateU32(this.tablePtr, this.depth, this.width, key >>> 0) >>> 0
    );
  }

  estimateString(key: string): number {
    const byteLen = writeScratchUtf8(key);
    return (
      cmsEstimateBytes(
        this.tablePtr,
        this.depth,
        this.width,
        strScratchPtr,
        byteLen,
      ) >>> 0
    );
  }

  /** SIMD συγχώνευση (`i32x4.add`) από πολλαπλά Shards */
  merge(other: WasmCountMinSketch): void {
    if (this.depth !== other.depth || this.width !== other.width) {
      throw new Error(
        "Τα δύο Count-Min Sketches πρέπει να έχουν ίδιες διαστάσεις.",
      );
    }
    cmsMergeSimd(this.tablePtr, other.tablePtr, this.totalCells);
  }

  byteSize(): number {
    return this.totalCells * 4;
  }
}

/** Βοηθητική δέσμευση staging buffer u32 στη μνήμη του Wasm για benchmarks */
export function allocWasmU32Buffer(length: number): {
  ptr: number;
  view: Uint32Array;
} {
  const ptr = sketchAllocAligned(length * 4);
  return {
    ptr,
    view: new Uint32Array(memory.buffer, ptr, length),
  };
}
