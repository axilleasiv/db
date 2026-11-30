export type ScalarValue = number | string;

export type PredicateOp = "=" | "<" | "<=" | ">" | ">=" | "BETWEEN";

export interface ColumnPredicate {
  table: string;
  column: string;
  op: PredicateOp;
  value: ScalarValue;
  upperValue?: ScalarValue; // Για BETWEEN [value, upperValue]
}

export interface JoinEdge {
  leftTable: string;
  leftColumn: string;
  rightTable: string;
  rightColumn: string;
}

export interface QuerySpec {
  tables: string[];
  predicates: ColumnPredicate[];
  joins: JoinEdge[];
}

// =====================================================================
// 1. ΣΤΑΤΙΣΤΙΚΑ ΣΤΗΛΩΝ: MCV LIST + EQUI-DEPTH HISTOGRAM
// =====================================================================

export interface HistogramBucket {
  minVal: number;
  maxVal: number;
  rowCount: number;
  distinctCount: number;
}

export interface McvEntry {
  value: ScalarValue;
  frequency: number; // [0..1]
}

export interface ColumnStats {
  column: string;
  totalRows: number;
  distinctCount: number; // NDV (Number of Distinct Values)
  isNumeric: boolean;
  minVal: ScalarValue;
  maxVal: ScalarValue;
  mcvs: McvEntry[];
  mcvTotalFreq: number;
  buckets: HistogramBucket[];
  hasIndex: boolean;
}

export interface TableStats {
  name: string;
  rowCount: number;
  pageCount: number; // Σελίδες 4KB στον δίσκο
  columns: Map<string, ColumnStats>;
}

/**
 * Υπολογίζει στατιστικά στήλης (όπως το SQL `ANALYZE`):
 * - Εξάγει τις Most Common Values (MCV) που υπερβαίνουν το threshold συχνότητας.
 * - Για αριθμητικές στήλες, χτίζει Equi-Depth Histogram στις υπόλοιπες (non-MCV) τιμές.
 */
export function buildColumnStats(
  column: string,
  values: ScalarValue[],
  options?: { numBuckets?: number; maxMcvs?: number; hasIndex?: boolean },
): ColumnStats {
  const totalRows = values.length;
  const numBuckets = options?.numBuckets ?? 16;
  const maxMcvs = options?.maxMcvs ?? 8;
  const hasIndex = options?.hasIndex ?? false;

  if (totalRows === 0) {
    return {
      column,
      totalRows: 0,
      distinctCount: 0,
      isNumeric: true,
      minVal: 0,
      maxVal: 0,
      mcvs: [],
      mcvTotalFreq: 0,
      buckets: [],
      hasIndex,
    };
  }

  const isNumeric = typeof values[0] === "number";
  const freqMap = new Map<ScalarValue, number>();

  let minVal = values[0];
  let maxVal = values[0];

  for (let i = 0; i < totalRows; i++) {
    const v = values[i];
    freqMap.set(v, (freqMap.get(v) ?? 0) + 1);
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }

  const distinctCount = freqMap.size;

  // Επιλογή MCVs: τιμές με συχνότητα >= 1.5% (ή top-K όταν υπάρχουν λίγες διακριτές τιμές)
  const sortedByFreq = Array.from(freqMap.entries()).sort(
    (a, b) => b[1] - a[1],
  );
  const mcvs: McvEntry[] = [];
  const mcvSet = new Set<ScalarValue>();
  let mcvTotalFreq = 0;

  for (let i = 0; i < Math.min(maxMcvs, sortedByFreq.length); i++) {
    const [val, cnt] = sortedByFreq[i];
    const freq = cnt / totalRows;
    if (freq >= 0.015 || distinctCount <= maxMcvs) {
      mcvs.push({ value: val, frequency: freq });
      mcvSet.add(val);
      mcvTotalFreq += freq;
    }
  }

  // Κατασκευή Equi-Depth Histogram για τις υπόλοιπες (non-MCV) αριθμητικές τιμές
  const buckets: HistogramBucket[] = [];
  if (isNumeric) {
    const nonMcvNums: number[] = [];
    for (let i = 0; i < totalRows; i++) {
      const v = values[i];
      if (!mcvSet.has(v)) {
        nonMcvNums.push(v as number);
      }
    }

    if (nonMcvNums.length > 0) {
      nonMcvNums.sort((a, b) => a - b);
      const actualBuckets = Math.min(numBuckets, nonMcvNums.length);
      const bucketSize = nonMcvNums.length / actualBuckets;

      for (let b = 0; b < actualBuckets; b++) {
        const start = Math.floor(b * bucketSize);
        const end =
          b === actualBuckets - 1
            ? nonMcvNums.length
            : Math.floor((b + 1) * bucketSize);
        if (end <= start) continue;

        let bDistinct = 1;
        for (let k = start + 1; k < end; k++) {
          if (nonMcvNums[k] !== nonMcvNums[k - 1]) bDistinct++;
        }

        buckets.push({
          minVal: nonMcvNums[start],
          maxVal: nonMcvNums[end - 1],
          rowCount: end - start,
          distinctCount: bDistinct,
        });
      }
    }
  }

  return {
    column,
    totalRows,
    distinctCount,
    isNumeric,
    minVal,
    maxVal,
    mcvs,
    mcvTotalFreq,
    buckets,
    hasIndex,
  };
}

