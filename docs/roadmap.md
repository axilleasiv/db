# Roadmap: Από συλλογή features σε ενιαία βάση

> Στόχος (από το `docs/main.md`): _«Από ένα απλό αρχείο σε Distributed Vector DB»_.
> Αυτό το έγγραφο περιγράφει πώς τα υπάρχοντα modules δένουν σε **ένα** σύστημα.

---

## 1. Η κατάσταση σήμερα

Το repo έχει περίπου 40 commits και 35 χιλιάδες γραμμές: 45 modules στο `host/`, 19 στο `assembly/` και 47 tests.
Κάθε commit πρόσθεσε ένα feature με το ίδιο σχήμα: ένα module, ένα test και συχνά μια έκδοση σε Wasm.

### Τα modules δεν συνδέονται μεταξύ τους

Αυτά τα συμπεράσματα προκύπτουν από τα imports μεταξύ των αρχείων του `host/`:

- Το `lsm.ts` είναι το **μόνο** κοινό θεμέλιο. Το χρησιμοποιούν τα `cluster`, `transaction`, `vector`, `resp`, `server` και `index`.
- Το `server.ts` (το UI) δένει 8 modules, και μόνο για να τα δείξει.
- **Περίπου 30 από τα 45 modules του `host/` δεν τα κάνει import κανένα άλλο αρχείο.** Τα χρησιμοποιεί μόνο το test τους.
  Ανάμεσά τους είναι τα `ssi-isolation`, `lock-manager`, `recovery`, `cdc-mv`, `cbo-optimizer`, `s3fifo-buffer-pool`,
  `page-encryption`, `external-sort`, `swim-gossip`, `consistent-hashing`, `merkle`, `2pc`, `hnsw`, `ivf`
  και όλα τα `wasm-*` εκτός από το `wasm-hybrid`.

```mermaid
flowchart TB
  subgraph connected["Συνδεδεμένα modules"]
    direction TB
    server["server.ts"]
    resp["resp.ts"]
    index["index.ts"]
    transaction["transaction.ts"]
    cluster["cluster.ts"]
    vector["vector.ts"]
    bptree["bptree.ts"]
    raft["raft.ts"]
    whybrid["wasm-hybrid.ts"]
    hybrid["hybrid.ts"]
    sql["sql.ts"]
    query["query.ts"]
    lsm[("lsm.ts")]

    server --> cluster
    server --> vector
    server --> bptree
    server --> raft
    server --> whybrid
    server --> sql
    whybrid --> hybrid --> vector
    sql --> query
    server --> lsm
    resp --> lsm
    index --> lsm
    transaction --> lsm
    cluster --> lsm
    vector --> lsm
  end

  subgraph islands["Νησιά: τα χρησιμοποιούν μόνο τα tests τους"]
    direction TB
    i_tx["Transactions<br/>ssi-isolation · lock-manager<br/>recovery · 2pc"]
    i_storage["Storage<br/>s3fifo-buffer-pool · page-encryption<br/>external-sort · cdc-mv"]
    i_query["Query<br/>cbo-optimizer"]
    i_dist["Distribution<br/>swim-gossip · consistent-hashing · merkle"]
    i_vec["Vector<br/>hnsw · ivf"]
    i_wasm["Wasm wrappers<br/>wasm-art · wasm-roaring · wasm-sketches<br/>wasm-spatial · wasm-fuzzy · wasm-jsonb<br/>wasm-pq · wasm-graph · wasm-timeseries …"]
  end

  classDef core fill:#e8f1ff,stroke:#3b6fd8,color:#0b2a66
  classDef island fill:#fff4e5,stroke:#d98a1c,color:#5a3300
  class lsm core
  class i_tx,i_storage,i_query,i_dist,i_vec,i_wasm island
```

### Η ίδια ιδέα, πολλές φορές

