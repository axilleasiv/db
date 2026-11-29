// Συνδέεται απευθείας με τις storage engines που ήδη έφτιαξες
// (LSMTreeDB, BPlusTree, WasmBPlusTree), υποστηρίζει Index Point
// Lookup(όταν το φίλτρο στοχεύει το primary key, αντί για full scan)
// και παρέχει ρητούς μετρητές(stats.rowsScanned) ώστε να βλέπεις
// πόσες εγγραφές πραγματικά διαβάστηκαν από τον δίσκο:

export type Row = Record<string, unknown>;

export interface QueryStats {
  rowsScanned: number;
  rowsFilteredOut: number;
  rowsJoined: number;
}

/**
 * Κοινή διεπαφή όλων των Volcano Iterators.
 * Κάθε κόμβος του πλάνου εκτέλεσης είναι ένας AsyncGenerator<Row>.
 */
export interface PlanNode {
  readonly name: string;
  readonly children: PlanNode[];
  execute(stats: QueryStats): AsyncGenerator<Row, void, unknown>;
}

/**
 * Ελάχιστη διεπαφή που ικανοποιούν τόσο το LSMTreeDB όσο και το BPlusTree / WasmBPlusTree.
 */
export interface KeyValueStoreAdapter {
  get(key: string): Promise<string | null>;
  scan(startKey: string, endKey: string): Promise<Array<[string, string]>>;
}

// =====================================================================
// 1. Storage Scan Operators (Φύλλα του πλάνου εκτέλεσης)
// =====================================================================

/**
 * TableScan: Διαβάζει σειριακά ζεύγη (key, JSON value) από μια μηχανή αποθήκευσης
 * με prefix (π.χ. "users:") και τα διοχετεύει ένα-ένα (lazy) προς τα πάνω.
 */
export class PrefixScan implements PlanNode {
  readonly name: string;
  readonly children: PlanNode[] = [];
  private store: KeyValueStoreAdapter;
  private prefix: string;

  constructor(tableName: string, store: KeyValueStoreAdapter, prefix: string) {
    this.name = `PrefixScan(${tableName} [${prefix}*])`;
    this.store = store;
    this.prefix = prefix;
  }

  async *execute(stats: QueryStats): AsyncGenerator<Row> {
    // Ανάκτηση εύρους [prefix, prefix + \uffff]
    const entries = await this.store.scan(this.prefix, `${this.prefix}\uffff`);
    for (const [rawKey, rawVal] of entries) {
      stats.rowsScanned++;
      const parsed = JSON.parse(rawVal) as Row;
      yield { _key: rawKey, ...parsed };
    }
  }
}

/**
 * IndexPointLookup: Αντί για σάρωση όλου του πίνακα, κάνει απευθείας O(log N)
 * αναζήτηση ενός συγκεκριμένου κλειδιού (όπως κάνει ο Query Optimizer σε WHERE id = ...).
 */
export class IndexPointLookup implements PlanNode {
  readonly name: string;
  readonly children: PlanNode[] = [];
  private store: KeyValueStoreAdapter;
  private exactKey: string;

  constructor(
    tableName: string,
    store: KeyValueStoreAdapter,
    exactKey: string,
  ) {
    this.name = `IndexPointLookup(${tableName} [${exactKey}])`;
    this.store = store;
    this.exactKey = exactKey;
  }

  async *execute(stats: QueryStats): AsyncGenerator<Row> {
    stats.rowsScanned++;
    const rawVal = await this.store.get(this.exactKey);
    if (rawVal !== null) {
      yield { _key: this.exactKey, ...(JSON.parse(rawVal) as Row) };
    }
  }
}

/**
 * MemoryScan: Lazy generator πάνω σε οποιοδήποτε Iterable (π.χ. in-memory array ή stream).
 */
export class MemoryScan implements PlanNode {
  readonly name: string;
  readonly children: PlanNode[] = [];
  private source: Iterable<Row>;

  constructor(name: string, source: Iterable<Row>) {
    this.name = `MemoryScan(${name})`;
    this.source = source;
  }

  async *execute(stats: QueryStats): AsyncGenerator<Row> {
    for (const row of this.source) {
      stats.rowsScanned++;
      yield row;
    }
  }
}

// =====================================================================
// 2. Streaming Relational Operators (Zero-Memory Overhead)
// =====================================================================

/**
 * Filter (SQL: WHERE predicate):
 * Τραβά γραμμές από το παιδί μέχρι να βρει μία που ικανοποιεί το predicate.
 */
export class Filter implements PlanNode {
  readonly name: string;
  readonly children: PlanNode[];
  private predicate: (row: Row) => boolean;

  constructor(
    child: PlanNode,
    description: string,
    predicate: (row: Row) => boolean,
  ) {
    this.name = `Filter(${description})`;
    this.children = [child];
    this.predicate = predicate;
  }

  async *execute(stats: QueryStats): AsyncGenerator<Row> {
    for await (const row of this.children[0].execute(stats)) {
      if (this.predicate(row)) {
        yield row;
      } else {
        stats.rowsFilteredOut++;
      }
    }
  }
}

/**
 * Project (SQL: SELECT col1, col2 AS alias, ...):
 * Μετασχηματίζει/επιλέγει στήλες ανά γραμμή εν κινήσει.
 */
export class Project implements PlanNode {
  readonly name: string;
  readonly children: PlanNode[];
  private mapper: (row: Row) => Row;

  constructor(child: PlanNode, columnsDesc: string, mapper: (row: Row) => Row) {
    this.name = `Project(${columnsDesc})`;
    this.children = [child];
    this.mapper = mapper;
  }