/**
 * Εκτιμά την επιλεκτικότητα [0..1] ενός φίλτρου χρησιμοποιώντας MCV + Equi-Depth Histogram.
 */
export function estimateSelectivity(
  stats: ColumnStats,
  pred: ColumnPredicate,
): number {
  if (stats.totalRows === 0) return 0;

  const clampSel = (s: number) => Math.max(1 / stats.totalRows, Math.min(1, s));

  // 1. Ισότητα (`=`)
  if (pred.op === "=") {
    for (const m of stats.mcvs) {
      if (m.value === pred.value) return m.frequency;
    }

    const remainingFreq = Math.max(0, 1 - stats.mcvTotalFreq);
    const remainingDistinct = Math.max(
      1,
      stats.distinctCount - stats.mcvs.length,
    );

    if (stats.isNumeric && stats.buckets.length > 0) {
      const v = pred.value as number;
      if (v < (stats.minVal as number) || v > (stats.maxVal as number)) {
        return 1 / stats.totalRows;
      }
      // Αν πέφτει σε συγκεκριμένους κάδους, χρησιμοποιούμε το τοπικό NDV του κάδου!
      let bucketEstRows = 0;
      let matchedBuckets = 0;
      for (const b of stats.buckets) {
        if (v >= b.minVal && v <= b.maxVal) {
          bucketEstRows += b.rowCount / Math.max(1, b.distinctCount);
          matchedBuckets++;
        }
      }
      if (matchedBuckets > 0) {
        return clampSel(bucketEstRows / stats.totalRows);
      }
    }

    return clampSel(remainingFreq / remainingDistinct);
  }

  // 2. Φίλτρα εύρους (`<`, `<=`, `>`, `>=`, `BETWEEN`) σε αριθμητικές στήλες
  if (!stats.isNumeric) {
    return 0.33;
  }

  const low =
    pred.op === ">" || pred.op === ">=" || pred.op === "BETWEEN"
      ? (pred.value as number)
      : -Infinity;
  const high =
    pred.op === "<" || pred.op === "<="
      ? (pred.value as number)
      : pred.op === "BETWEEN"
        ? (pred.upperValue as number)
        : Infinity;

  // Α) Ακριβής συμβολή από τη λίστα MCV
  let sel = 0;
  for (const m of stats.mcvs) {
    const mv = m.value as number;
    const passLow = pred.op === ">" ? mv > low : mv >= low;
    const passHigh = pred.op === "<" ? mv < high : mv <= high;
    if (passLow && passHigh) {
      sel += m.frequency;
    }
  }

  // Β) Συμβολή από τους Equi-Depth κάδους (πλήρεις κάδοι + γραμμική παρεμβολή στα άκρα)
  let histRows = 0;
  for (const b of stats.buckets) {
    if (b.maxVal < low || b.minVal > high) continue;

    if (b.minVal >= low && b.maxVal <= high) {
      // Ο κάδος περιέχεται εξ ολοκλήρου στο εύρος!
      histRows += b.rowCount;
      continue;
    }

    const span = b.maxVal - b.minVal;
    if (span === 0) {
      if (b.minVal >= low && b.minVal <= high) histRows += b.rowCount;
      continue;
    }

    const overlapStart = Math.max(b.minVal, low);
    const overlapEnd = Math.min(b.maxVal, high);
    if (overlapEnd >= overlapStart) {
      const frac = (overlapEnd - overlapStart) / span;
      histRows += b.rowCount * frac;
    }
  }

  sel += histRows / stats.totalRows;
  return clampSel(sel);
}