| Ρόλος                | Υλοποιήσεις σήμερα                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Storage engine       | `BitcaskDB` (`disk.ts`), `LSMTreeDB`, `BPlusTree`, `wasm-bptree`                                                                 |
| Buffer pool          | `BufferPool` (μέσα στο `bptree.ts`), `LruBufferPool` και S3-FIFO (στο `s3fifo-buffer-pool.ts`)                                   |
| Transactions         | MVCC (`transaction.ts`), 2PL (`lock-manager.ts`), SSI (`ssi-isolation.ts`, με δικό του store), `RecoverableDB` (με δικό του WAL) |
| Optimizer            | Ο optimizer του `query.ts` και το `cbo-optimizer.ts` (με δικό του `QuerySpec`)                                                   |
| Δρομολόγηση κλειδιών | Το ring του `cluster.ts`, το `ConsistentHashRing` και το `assembly/distributed/ring.ts`                                          |
| Membership           | Το network του Raft και το SWIM                                                                                                  |
| CRDT                 | `crdt.ts` και `wasm-crdt.ts`                                                                                                     |

### Τα σημεία σύνδεσης υπάρχουν ήδη

Αυτά τα interfaces είναι έτοιμα να γίνουν τα κοινά συμβόλαια ανάμεσα στα modules:

- `KeyValueStoreAdapter` (`query.ts`)
- `RespStore` (`resp.ts`)
- `ReplicaStore` (`merkle.ts`)
- `DiskPageStore` και `BufferPoolEngine` (`s3fifo-buffer-pool.ts`)

---

## 2. Η αρχιτεκτονική-στόχος

```mermaid
flowchart TB
  subgraph IF["Interfaces"]
    RESP["RESP server<br/>resp.ts"]
    HTTP["HTTP / UI<br/>server.ts · public/"]
    CLI["CLI<br/>index.ts"]
  end

  DB(["Database facade<br/>host/database.ts"])

  subgraph Q["Query"]
    SQL["SQL parser<br/>sql.ts"] --> CBO["Cost-based optimizer<br/>cbo-optimizer.ts"]
    CBO --> OPS["Physical operators<br/>query.ts"]
    OPS --> VEC["Vectorized Wasm<br/>vectorized-query.ts"]
    OPS --> XS["External sort<br/>external-sort.ts"]
    OPS --> ROAR["Roaring filters<br/>wasm-roaring.ts"]
    SK["Sketches HLL / CMS<br/>wasm-sketches.ts"] -. "NDV · MCV stats" .-> CBO
  end

  subgraph IDX["Secondary indexes (plugins)"]
    HNSW["HNSW / IVF / PQ"]
    ART["ART"]
    GEO["Geohash"]
    FUZ["Fuzzy"]
    JSONB["JSONB"]
    TS["Gorilla time-series"]
    GR["Graph CSR"]
  end

  subgraph TX["Transactions"]
    TXM["TxManager"]
    TXM --- MVCC["Snapshot / MVCC<br/>transaction.ts"]
    TXM --- SSI["Serializable SSI<br/>ssi-isolation.ts"]
    TXM --- TPL["Strict 2PL<br/>lock-manager.ts"]
  end

  subgraph LOG["Log"]
    WAL["Ενιαίο WAL<br/>recovery.ts"]
    WAL --> REC["Crash recovery"]
    WAL --> CDC["CDC · Materialized views<br/>cdc-mv.ts"]
  end

  subgraph KV["KV engine (interface KVEngine)"]
    LSM["LSM tree<br/>lsm.ts + filters + compression"]
    BPT["B+ Tree<br/>bptree.ts / wasm-bptree.ts"]
  end

  subgraph PG["Pages"]
    BP["BufferPoolEngine<br/>LRU · S3-FIFO"]
    PS["PageStore<br/>plain · Encrypted"]
    BP --> PS
  end

  subgraph DIST["Distribution"]
    SWIM["SWIM membership"] --> RING["ConsistentHashRing"]
    RING --> RAFT["Raft ανά shard"]
    RAFT --> TWOPC["2PC cross-shard"]
    MERK["Merkle anti-entropy"]
    CRDT["CRDT + vector clocks<br/>leaderless mode"]
  end

  RESP & HTTP & CLI --> DB
  DB --> SQL
  DB --> TXM
  OPS --> IDX
  OPS --> TXM
  TXM --> WAL
  TXM --> KV
  CDC -. "onWrite" .-> IDX
  BPT --> BP
  WAL -. "replicated log" .-> RAFT
  DB --> RING
  MERK -. sync .-> KV
```

### Τα στρώματα σε κείμενο

