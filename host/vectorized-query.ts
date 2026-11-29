// Κρατάει τη μνήμη δεσμευμένη στο Wasm και εκτελεί ολόκληρο το query
// (WHERE amount >= X $\rightarrow$ JOIN users ON userId $\rightarrow$ GROUP BY city)
// χωρίς να παράγει ούτε ένα ενδιάμεσο object ανά γραμμή:

import {
  memory,
  vecInitBuffers,
  vecFilterProbeGte,
  vecBuildHashTable,
  vecProbeJoinAndAggregate,
} from "../build/release.js";

export class WasmVectorizedEngine {
  readonly maxBuildRows: number;
  readonly maxProbeRows: number;
  readonly htCapacity: number;
  readonly maxGroups: number;

  readonly buildKeysView: Int32Array;
  readonly buildValsView: Int32Array;
  readonly probeKeysView: Int32Array;
  readonly probeAmountsView: Float64Array;
  readonly selVecView: Int32Array;
  readonly groupSumsView: Float64Array;
  readonly groupCountsView: Int32Array;

  constructor(maxBuildRows: number, maxProbeRows: number, maxGroups = 64) {
    this.maxBuildRows = maxBuildRows;
    this.maxProbeRows = maxProbeRows;
    this.maxGroups = maxGroups;

    // Επόμενη δύναμη του 2 (>= 2 * maxBuildRows) για γρήγορο Linear Probing (< 50% load factor)
    let cap = 16;
    while (cap < maxBuildRows * 2) cap <<= 1;
    this.htCapacity = cap;

    const ptrs = vecInitBuffers(
      maxBuildRows,
      maxProbeRows,
      this.htCapacity,
      maxGroups,
    );

    this.buildKeysView = new Int32Array(memory.buffer, ptrs[0], maxBuildRows);
    this.buildValsView = new Int32Array(memory.buffer, ptrs[1], maxBuildRows);
    this.probeKeysView = new Int32Array(memory.buffer, ptrs[2], maxProbeRows);
    this.probeAmountsView = new Float64Array(
      memory.buffer,
      ptrs[3],
      maxProbeRows,
    );
    this.selVecView = new Int32Array(memory.buffer, ptrs[4], maxProbeRows);
    this.groupSumsView = new Float64Array(memory.buffer, ptrs[5], maxGroups);
    this.groupCountsView = new Int32Array(memory.buffer, ptrs[6], maxGroups);
  }

  /**
   * Εκτελεί:
   * SELECT cityId, COUNT(*), SUM(amount)
   * FROM users JOIN orders ON users.userId = orders.userId
   * WHERE orders.amount >= minAmount
   * GROUP BY users.cityId
   */
  runJoinGroupBy(
    buildRowCount: number,
    probeRowCount: number,
    minAmount: number,
  ): Array<{ cityId: number; count: number; totalAmount: number }> {
    // 1. Vectorized Filter -> Selection Vector
    const selCount = vecFilterProbeGte(probeRowCount, minAmount);

    // 2. Build Open-Addressing Hash Table στο Wasm
    vecBuildHashTable(buildRowCount, this.htCapacity);

    // 3. Fused Probe HashJoin + HashAggregate στο Wasm
    vecProbeJoinAndAggregate(selCount, this.htCapacity, this.maxGroups);

    // 4. Ανάγνωση ΜΟΝΟ των τελικών group αποτελεσμάτων (π.χ. 10 πόλεις αντί για 500.000 γραμμές!)
    const results: Array<{
      cityId: number;
      count: number;
      totalAmount: number;
    }> = [];
    for (let g = 0; g < this.maxGroups; g++) {
      const count = this.groupCountsView[g];
      if (count > 0) {
        results.push({
          cityId: g,
          count,
          totalAmount: this.groupSumsView[g],
        });
      }
    }
    return results;
  }
}