/**
 * Απλοϊκή εκτίμηση επιλεκτικότητας με υπόθεση ομοιόμορφης κατανομής (για σύγκριση στο test).
 */
export function estimateSelectivityUniform(
  stats: ColumnStats,
  pred: ColumnPredicate,
): number {
  if (stats.totalRows === 0) return 0;
  if (pred.op === "=") return 1 / Math.max(1, stats.distinctCount);
  if (!stats.isNumeric) return 0.33;

  const minV = stats.minVal as number;
  const maxV = stats.maxVal as number;
  const span = Math.max(1e-9, maxV - minV);

  const low =
    pred.op === ">" || pred.op === ">=" || pred.op === "BETWEEN"
      ? Math.max(minV, pred.value as number)
      : minV;
  const high =
    pred.op === "<" || pred.op === "<="
      ? Math.min(maxV, pred.value as number)
      : pred.op === "BETWEEN"
        ? Math.min(maxV, pred.upperValue as number)
        : maxV;

  if (high < low) return 1 / stats.totalRows;
  return Math.max(1 / stats.totalRows, Math.min(1, (high - low) / span));
}

// =====================================================================
// 2. ΜΟΝΤΕΛΟ ΚΟΣΤΟΥΣ & ΦΥΣΙΚΑ ΠΛΑΝΑ ΕΚΤΕΛΕΣΗΣ
// =====================================================================

export interface CostModelConfig {
  seqPageCost: number;
  randomPageCost: number;
  cpuTupleCost: number;
  hashBuildTupleCost: number;
  hashProbeTupleCost: number;
}

export const DEFAULT_COST_MODEL: CostModelConfig = {
  seqPageCost: 1.0,
  randomPageCost: 4.0,
  cpuTupleCost: 0.01,
  hashBuildTupleCost: 0.025,
  hashProbeTupleCost: 0.012,
};

export type PhysicalPlanNode = ScanPlanNode | JoinPlanNode;

export interface ScanPlanNode {
  kind: "SEQ_SCAN" | "INDEX_SCAN";
  table: string;
  indexColumn?: string;
  predicates: ColumnPredicate[];
  estimatedRows: number;
  estimatedCost: number;
  tableMask: number;
}

export interface JoinPlanNode {
  kind: "HASH_JOIN" | "NESTED_LOOP_JOIN";
  left: PhysicalPlanNode; // Στο HASH_JOIN είναι πάντα το Build side (μικρότερο)
  right: PhysicalPlanNode; // Στο HASH_JOIN είναι το Probe side
  joinEdges: JoinEdge[];
  estimatedRows: number;
  estimatedCost: number;
  tableMask: number;
}

// =====================================================================
// 3. COST-BASED QUERY OPTIMIZER (Access Paths + DP Join Ordering)
// =====================================================================

export class CostBasedOptimizer {
  private readonly catalog = new Map<string, TableStats>();
  private readonly costModel: CostModelConfig;