```
 ┌─ Interfaces ───── RESP server · HTTP/UI · CLI            ← ένα Database facade
 ├─ Query ────────── SQL parser → CBO → physical plan → (JS | vectorized Wasm)
 ├─ Indexes ──────── HNSW/IVF/PQ · ART · geohash · fuzzy · jsonb · gorilla · graph
 ├─ Transactions ─── TxManager με isolation ως plugin: Snapshot(MVCC) | SSI | 2PL
 ├─ Log ──────────── ένα WAL → recovery + CDC + replication
 ├─ KV engine ────── interface KVEngine: LSM | B+Tree
 ├─ Pages ────────── BufferPoolEngine (LRU | S3-FIFO) → PageStore (plain | Encrypted)
 └─ Distribution ─── SWIM → ConsistentHashRing → Raft ανά shard → 2PC · Merkle · CRDT
```

---

## 3. Πώς δένει κάθε στρώμα

### 3.1 Pages

- Το `DiskPageStore` γίνεται το ενιαίο interface **`PageStore`**.
- Το `EncryptedDiskManager` το υλοποιεί ως **decorator**, οπότε η κρυπτογράφηση ενεργοποιείται απλώς με ένα flag.
- Το `BPlusTree` σταματά να έχει δικό του `BufferPool` και παίρνει όποιο `BufferPoolEngine` του δοθεί (LRU ή S3-FIFO).
  Έτσι η σύγκριση LRU με S3-FIFO γίνεται πάνω σε πραγματικό φορτίο του B+Tree.
- Οι slotted pages (`assembly/storage/slotted.ts`) γίνονται η μορφή των φύλλων του B+Tree.

### 3.2 KV engine

- Ορίζεται ένα interface `KVEngine`:

  ```ts
  interface KVEngine {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    scan(range: {
      prefix?: string;
      from?: string;
      to?: string;
    }): AsyncIterable<[string, string]>;
    flush(): Promise<void>;
    close(): Promise<void>;
  }
  ```

- Το `LSMTreeDB` και το `BPlusTree` το υλοποιούν. Το `scan` χρειάζεται για το `PrefixScan` του query engine.
- Μέσα στο LSM: τα filters του `filters.ts` μπαίνουν ανά SSTable και η `compression` στα data blocks.

### 3.3 Ένα WAL για όλα

- Το `recovery.ts` γίνεται **το** WAL όλων των engines (BEGIN / UPDATE / COMMIT / ABORT με LSN).
- Ο `CdcLogBroker` τροφοδοτείται από τα LSN του WAL αντί για το `CdcTrackedTable`.
  Έτσι τα materialized views ενημερώνονται από πραγματικά commits.
- Το ίδιο log είναι αυτό που αναπαράγει το Raft (Φάση 6).

### 3.4 Transactions

- Δημιουργείται ένας `TxManager` πάνω στο `KVEngine`, με επιλογή isolation:
  `"snapshot" | "serializable-ssi" | "2pl"`.
- Το `SsiDatabaseEngine` σταματά να κρατά δικό του store. Είναι το μεγαλύτερο refactor, αλλά δίνει την πιο ενδιαφέρουσα σύγκριση:
  ίδιο workload, τρεις στρατηγικές, μετρήσεις για aborts, throughput και deadlocks.

### 3.5 Query (το πιο δυνατό «δέσιμο»)

- `parseSQL` → logical plan → `cbo-optimizer` → operators του `query.ts`.
- **Τα στατιστικά του CBO έρχονται από τα sketches**: το HyperLogLog δίνει πλήθος διακριτών τιμών (NDV) και το Count-Min Sketch
  δίνει τις συχνότερες τιμές (MCV). Δύο απομονωμένα features γίνονται ουσιαστικά μέρη του optimizer.
- Το `ORDER BY` χρησιμοποιεί το `external-sort` όταν τα δεδομένα δεν χωράνε στη μνήμη.
- Το `WHERE` σε πολλές στήλες χρησιμοποιεί roaring bitmaps.
- Η vectorized εκτέλεση σε Wasm γίνεται physical operator που διαλέγει ο optimizer, με βάση το κόστος.
- Ο παλιός optimizer του `query.ts` αντικαθίσταται από τον CBO ή μένει ως baseline στο benchmark.

### 3.6 Indexes ως plugins

- Ορίζεται ένα interface `SecondaryIndex`:

  ```ts
  interface SecondaryIndex {
    name: string;
    onWrite(key: string, row: Row | null): void; // από CDC/WAL
    lookup(predicate: unknown): Iterable<string>; // επιστρέφει primary keys
    estimateCost?(predicate: unknown): number; // για τον CBO
  }
  ```

