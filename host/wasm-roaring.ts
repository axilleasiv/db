// Περιλαμβάνει τόσο την κλάση WasmRoaringBitmap όσο και έναν Multi - Column
// Bitmap Index Engine(WasmRoaringTableIndex) που δέχεται σύνθετα ερωτήματα(IN, AND, AND NOT)
// και τα βελτιστοποιεί ξεκινώντας από το πιο επιλεκτικό(μικρότερο) bitmap

import {
  memory,
  roaringInitArena,
  roaringResetArena,
  roaringAllocAligned,
  roaringCreate,
  roaringAdd,
  roaringAddMany,
  roaringContains,
  roaringCardinality,
  roaringByteSize,
  roaringContainerStats,
  roaringToArray,
  roaringAnd,
  roaringAndCount,
  roaringOr,
  roaringAndNot,
} from "../build/release.js";

let statsScratchPtr = 0;
let bulkStagePtr = 0;
let bulkStageCap = 0;

/**
 * Αρχικοποιεί το Wasm Arena για τα Roaring Bitmaps.
 */
export function initWasmRoaringArena(
  arenaBytes = 48 * 1024 * 1024,
  maxBulkIds = 1_000_000,
): void {
  roaringInitArena(arenaBytes);
  roaringResetArena();
  statsScratchPtr = roaringAllocAligned(16);
  bulkStageCap = maxBulkIds;
  bulkStagePtr = roaringAllocAligned(maxBulkIds * 4);
}

export class WasmRoaringBitmap {
  readonly ptr: number;

  constructor(existingPtr?: number, initialChunks = 8) {
    this.ptr = existingPtr ?? roaringCreate(initialChunks);
  }

  static fromValues(values: Uint32Array | number[]): WasmRoaringBitmap {
    const bm = new WasmRoaringBitmap(
      undefined,
      Math.max(4, Math.ceil(values.length / 4096)),
    );
    bm.addMany(values);
    return bm;
  }

  add(value: number): void {
    roaringAdd(this.ptr, value >>> 0);
  }

  addMany(values: Uint32Array | number[]): void {
    let offset = 0;
    while (offset < values.length) {
      const batchLen = Math.min(bulkStageCap, values.length - offset);
      const view = new Uint32Array(memory.buffer, bulkStagePtr, batchLen);
      if (values instanceof Uint32Array) {
        view.set(values.subarray(offset, offset + batchLen));
      } else {
        for (let i = 0; i < batchLen; i++) view[i] = values[offset + i] >>> 0;
      }
      roaringAddMany(this.ptr, bulkStagePtr, batchLen);
      offset += batchLen;
    }
  }

  has(value: number): boolean {
    return roaringContains(this.ptr, value >>> 0) === 1;
  }

  cardinality(): number {
    return roaringCardinality(this.ptr);
  }

  byteSize(): number {
    return roaringByteSize(this.ptr);
  }

  containerStats(): { arrayContainers: number; bitsetContainers: number } {
    roaringContainerStats(this.ptr, statsScratchPtr);
    const v = new Int32Array(memory.buffer, statsScratchPtr, 2);
    return { arrayContainers: v[0], bitsetContainers: v[1] };
  }

  /** Τομή `this ∩ other` με SIMD `v128.and` */
  and(other: WasmRoaringBitmap): WasmRoaringBitmap {
    return new WasmRoaringBitmap(roaringAnd(this.ptr, other.ptr));
  }

  /** Πλήθος `|this ∩ other|` χωρίς καμία δέσμευση μνήμης! */
  andCount(other: WasmRoaringBitmap): number {
    return roaringAndCount(this.ptr, other.ptr);
  }

  /** Ένωση `this ∪ other` με SIMD `v128.or` */
  or(other: WasmRoaringBitmap): WasmRoaringBitmap {
    return new WasmRoaringBitmap(roaringOr(this.ptr, other.ptr));
  }

  /** Διαφορά `this \ other` με SIMD `v128.andnot` */
  andNot(other: WasmRoaringBitmap): WasmRoaringBitmap {
    return new WasmRoaringBitmap(roaringAndNot(this.ptr, other.ptr));
  }