  constructor(costModel: CostModelConfig = DEFAULT_COST_MODEL) {
    this.costModel = costModel;
  }

  registerTable(stats: TableStats): void {
    this.catalog.set(stats.name, stats);
  }

  /**
   * Επιλέγει το φθηνότερο Access Path (`SEQ_SCAN` vs `INDEX_SCAN`) για έναν πίνακα.
   */
  planSingleTableScan(
    tableName: string,
    predicates: ColumnPredicate[],
    tableMask: number,
  ): ScanPlanNode {
    const stats = this.catalog.get(tableName);
    if (!stats) throw new Error(`Άγνωστος πίνακας στον κατάλογο: ${tableName}`);

    // Υπολογισμός συνδυαστικής επιλεκτικότητας (υπόθεση ανεξαρτησίας φίλτρων)
    let combinedSel = 1.0;
    let bestIndexCol: string | undefined;
    let bestIndexSel = 1.0;

    for (const p of predicates) {
      const colStats = stats.columns.get(p.column);
      const sel = colStats ? estimateSelectivity(colStats, p) : 0.33;
      combinedSel *= sel;

      if (colStats?.hasIndex && sel < bestIndexSel) {
        bestIndexSel = sel;
        bestIndexCol = p.column;
      }
    }

    const estRows = Math.max(1, Math.round(stats.rowCount * combinedSel));

    // Κόστος Sequential Scan: διαβάζει όλες τις σελίδες σειριακά + CPU check σε κάθε γραμμή
    const seqScanCost =
      stats.pageCount * this.costModel.seqPageCost +
      stats.rowCount * this.costModel.cpuTupleCost;

    let bestKind: "SEQ_SCAN" | "INDEX_SCAN" = "SEQ_SCAN";
    let bestCost = seqScanCost;
    let chosenIndex: string | undefined;

    // Κόστος Index Scan (αν υπάρχει ευρετήριο σε φιλτραρισμένη στήλη)
    if (bestIndexCol !== undefined) {
      const treeHeight = Math.max(
        2,
        Math.ceil(Math.log2(Math.max(2, stats.rowCount)) / 6),
      );
      const matchedRows = Math.max(1, stats.rowCount * bestIndexSel);
      // Προσέγγιση Cardenas για πλήθος τυχαίων heap pages που θα αγγίξει το Index Scan
      const touchedHeapPages =
        stats.pageCount *
        (1 - Math.pow(1 - 1 / Math.max(1, stats.pageCount), matchedRows));
      const indexLeafPages = Math.max(
        1,
        Math.ceil(stats.pageCount * 0.25 * bestIndexSel),
      );

      const indexScanCost =
        (treeHeight + indexLeafPages + touchedHeapPages) *
          this.costModel.randomPageCost +
        matchedRows * this.costModel.cpuTupleCost;

      if (indexScanCost < bestCost) {
        bestKind = "INDEX_SCAN";
        bestCost = indexScanCost;
        chosenIndex = bestIndexCol;
      }
    }

    return {
      kind: bestKind,
      table: tableName,
      indexColumn: chosenIndex,
      predicates,
      estimatedRows: estRows,
      estimatedCost: Number(bestCost.toFixed(2)),
      tableMask,
    };
  }

  /**
   * Εκτιμά την πληθικότητα του Join δύο υποπλάνων με βάση το max(NDV) των κλειδιών συνένωσης.
   */
  private estimateJoinCardinality(
    left: PhysicalPlanNode,
    right: PhysicalPlanNode,
    connectingEdges: JoinEdge[],
  ): number {
    let rows = left.estimatedRows * right.estimatedRows;

    for (const edge of connectingEdges) {
      const lStats = this.catalog
        .get(edge.leftTable)
        ?.columns.get(edge.leftColumn);
      const rStats = this.catalog
        .get(edge.rightTable)
        ?.columns.get(edge.rightColumn);
      const ndvL = lStats ? Math.max(1, lStats.distinctCount) : 100;
      const ndvR = rStats ? Math.max(1, rStats.distinctCount) : 100;
      rows = rows / Math.max(ndvL, ndvR);
    }

    return Math.max(1, Math.round(rows));
  }