- Τα vector, spatial, fuzzy, jsonb, ART, timeseries και graph παύουν να είναι demos. Στο SQL εκτίθενται π.χ. ως:
  - `CREATE INDEX idx ON docs USING hnsw (embedding)`
  - `SELECT * FROM docs ORDER BY embedding <-> $1 LIMIT 10`
  - `SELECT * FROM places WHERE near(loc, 37.98, 23.72, 500)`
  - `SELECT * FROM users WHERE fuzzy(name, 'achiles', 2)`
- Στο RESP εκτίθενται ως αντίστοιχες εντολές (π.χ. `VSEARCH`, `GEORADIUS`, `PFADD`/`PFCOUNT`).

### 3.7 Distribution

- Το SWIM ανιχνεύει τους κόμβους και ενημερώνει το `ConsistentHashRing`, που αντικαθιστά το ring του `cluster.ts`.
- Κάθε shard αναπαράγεται με Raft, πάνω στο ενιαίο WAL.
- Το 2PC καλύπτει τα transactions που αγγίζουν πολλά shards.
- Το Merkle κάνει anti-entropy (συγχρονισμό αντιγράφων) σε όσα αντίγραφα έμειναν πίσω.
- Τα CRDT και vector clocks γίνονται εναλλακτικός **leaderless** τρόπος λειτουργίας, για σύγκριση με το Raft.

### 3.8 Interfaces

- Δημιουργείται μία κλάση `Database` (`host/database.ts`) ως facade, και τα `resp.ts`, `server.ts` και `index.ts` μιλούν **μόνο** σε αυτήν.
- Στο UI, κάθε panel γίνεται «παράθυρο» στο ίδιο ζωντανό σύστημα (buffer pool stats, WAL, plans, ring, Raft)
  αντί για ξεχωριστό demo.

---

## 4. Φάσεις υλοποίησης

```mermaid
flowchart LR
  P0["Φάση 0<br/>Interfaces + facade"] --> P1["Φάση 1<br/>Storage"]
  P1 --> P2["Φάση 2<br/>Ενιαίο WAL · Recovery · CDC"]
  P2 --> P3["Φάση 3<br/>TxManager"]
  P1 --> P4["Φάση 4<br/>Query pipeline"]
  P3 --> P4
  P2 --> P5["Φάση 5<br/>Indexes ως plugins"]
  P4 --> P5
  P3 --> P6["Φάση 6<br/>Distribution"]
  P2 --> P6
```

Κάθε φάση είναι ξεχωριστό commit/PR και περνά όλο το `npm test`.

| Φάση  | Περιεχόμενο                                                                                                                                   | Αρχεία                                                                                    | Τελειώνει όταν                                                                                  |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **0** | Interfaces (`PageStore`, `BufferPoolEngine`, `KVEngine`, `TxManager`, `SecondaryIndex`) και `Database` facade. **Χωρίς αλλαγή συμπεριφοράς.** | `host/core/interfaces.ts`, `host/database.ts`, `server.ts`, `resp.ts`, `index.ts`         | Τα `server`/`resp`/`index` δεν κάνουν πια απευθείας import το `lsm.ts`                          |
| **1** | B+Tree πάνω σε pluggable buffer pool και page store (κρυπτογράφηση και S3-FIFO). `KVEngine` με `scan` για LSM και B+Tree                      | `bptree.ts`, `s3fifo-buffer-pool.ts`, `page-encryption.ts`, `lsm.ts`                      | Το ίδιο test suite τρέχει πάνω σε LSM και B+Tree, και ο B+Tree τρέχει με S3-FIFO και encryption |
| **2** | Ενιαίο WAL με LSN, recovery για όλα τα engines, CDC από το WAL                                                                                | `recovery.ts`, `cdc-mv.ts`                                                                | Ένα materialized view ενημερώνεται από commits και επιβιώνει από crash                          |
| **3** | `TxManager` με Snapshot / SSI / 2PL πάνω στο `KVEngine`                                                                                       | `transaction.ts`, `ssi-isolation.ts`, `lock-manager.ts`                                   | Το ίδιο workload τρέχει με τις τρεις στρατηγικές, με σύγκριση στο `bench.ts`                    |
| **4** | SQL → CBO (στατιστικά από sketches) → operators, με external sort και roaring                                                                 | `sql.ts`, `cbo-optimizer.ts`, `query.ts`, `vectorized-query.ts`, `external-sort.ts`       | Το `EXPLAIN` δείχνει το πλάνο που διάλεξε ο CBO, και αλλάζει όταν αλλάζουν τα δεδομένα          |
| **5** | Indexes ως plugins: πρώτα HNSW και geohash, μετά fuzzy, jsonb, ART, timeseries                                                                | `hnsw.ts`, `ivf.ts`, `wasm-pq.ts`, `wasm-spatial.ts`, …                                   | Το `CREATE INDEX … USING hnsw` και το `ORDER BY <->` δουλεύουν από SQL και RESP                 |
| **6** | SWIM → ring → Raft ανά shard → 2PC, Merkle anti-entropy                                                                                       | `swim-gossip.ts`, `consistent-hashing.ts`, `raft.ts`, `2pc.ts`, `merkle.ts`, `cluster.ts` | Σε cluster 3 κόμβων ο ένας πέφτει, ξαναγυρίζει και συγχρονίζεται                                |