  /** Εξάγει τα 32-bit Row IDs σε νέο `Uint32Array` */
  toUint32Array(limit?: number): Uint32Array {
    const card = this.cardinality();
    const count = limit !== undefined ? Math.min(card, limit) : card;
    if (count === 0) return new Uint32Array(0);
    if (count > bulkStageCap) {
      throw new Error(
        `Το αποτέλεσμα (${count}) υπερβαίνει το bulkStageCap (${bulkStageCap})`,
      );
    }
    const written = roaringToArray(this.ptr, bulkStagePtr, count);
    return new Uint32Array(memory.buffer, bulkStagePtr, written).slice();
  }
}

export interface MultiColumnFilter {
  /** Συνθήκες ισότητας / IN: π.χ. { city: ["Αθήνα", "Λάρισα"], tier: ["PRO"] } */
  allOf: Record<string, (string | number)[]>;
  /** Συνθήκες αποκλεισμού (NOT): π.χ. { is_fraud: [1] } */
  noneOf?: Record<string, (string | number)[]>;
}

/**
 * Multi-Column Roaring Bitmap Index (ClickHouse / Lucene / Druid style).
 */
export class WasmRoaringTableIndex {
  private readonly indexes = new Map<
    string,
    Map<string | number, WasmRoaringBitmap>
  >();

  indexColumn(columnName: string, values: ArrayLike<string | number>): void {
    const buckets = new Map<string | number, number[]>();
    for (let rowId = 0; rowId < values.length; rowId++) {
      const val = values[rowId];
      let list = buckets.get(val);
      if (!list) {
        list = [];
        buckets.set(val, list);
      }
      list.push(rowId);
    }

    const colMap = new Map<string | number, WasmRoaringBitmap>();
    for (const [val, rowIds] of buckets.entries()) {
      colMap.set(val, WasmRoaringBitmap.fromValues(rowIds));
    }
    this.indexes.set(columnName, colMap);
  }

  getBitmap(
    column: string,
    value: string | number,
  ): WasmRoaringBitmap | undefined {
    return this.indexes.get(column)?.get(value);
  }

  totalIndexBytes(): number {
    let sum = 0;
    for (const colMap of this.indexes.values()) {
      for (const bm of colMap.values()) {
        sum += bm.byteSize();
      }
    }
    return sum;
  }

  /**
   * Αποτιμά ένα σύνθετο φίλτρο πολλαπλών στηλών:
   * 1. Ενώνει με `OR` τις τιμές κάθε `IN (...)` όρου.
   * 2. Ταξινομεί τους όρους κατά αύξον cardinality (Selectivity Ordering!).
   * 3. Εκτελεί διαδοχικά `AND` και στο τέλος αφαιρεί τα `noneOf` με `ANDNOT`.
   */
  queryBitmap(filter: MultiColumnFilter): WasmRoaringBitmap {
    const termBitmaps: WasmRoaringBitmap[] = [];

    for (const [col, allowedVals] of Object.entries(filter.allOf)) {
      const colMap = this.indexes.get(col);
      if (!colMap || allowedVals.length === 0) {
        return new WasmRoaringBitmap();
      }

      const validBms: WasmRoaringBitmap[] = [];
      for (const v of allowedVals) {
        const bm = colMap.get(v);
        if (bm) validBms.push(bm);
      }
      if (validBms.length === 0) {
        return new WasmRoaringBitmap();
      }

      let acc = validBms[0];
      for (let i = 1; i < validBms.length; i++) {
        acc = acc.or(validBms[i]);
      }
      termBitmaps.push(acc);
    }

    if (termBitmaps.length === 0) {
      return new WasmRoaringBitmap();
    }

    // Βελτιστοποίηση: ξεκινάμε το AND από το πιο επιλεκτικό (μικρότερο) bitmap!
    termBitmaps.sort((a, b) => a.cardinality() - b.cardinality());

    let result = termBitmaps[0];
    for (let i = 1; i < termBitmaps.length; i++) {
      if (result.cardinality() === 0) return result;
      result = result.and(termBitmaps[i]);
    }

    if (filter.noneOf) {
      for (const [col, excludedVals] of Object.entries(filter.noneOf)) {
        const colMap = this.indexes.get(col);
        if (!colMap) continue;
        for (const v of excludedVals) {
          const exBm = colMap.get(v);
          if (exBm) {
            result = result.andNot(exBm);
            if (result.cardinality() === 0) return result;
          }
        }
      }
    }

    return result;
  }
}