  /**
   * Επιλέγει τον φθηνότερο φυσικό αλγόριθμο Join (`HASH_JOIN` vs `NESTED_LOOP_JOIN`)
   * μεταξύ των υποπλάνων `planA` και `planB`.
   */
  private buildCheapestJoin(
    planA: PhysicalPlanNode,
    planB: PhysicalPlanNode,
    connectingEdges: JoinEdge[],
  ): JoinPlanNode {
    const outRows = this.estimateJoinCardinality(planA, planB, connectingEdges);
    const combinedMask = planA.tableMask | planB.tableMask;

    // 1. Hash Join: πάντα Build στη μικρότερη πλευρά, Probe στη μεγαλύτερη!
    const buildSide =
      planA.estimatedRows <= planB.estimatedRows ? planA : planB;
    const probeSide = buildSide === planA ? planB : planA;

    const hashJoinCost =
      buildSide.estimatedCost +
      probeSide.estimatedCost +
      buildSide.estimatedRows * this.costModel.hashBuildTupleCost +
      probeSide.estimatedRows * this.costModel.hashProbeTupleCost +
      outRows * this.costModel.cpuTupleCost;

    // 2. Nested Loop Join (μπορεί να κερδίσει αν το outer είναι ελάχιστες γραμμές και το inner έχει index!)
    const nlOuter = buildSide;
    const nlInner = probeSide;
    const innerHasJoinIndex =
      nlInner.kind !== "HASH_JOIN" &&
      nlInner.kind !== "NESTED_LOOP_JOIN" &&
      connectingEdges.some((e) => {
        const col =
          e.leftTable === nlInner.table ? e.leftColumn : e.rightColumn;
        return (
          this.catalog.get(nlInner.table)?.columns.get(col)?.hasIndex === true
        );
      });

    const nlPerProbeCost = innerHasJoinIndex
      ? 2.0 * this.costModel.randomPageCost
      : nlInner.estimatedRows * this.costModel.cpuTupleCost;

    const nlCost =
      nlOuter.estimatedCost +
      nlInner.estimatedCost +
      nlOuter.estimatedRows * nlPerProbeCost;

    // Κανονικοποιούμε τα edges ώστε leftTable να ανήκει πάντα στο left υποδέντρο!
    const normalizeEdges = (leftMask: number): JoinEdge[] =>
      connectingEdges.map((e) => {
        const leftIdx = this.tableIndexOf(leftMask, e.leftTable);
        if (leftIdx) return e;
        return {
          leftTable: e.rightTable,
          leftColumn: e.rightColumn,
          rightTable: e.leftTable,
          rightColumn: e.leftColumn,
        };
      });

    if (nlCost < hashJoinCost) {
      return {
        kind: "NESTED_LOOP_JOIN",
        left: nlOuter,
        right: nlInner,
        joinEdges: normalizeEdges(nlOuter.tableMask),
        estimatedRows: outRows,
        estimatedCost: Number(nlCost.toFixed(2)),
        tableMask: combinedMask,
      };
    }

    return {
      kind: "HASH_JOIN",
      left: buildSide,
      right: probeSide,
      joinEdges: normalizeEdges(buildSide.tableMask),
      estimatedRows: outRows,
      estimatedCost: Number(hashJoinCost.toFixed(2)),
      tableMask: combinedMask,
    };
  }

  private activeTablesMap = new Map<string, number>();

  private tableIndexOf(mask: number, tableName: string): boolean {
    const bit = this.activeTablesMap.get(tableName);
    return bit !== undefined && (mask & bit) !== 0;
  }