### End-to-end tests σεναρίων

Τα 47 unit tests ελέγχουν κάθε κομμάτι μόνο του. Μετά από κάθε φάση προστίθεται ένα test σεναρίου στο `tests/e2e/`,
που δείχνει ότι τα κομμάτια όντως δένουν:

1. `insert → crash → recovery → SELECT` επιστρέφει τα ίδια αποτελέσματα (Φάσεις 1–2).
2. Δύο ταυτόχρονα transactions με write skew: το SSI κάνει abort το ένα, το Snapshot όχι (Φάση 3).
3. `SELECT … JOIN … ORDER BY` με δεδομένα μεγαλύτερα από τη μνήμη: spill σε δίσκο και σωστό αποτέλεσμα (Φάση 4).
4. Hybrid search μέσω SQL: vector index και φίλτρο στήλης (Φάση 5).
5. Cluster 3 κόμβων: kill, revive και σύγκλιση μέσω Merkle sync (Φάση 6).

---

## 5. Τι **δεν** χρειάζεται να δέσει

Δεν αξίζει να μπουν όλα στη βασική γραμμή. Προτείνεται ένας φάκελος `host/lab/` για όσα μένουν ως εκπαιδευτικές συγκρίσεις:

- `disk.ts` (Bitcask): η πρώτη μορφή storage, χρήσιμη ως baseline.
- Το ring του `cluster.ts`, αφού αντικατασταθεί από το `ConsistentHashRing`.
- Το TS `crdt.ts` δίπλα στο `wasm-crdt.ts`.
- Ο παλιός optimizer του `query.ts`, αν τον αντικαταστήσει ο CBO.

Για όσα κρατηθούν ως συγκρίσεις ταιριάζει το benchmark (`tests/bench.ts`), όχι η βασική γραμμή.

---

## 6. Η φύση του project αφού δέσει

### Τι θα είναι

Αν δέσουν όλα όπως περιγράφουν οι ενότητες 2–4, το project γίνεται μια **multi-model βάση γραμμένη σε Node και Wasm**:

- key-value (σαν Redis),
- SQL με transactions,
- vector, spatial, full-text/fuzzy, time-series και graph,

και όλα στηρίζονται σε **ένα** storage, **ένα** WAL και **ένα** cluster.

Σε ιδέα μοιάζει με το SurrealDB, ή με Postgres μαζί με pgvector, PostGIS και TimescaleDB.
Ως **προϊόν** όμως δεν θα σταθεί απέναντί τους, και αυτό δεν χρειάζεται να είναι ο στόχος.

### Η πραγματική ταυτότητα: εκπαιδευτικό εργαστήριο

Η ταυτότητα φαίνεται ήδη στο repo:

- Το `docs/main.md` είναι εγχειρίδιο με βιβλιογραφία.
- Κάθε feature έρχεται με σύγκριση: «LSM vs B+Tree», «JS vs Wasm», «LRU vs S3-FIFO».
- Το UI δείχνει τα εσωτερικά.

