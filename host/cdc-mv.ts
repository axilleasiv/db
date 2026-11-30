// CDC Broker & Incremental Materialized Views

export type CdcOp = "INSERT" | "UPDATE" | "DELETE";

export interface CdcEvent<T = Record<string, unknown>> {
  lsn: number;
  timestamp: number;
  table: string;
  key: string;
  op: CdcOp;
  before: T | null;
  after: T | null;
}

export interface DeltaRow<T> {
  row: T;
  weight: 1 | -1; // +1 = προσθήκη, -1 = αναίρεση/διαγραφή (Z-Set algebra)
}

export type CdcSubscriber<T = any> = (event: CdcEvent<T>) => void;

/**
 * Μετατρέπει ένα CDC event σε στοιχειώδη Delta Records (+1 / -1).
 */
export function eventToDeltas<T>(event: CdcEvent<T>): DeltaRow<T>[] {
  const deltas: DeltaRow<T>[] = [];
  if (event.before !== null) {
    deltas.push({ row: event.before, weight: -1 });
  }
  if (event.after !== null) {
    deltas.push({ row: event.after, weight: 1 });
  }
  return deltas;
}

// =====================================================================
// 1. CDC LOG / STREAM BROKER (Με Offset Replay & Idempotent Cursors)
// =====================================================================

export class CdcLogBroker {
  private lsnCounter = 0;
  private readonly log: CdcEvent<any>[] = [];
  private readonly subscribers = new Map<string, Set<CdcSubscriber<any>>>();

  emit<T>(
    table: string,
    key: string,
    op: CdcOp,
    before: T | null,
    after: T | null,
  ): CdcEvent<T> {
    const event: CdcEvent<T> = {
      lsn: ++this.lsnCounter,
      timestamp: Date.now(),
      table,
      key,
      op,
      before: before ? structuredClone(before) : null,
      after: after ? structuredClone(after) : null,
    };

    this.log.push(event);

    const tableSubs = this.subscribers.get(table);
    if (tableSubs) {
      for (const fn of tableSubs) fn(event);
    }
    const wildcardSubs = this.subscribers.get("*");
    if (wildcardSubs) {
      for (const fn of wildcardSubs) fn(event);
    }

    return event;
  }

  /** Εγγραφή live listener σε συγκεκριμένο πίνακα (ή "*" για όλους) */
  subscribe<T = any>(table: string, handler: CdcSubscriber<T>): () => void {
    let set = this.subscribers.get(table);
    if (!set) {
      set = new Set();
      this.subscribers.set(table, set);
    }
    set.add(handler);
    return () => {
      set!.delete(handler);
    };
  }

  /** Επιστρέφει όλα τα events με lsn μεγαλύτερο από `fromLsnExclusive` (Catch-up Replay) */
  readFrom(fromLsnExclusive: number, table?: string): CdcEvent<any>[] {
    const out: CdcEvent<any>[] = [];
    for (let i = 0; i < this.log.length; i++) {
      const ev = this.log[i];
      if (ev.lsn > fromLsnExclusive && (!table || ev.table === table)) {
        out.push(ev);
      }
    }
    return out;
  }

  latestLsn(): number {
    return this.lsnCounter;
  }

  totalEvents(): number {
    return this.log.length;
  }
}

/**
 * Πίνακας πηγής (Base Table) συνδεδεμένος με τον CDC Broker.
 */
export class CdcTrackedTable<T extends Record<string, any>> {
  readonly name: string;
  private readonly broker: CdcLogBroker;
  private readonly rows = new Map<string, T>();

  constructor(name: string, broker: CdcLogBroker) {
    this.name = name;
    this.broker = broker;
  }

  put(key: string, row: T): void {
    const existing = this.rows.get(key) ?? null;
    const copy = structuredClone(row);
    this.rows.set(key, copy);

    if (existing === null) {
      this.broker.emit(this.name, key, "INSERT", null, copy);
    } else {
      this.broker.emit(this.name, key, "UPDATE", existing, copy);
    }
  }

  delete(key: string): boolean {
    const existing = this.rows.get(key);
    if (existing === undefined) return false;
    this.rows.delete(key);
    this.broker.emit(this.name, key, "DELETE", existing, null);
    return true;
  }

  get(key: string): T | null {
    return this.rows.get(key) ?? null;
  }

  values(): IterableIterator<T> {
    return this.rows.values();
  }

  size(): number {
    return this.rows.size;
  }
}

// =====================================================================
// 2. INCREMENTAL GROUP-BY MATERIALIZED VIEW (COUNT, SUM, AVG, MIN, MAX)
// =====================================================================