  /**
   * Bottom-Up Dynamic Programming Join Ordering (Selinger / Bushy DP):
   * Εξετάζει όλα τα συνδεδεμένα υποσύνολα πινάκων και επιστρέφει το βέλτιστο πλάνο.
   */
  optimize(query: QuerySpec): {
    bestPlan: PhysicalPlanNode;
    dpStatesEvaluated: number;
  } {
    const n = query.tables.length;
    if (n === 0) throw new Error("Το ερώτημα δεν περιέχει πίνακες.");
    if (n > 12)
      throw new Error("Το εκπαιδευτικό Bitmask DP υποστηρίζει έως 12 πίνακες.");

    this.activeTablesMap.clear();
    for (let i = 0; i < n; i++) {
      this.activeTablesMap.set(query.tables[i], 1 << i);
    }

    const dp = new Map<number, PhysicalPlanNode>();
    let dpStatesEvaluated = 0;

    // Βήμα 1 (Μέγεθος υποσυνόλου = 1): Βέλτιστο Single-Table Scan + Predicate Pushdown
    for (let i = 0; i < n; i++) {
      const tName = query.tables[i];
      const mask = 1 << i;
      const tPreds = query.predicates.filter((p) => p.table === tName);
      dp.set(mask, this.planSingleTableScan(tName, tPreds, mask));
      dpStatesEvaluated++;
    }

    // Ομαδοποίηση bitmasks ανά πλήθος πινάκων (popcount)
    const masksBySize: number[][] = Array.from({ length: n + 1 }, () => []);
    const fullMask = (1 << n) - 1;
    for (let m = 1; m <= fullMask; m++) {
      let bits = 0;
      let tmp = m;
      while (tmp > 0) {
        bits += tmp & 1;
        tmp >>>= 1;
      }
      masksBySize[bits].push(m);
    }

    const findConnectingEdges = (maskA: number, maskB: number): JoinEdge[] => {
      const edges: JoinEdge[] = [];
      for (const e of query.joins) {
        const lBit = this.activeTablesMap.get(e.leftTable)!;
        const rBit = this.activeTablesMap.get(e.rightTable)!;
        const aHasL = (maskA & lBit) !== 0;
        const bHasR = (maskB & rBit) !== 0;
        const aHasR = (maskA & rBit) !== 0;
        const bHasL = (maskB & lBit) !== 0;
        if ((aHasL && bHasR) || (aHasR && bHasL)) {
          edges.push(e);
        }
      }
      return edges;
    };

    // Βήμα 2 (Μέγεθος υποσυνόλου = 2 .. N): Δυναμικός Προγραμματισμός
    for (let size = 2; size <= n; size++) {
      for (const mask of masksBySize[size]) {
        let bestForMask: PhysicalPlanNode | undefined;

        // Απαρίθμηση όλων των μη-κενών γνήσιων υποσυνόλων `sub` του `mask`
        for (let sub = (mask - 1) & mask; sub > 0; sub = (sub - 1) & mask) {
          const comp = mask ^ sub;
          // Εξετάζουμε κάθε ζεύγος {sub, comp} μόνο μία φορά
          if (sub > comp) continue;

          const planA = dp.get(sub);
          const planB = dp.get(comp);
          if (!planA || !planB) continue;

          const edges = findConnectingEdges(sub, comp);
          if (edges.length === 0) continue; // Αποφυγή Cartesian Products!

          dpStatesEvaluated++;
          const candidate = this.buildCheapestJoin(planA, planB, edges);
          if (
            !bestForMask ||
            candidate.estimatedCost < bestForMask.estimatedCost
          ) {
            bestForMask = candidate;
          }
        }

        if (bestForMask) {
          dp.set(mask, bestForMask);
        }
      }
    }

    const finalPlan = dp.get(fullMask);
    if (!finalPlan) {
      throw new Error(
        "Αποτυχία εύρεσης συνδεδεμένου Join Plan (ασύνδετος γράφος πινάκων).",
      );
    }

    return { bestPlan: finalPlan, dpStatesEvaluated };
  }