  async *execute(stats: QueryStats): AsyncGenerator<Row> {
    for await (const row of this.children[0].execute(stats)) {
      yield this.mapper(row);
    }
  }
}

/**
 * Limit (SQL: LIMIT n):
 * Μόλις παραδώσει `limit` γραμμές, επιστρέφει (return), κλείνοντας αυτόματα
 * όλους τους υποκείμενους generators (early termination)!
 */
export class Limit implements PlanNode {
  readonly name: string;
  readonly children: PlanNode[];
  private limit: number;

  constructor(child: PlanNode, limit: number) {
    this.name = `Limit(${limit})`;
    this.children = [child];
    this.limit = limit;
  }

  async *execute(stats: QueryStats): AsyncGenerator<Row> {
    if (this.limit <= 0) return;
    let emitted = 0;
    for await (const row of this.children[0].execute(stats)) {
      yield row;
      emitted++;
      if (emitted >= this.limit) return; // Διακόπτει την αλυσίδα!
    }
  }
}

// =====================================================================
// 3. Join & Aggregation Operators (Pipeline Breakers)
// =====================================================================

/**
 * HashJoin (SQL: left JOIN right ON left[leftKey] = right[rightKey]):
 * - Build Phase: Διαβάζει τον μικρότερο πίνακα (`buildSide`) και χτίζει Hash Table στη RAM.
 * - Probe Phase: Κάνει streaming τον μεγάλο πίνακα (`probeSide`) γραμμή-γραμμή
 *   χωρίς να τον φορτώσει ποτέ ολόκληρο στη μνήμη!
 */
export class HashJoin implements PlanNode {
  readonly name: string;
  readonly children: PlanNode[];
  private buildKey: string;
  private probeKey: string;
  private mergeFn: (buildRow: Row, probeRow: Row) => Row;

  constructor(
    buildSide: PlanNode,
    probeSide: PlanNode,
    buildKey: string,
    probeKey: string,
    mergeFn: (buildRow: Row, probeRow: Row) => Row = (b, p) => ({ ...b, ...p }),
  ) {
    this.name = `HashJoin(${buildKey} = ${probeKey})`;
    this.children = [buildSide, probeSide];
    this.buildKey = buildKey;
    this.probeKey = probeKey;
    this.mergeFn = mergeFn;
  }

  async *execute(stats: QueryStats): AsyncGenerator<Row> {
    // 1. Build Phase (υλοποιεί hash buckets για 1:N joins)
    const hashTable = new Map<unknown, Row[]>();
    for await (const bRow of this.children[0].execute(stats)) {
      const k = bRow[this.buildKey];
      if (k === undefined || k === null) continue;
      let bucket = hashTable.get(k);
      if (!bucket) {
        bucket = [];
        hashTable.set(k, bucket);
      }
      bucket.push(bRow);
    }

    // 2. Probe Phase (καθαρό streaming!)
    for await (const pRow of this.children[1].execute(stats)) {
      const k = pRow[this.probeKey];
      const matches = hashTable.get(k);
      if (!matches) continue;

      for (const bRow of matches) {
        stats.rowsJoined++;
        yield this.mergeFn(bRow, pRow);
      }
    }
  }
}

/**
 * HashAggregate (SQL: GROUP BY groupKey -> COUNT, SUM):
 */
export class HashAggregate implements PlanNode {
  readonly name: string;
  readonly children: PlanNode[];
  private groupKey: string;
  private sumField: string;

  constructor(child: PlanNode, groupKey: string, sumField: string) {
    this.name = `HashAggregate(GROUP BY ${groupKey}, SUM(${sumField}))`;
    this.children = [child];
    this.groupKey = groupKey;
    this.sumField = sumField;
  }

  async *execute(stats: QueryStats): AsyncGenerator<Row> {
    const groups = new Map<unknown, { count: number; sum: number }>();

    for await (const row of this.children[0].execute(stats)) {
      const g = row[this.groupKey];
      const val = Number(row[this.sumField] ?? 0);
      const acc = groups.get(g) ?? { count: 0, sum: 0 };
      acc.count++;
      acc.sum += val;
      groups.set(g, acc);
    }

    for (const [groupVal, acc] of groups.entries()) {
      yield {
        [this.groupKey]: groupVal,
        count: acc.count,
        [`total_${this.sumField}`]: acc.sum,
      };
    }
  }
}

// =====================================================================
// 4. Execution Engine & EXPLAIN Plan Formatter
// =====================================================================

export class QueryExecutor {
  /** Εκτυπώνει το δέντρο εκτέλεσης (όπως η εντολή SQL EXPLAIN) */
  static explain(plan: PlanNode, indent = 0): string {
    const pad = "  ".repeat(indent);
    const arrow = indent === 0 ? "" : "↳ ";
    const lines = [`${pad}${arrow}${plan.name}`];
    for (const child of plan.children) {
      lines.push(QueryExecutor.explain(child, indent + 1));
    }
    return lines.join("\n");
  }

  /** Εκτελεί το πλάνο και επιστρέφει τα αποτελέσματα + μετρικές εκτέλεσης */
  static async run(
    plan: PlanNode,
  ): Promise<{ rows: Row[]; stats: QueryStats; ms: number }> {
    const stats: QueryStats = {
      rowsScanned: 0,
      rowsFilteredOut: 0,
      rowsJoined: 0,
    };
    const t0 = performance.now();
    const rows: Row[] = [];

    for await (const row of plan.execute(stats)) {
      rows.push(row);
    }

    return {
      rows,
      stats,
      ms: Number((performance.now() - t0).toFixed(3)),
    };
  }
}
