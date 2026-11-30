import {
  memory,
  compInitArena,
  compResetArena,
  compAllocAligned,
  compRleEncodeI32,
  compRleDecodeSimdI32,
  compRleCountEqualsI32,
  compMaxBitWidthU32,
  compBitPackU32,
  compBitUnpackU32,
  compDeltaBitPackEncodeI32,
  compDeltaBitPackDecodeI32,
} from "../build/release.js";

export interface CompressedBlock {
  ptr: number;
  byteLength: number;
  rowCount: number;
  bitWidth?: number;
}

/**
 * Zero-Copy Columnar Compression Engine στη γραμμική μνήμη του Wasm.
 */
export class WasmColumnCompressor {
  private readonly maxRows: number;
  readonly rawInPtr: number;
  readonly compressedPtr: number;
  readonly decompressedPtr: number;
  private readonly scratchPtr: number;

  constructor(maxRows = 500_000) {
    this.maxRows = maxRows;
    // Worst-case RLE: 8 bytes/row + headers -> δεσμεύουμε άνετο Arena
    const arenaBytes = maxRows * 24 + 4096;
    compInitArena(arenaBytes);
    compResetArena();

    this.rawInPtr = compAllocAligned(maxRows * 4);
    this.compressedPtr = compAllocAligned(maxRows * 8 + 64);
    this.decompressedPtr = compAllocAligned(maxRows * 4);
    this.scratchPtr = compAllocAligned(maxRows * 4);
  }

  /** Γράφει μια στήλη στη linear memory του Wasm και επιστρέφει το πλήθος γραμμών */
  loadColumnI32(values: Int32Array | number[]): number {
    if (values.length > this.maxRows) {
      throw new Error(`Υπέρβαση maxRows (${values.length} > ${this.maxRows})`);
    }
    const view = new Int32Array(memory.buffer, this.rawInPtr, values.length);
    view.set(values);
    return values.length;
  }

  loadColumnU32(values: Uint32Array | number[]): number {
    if (values.length > this.maxRows) {
      throw new Error(`Υπέρβαση maxRows (${values.length} > ${this.maxRows})`);
    }
    const view = new Uint32Array(memory.buffer, this.rawInPtr, values.length);
    view.set(values);
    return values.length;
  }

  getDecompressedI32(count: number): Int32Array {
    return new Int32Array(memory.buffer, this.decompressedPtr, count);
  }

  getDecompressedU32(count: number): Uint32Array {
    return new Uint32Array(memory.buffer, this.decompressedPtr, count);
  }

  // -------------------- 1. RLE --------------------
  encodeRle(count: number): CompressedBlock {
    const bytes = compRleEncodeI32(this.rawInPtr, count, this.compressedPtr);
    return { ptr: this.compressedPtr, byteLength: bytes, rowCount: count };
  }

  decodeRleSimd(): number {
    return compRleDecodeSimdI32(this.compressedPtr, this.decompressedPtr);
  }

  countEqualsOnCompressedRle(target: number): number {
    return compRleCountEqualsI32(this.compressedPtr, target);
  }

  // -------------------- 2. BIT-PACKING --------------------
  encodeBitPack(count: number): CompressedBlock {
    const bw = compMaxBitWidthU32(this.rawInPtr, count);
    // Header 8 bytes: [count: u32, bitWidth: u32]
    const headerView = new Uint32Array(memory.buffer, this.compressedPtr, 2);
    headerView[0] = count;
    headerView[1] = bw;
    const payload = compBitPackU32(
      this.rawInPtr,
      count,
      bw,
      this.compressedPtr + 8,
    );
    return {
      ptr: this.compressedPtr,
      byteLength: 8 + payload,
      rowCount: count,
      bitWidth: bw,
    };
  }

  decodeBitPack(): number {
    const headerView = new Uint32Array(memory.buffer, this.compressedPtr, 2);
    const count = headerView[0];
    const bw = headerView[1];
    compBitUnpackU32(this.compressedPtr + 8, count, bw, this.decompressedPtr);
    return count;
  }

  // -------------------- 3. DELTA + ZIGZAG + BIT-PACKING --------------------
  encodeDeltaBitPack(count: number): CompressedBlock {
    const bytes = compDeltaBitPackEncodeI32(
      this.rawInPtr,
      count,
      this.scratchPtr,
      this.compressedPtr,
    );
    const bw = new Uint32Array(memory.buffer, this.compressedPtr + 8, 1)[0];
    return {
      ptr: this.compressedPtr,
      byteLength: bytes,
      rowCount: count,
      bitWidth: bw,
    };
  }

  decodeDeltaBitPack(): number {
    return compDeltaBitPackDecodeI32(this.compressedPtr, this.decompressedPtr);
  }
}