  /**
   * Χτίζει ένα αφελές Left-Deep πλάνο ακολουθώντας αυστηρά τη σειρά που γράφτηκαν οι πίνακες στο SQL
   * (για benchmark σύγκρισης απέναντι στον DP Optimizer!).
   */
  buildNaiveLeftDeepPlan(query: QuerySpec): PhysicalPlanNode {
    this.activeTablesMap.clear();
    for (let i = 0; i < query.tables.length; i++) {
      this.activeTablesMap.set(query.tables[i], 1 << i);
    }

    let current: PhysicalPlanNode = this.planSingleTableScan(
      query.tables[0],
      query.predicates.filter((p) => p.table === query.tables[0]),
      1,
    );

    for (let i = 1; i < query.tables.length; i++) {
      const tName = query.tables[i];
      const nextMask = 1 << i;
      const nextScan = this.planSingleTableScan(
        tName,
        query.predicates.filter((p) => p.table === tName),
        nextMask,
      );

      const edges = query.joins.filter((e) => {
        const lBit = this.activeTablesMap.get(e.leftTable)!;
        const rBit = this.activeTablesMap.get(e.rightTable)!;
        return (
          ((current.tableMask & lBit) !== 0 && (nextMask & rBit) !== 0) ||
          ((current.tableMask & rBit) !== 0 && (nextMask & lBit) !== 0)
        );
      });

      const outRows = this.estimateJoinCardinality(current, nextScan, edges);
      const normEdges = edges.map((e) =>
        this.tableIndexOf(current.tableMask, e.leftTable)
          ? e
          : {
              leftTable: e.rightTable,
              leftColumn: e.rightColumn,
              rightTable: e.leftTable,
              rightColumn: e.leftColumn,
            },
      );

      const cost =
        current.estimatedCost +
        nextScan.estimatedCost +
        current.estimatedRows * this.costModel.hashBuildTupleCost +
        nextScan.estimatedRows * this.costModel.hashProbeTupleCost +
        outRows * this.costModel.cpuTupleCost;

      current = {
        kind: "HASH_JOIN",
        left: current,
        right: nextScan,
        joinEdges: normEdges,
        estimatedRows: outRows,
        estimatedCost: Number(cost.toFixed(2)),
        tableMask: current.tableMask | nextMask,
      };
    }

    return current;
  }
}

// =====================================================================
// 4. ΕΚΤΕΛΕΣΤΗΣ ΦΥΣΙΚΩΝ ΠΛΑΝΩΝ (Physical Plan Executor + EXPLAIN)
// =====================================================================

export type CompositeTuple = Record<string, Record<string, ScalarValue>>;

export interface ExecutionReport {
  rows: CompositeTuple[];
  intermediateRowsProcessed: number;
  hashBuildRows: number;
  elapsedMs: number;
}

function evalPredicate(
  row: Record<string, ScalarValue>,
  p: ColumnPredicate,
): boolean {
  const v = row[p.column];
  switch (p.op) {
    case "=":
      return v === p.value;
    case "<":
      return v < p.value;
    case "<=":
      return v <= p.value;
    case ">":
      return v > p.value;
    case ">=":
      return v >= p.value;
    case "BETWEEN":
      return v >= p.value && v <= (p.upperValue as ScalarValue);
  }
}