Δηλαδή είναι ένα **εκπαιδευτικό εργαστήριο βάσεων δεδομένων**, κάτι σαν το BusTub του μαθήματος CMU 15-445,
αλλά ενιαίο και οπτικό.

### Πρόταση: «glass-box database»

Η ταυτότητα δηλώνεται ρητά: **τρέχεις ένα query και βλέπεις τι κάνει κάθε στρώμα**.

- το πλάνο που διάλεξε ο optimizer,
- τα hits και misses του buffer pool,
- το LSN στο WAL,
- τα locks ή τις συγκρούσεις του SSI,
- την αναπαραγωγή στο Raft.

Κάτι τέτοιο δεν το κάνει καλά σχεδόν κανείς, και το «δέσιμο» είναι ακριβώς αυτό που το κάνει δυνατό.

```mermaid
sequenceDiagram
  autonumber
  participant U as UI / client
  participant Q as Query (parser · CBO · operators)
  participant T as TxManager
  participant W as WAL
  participant K as KV engine
  participant B as Buffer pool
  participant R as Raft

  U->>Q: SELECT … (trace id)
  Q-->>U: trace: πλάνο του CBO, εκτιμήσεις από sketches
  Q->>T: read / write
  T-->>U: trace: snapshot, locks, συγκρούσεις SSI
  T->>W: append (LSN)
  W-->>U: trace: LSN, fsync
  W->>R: replicate
  R-->>U: trace: term, commit index
  T->>K: get / set / scan
  K->>B: fetchPage
  B-->>U: trace: hit / miss, eviction
```

---

## 7. Τι θα λείπει ακόμα και αφού δέσουν όλα

Κατάταξη από το πιο σημαντικό προς το λιγότερο. Η κατάσταση «σήμερα» προκύπτει από έλεγχο του κώδικα.

### 7.1 Πραγματικό SQL και μοντέλο δεδομένων

**Σήμερα:** το `parseSQL` (`host/sql.ts`) είναι ένα regex που δέχεται μόνο
`SELECT … FROM … [JOIN … ON …] [WHERE …] [LIMIT n]`.

**Λείπουν:**

