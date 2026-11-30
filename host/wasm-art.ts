import {
  memory,
  artInitArena,
  artReset,
  artAllocAligned,
  artGetArenaBasePtr,
  artGetKeyScratchPtr,
  artGetOutLeavesPtr,
  artWasFound,
  artGetStatsPtr,
  artInsertScratch,
  artLookupScratch,
  artPrefixScanScratch,
  artInsertPackedBatch,
  artLookupPackedBatch,
} from "../build/release.js";

export interface ArtStats {
  node4Count: number;
  node16Count: number;
  node48Count: number;
  node256Count: number;
  totalInternalNodes: number;
  leafCount: number;
  activeTreeBytes: number;
  internalNodesBytes: number;
}

export interface ArtScanEntry {
  key: string;
  value: number;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/**
 * Μετατρέπει 32-bit unsigned ακέραιο σε 4-byte Big-Endian μορφή ώστε η byte-προς-byte
 * διάταξη του ART να ταυτίζεται με την αριθμητική διάταξη!
 */
export function encodeSortableU32(val: number): Uint8Array {
  const out = new Uint8Array(4);
  const v = val >>> 0;
  out[0] = (v >>> 24) & 0xff;
  out[1] = (v >>> 16) & 0xff;
  out[2] = (v >>> 8) & 0xff;
  out[3] = v & 0xff;
  return out;
}

export class WasmAdaptiveRadixTree {
  private arenaBasePtr: number;
  private keyScratchPtr: number;
  private outLeavesPtr: number;

  constructor(arenaBytes = 36 * 1024 * 1024, maxScanResults = 16_384) {
    artInitArena(arenaBytes, maxScanResults);
    this.arenaBasePtr = artGetArenaBasePtr();
    this.keyScratchPtr = artGetKeyScratchPtr();
    this.outLeavesPtr = artGetOutLeavesPtr();
  }

  reset(): void {
    artReset();
    this.arenaBasePtr = artGetArenaBasePtr();
    this.keyScratchPtr = artGetKeyScratchPtr();
    this.outLeavesPtr = artGetOutLeavesPtr();
  }

  private writeStringKey(key: string): number {
    const view = new Uint8Array(memory.buffer, this.keyScratchPtr, 256);
    const { written } = utf8Encoder.encodeInto(key, view);
    return written;
  }

  private writeBinaryKey(key: Uint8Array): number {
    const len = Math.min(key.length, 256);
    new Uint8Array(memory.buffer, this.keyScratchPtr, len).set(
      key.subarray(0, len),
    );
    return len;
  }

  /** Εισάγει ή ενημερώνει UTF-8 string κλειδί */
  set(key: string, value: number): void {
    const byteLen = this.writeStringKey(key);
    artInsertScratch(byteLen, value | 0);
  }

  /** Εισάγει ή ενημερώνει αυθαίρετο δυαδικό κλειδί (π.χ. Big-Endian numeric key) */
  setBytes(key: Uint8Array, value: number): void {
    const byteLen = this.writeBinaryKey(key);
    artInsertScratch(byteLen, value | 0);
  }

  /** O(k) Αναζήτηση κλειδιού */
  get(key: string): number | undefined {
    const byteLen = this.writeStringKey(key);
    const val = artLookupScratch(byteLen);
    return artWasFound() === 1 ? val : undefined;
  }

  getBytes(key: Uint8Array): number | undefined {
    const byteLen = this.writeBinaryKey(key);
    const val = artLookupScratch(byteLen);
    return artWasFound() === 1 ? val : undefined;
  }

  /**
   * Επιστρέφει όλα τα ζεύγη που ξεκινούν με `prefix` σε αυστηρή λεξικογραφική σειρά!
   */
  prefixScan(prefix: string, limit = 100): ArtScanEntry[] {
    const byteLen = this.writeStringKey(prefix);
    const count = artPrefixScanScratch(byteLen, limit);
    const leafOffsets = new Uint32Array(
      memory.buffer,
      this.outLeavesPtr,
      count,
    );
    const results: ArtScanEntry[] = new Array(count);
    const memBytes = new Uint8Array(memory.buffer);
    const dataView = new DataView(memory.buffer);

    for (let i = 0; i < count; i++) {
      const leafPtr = this.arenaBasePtr + leafOffsets[i];
      const val = dataView.getInt32(leafPtr, true);
      const kLen = dataView.getInt32(leafPtr + 4, true);
      const keyStr = utf8Decoder.decode(
        memBytes.subarray(leafPtr + 8, leafPtr + 8 + kLen),
      );
      results[i] = { key: keyStr, value: val };
    }
    return results;
  }

  /** Επιστρέφει αναλυτικά στατιστικά κόμβων (Node4 / Node16 / Node48 / Node256) & μνήμης */
  getStats(): ArtStats {
    const ptr = artGetStatsPtr();
    const s = new Int32Array(memory.buffer, ptr, 6);
    const n4 = s[0];
    const n16 = s[1];
    const n48 = s[2];
    const n256 = s[3];
    return {
      node4Count: n4,
      node16Count: n16,
      node48Count: n48,
      node256Count: n256,
      totalInternalNodes: n4 + n16 + n48 + n256,
      leafCount: s[4],
      activeTreeBytes: s[5],
      internalNodesBytes: n4 * 64 + n16 * 112 + n48 * 480 + n256 * 1056,
    };
  }

  get size(): number {
    return this.getStats().leafCount;
  }

  /**
   * Δημιουργεί προ-συσκευασμένο stream στη μνήμη του Wasm για καθαρό in-memory benchmark
   * χωρίς το κόστος JS string encoding ανά κλήση.
   */
  preparePackedStreams(entries: Array<[string, number]>): {
    insertStreamPtr: number;
    lookupStreamPtr: number;
    count: number;
  } {
    const encodedKeys = entries.map(([k]) => utf8Encoder.encode(k));
    let insertBytes = 0;
    let lookupBytes = 0;

    for (const kb of encodedKeys) {
      insertBytes += 6 + kb.length;
      lookupBytes += 2 + kb.length;
    }

    const insOff = artAllocAligned(insertBytes);
    const lkpOff = artAllocAligned(lookupBytes);
    const insPtr = this.arenaBasePtr + insOff;
    const lkpPtr = this.arenaBasePtr + lkpOff;

    const dv = new DataView(memory.buffer);
    const u8 = new Uint8Array(memory.buffer);

    let ic = insPtr;
    let lc = lkpPtr;

    for (let i = 0; i < entries.length; i++) {
      const kb = encodedKeys[i];
      const val = entries[i][1] | 0;

      dv.setUint16(ic, kb.length, true);
      dv.setInt32(ic + 2, val, true);
      u8.set(kb, ic + 6);
      ic += 6 + kb.length;

      dv.setUint16(lc, kb.length, true);
      u8.set(kb, lc + 2);
      lc += 2 + kb.length;
    }

    return {
      insertStreamPtr: insPtr,
      lookupStreamPtr: lkpPtr,
      count: entries.length,
    };
  }

  insertPacked(insertStreamPtr: number, count: number): number {
    return artInsertPackedBatch(insertStreamPtr, count);
  }

  lookupPackedSum(lookupStreamPtr: number, count: number): number {
    return artLookupPackedBatch(lookupStreamPtr, count);
  }
}