export function executePhysicalPlan(
  plan: PhysicalPlanNode,
  tablesData: Record<string, Record<string, ScalarValue>[]>,
): ExecutionReport {
  let intermediateRowsProcessed = 0;
  let hashBuildRows = 0;

  const evalNode = (node: PhysicalPlanNode): CompositeTuple[] => {
    if (node.kind === "SEQ_SCAN" || node.kind === "INDEX_SCAN") {
      const source = tablesData[node.table];
      const out: CompositeTuple[] = [];

      for (let i = 0; i < source.length; i++) {
        const row = source[i];
        let ok = true;
        for (let p = 0; p < node.predicates.length; p++) {
          if (!evalPredicate(row, node.predicates[p])) {
            ok = false;
            break;
          }
        }
        if (ok) {
          out.push({ [node.table]: row });
        }
      }
      intermediateRowsProcessed += out.length;
      return out;
    }

    const leftRows = evalNode(node.left);
    const rightRows = evalNode(node.right);
    const primaryEdge = node.joinEdges[0];
    const out: CompositeTuple[] = [];

    if (node.kind === "HASH_JOIN") {
      const hashTable = new Map<ScalarValue, CompositeTuple[]>();
      hashBuildRows += leftRows.length;

      for (let i = 0; i < leftRows.length; i++) {
        const lt = leftRows[i];
        const key = lt[primaryEdge.leftTable][primaryEdge.leftColumn];
        let bucket = hashTable.get(key);
        if (!bucket) {
          bucket = [];
          hashTable.set(key, bucket);
        }
        bucket.push(lt);
      }

      for (let i = 0; i < rightRows.length; i++) {
        const rt = rightRows[i];
        const key = rt[primaryEdge.rightTable][primaryEdge.rightColumn];
        const matches = hashTable.get(key);
        if (!matches) continue;

        for (let m = 0; m < matches.length; m++) {
          const lt = matches[m];
          let allMatch = true;
          for (let eIdx = 1; eIdx < node.joinEdges.length; eIdx++) {
            const e = node.joinEdges[eIdx];
            if (
              lt[e.leftTable][e.leftColumn] !== rt[e.rightTable][e.rightColumn]
            ) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            out.push({ ...lt, ...rt });
          }
        }
      }
    } else {
      // NESTED_LOOP_JOIN
      for (let i = 0; i < leftRows.length; i++) {
        const lt = leftRows[i];
        for (let j = 0; j < rightRows.length; j++) {
          const rt = rightRows[j];
          let allMatch = true;
          for (let eIdx = 0; eIdx < node.joinEdges.length; eIdx++) {
            const e = node.joinEdges[eIdx];
            if (
              lt[e.leftTable][e.leftColumn] !== rt[e.rightTable][e.rightColumn]
            ) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            out.push({ ...lt, ...rt });
          }
        }
      }
    }

    intermediateRowsProcessed += out.length;
    return out;
  };

  const t0 = performance.now();
  const rows = evalNode(plan);
  const elapsedMs = performance.now() - t0;

  return { rows, intermediateRowsProcessed, hashBuildRows, elapsedMs };
}

/** Μορφοποιεί ένα PhysicalPlanNode σε αναγνώσιμο δέντρο τύπου `EXPLAIN` */
export function formatExplainPlan(plan: PhysicalPlanNode, indent = ""): string {
  if (plan.kind === "SEQ_SCAN" || plan.kind === "INDEX_SCAN") {
    const idxInfo = plan.indexColumn ? ` using idx_${plan.indexColumn}` : "";
    const predInfo =
      plan.predicates.length > 0
        ? ` filter=[${plan.predicates
            .map((p) =>
              p.op === "BETWEEN"
                ? `${p.column} BETWEEN ${p.value} AND ${p.upperValue}`
                : `${p.column} ${p.op} ${p.value}`,
            )
            .join(" AND ")}]`
        : "";
    return `${indent}${plan.kind} on ${plan.table}${idxInfo}${predInfo} (estRows=${plan.estimatedRows}, cost=${plan.estimatedCost})`;
  }

  const conds = plan.joinEdges
    .map(
      (e) => `${e.leftTable}.${e.leftColumn}=${e.rightTable}.${e.rightColumn}`,
    )
    .join(" AND ");
  const header = `${indent}${plan.kind} [${conds}] (estRows=${plan.estimatedRows}, cost=${plan.estimatedCost})`;
  return [
    header,
    formatExplainPlan(plan.left, indent + "  ├─ "),
    formatExplainPlan(plan.right, indent + "  └─ "),
  ].join("\n");
}