- Οι εντολές που γράφουν ή ορίζουν δεδομένα: `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `CREATE INDEX`.
- Τα `GROUP BY` και `ORDER BY` στον parser, παρότι το `HashAggregate` υπάρχει ήδη στο `query.ts`.
- Ένας **catalog** που αποθηκεύεται: πίνακες, στήλες, τύποι, `NULL`.
- Μια μορφή αποθήκευσης γραμμών. Το `jsonb` θα μπορούσε να γίνει αυτή η μορφή.

**Τι χρειάζεται:** tokenizer και recursive-descent parser.
Χωρίς αυτά, τα στρώματα Query (3.5) και Indexes (3.6) δεν μπορούν πραγματικά να δέσουν.

### 7.2 Πρωτόκολλο για clients

**Σήμερα:** το RESP υποστηρίζει μόνο εντολές key-value:
`GET`, `SET`, `MSET`, `MGET`, `DEL`, `EXISTS`, `SCAN`, `RANGESCAN` και τις βασικές `PING`, `ECHO`, `HELLO`, `COMMAND`, `DBSIZE`.

**Λείπουν:** transactions μέσω δικτύου (`BEGIN` / `COMMIT`), SQL μέσω δικτύου, prepared statements.

**Πρόταση:** το **wire protocol της Postgres**. Με αυτό έρχονται δωρεάν το `psql`, τα drivers και τα ORMs.

### 7.3 Πραγματικό δίκτυο για το distribution

**Σήμερα:** το Raft, το SWIM και το 2PC τρέχουν σε εικονικά δίκτυα μέσα στην ίδια διεργασία
(`RaftNetwork`, `VirtualSwimNetwork`, με `setTimeout`).

**Λείπουν:** RPC πάνω σε TCP και κόμβοι που τρέχουν ως ξεχωριστές διεργασίες.

### 7.4 Εργαλεία που αποδεικνύουν ορθότητα

Τα unit tests δεν αρκούν για μια βάση. Χρειάζονται:

- **Deterministic simulation testing**, όπως κάνουν τα FoundationDB και TigerBeetle: εικονικός χρόνος, εικονικός δίσκος,
  εικονικό δίκτυο και ένα seed που αναπαράγει κάθε αποτυχία. Εδώ ταιριάζει ιδιαίτερα, γιατί τα εικονικά δίκτυα υπάρχουν ήδη.
- **Έλεγχος linearizability** στο ιστορικό των πράξεων, σε στυλ Jepsen (π.χ. με έναν checker όπως το Porcupine).
- **Tests που προκαλούν crash σε τυχαία σημεία** (πριν/μετά το fsync, στη μέση ενός flush ή compaction).
- **Fuzzing του parser.**

### 7.5 Διαχείριση πόρων

- **Κοινό όριο μνήμης.** Σήμερα το buffer pool, το memtable, το spill του sort και το HNSW διεκδικούν τη μνήμη το καθένα μόνο του.
- **Timeouts και ακύρωση queries.**
- **Backpressure** όταν οι εγγραφές έρχονται πιο γρήγορα από όσο προλαβαίνουν flush και compaction.
- **Παράλληλη εκτέλεση.** Η Node τρέχει σε ένα thread, άρα χρειάζονται worker threads (π.χ. για compaction, build indexes, scans).

### 7.6 Τα βασικά της λειτουργίας

- **Checkpointing και κόψιμο του παλιού WAL**, για να μη μεγαλώνει για πάντα.
- **Backup και restore.**
- **Έκδοση στη μορφή των αρχείων στο δίσκο**, ώστε μια αλλαγή μορφής να μη σπάει παλιά δεδομένα.
- **Metrics**, **slow query log** και **ενιαίο config**.

### 7.7 Ασφάλεια

**Σήμερα:** υπάρχει κρυπτογράφηση σελίδων (`page-encryption.ts`).

**Λείπουν:** χρήστες, authentication, δικαιώματα (ACL) και TLS.

### 7.8 Benchmarks με κοινά μέτρα

**Σήμερα:** το `tests/bench.ts` συγκρίνει τα modules μεταξύ τους.

**Λείπει:** σύγκριση με γνωστά συστήματα (SQLite, Redis, DuckDB) σε standard φορτία:

- **YCSB** για key-value,
- ένα **μικρό TPC-H** για analytical queries,
- τα **ann-benchmarks** για τα vectors.

### 7.9 Η πρώτη επαφή για όποιον το ανοίγει

Δεν υπάρχουν README, οδηγίες εγκατάστασης ή client SDK.

### Σύνοψη

| # | Τι λείπει | Σήμερα | Βάρος για «glass-box» |
|---|---|---|---|
| 7.1 | SQL parser, catalog, DML, τύποι | Regex, μόνο `SELECT` | **Κρίσιμο** |
| 7.2 | Πρωτόκολλο για clients (Postgres wire) | RESP μόνο για KV | **Κρίσιμο** |
| — | Tracing σε όλα τα στρώματα | Όχι | **Κρίσιμο** (η ίδια η ταυτότητα) |
| 7.4 | Deterministic simulation, linearizability, crash tests, fuzzing | Μόνο unit tests | **Υψηλό** |
| 7.3 | Δίκτυο TCP για Raft / SWIM / 2PC | Εικονικά δίκτυα σε μία διεργασία | Μεσαίο |
| 7.5 | Όριο μνήμης, timeouts, backpressure, worker threads | Όχι | Μεσαίο |
| 7.6 | Checkpoint, backup, έκδοση μορφής, metrics, config | Όχι | Μεσαίο |
| 7.8 | Benchmarks απέναντι σε SQLite / Redis / DuckDB | Μόνο εσωτερικά | Μεσαίο |
| 7.9 | README, εγκατάσταση, SDK | Όχι | Μεσαίο (χαμηλό κόστος) |
| 7.7 | Χρήστες, auth, ACL, TLS | Μόνο κρυπτογράφηση σελίδων | Χαμηλό, εκτός αν γίνει προϊόν |

---

## 8. Τι μπαίνει πρώτο

Για την ταυτότητα «glass-box», τα πιο σημαντικά είναι τρία:

1. **Πραγματικός SQL parser, catalog και DML (7.1), και πρωτόκολλο για clients (7.2).**
   Χωρίς αυτά δεν υπάρχει βάση να εξερευνήσεις, μόνο ξεχωριστά κομμάτια.
2. **Tracing σε όλα τα στρώματα.** Κάθε query κουβαλά ένα trace ID και κάθε στρώμα γράφει events σε αυτό.
   Αυτό είναι το «γυάλινο» κομμάτι, και το UI απλώς το δείχνει.
3. **Deterministic simulation (7.4).** Κάνει το project σοβαρό και είναι από μόνο του εξαιρετικό εκπαιδευτικό υλικό.

Τα υπόλοιπα (7.3, 7.5–7.9) έχουν νόημα μόνο αν αποφασίσεις ότι θέλεις να γίνει **πραγματικό προϊόν** και όχι εργαστήριο.

### Δεύτερος κύκλος φάσεων

Οι φάσεις Α–Ζ συμπληρώνουν τις φάσεις 0–6 της ενότητας 4. **Η Φάση Α πρέπει να γίνει πριν από τη Φάση 4**,
γιατί ο CBO και οι indexes χρειάζονται πραγματικό parser και catalog.

```mermaid
flowchart LR
  P0["Φάση 0<br/>Interfaces + facade"] --> TR["Φάση Β<br/>Tracing"]
  P1["Φάση 1<br/>Storage"] --> PA["Φάση Α<br/>SQL parser · catalog · DML"]
  PA --> P4["Φάση 4<br/>Query pipeline"]
  PA --> PG["Φάση Γ<br/>Postgres wire protocol"]
  P3["Φάση 3<br/>TxManager"] --> PG
  P6["Φάση 6<br/>Distribution"] --> DST["Φάση Δ<br/>Deterministic simulation"]
  DST --> TCP["Φάση Ε<br/>Δίκτυο TCP"]
  P4 --> OPS["Φάση Ζ<br/>Πόροι · λειτουργία · benchmarks"]
  TR -. "δείχνεται στο UI" .-> UI(["glass-box UI"])

  classDef new fill:#fff4e5,stroke:#d98a1c,color:#5a3300
  class PA,TR,PG,DST,TCP,OPS new