export interface GroupStats {
  groupKey: string;
  count: number;
  sum: number;
  avg: number;
  min: number;
  max: number;
}

interface InternalGroupState {
  count: number;
  sum: number;
  // Πολυσύνολο συχνοτήτων (value -> multiplicity) για ακριβές MIN/MAX ακόμα και σε DELETE!
  valueCounts: Map<number, number>;
  cachedMin: number;
  cachedMax: number;
  extremaDirty: boolean;
}

export class IncrementalGroupByView<T> {
  private readonly keyExtractor: (row: T) => string;
  private readonly valueExtractor: (row: T) => number;
  private readonly filterPredicate?: (row: T) => boolean;

  private readonly groups = new Map<string, InternalGroupState>();
  private lastAppliedLsn = 0;

  constructor(options: {
    groupBy: (row: T) => string;
    metric: (row: T) => number;
    where?: (row: T) => boolean;
  }) {
    this.keyExtractor = options.groupBy;
    this.valueExtractor = options.metric;
    this.filterPredicate = options.where;
  }

  /** Συνδέει το Materialized View σε έναν CDC Broker (με προαιρετικό replay από offset) */
  attach(
    broker: CdcLogBroker,
    table: string,
    replayExisting = true,
  ): () => void {
    if (replayExisting) {
      const backlog = broker.readFrom(this.lastAppliedLsn, table);
      for (const ev of backlog) {
        this.applyEvent(ev);
      }
    }
    return broker.subscribe<T>(table, (ev) => this.applyEvent(ev));
  }

  /** Εφαρμόζει idempotent ένα CDC event (αγνοεί ήδη επεξεργασμένα LSNs) */
  applyEvent(event: CdcEvent<T>): void {
    if (event.lsn <= this.lastAppliedLsn) return;
    this.lastAppliedLsn = event.lsn;

    const deltas = eventToDeltas(event);
    this.applyDeltas(deltas);
  }

  /** Εφαρμόζει απευθείας Z-Set deltas (π.χ. από upstream Incremental Join!) */
  applyDeltas(deltas: DeltaRow<T>[]): void {
    for (let i = 0; i < deltas.length; i++) {
      const { row, weight } = deltas[i];
      if (this.filterPredicate && !this.filterPredicate(row)) continue;

      const gKey = this.keyExtractor(row);
      const val = this.valueExtractor(row);

      let state = this.groups.get(gKey);
      if (!state) {
        if (weight < 0) continue;
        state = {
          count: 0,
          sum: 0,
          valueCounts: new Map(),
          cachedMin: Infinity,
          cachedMax: -Infinity,
          extremaDirty: false,
        };
        this.groups.set(gKey, state);
      }

      state.count += weight;
      state.sum += weight * val;

      // Αυτόματο garbage collection της ομάδας αν διαγραφούν όλες οι γραμμές της!
      if (state.count <= 0) {
        this.groups.delete(gKey);
        continue;
      }

      if (weight === 1) {
        state.valueCounts.set(val, (state.valueCounts.get(val) ?? 0) + 1);
        if (!state.extremaDirty) {
          if (val < state.cachedMin) state.cachedMin = val;
          if (val > state.cachedMax) state.cachedMax = val;
        }
      } else {
        const prevFreq = state.valueCounts.get(val) ?? 0;
        if (prevFreq <= 1) {
          state.valueCounts.delete(val);
          if (val === state.cachedMin || val === state.cachedMax) {
            state.extremaDirty = true; // Θα επανυπολογιστεί τεμπέλικα μόνο για αυτή την ομάδα!
          }
        } else {
          state.valueCounts.set(val, prevFreq - 1);
        }
      }
    }
  }

  private ensureExtrema(state: InternalGroupState): void {
    if (!state.extremaDirty) return;
    let min = Infinity;
    let max = -Infinity;
    for (const v of state.valueCounts.keys()) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    state.cachedMin = min;
    state.cachedMax = max;
    state.extremaDirty = false;
  }

  getGroup(groupKey: string): GroupStats | null {
    const s = this.groups.get(groupKey);
    if (!s) return null;
    this.ensureExtrema(s);
    return {
      groupKey,
      count: s.count,
      sum: s.sum,
      avg: s.sum / s.count,
      min: s.cachedMin,
      max: s.cachedMax,
    };
  }

  snapshot(): GroupStats[] {
    const out: GroupStats[] = [];
    for (const key of Array.from(this.groups.keys()).sort()) {
      out.push(this.getGroup(key)!);
    }
    return out;
  }

  checkpointLsn(): number {
    return this.lastAppliedLsn;
  }
}

// =====================================================================
// 3. INCREMENTAL HASH EQUI-JOIN OPERATOR: Δ(L ⋈ R) = (ΔL ⋈ R) ∪ (L ⋈ ΔR)
// =====================================================================

export class IncrementalEquiJoinView<L, R, J> {
  private readonly leftTable: string;
  private readonly rightTable: string;
  private readonly leftJoinKey: (row: L) => string;
  private readonly rightJoinKey: (row: R) => string;
  private readonly project: (left: L, right: R) => J;

  // Εσωτερικά Hash Indexes (joinKey -> Map<primaryKey, Row>)
  private readonly leftIndex = new Map<string, Map<string, L>>();
  private readonly rightIndex = new Map<string, Map<string, R>>();
  private readonly downstreamListeners: Array<(deltas: DeltaRow<J>[]) => void> =
    [];
  private lastAppliedLsn = 0;

  constructor(options: {
    leftTable: string;
    rightTable: string;
    leftKey: (row: L) => string;
    rightKey: (row: R) => string;
    project: (left: L, right: R) => J;
  }) {
    this.leftTable = options.leftTable;
    this.rightTable = options.rightTable;
    this.leftJoinKey = options.leftKey;
    this.rightJoinKey = options.rightKey;
    this.project = options.project;
  }

  /** Προωθεί τα παραγόμενα joined deltas σε επόμενο τελεστή (π.χ. IncrementalGroupByView) */
  pipeTo(consumer: (deltas: DeltaRow<J>[]) => void): this {
    this.downstreamListeners.push(consumer);
    return this;
  }

  attach(broker: CdcLogBroker, replayExisting = true): () => void {
    if (replayExisting) {
      for (const ev of broker.readFrom(this.lastAppliedLsn)) {
        this.handleEvent(ev);
      }
    }
    return broker.subscribe("*", (ev) => this.handleEvent(ev));
  }

  private handleEvent(event: CdcEvent<any>): void {
    if (event.lsn <= this.lastAppliedLsn) return;
    if (event.table !== this.leftTable && event.table !== this.rightTable)
      return;
    this.lastAppliedLsn = event.lsn;

    const outDeltas: DeltaRow<J>[] = [];

    if (event.table === this.leftTable) {
      // 1. Αναίρεση παλιάς αριστερής γραμμής (-1)
      if (event.before !== null) {
        const lOld = event.before as L;
        const jk = this.leftJoinKey(lOld);
        this.leftIndex.get(jk)?.delete(event.key);

        const rightMatches = this.rightIndex.get(jk);
        if (rightMatches) {
          for (const rRow of rightMatches.values()) {
            outDeltas.push({ row: this.project(lOld, rRow), weight: -1 });
          }
        }
      }
      // 2. Προσθήκη νέας αριστερής γραμμής (+1)
      if (event.after !== null) {
        const lNew = event.after as L;
        const jk = this.leftJoinKey(lNew);
        let bucket = this.leftIndex.get(jk);
        if (!bucket) {
          bucket = new Map();
          this.leftIndex.set(jk, bucket);
        }
        bucket.set(event.key, lNew);

        const rightMatches = this.rightIndex.get(jk);
        if (rightMatches) {
          for (const rRow of rightMatches.values()) {
            outDeltas.push({ row: this.project(lNew, rRow), weight: 1 });
          }
        }
      }
    } else {
      // Αλλαγή στον δεξιό πίνακα (π.χ. ο πελάτης άλλαξε πόλη ή tier!)
      if (event.before !== null) {
        const rOld = event.before as R;
        const jk = this.rightJoinKey(rOld);
        this.rightIndex.get(jk)?.delete(event.key);

        const leftMatches = this.leftIndex.get(jk);
        if (leftMatches) {
          for (const lRow of leftMatches.values()) {
            outDeltas.push({ row: this.project(lRow, rOld), weight: -1 });
          }
        }
      }
      if (event.after !== null) {
        const rNew = event.after as R;
        const jk = this.rightJoinKey(rNew);
        let bucket = this.rightIndex.get(jk);
        if (!bucket) {
          bucket = new Map();
          this.rightIndex.set(jk, bucket);
        }
        bucket.set(event.key, rNew);

        const leftMatches = this.leftIndex.get(jk);
        if (leftMatches) {
          for (const lRow of leftMatches.values()) {
            outDeltas.push({ row: this.project(lRow, rNew), weight: 1 });
          }
        }
      }
    }

    if (outDeltas.length > 0) {
      for (const fn of this.downstreamListeners) {
        fn(outDeltas);
      }
    }
  }
}