```

| Φάση | Περιεχόμενο | Καλύπτει | Τελειώνει όταν |
|---|---|---|---|
| **Α** | Tokenizer + recursive-descent parser. `INSERT` / `UPDATE` / `DELETE`, `CREATE TABLE` / `CREATE INDEX`, `GROUP BY` / `ORDER BY`. Catalog αποθηκευμένος στο `KVEngine`, τύποι και `NULL`, γραμμές σε `jsonb` | 7.1 | Ένας πίνακας δημιουργείται, γεμίζει και ρωτιέται μόνο με SQL, και επιβιώνει από restart |
| **Β** | Trace ID σε κάθε query. Events από κάθε στρώμα (CBO, TxManager, WAL, KV, buffer pool, Raft). Panel στο UI που τα δείχνει σε χρονολόγιο | 6, 8 | Ένα `SELECT` στο UI δείχνει το πλάνο, τα page hits, τα locks και τα LSN που άγγιξε |
| **Γ** | Postgres wire protocol: simple και extended query, `BEGIN` / `COMMIT` / `ROLLBACK`, prepared statements | 7.2 | Το `psql` συνδέεται, τρέχει queries και transactions |
| **Δ** | Deterministic simulation: εικονικός χρόνος, δίσκος και δίκτυο με seed. Έλεγχος linearizability. Crash σε τυχαία σημεία. Fuzzing του parser | 7.4 | Ένα αποτυχημένο seed αναπαράγει την ίδια αποτυχία κάθε φορά |
| **Ε** | RPC πάνω σε TCP για Raft, SWIM και 2PC. Κόμβοι ως ξεχωριστές διεργασίες | 7.3 | Cluster 3 διεργασιών περνά το e2e σενάριο 5 της ενότητας 4 |
| **Ζ** | Κοινό όριο μνήμης, timeouts και ακύρωση, backpressure, worker threads. Checkpoint και κόψιμο WAL, backup / restore, έκδοση μορφής αρχείων, metrics, slow query log, config. Benchmarks YCSB / TPC-H / ann-benchmarks απέναντι σε SQLite / Redis / DuckDB. README, εγκατάσταση, SDK | 7.5, 7.6, 7.8, 7.9 | Υπάρχει README με αποτελέσματα benchmarks, και η βάση δεν ξεπερνά το όριο μνήμης υπό φορτίο |
| *(αν γίνει προϊόν)* | Χρήστες, authentication, ACL, TLS | 7.7 | — |
