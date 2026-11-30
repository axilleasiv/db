Ο καλύτερος τρόπος να κατανοήσεις εις βάθος τις βάσεις δεδομένων είναι να χτίσεις μία **σταδιακά σε 5 επίπεδα**: ξεκινάς από ένα απλό αρχείο κειμένου στον δίσκο και καταλήγεις σε ένα κατανεμημένο σύστημα με αναζήτηση διανυσμάτων.

Για εκπαιδευτικό project, η **Python** είναι ιδανική αν θέλεις να εστιάσεις καθαρά στους αλγορίθμους χωρίς πολυπλοκότητα μνήμης, ενώ η **Go** ή η **Rust** σε φέρνουν πιο κοντά σε πραγματικές συνθήκες (concurrency, TCP sockets, byte-level I/O).

---

## Οδικός Χάρτης: Από ένα απλό αρχείο σε Distributed Vector DB

1. **Μηχανή Αποθήκευσης & Ανθεκτικότητα (Storage Engine):** Επίπεδο 1 - Single-Node Key-Value Store.
   Χτίζεις μια βάση που αποθηκεύει ζεύγη κλειδιού-τιμής σε ένα **append-only log** (αρχείο όπου μόνο προσθέτεις στο τέλος) και κρατά ένα Hash Map στη RAM με τη θέση (byte offset) κάθε κλειδιού στον δίσκο — το μοντέλο της Bitcask.

- **Τι μαθαίνεις:** Γιατί η σειριακή εγγραφή στον δίσκο είναι τάξεις μεγέθους ταχύτερη από την τυχαία εγγραφή, πώς λειτουργεί το `fsync` για εγγύηση εγγραφής και πώς ανακτά δεδομένα το σύστημα μετά από crash μέσω WAL.
- **Πρακτικό παραδοτέο:** `set(key, val)`, `get(key)`, `delete(key)` (με tombstone records) και μια διεργασία **Compaction** που καθαρίζει παλιές/διπλότυπες εγγραφές.

2. **Ευρετήρια & Δομές Δεδομένων (Indexing):** Επίπεδο 2 - B-Trees vs. LSM-Trees.
   Ένα Hash Map δεν υποστηρίζει αναζητήσεις εύρους (π.χ. `WHERE age BETWEEN 20 AND 30`) και απαιτεί όλα τα κλειδιά να χωράνε στη RAM. Εδώ αντικαθιστάς το ευρετήριο με ταξινομημένες δομές στον δίσκο.

- **Τι μαθαίνεις:** Τη θεμελιώδη σύγκρουση μεταξύ **B+ Trees** (γρήγορες αναγνώσεις, in-place updates σε σελίδες 4KB — π.χ. PostgreSQL) και LSM-Tree (γρήγορες εγγραφές — π.χ. RocksDB, Cassandra).
- **Πρακτικό παραδοτέο:** Υλοποίηση ενός μίνι LSM-Tree (MemTable στη μνήμη, flush σε ταξινομημένα SSTables στον δίσκο, και ένα **Bloom Filter** για να απορρίπτεις γρήγορα ανύπαρκτα κλειδιά).

3. **Συναλλαγές & Ταυτοχρονισμός (ACID & Concurrency):** Επίπεδο 3 - Πολλαπλοί Χρήστες.
   Προσθέτεις έναν TCP/HTTP server ώστε πολλοί clients να διαβάζουν και να γράφουν ταυτόχρονα χωρίς να αλλοιώνουν τα δεδομένα (race conditions).

- **Τι μαθαίνεις:** Τις αρχές **ACID**, τη διαφορά μεταξύ κλειδωμάτων (Two-Phase Locking) και MVCC, καθώς και τα Isolation Levels (Read Committed, Snapshot Isolation, Serializable).
- **Πρακτικό παραδοτέο:** Μηχανισμός `BEGIN / COMMIT / ROLLBACK` με απλά snapshots ή reader-writer locks.

4. **Κλιμάκωση & Κατανεμημένες Βάσεις (Scaling & Distributed):** Επίπεδο 4 - Πολλαπλοί Κόμβοι.
   Όταν ένας server δεν φτάνει (vertical scaling), μοιράζεις τη βάση σε πολλούς κόμβους (horizontal scaling). Εδώ τρέχεις 3–5 instances της βάσης σου σε διαφορετικά ports.

- **Replication (Αντιγραφή):** Ένας **Leader** δέχεται εγγραφές και τις στέλνει σε **Followers** για υψηλή διαθεσιμότητα και κλιμάκωση αναγνώσεων (read replicas).
- **Sharding / Partitioning (Κατακερματισμός):** Χωρίζεις τα δεδομένα σε τμήματα με **Consistent Hashing**, ώστε η προσθήκη ή αφαίρεση κόμβου να μετακινεί ελάχιστα δεδομένα.
- **Consensus & CAP Theorem:** Όταν κοπεί το δίκτυο μεταξύ κόμβων (Partition), επιλέγεις μεταξύ Συνέπειας (Consistency) και Διαθεσιμότητας (Availability).
- **Πρακτικό παραδοτέο:** Υλοποίηση ενός βασικού **Raft** (Leader Election με heartbeats + Log Replication με quorum) και ενός router κόμβου με Consistent Hashing.

5. **Μηχανή Διανυσμάτων (Vector Database):** Επίπεδο 5 - Σημασιολογική Αναζήτηση.
   Οι κλασικές βάσεις ψάχνουν ακριβή ταύτιση (`id = 42`). Οι Vector Databases αποθηκεύουν λίστες αριθμών (embeddings, π.χ. 768 ή 1536 διαστάσεων) και ψάχνουν τα **πλησιέστερα** διανύσματα στον χώρο.

- **Τι μαθαίνεις:** Μετρικές απόστασης (Cosine Similarity, Ευκλείδεια απόσταση $L_2$, Dot Product), γιατί η εξαντλητική σύγκριση $O(N)$ καταρρέει σε εκατομμύρια διανύσματα, και πώς λειτουργεί το **ANN** (Approximate Nearest Neighbor) που θυσιάζει 1–2% ακρίβεια για 100x ταχύτητα.
- **Πρακτικό παραδοτέο:** Πρώτα brute-force αναζήτηση με Cosine Similarity, και έπειτα ευρετήριο **IVF** (ομαδοποίηση με k-means) ή HNSW.

---

## Συγκριτικός Πίνακας Αρχιτεκτονικών Επιλογών

Κάθε βάση δεδομένων στην αγορά είναι ουσιαστικά ένας διαφορετικός συνδυασμός των παραπάνω μηχανισμών, ανάλογα με το τι θυσιάζει (trade-offs):

| Αρχιτεκτονική        | Κύρια Δομή                | Τρόπος Κλιμάκωσης               | Κύριο Trade-off                                        | Παραδείγματα             |
| -------------------- | ------------------------- | ------------------------------- | ------------------------------------------------------ | ------------------------ |
| **Σχεσιακή (OLTP)**  | B+ Tree + WAL + MVCC      | Κυρίως Vertical + Read Replicas | Ισχυρή συνέπεια (ACID), δυσκολότερο sharding           | PostgreSQL, MySQL        |
| **Wide-Column / KV** | LSM-Tree + MemTable       | Horizontal (Sharding + Quorum)  | Τεράστια ταχύτητα εγγραφής, συχνά Eventual Consistency | Cassandra, DynamoDB      |
| **Distributed SQL**  | LSM/B-Tree + Raft/Paxos   | Horizontal Sharding + Consensus | ACID σε πολλούς κόμβους, αυξημένο network latency      | CockroachDB, TiDB        |
| **Vector Database**  | HNSW / IVF + Quantization | Sharding ανά συλλογή/segment    | Υψηλή κατανάλωση RAM, προσεγγιστικά αποτελέσματα (ANN) | Qdrant, Milvus, pgvector |

---

## Προτεινόμενη Βιβλιογραφία για το Εγχειρίδιο

- **Designing Data-Intensive Applications (Martin Kleppmann):** Το κορυφαίο βιβλίο για να κατανοήσεις βαθιά το scaling, το replication, το sharding και τα distributed systems.
- **Database Internals (Alex Petrov):** Εμβαθύνει σε B-Trees, LSM-Trees και αλγορίθμους κατανεμημένης συναίνεσης (Raft, Paxos).
- **Build Your Own Database From Scratch (James Smith):** Πρακτικός οδηγός με κώδικα για να δεις πώς μεταφράζονται οι θεωρητικές δομές σε bytes στον δίσκο.ó

---

Η καλύτερη αρχιτεκτονική: Υβριδική (TS Host + Wasm Core)Αν θέλεις να χρησιμοποιήσεις αυτό το stack, ο πιο καθαρός (και ρεαλιστικός) σχεδιασμός είναι να χωρίσεις τη βάση σε δύο στρώματα:Core Engine (AssemblyScript $\rightarrow$ Wasm): Η «καρδιά» της βάσης — serialization εγγραφών σε bytes, B-Tree / LSM-Tree, Bloom Filters, Cosine Similarity & HNSW, καθώς και η λογική (state machine) του Raft.Runtime / Host Layer (Κανονική TypeScript σε Node.js/Bun ή Browser): Διαχειρίζεται το File I/O (αρχεία στον δίσκο ή IndexedDB/OPFS στον browser), το δίκτυο (HTTP/WebSockets για επικοινωνία μεταξύ κόμβων στο Raft) και το API προς τον χρήστη.Μεγάλο εκπαιδευτικό πλεονέκτημα: Με αυτή την αρχιτεκτονική μπορείς να τρέξεις τη βάση σου μέσα στον browser και να φτιάξεις ένα διαδραστικό UI όπου θα βλέπεις ζωντανά τα B-Tree splits, το Consistent Hashing ring ή τα Raft heartbeats μεταξύ εικονικών κόμβων.

---

Για να ολοκληρώσουμε το Επίπεδο 1 (Bitcask-style Storage Engine), θα προσθέσουμε 4 βασικούς μηχανισμούς πάνω στο setup που ήδη έφτιαξες:

- Δυαδική μορφή με Tombstones (Wasm): Header 9 bytes [flags (1B) | keyLen (4B) | valLen (4B)], όπου flags = 1 σημαίνει διαγραφή.
- In-Memory Hash Index (Host): Ένα Map στη RAM που κρατά για κάθε κλειδί το ακριβές offset (θέση σε bytes) μέσα στο αρχείο, για αναγνώσεις σε $O(1)$.
- Crash Recovery: Κατά την εκκίνηση, η βάση σαρώνει το data.wal από την αρχή και ξαναχτίζει το Hash Index στη μνήμη.
- Compaction: Γράφει μόνο τις ενεργές εγγραφές σε ένα νέο αρχείο και το αντικαθιστά ατομικά (rename), πετώντας παλιές τιμές και tombstones.

---

Bonus επίπεδο 1

1. CRC32 Checksum στο Wasm Core
   Αναβαθμίζουμε την κεφαλίδα από 9 σε 13 bytes:[crc32 (4B) | flags (1B) | keyLen (4B) | valLen (4B) | keyBytes | valBytes]

Το crc32 υπολογίζεται πάνω σε όλα τα υπόλοιπα bytes (από το byte 4 μέχρι το τέλος). Αν αλλοιωθεί έστω και 1 bit στον δίσκο, το verifyRecord() το εντοπίζει αμέσως.

2. Log Segmentation & Hint Files στο Host
   Τώρα η BitcaskDB δουλεύει πάνω σε έναν φάκελο (π.χ. bitcask-data/):

Segmentation: Όταν το ενεργό αρχείο (0001.wal) ξεπεράσει το maxSegmentSize, κλείνει και ανοίγει αυτόματα το 0002.wal.

Hint Files: Όταν τρέχει το compact(), εκτός από το καθαρισμένο .wal αρχείο, γράφει και ένα συνοδευτικό .hint (μόνο key -> { offset, size }). Στην επόμενη εκκίνηση, το open() διαβάζει απευθείας το .hint χωρίς να σαρώνει το μεγάλο .wal.

---

Προχωράμε στο Επίπεδο 2: LSM-Tree (Log-Structured Merge-Tree) — την αρχιτεκτονική πίσω από βάσεις όπως η RocksDB, η Cassandra και το ScyllaDB.

Το Επίπεδο 1 (Bitcask) είχε δύο βασικούς περιορισμούς: όλα τα κλειδιά έπρεπε να χωράνε στη RAM και δεν υποστήριζε αναζητήσεις εύρους (scan("a", "d")). Το LSM-Tree λύνει και τα δύο με 3 δομές:

MemTable (RAM): Όλες οι εγγραφές πάνε πρώτα σε μνήμη. Όταν γεμίσει, ταξινομείται και γράφεται στον δίσκο ως αμετάβλητο αρχείο (SSTable).

Sparse Index (RAM): Αντί να κρατάμε όλα τα κλειδιά στη μνήμη, κρατάμε μόνο 1 στα N κλειδιά (π.χ. κάθε 3ο) με το offset του.

Bloom Filter (Wasm): Ένας μικροσκοπικός πίνακας από bits που απαντά αστραπιαία αν ένα κλειδί σίγουρα δεν υπάρχει σε ένα SSTable, γλιτώνοντας άσκοπες αναγνώσεις από τον δίσκο.

---

Ναι — το LSM-Tree που φτιάξαμε έχει τον βασικό κορμό (MemTable, SSTables, Sparse Index, Bloom Filter), αλλά του λείπουν 3 κρίσιμοι μηχανισμοί που κάνουν ένα LSM-Tree πραγματικά λειτουργικό (όπως στη RocksDB και την Cassandra):

WAL για το MemTable (Crash Safety): Αυτή τη στιγμή, αν πέσει το ρεύμα πριν γίνει flush(), ό,τι βρίσκεται στο memTable στη RAM χάνεται. Στην πράξη, κάθε set/delete γράφεται πρώτα σε ένα WAL αρχείο και μόλις γίνει επιτυχώς το flush() σε SSTable, το WAL αδειάζει.

SSTable Compaction (Merge Sort): Τώρα τα sstable-1.db, sstable-2.db, sstable-3.db συσσωρεύονται επ' άπειρον, κάνοντας τις αναγνώσεις όλο και πιο αργές (Read Amplification). Το Compaction συγχωνεύει πολλά SSTables σε ένα νέο, ταξινομημένο SSTable (με Merge Sort), πετώντας παλιές τιμές και tombstones.

SSTable Footer / Recovery: Αν κλείσεις και ξανανοίξεις την LSMTreeDB, ο πίνακας this.sstables ξεκινά άδειος γιατί τα Bloom Filters και τα Sparse Indexes ζουν μόνο στη RAM. Στις πραγματικές βάσεις, αυτά αποθηκεύονται στο τέλος του ίδιου του SSTable (ως Footer) ή σε ένα MANIFEST αρχείο, ώστε να φορτώνονται κατά την εκκίνηση.

---

Προχωράμε στο Επίπεδο 3: Συναλλαγές (Transactions) με MVCC & Snapshot Isolation.

Ακριβώς όπως κάνουν σύγχρονες βάσεις (π.χ. CockroachDB, TiKV, BadgerDB), δεν χρειάζεται να πειράξουμε το LSMTreeDB. Χτίζουμε ένα Transaction Layer από πάνω του με 3 βασικές ιδέες:

MVCC (Multi-Version Concurrency Control): Αντί να αντικαθιστούμε ένα κλειδί, αποθηκεύουμε κάθε έκδοσή του με ένα λογικό timestamp: user:1@0000000001, user:1@0000000002. Έτσι, παλιές και νέες συναλλαγές διαβάζουν ταυτόχρονα χωρίς να κλειδώνουν η μία την άλλη.

Snapshot Isolation (Read-Your-Own-Writes): Κάθε begin() παίρνει ένα readVersion (φωτογραφία της βάσης εκείνη τη στιγμή). Οι εγγραφές της μένουν σε ένα ιδιωτικό writeBuffer μέχρι το commit() — αν γίνει rollback(), απλώς πετάμε το buffer.

First-Committer-Wins (Εντοπισμός Συγκρούσεων): Αν δύο συναλλαγές ξεκινήσουν ταυτόχρονα και προσπαθήσουν να γράψουν στο ίδιο κλειδί, η πρώτη που κάνει commit() κερδίζει και η δεύτερη απορρίπτεται με Conflict Error.

---

Ναι — όπως και στα προηγούμενα επίπεδα, υπάρχουν 3 κλασικά production «μπόνους» που μετατρέπουν το εκπαιδευτικό Snapshot Isolation σε πραγματικό Transaction Engine (όπως στην PostgreSQL και την CockroachDB):

Serializable Isolation (Προστασία από Write Skew): Το Snapshot Isolation πιάνει τα Write-Write conflicts, αλλά αφήνει να περάσει το Write Skew — όταν δύο συναλλαγές διαβάζουν τα ίδια δεδομένα και μετά η καθεμία γράφει σε διαφορετικό κλειδί, παραβιάζοντας έναν επιχειρησιακό κανόνα (π.χ. δύο γιατροί σε εφημερία βλέπουν ταυτόχρονα ότι «υπάρχει άλλος ένας διαθέσιμος» και φεύγουν και οι δύο). Λύνεται κρατώντας ένα readSet ανά συναλλαγή και ελέγχοντας στο commit() αν άλλαξε κάποιο από τα κλειδιά που διάβασε.

MVCC Garbage Collection (Low Watermark): Αυτή τη στιγμή, οι παλιές εκδόσεις (account:alice@0000000001, @0000000002, ...) συσσωρεύονται επ' άπειρον στον δίσκο. Οι πραγματικές βάσεις παρακολουθούν το μικρότερο readVersion όλων των ανοιχτών συναλλαγών (watermark) και διαγράφουν όλες τις παρωχημένες εκδόσεις κάτω από αυτό.

Persistent Version Recovery: Αν κλείσεις και ξανανοίξεις τη TransactionalDB, το currentVersion ξεκινά πάλι από το 0. Κατά το init(), η βάση πρέπει να ανακτά το μέγιστο version από το LSM-Tree, ώστε τα νέα commits να συνεχίζουν από εκεί που σταμάτησαν.

---

Προχωράμε στο Επίπεδο 4: Κλιμάκωση & Κατανεμημένες Βάσεις (Sharding με Consistent Hashing).Όταν τα δεδομένα δεν χωράνε σε έναν server, τα μοιράζουμε σε πολλούς κόμβους (shards). Το απλό hash(key) % N καταρρέει μόλις προσθέσεις ή χάσεις έναν κόμβο, γιατί αλλάζει το N και πρέπει να μετακινηθεί σχεδόν το 100% των δεδομένων.

Το Consistent Hashing λύνει αυτό το πρόβλημα τοποθετώντας κόμβους και κλειδιά πάνω στον ίδιο κύκλο $[0, 2^{32}-1]$:

- Hash Ring & Binary Search (Wasm): Κάθε κλειδί πηγαίνει στον πρώτο κόμβο που συναντά δεξιόστροφα στον κύκλο.
- Virtual Nodes (vnodes): Κάθε φυσικός κόμβος (node-1) μπαίνει σε 50 τυχαίες θέσεις στον κύκλο (node-1#0, node-1#1, ...), ώστε τα δεδομένα να μοιράζονται ισομερώς.
- Ελάχιστη Μετακίνηση (Rebalancing): Όταν προσθέτεις έναν 4ο κόμβο, μετακινούνται μόνο περίπου το 1/4 (~25%) των κλειδιών.

---

Πέτυχες ένα κλασικό φαινόμενο των κατανεμημένων συστημάτων: η FNV-1a έχει κακό avalanche effect σε πολύ μικρά, διαδοχικά strings όπως "node-1#0", "node-1#1" και "user:0", "user:1" — με αποτέλεσμα τα hashes να «μαζεύονται» σε κοντινές περιοχές του δακτυλίου αντί να απλώνονται ομοιόμορφα.

Η λύση: Bit-Mixing Finalizer (MurmurHash3)
Πρόσθεσε 5 γραμμές bit-mixing (το finalizer του MurmurHash3) στο τέλος της fnv1a32 στο assembly/distributed/ring.ts, ώστε κάθε αλλαγή ενός χαρακτήρα να ανακατεύει πλήρως όλα τα 32 bits:

---

Ο αλγόριθμος **Raft** είναι η καρδιά βάσεων όπως οι etcd, CockroachDB και TiKV. Λύνει το πρόβλημα της **κατανεμημένης συναίνεσης (Consensus)**: πώς συμφωνούν 3 ή 5 κόμβοι για την ακριβή σειρά των εγγραφών, ακόμα κι αν κάποιος κόμβος πέσει.

Για να είναι το εκπαιδευτικό μας Raft γρήγορο, καθαρό και εύκολο στο testing (χωρίς να μπλέκουμε με TCP ports), φτιάχνουμε ένα εικονικό δίκτυο (`RaftNetwork`) μέσα στη μνήμη που μας επιτρέπει να προσομοιώνουμε **crash κόμβων** και **επανασύνδεση**.

Υλοποιούμε τους 3 πυλώνες του Raft:

1. **Roles & Terms:** Κάθε κόμβος είναι `Follower`, `Candidate` ή `Leader`. Ο χρόνος χωρίζεται σε **Terms** (λογικά ρολόγια).
2. **Leader Election & Heartbeats:** Ο Leader στέλνει περιοδικά heartbeats. Αν ένας Follower δεν λάβει heartbeat μέσα στο τυχαίο του timeout (150–300ms), γίνεται `Candidate`, αυξάνει το Term και ζητά ψήφους (`RequestVote`). Όποιος πάρει **πλειοψηφία (Quorum)** γίνεται Leader.
3. **Log Replication:** Όλες οι εγγραφές περνούν από τον Leader, αντιγράφονται στους Followers (`AppendEntries`) και γίνονται **commit** μόλις επιβεβαιώσει η πλειοψηφία.

---

Αναβαθμίζουμε το **`host/cluster.ts`** σε **Dynamo-style Distributed KV Store** (όπως η Amazon DynamoDB και η Apache Cassandra) με 4 μηχανισμούς:

1. **Replication Factor ($N=3$):** Κάθε κλειδί αποθηκεύεται στους **3 πρώτους διαφορετικούς φυσικούς κόμβους** δεξιόστροφα στον δακτύλιο του Consistent Hashing.
2. **Quorum ($W + R > N$):** Με $N=3$, $W=2$, $R=2$, κάθε ανάγνωση εγγυάται ότι θα συναντήσει τουλάχιστον έναν κόμβο με την πιο πρόσφατη εγγραφή — και το cluster επιβιώνει αν πέσει 1 κόμβος.
3. **Versioned Values (Timestamp):** Κάθε τιμή αποθηκεύεται μαζί με ένα λογικό timestamp (`{ v, ts }`), ώστε στις αναγνώσεις να κερδίζει πάντα η νεότερη έκδοση (Last-Write-Wins).
4. **Read Repair:** Αν κατά την ανάγνωση εντοπιστεί κόμβος που έχει παλιά τιμή (επειδή ήταν εκτός λειτουργίας), ενημερώνεται αυτόματα.

---

Φτάσαμε στο Επίπεδο 5: Vector Database (Σημασιολογική Αναζήτηση με Wasm).Εδώ το WebAssembly λάμπει πραγματικά. Αντί να καλούμε το Wasm $N$ φορές μέσα σε ένα loop (κάτι που κοστίζει λόγω JS $\leftrightarrow$ Wasm overhead), αποθηκεύουμε όλα τα διανύσματα συνεχόμενα σε έναν ενιαίο επίπεδο πίνακα (Float32Array) και υπολογίζουμε όλα τα Cosine Similarities με μία μόνο κλήση (batchCosineSimilarity).Για να δέσει όλο το project, η VectorDB χρησιμοποιεί από κάτω το LSMTreeDB του Επιπέδου 2 για μόνιμη αποθήκευση (persistence) στον δίσκο!

---

Φτάσαμε στο Επίπεδο 5: Vector Database (Σημασιολογική Αναζήτηση με Wasm).Εδώ το WebAssembly λάμπει πραγματικά. Αντί να καλούμε το Wasm $N$ φορές μέσα σε ένα loop (κάτι που κοστίζει λόγω JS $\leftrightarrow$ Wasm overhead), αποθηκεύουμε όλα τα διανύσματα συνεχόμενα σε έναν ενιαίο επίπεδο πίνακα (Float32Array) και υπολογίζουμε όλα τα Cosine Similarities με μία μόνο κλήση (batchCosineSimilarity).Για να δέσει όλο το project, η VectorDB χρησιμοποιεί από κάτω το LSMTreeDB του Επιπέδου 2 για μόνιμη αποθήκευση (persistence) στον δίσκο!

---

Το Scalar Quantization (SQ8) είναι ο βασικός τρόπος με τον οποίο οι Vector Databases (όπως η Qdrant και η Milvus) μειώνουν τη RAM κατά 4x: κάθε διάσταση από Float32 (4 bytes) συμπιέζεται σε Int8 (1 byte, τιμές $[-127, 127]$). Με συμμετρική κβαντοποίηση ($q_i = \text{round}(v_i / \text{scale})$ όπου $\text{scale} = \frac{\max\vert{}v_i\vert{}}{127}$), έχουμε ένα τεράστιο πλεονέκτημα: επειδή το Cosine Similarity εξαρτάται μόνο από τη γωνία και όχι από το μήκος των διανυσμάτων, μπορούμε να το υπολογίζουμε απευθείας πάνω στα Int8Array με γρήγορη ακέραια αριθμητική (i32), χωρίς καν αποσυμπίεση!

---

Το IVF (Inverted File Index) είναι ο πιο διαδεδομένος τρόπος για ANN (Approximate Nearest Neighbor) αναζήτηση σε εκατομμύρια διανύσματα (χρησιμοποιείται σε FAISS, Milvus, pgvector).Αντί να συγκρίνουμε το query με όλα τα $N$ διανύσματα της βάσης ($O(N)$):Training (k-means): Χωρίζουμε τον χώρο σε $K$ ομάδες (clusters) και βρίσκουμε το κέντρο (centroid) καθεμιάς.Indexing (Inverted Lists): Κάθε νέο διάνυσμα μπαίνει στον «κουβά» (bucket) του πλησιέστερου centroid.Search (nprobe): Στην αναζήτηση, συγκρίνουμε πρώτα το query μόνο με τα $K$ centroids, επιλέγουμε τους nprobe πιο κοντινούς κουβάδες και σαρώνουμε μόνο τα διανύσματα που βρίσκονται μέσα σε αυτούς — αξιοποιώντας τη batchCosineSimilarity που έχουμε ήδη στο Wasm!

---

Το HNSW (Hierarchical Navigable Small World) συνδυάζει δύο ιδέες: ένα Skip List (πολλαπλά επίπεδα) και ένα Proximity Graph (γείτονες βάσει απόστασης).Πάνω επίπεδα (αραιά): Έχουν λίγους κόμβους με «μεγάλα άλματα» (σαν αυτοκινητόδρομοι) για να πλησιάζεις γρήγορα την περιοχή του query.Επίπεδο 0 (πυκνό): Περιέχει όλους τους κόμβους με τοπικές συνδέσεις (σαν στενάκια) για να βρεις τους ακριβείς γείτονες.Βασικές παράμετροι: M (μέγιστοι γείτονες ανά κόμβο), efConstruction (πλάτος αναζήτησης κατά την εισαγωγή) και efSearch (πλάτος αναζήτησης κατά το query — όσο μεγαλύτερο, τόσο υψηλότερο το recall).1. Υλοποίηση HNSW (host/hnsw.ts)Χρησιμοποιούμε την cosineSimilarity από το Wasm core και δουλεύουμε με Cosine Distance ($d = 1 - \text{cosineSimilarity}$), ώστε μικρότερη απόσταση = πιο όμοιο διάνυσμα.

---

Για να κερδίσει καθαρά το WebAssembly την Pure JS, αλλάζουμε δύο πράγματα:Zero-Copy (Μόνιμη Μήτρα στη Linear Memory του Wasm): Αντί να περνάς τον πίνακα των 25.6 MB σε κάθε search(), δεσμεύουμε χώρο μία φορά στη μνήμη του Wasm (__pin ώστε να μην τον μαζέψει ο Garbage Collector), φτιάχνουμε ένα Float32Array view πάνω στο memory.buffer και γράφουμε τα δεδομένα μία μόνο φορά. Στα queries περνάμε μόνο το μικρό query διάνυσμα και γράφουμε τα scores σε προ-δεσμευμένο output buffer.Wasm SIMD (v128 / f32x4): Επεξεργαζόμαστε 4 f32 τιμές ταυτόχρονα ανά βήμα με v128.load, f32x4.mul και f32x4.add, κρατώντας και scalar υπόλοιπο (d % 4) για οποιαδήποτε διάσταση dim.

---

Μέχρι τώρα δουλεύαμε με **Log-Structured** αποθήκευση (Bitcask & LSM-Tree), όπου οι εγγραφές γίνονται πάντα σειριακά στο τέλος ενός αρχείου (**Write-Optimized**). Οι κλασικές σχεσιακές βάσεις όμως (PostgreSQL, MySQL/InnoDB, SQLite) χρησιμοποιούν μια εντελώς διαφορετική αρχιτεκτονική (**Read-Optimized**):

1. **Σταθερές Σελίδες Δίσκου (`4KB Pages`):** Το αρχείο της βάσης χωρίζεται σε αριθμημένα μπλοκ των `4096 bytes` (`pageId = 0, 1, 2, ...`). Η ανάγνωση/εγγραφή γίνεται τυχαία (random access) στη θέση `pageId * 4096`.
2. **Buffer Pool Manager (LRU Cache + Dirty Pages + Pinning):** Επειδή η RAM είναι περιορισμένη, κρατάμε στη μνήμη μόνο `M` σελίδες (frames). Όταν γεμίσει το Buffer Pool, διώχνει την πιο παλιά αχρησιμοποίητη σελίδα (**LRU Eviction**) — και αν έχει τροποποιηθεί (**dirty**), τη γράφει πρώτα στον δίσκο. Σελίδες που χρησιμοποιούνται εκείνη τη στιγμή προστατεύονται με `pinCount`.
3. **B+ Tree:**

- **Internal Pages:** Κρατούν _μόνο_ κλειδιά-οδηγούς και `pageId` παιδιών (υψηλό fanout → πολύ ρηχό δέντρο).
- **Leaf Pages:** Κρατούν τα πραγματικά ζεύγη `(key, value)` ταξινομημένα και συνδέονται μεταξύ τους σειριακά (`nextLeafPageId`), ώστε τα **Range Scans** να διατρέχουν μόνο τα φύλλα χωρίς να ξανανεβαίνουν στο δέντρο.

---

### Τι κέρδισες συγκρίνοντας στην πράξη LSM-Tree vs B+ Tree

| Χαρακτηριστικό          | LSM-Tree (`host/lsm.ts`)                                            | B+ Tree (`host/bptree.ts`)                                                                             |
| ----------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Εγγραφή (`SET`)**     | **Πολύ γρήγορη:** Append στο WAL + εισαγωγή στη MemTable            | **Πιο ακριβή:** Τυχαία ανάγνωση/εγγραφή σελίδας 4KB + πιθανά Page Splits                               |
| **Ανάγνωση (`GET`)**    | Ελέγχει MemTable + πολλαπλά SSTables (σώζεται από τα Bloom Filters) | **Πολύ προβλέψιμη:** Κατεβαίνει σε 2–4 σελίδες (τα ανώτερα επίπεδα μένουν μόνιμα στο LRU Buffer Pool!) |
| **Write Amplification** | Προκύπτει ασύγχρονα κατά το Merge Compaction                        | Προκύπτει άμεσα (ακόμα και για 10 bytes αλλαγή, γράφεται ολόκληρη σελίδα 4096 bytes)                   |

---

Ναι, απόλυτα — αλλά **όχι ολόκληρο**. Ακριβώς όπως κάναμε στο Bitcask και στο LSM-Tree, υπάρχει ένας ξεκάθαρος διαχωρισμός ανάμεσα στο **Wasm (CPU & Memory Layout)** και το **TypeScript Host (Disk I/O)**:

Το WebAssembly δεν έχει απευθείας πρόσβαση στο σύστημα αρχείων (`fs.read` / `fs.write` είναι ασύγχρονα στο Node.js). Όμως μια σελίδα 4KB (`Uint8Array(4096)`) είναι **καθαρά δυαδικά δεδομένα στη μνήμη** — εκεί όπου το AssemblyScript λάμπει.

---

### Πώς μοιράζεται ιδανικά ένα B+ Tree σε Wasm + TypeScript

| Κομμάτι                                           | Πού ανήκει                | Γιατί                                                                                                                                           |
| ------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Slotted Page Layout (4KB)**                     | **AssemblyScript (Wasm)** | Γράφει/διαβάζει κλειδιά και offsets απευθείας πάνω στα 4096 bytes με `load<u16>` / `store<u16>`, **χωρίς καθόλου `decodeNode` / `encodeNode`!** |
| **Binary Search μέσα στη σελίδα**                 | **AssemblyScript (Wasm)** | Συγκρίνει bytes απευθείας μέσα στο 4KB buffer σε $O(\log K)$ χωρίς να φτιάχνει JS `string[]` objects (μηδενικό Garbage Collection).             |
| **Page Split (μοίρασμα 4KB $\rightarrow$ 2×4KB)** | **AssemblyScript (Wasm)** | Καθαρό `memory.copy` bytes από την αριστερή σελίδα στη δεξιά.                                                                                   |
| **Buffer Pool (LRU) & File I/O**                  | **TypeScript (Host)**     | Διαχειρίζεται το `FileHandle`, τα `async` reads/writes στον δίσκο και τα `pinCount` / `dirty` flags.                                            |

---

### Γιατί στην τρέχουσα υλοποίηση το `decodeNode` είναι «ακριβό» (και πώς το λύνει το Wasm)

Στον κώδικα TypeScript που γράψαμε πριν, κάθε φορά που η `get()` περνάει από έναν κόμβο (π.χ. Root $\rightarrow$ Internal $\rightarrow$ Leaf):

1. Κάνει `decodeNode(buf)` και μετατρέπει **όλα** τα κλειδιά της σελίδας σε JS strings (`TextDecoder`).
2. Ψάχνει το κλειδί και πετάει τα υπόλοιπα αντικείμενα στον Garbage Collector.

Σε πραγματικές βάσεις (PostgreSQL, SQLite, DuckDB) — και αν το γράψουμε σε **AssemblyScript** — χρησιμοποιείται η δομή **Slotted Page** μέσα στα 4096 bytes:

```text
+-------------------------------------------------------------------+
| Header (12B) | Offsets Array [u16, u16, ...] -->                  |
|              |                                                    |
|              |                  <-- [Key/Val Cells] (από το τέλος)|
+-------------------------------------------------------------------+
0                                                                4095

```

- Στην αρχή της σελίδας υπάρχει ένας πίνακας από 16-bit offsets (`u16`) ταξινομημένος αλφαβητικά.
- Τα πραγματικά bytes των κλειδιών γράφονται από το τέλος της σελίδας (`4096`) προς τα πίσω.
- **Το κέρδος:** Όταν ψάχνεις ένα κλειδί, το Wasm κάνει **Binary Search πάνω στα `u16` offsets** συγκρίνοντας ωμά bytes (`memory.compare`) απευθείας μέσα στη σελίδα 4KB — **χωρίς να κάνει deserialize τίποτα!**

---

### Παγίδα που μάθαμε από το Benchmark μας!

Θυμήσου τι είδαμε στο Bloom Filter (`0.02x` πιο αργό όταν αντιγράφαμε 10KB σε κάθε κλήση):

- **Λάθος τρόπος:** Να κρατάς τα `Uint8Array(4096)` στη JS και να τα περνάς ως όρισμα στο Wasm σε κάθε `searchPage(pageBuf, key)` — η αντιγραφή των 4KB θα ακυρώσει όλο το κέρδος.
- **Σωστός τρόπος (Zero-Copy Buffer Pool):** Ολόκληρο το Buffer Pool (π.χ. `64 frames × 4096 bytes = 256 KB`) δεσμεύεται **μία φορά μέσα στη linear memory του Wasm**! Το Node.js κάνει `fh.read()` κατευθείαν μέσα στο `new Uint8Array(memory.buffer, framePtr, 4096)` και το Wasm ψάχνει τη σελίδα δίνοντας απλώς το `frameIndex` (`0..63`) με **μηδέν bytes αντιγραφής**.

Χτίζουμε την πραγματική αρχιτεκτονική που χρησιμοποιούν βάσεις όπως η SQLite, η PostgreSQL και η DuckDB-Wasm: **Zero-Copy Slotted Pages (4KB)** στη μνήμη του WebAssembly και **LRU Buffer Pool + Disk I/O** στην TypeScript.

---

### Πώς δουλεύει η Slotted Page (4096 bytes) στο Wasm

Κάθε σελίδα 4KB ζει μόνιμα μέσα σε ένα `frame` στη linear memory του Wasm. Δεν κάνουμε **ποτέ** `JSON` ή `decodeNode` σε JS arrays:

1. **Header (12 bytes):**

- `[0]`: `u8 isLeaf` (`1` = Leaf, `0` = Internal)
- `[2..3]`: `u16 numKeys` (πλήθος κλειδιών στη σελίδα)
- `[4..5]`: `u16 freeEnd` (δείκτης απ' όπου ξεκινούν τα cells στο τέλος της σελίδας, ξεκινά από το `4096` και κατεβαίνει προς τα κάτω)
- `[8..11]`: `i32 rightOrNext` (`nextLeafPageId` αν είναι Leaf, ή το δεξιότερο `childPageId` αν είναι Internal!)

2. **Slot Directory (`[12 .. 12 + numKeys * 2]`):** Ταξινομημένος πίνακας από `u16` offsets. Μεγαλώνει προς τα δεξιά.
3. **Cells (`[freeEnd .. 4096]`):** Γράφονται από το τέλος της σελίδας προς τα αριστερά:

- **Leaf Cell:** `[kLen: u16][vLen: u16][key bytes][val bytes]`
- **Internal Cell:** `[leftChildPageId: i32][kLen: u16][key bytes]` (κάθε κλειδί δείχνει στο παιδί με κλειδιά `< key`, ενώ το `rightOrNext` στο header δείχνει στο παιδί με κλειδιά `>= lastKey`).

Όταν ψάχνεις ένα κλειδί, το Wasm εκτελεί **Binary Search** πάνω στα `u16` slots συγκρίνοντας απευθείας bytes με `memory.compare` — **μηδέν allocations, μηδέν serialization**.

---

Το **Hybrid Search** συνδυάζει δύο συμπληρωματικούς μηχανισμούς ανάκτησης:

1. **Lexical Search (BM25 / Inverted Index):** Βρίσκει ακριβή ταυτίσματα λέξεων, κωδικών προϊόντων ή σπάνιων όρων (όπου τα embeddings συχνά αστοχούν).
2. **Semantic Search (VectorDB / Wasm Cosine Similarity):** Βρίσκει εννοιολογικά όμοια κείμενα ακόμα κι αν δεν μοιράζονται καμία κοινή λέξη (π.χ. _«βλάβη»_ vs _«σφάλμα»_).
3. **Reciprocal Rank Fusion (RRF):** Ενώνει τις δύο κατατάξεις χωρίς να χρειάζεται κανονικοποίηση (normalization) των διαφορετικών κλιμάκων βαθμολογίας (BM25 score $\in [0, \infty)$ vs Cosine $\in [-1, 1]$), με τον τύπο:

$$\text{RRF}(d) = \frac{1}{k + \text{rank}_{\text{BM25}}(d)} + \frac{1}{k + \text{rank}_{\text{Vector}}(d)}$$

_(όπου $k = 60$ είναι η κλασική σταθερά εξομάλυνσης που χρησιμοποιούν Elasticsearch, Qdrant και Weaviate)._

---

Ναι — και εδώ ισχύει ακριβώς ο ίδιος χρυσός κανόνας αρχιτεκτονικής (όπως είδαμε στο B+ Tree και στο Vector Search): το **Wasm** αναλαμβάνει τον βαρύ μαθηματικό υπολογισμό και τη συμπίεση/σάρωση posting lists, ενώ το **TypeScript Host** αναλαμβάνει τη διαχείριση strings και το tokenization.

---

### Πώς μοιράζεται ιδανικά το Hybrid Search (Wasm + TypeScript)

| Βήμα                                  | Πού εκτελείται                 | Γιατί                                                                                                                                                                                                                         |
| ------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Tokenization & Term Dictionary** | **TypeScript (Host)**          | Τα strings (`"σφάλμα"`, `"ERR_WAL_CRC32"`) και τα `Map<string, termId>` ζουν φυσικά στη JS. Μετατρέπουν κάθε λέξη σε ένα απλό ακέραιο **`termId: i32`** και κάθε έγγραφο σε **`docIdx: i32`**.                                |
| **2. BM25 Scoring (Posting Lists)**   | **AssemblyScript (Wasm)**      | Τα posting lists αποθηκεύονται ως επίπεδοι πίνακες ακεραίων (`docIds: Int32Array`, `tfs: Int32Array`, `docLengths: Int32Array`) και το Wasm υπολογίζει τα BM25 scores για χιλιάδες έγγραφα χωρίς GC.                          |
| **3. Vector Cosine Similarity**       | **AssemblyScript (Wasm SIMD)** | Η ήδη υπάρχουσα `simdSearchZeroCopy` (`f32x4`) υπολογίζει τα cosine scores για όλα τα $N$ έγγραφα ταυτόχρονα σε `< 1ms`.                                                                                                      |
| **4. RRF Fusion & Top-K Selection**   | **AssemblyScript (Wasm)**      | Εφόσον και τα δύο score arrays (`bm25Scores[0..N-1]` και `vectorScores[0..N-1]`) βρίσκονται ήδη στη μνήμη του Wasm, το Wasm τα ταξινομεί, εφαρμόζει το $\frac{1}{k + \text{rank}}$ και επιστρέφει μόνο τα `topK` doc indices! |

---

### Τι πετυχαίνεις με αυτό

- **Μηδέν GC κατά το query:** Ολόκληρος ο αγωγός (`SIMD Cosine` + `BM25` + `RRF`) τρέχει πάνω στους 5 προ-δεσμευμένους `ArrayBuffer` μέσα στο Wasm.

---

Στις κλασικές σχεσιακές και αναλυτικές βάσεις (PostgreSQL, MySQL, SQLite, DuckDB), ένα SQL ερώτημα δεν εκτελείται φορτώνοντας ολόκληρους πίνακες στη μνήμη ανά βήμα. Αντίθετα, μεταγλωττίζεται σε ένα δέντρο τελεστών (**Physical Execution Plan**) που ακολουθεί το **Volcano Iterator Model** (Goetz Graefe, 1994):

- Κάθε τελεστής (`Scan`, `Filter`, `Project`, `HashJoin`, `Sort`, `Limit`) υλοποιεί την ίδια διεπαφή: **`next()`** (στην TypeScript/JavaScript αυτό αντιστοιχεί ακριβώς στα **`AsyncGenerator<Row>`**).
- **Pull-based εκτέλεση:** Ο τελικός καταναλωτής (π.χ. `LIMIT 5`) ζητά μία γραμμή από τον γονέα του $\rightarrow$ εκείνος ζητά μία γραμμή από το παιδί του $\rightarrow$ μέχρι να φτάσει στη βάση (`LSMTreeDB` ή `BPlusTree`).
- **Σταθερή RAM ($O(1)$) για streaming τελεστές:** Αν ζητήσεις `LIMIT 5` πάνω σε 10 εκατομμύρια εγγραφές, ο `Scan` διαβάζει μόνο όσες γραμμές χρειάζονται μέχρι να περάσουν 5 από το `Filter`, και μετά σταματά αμέσως! Μόνο οι _Pipeline Breakers_ (`HashJoin` build phase, `Sort`, `GroupBy`) κρατούν προσωρινά κατάσταση.

---

Για να ξαναγράφει αυτόματα ο Optimizer ένα πλάνο εκτέλεσης (όπως κάνουν οι πραγματικοί Query Optimizers στις SQL βάσεις), χρειάζεται δύο πράγματα:

1. **Metadata πάνω στους κόμβους του πλάνου:** Ο `Filter` πρέπει να γνωρίζει αν ελέγχει ισότητα πάνω στο primary key (`exactKeyMatch?: string`), και το `PrefixScan` πρέπει να έχει αναφορά στο `store` και το `tableName` ώστε να μπορεί να αντικατασταθεί από `IndexPointLookup`.
2. **Στατιστικά Πινάκων (`CatalogStats`):** Για τον **Cost-Based** κανόνα, ο Optimizer συμβουλεύεται το εκτιμώμενο πλήθος εγγραφών (`rowCount`) κάθε πίνακα, ώστε στο `HashJoin` να βάζει **πάντα τον μικρότερο πίνακα στο `buildSide**` (Hash Table στη RAM) και τον μεγαλύτερο στο `probeSide` (Streaming).

---

Για να μετατρέψεις ένα κανονικό κείμενο SQL σε βελτιστοποιημένο πλάνο εκτέλεσης, χρειάζεται μια κλασική **SQL Compiler Pipeline** 3 σταδίων:

1. **Lexer & Parser (`SQL String` $\rightarrow$ `AST`):** Αναγνωρίζει `SELECT`, `FROM`, προαιρετικό `JOIN ... ON`, `WHERE` (με `=`, `!=`, `>`, `>=`, `<`, `<=` και `AND`) και `LIMIT`.
2. **Logical Planner (`AST` $\rightarrow$ `Volcano PlanNode`):**

- Εφαρμόζει **Predicate Pushdown**: σπρώχνει κάθε συνθήκη `WHERE` στον σωστό πίνακα _πριν_ από το `HashJoin`, ώστε το Join να επεξεργάζεται πολύ λιγότερες γραμμές.
- Εντοπίζει αν κάποια συνθήκη ελέγχει ισότητα πάνω στο primary key (`_key = '...'` ή `id = 1` όταν το prefix είναι `users:`) και περνάει το `exactKeyMatch` στον `Filter`, ώστε ο Optimizer να το μετατρέψει αυτόματα σε **`IndexPointLookup`**.

3. **Physical Optimizer (`QueryOptimizer.optimize`):** Εφαρμόζει τον κανόνα **Index Selection** και τον **Cost-Based Join Swap** με βάση το `TableCatalog`.

---

Ναι — και εδώ ακριβώς βρίσκεται η καρδιά της επανάστασης που έφεραν συστήματα όπως η **DuckDB**, η **ClickHouse** και το **Apache DataFusion** (τα λεγόμενα _Vectorized Execution Engines_):

Αν δεις τι φτιάξαμε στα `host/query.ts` και `host/sql.ts`, τα **3 επίπεδα** έχουν εντελώς διαφορετικές απαιτήσεις:

| Επίπεδο                                               | Πού ανήκει                       | Γιατί                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. SQL Parser & Optimizer** (`host/sql.ts`)         | **TypeScript (Host)**            | Επεξεργάζεται μικρά strings (`< 1 KB`) μία φορά ανά query (`~0.05 ms`). Το Wasm δεν προσφέρει απολύτως τίποτα εδώ, ενώ η διαχείριση AST/strings είναι πολύ πιο καθαρή στη TS.                                                                                                                      |
| **2. Volcano Tuple-at-a-Time (`AsyncGenerator`)**     | **TypeScript (Host)**            | Αν έκαναν `call` JS $\leftrightarrow$ Wasm μία-μία γραμμή (`for await (const row)`), το FFI overhead θα έκανε το query πιο αργό από Pure JS.                                                                                                                                                       |
| **3. Vectorized Execution Engine (Columnar Batches)** | **AssemblyScript (Wasm + SIMD)** | **Εδώ είναι όλο το κέρδος (10x–30x speedup)!** Αντί να περνάς 1 αντικείμενο `{ amount: 950 }` τη φορά, περνάς ένα ολόκληρο **columnar batch** (π.χ. `Float64Array` / `Int32Array` 100.000 τιμών) στη linear memory του Wasm και εκτελείς `Filter`, `HashJoin` και `SUM/GROUP BY` με **Wasm SIMD**! |

---

### Γιατί το Vectorized Execution (Wasm) νικάει το Tuple-at-a-Time (JS)

Στην κλασική προσέγγιση (`JSON.parse` $\rightarrow$ `{ orderId, userId, amount }`):

- Για 500.000 γραμμές, η V8 φτιάχνει **500.000 JS Objects** (heap allocations + pointer chasing + Garbage Collection).
- Το CPU cache γεμίζει με άχρηστες στήλες που δεν ζητήθηκαν καν στο `SELECT`.

Στο **Columnar / Vectorized Execution** (όπως δουλεύει η **DuckDB-Wasm**):

- Κάθε στήλη ζει σε συνεχόμενο typed array στη μνήμη του Wasm (`userIds: Int32Array`, `amounts: Float64Array`).
- **Vectorized Filter (`amount >= 900`):** Το Wasm σαρώνει τη στήλη `amounts` και γεμίζει έναν πίνακα δεικτών (**Selection Vector** `sel: Int32Array`) μόνο με τα indices των γραμμών που πέρασαν το φίλτρο — **μηδέν αντιγραφή δεδομένων (Late Materialization)**!
- **Vectorized HashJoin & GroupBy:** Το Wasm χτίζει έναν **Open-Addressing Hash Table** απευθείας πάνω σε `Int32Array` / `Float64Array` buffers χωρίς JS `Map` objects!

---

### Παράδειγμα: Πώς φαίνεται ένας Vectorized Filter + Aggregate στο Wasm

```ts
// Στο assembly/query/vectorized.ts (Wasm Linear Memory):
// Δέχεται pointers σε columnar arrays (amountsPtr, groupIdsPtr) και παράγει Selection Vector!

export function vecFilterGteF64(
  colPtr: usize,
  rowCount: i32,
  threshold: f64,
  outSelPtr: usize,
): i32 {
  let outCount: i32 = 0;
  for (let i: i32 = 0; i < rowCount; i++) {
    const val = load<f64>(colPtr + ((<usize>i) << 3));
    if (val >= threshold) {
      store<i32>(outSelPtr + ((<usize>outCount) << 2), i);
      outCount++;
    }
  }
  return outCount; // Επιστρέφει πόσες γραμμές πέρασαν!
}

export function vecSumSelectedF64(
  colPtr: usize,
  selPtr: usize,
  selCount: i32,
): f64 {
  let sum: f64 = 0.0;
  for (let i: i32 = 0; i < selCount; i++) {
    const rowIdx = load<i32>(selPtr + ((<usize>i) << 2));
    sum += load<f64>(colPtr + ((<usize>rowIdx) << 3));
  }
  return sum;
}
```

Παρατήρησε τι συμβαίνει εδώ:

1. Το `vecFilterGteF64` διαβάζει **μόνο** τη στήλη `amount` και γράφει στο `SelectionVector` (`outSelPtr`) τα indices `[2, 19, 44, ...]`.
2. Ο επόμενος τελεστής (`vecSumSelectedF64` ή το `HashJoin`) διαβάζει **μόνο τα `selCount` indices**, αγνοώντας εντελώς τις υπόλοιπες γραμμές!

---

Χτίζουμε μια μικρογραφία της **DuckDB-Wasm**: **Vectorized Columnar Execution Engine** στη γραμμική μνήμη του WebAssembly.

Σε αντίθεση με το Volcano model (όπου η V8 φτιάχνει 500.000 ξεχωριστά JS Objects `{ orderId, userId, amount }` και τα περνάει ένα-ένα), εδώ:

1. **Columnar Layout (Zero-Copy):** Κάθε στήλη ζει σε συνεχόμενο typed array στη μνήμη του Wasm (`orderUserIds: Int32Array`, `orderAmounts: Float64Array`, `userIds: Int32Array`, `userCities: Int32Array`, `userActive: Uint8Array`).
2. **Selection Vector (Late Materialization):** Το φίλτρο `amount >= threshold` **δεν αντιγράφει δεδομένα**. Γράφει σε έναν πίνακα `selVec: Int32Array` μόνο τους δείκτες (`rowIdx`) των γραμμών που πέρασαν.
3. **Open-Addressing Hash Table (Wasm Linear Probing):** Το `HashJoin` και το `HashAggregate (GROUP BY)` γίνονται με επίπεδους πίνακες ακεραίων στη μνήμη του Wasm — **μηδέν JS `Map` objects, μηδέν Garbage Collection**.

---

- Το **Volcano Engine** είναι ιδανικό για ευέλικτα OLTP queries πάνω σε mixed storage engines (`LSM-Tree` + `B+ Tree`) και `LIMIT` early-termination.
- Το **Wasm Vectorized Engine** εξαλείφει τα `AsyncGenerator` promises, τα `Map` buckets και τα row allocations, εκτελώντας `Filter` + `HashJoin` + `GROUP BY` σε **λίγα milliseconds** πάνω σε μισό εκατομμύριο γραμμές.

---

Το **Two-Phase Commit (2PC)** εξασφαλίζει **Ατομικότητα (Atomicity)** σε συναλλαγές που αγγίζουν πολλαπλά shards: είτε εφαρμόζονται οι αλλαγές σε **όλους** τους κόμβους, είτε **πουθενά** (Rollback).

Η εκτέλεση χωρίζεται σε 2 αυστηρές φάσεις που συντονίζει ο **`TransactionCoordinator`**:

1. **Phase 1 — Prepare (Voting Phase):** Ο Coordinator ρωτά όλους τους εμπλεκόμενους κόμβους (_Participants_) αν μπορούν να δεσμεύσουν τα κλειδιά (locks) και να γράψουν τις αλλαγές με ασφάλεια. Κάθε κόμβος απαντά **`YES`** (κρατώντας τα locks) ή **`NO`**.
2. **Phase 2 — Commit / Abort (Decision Phase):**

- Αν ψήφισαν **όλοι `YES**`: ο Coordinator καταγράφει την απόφαση **`COMMIT`** στο log του και δίνει εντολή σε όλους να εφαρμόσουν τις αλλαγές στο storage (`LSMTreeDB`) και να ελευθερώσουν τα locks.
- Αν έστω και **ένας** ψήφισε **`NO`** (ή έπεσε): ο Coordinator καταγράφει **`ABORT`** και όλοι οι κόμβοι πετούν τις προσωρινές αλλαγές και ελευθερώνουν τα locks.

---

Στις πραγματικές βάσεις δεδομένων (PostgreSQL, InnoDB, SQLite), η αντοχή σε απότομη διακοπή ρεύματος (**Durability & Atomicity**) βασίζεται στον αλγόριθμο **ARIES (Write-Ahead Logging)** με 3 φάσεις ανάκτησης κατά την επανεκκίνηση:

1. **Analysis Phase:** Διαβάζει το WAL από την αρχή (ή το τελευταίο checkpoint), εντοπίζει ποιες συναλλαγές ολοκληρώθηκαν (**Committed**) και ποιες έμειναν στη μέση (**In-Flight / Uncommitted**) τη στιγμή του crash. Παράλληλα αγνοεί τυχόν **Torn Writes** (μισογραμμένες εγγραφές στο τέλος του αρχείου λόγω διακοπής ρεύματος).
2. **Redo Phase:** Επαναλαμβάνει (`afterImage`) όλες τις εγγραφές των **Committed** συναλλαγών που χάθηκαν επειδή βρίσκονταν ακόμα στη RAM και δεν είχαν γραφτεί στο κύριο αρχείο δεδομένων.
3. **Undo Phase:** Αναιρεί (`beforeImage`) από το τέλος προς την αρχή όλες τις αλλαγές των **Uncommitted** συναλλαγών που είχαν τυχόν «ξεφύγει» (steal policy) στον δίσκο πριν το crash.

---

Τα **Vector Clocks** λύνουν το βασικό πρόβλημα των leaderless κατανεμημένων βάσεων (Amazon Dynamo, Riak): **πώς ξέρεις αν μια εγγραφή είναι νεότερη από μια άλλη, χωρίς να εμπιστεύεσαι τα ρολόγια των servers** (που πάντα έχουν clock skew).

Κάθε τιμή συνοδεύεται από ένα map `{ nodeId -> counter }`. Όταν συγκρίνεις δύο ρολόγια $A$ και $B$, υπάρχουν 4 πιθανά αποτελέσματα:

- **`BEFORE` ($A \prec B$):** Όλοι οι μετρητές του $A$ είναι $\le$ του $B$ (και τουλάχιστον ένας αυστηρά μικρότερος). Το $B$ διαδέχτηκε το $A$, άρα το $A$ διαγράφεται.
- **`AFTER` ($A \succ B$):** Το $A$ είναι νεότερο από το $B$.
- **`EQUAL` ($A = B$):** Ακριβώς η ίδια έκδοση.
- **`CONCURRENT` ($A \parallel B$):** Ο ένας κόμβος έχει μεγαλύτερο μετρητή σε κάποιο `nodeId` και ο άλλος σε κάποιο άλλο. **Υπάρχει conflict!** Η βάση κρατάει και τις δύο εκδόσεις (**siblings**) μέχρι ο client να τις συγχωνεύσει (π.χ. ένωση 2 καλαθιών αγορών) και να γράψει πίσω τη νέα έκδοση με το **merged clock**.

---

Ενώ τα **Vector Clocks** εντοπίζουν τα conflicts και αφήνουν τον client να λύσει τα _siblings_ με το χέρι, τα **CRDTs (Conflict-free Replicated Data Types)** εγγυώνται **Strong Eventual Consistency** αυτόματα.

Κάθε CRDT ορίζει μια πράξη **`merge(other)`** που ικανοποιεί 3 μαθηματικές ιδιότητες (Join-Semilattice):

- **Αντιμεταθετική (Commutative):** `merge(A, B) === merge(B, A)` (δεν έχει σημασία η σειρά άφιξης των μηνυμάτων).
- **Προσεταιριστική (Associative):** `merge(A, merge(B, C)) === merge(merge(A, B), C)`.
- **Αυτοδύναμη (Idempotent):** `merge(A, A) === A` (διπλά πακέτα δικτύου δεν αλλοιώνουν το αποτέλεσμα).

Εδώ υλοποιούμε τα δύο πιο χρήσιμα State-based CRDTs:

1. **`PNCounter` (Positive-Negative Counter):** Συνδυάζει δύο Grow-Only Counters (`P` για αυξήσεις, `N` για μειώσεις) ανά κόμβο. Η τιμή είναι $\sum P - \sum N$ και το `merge` κρατά το `Math.max()` ανά κόμβο.
2. **`ORSet` (Observed-Remove Set):** Ιδανικό για **Shopping Cart**. Κάθε `add(item)` παίρνει ένα μοναδικό tag (`nodeId:seq`). Το `remove(item)` βάζει στα tombstones **μόνο τα tags που έχει ήδη δει** ο κόμβος. Έτσι, σε ταυτόχρονο `add` και `remove` κατά τη διάρκεια partition, κερδίζει το `add` (**Add-Wins semantics**), χωρίς να εξαφανίζεται το προϊόν του χρήστη!

---

Σύντομη απάντηση: **Όχι για τα περισσότερα από τα τελευταία 4** — και αυτό επιβεβαιώνει ότι η κατανομή που έχουμε κάνει (TypeScript για I/O, δίκτυο, συντονισμό και μικρά metadata / Wasm για βαριούς υπολογισμούς πάνω σε επίπεδους πίνακες) είναι ήδη η σωστή.

| Υλοποίηση                      | Πού ανήκει                                                           | Γιατί                                                                                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Two-Phase Commit (2PC)**     | **TypeScript (Host)**                                                | Καθαρά ασύγχρονος συντονισμός (`Promise.all`), δίκτυο και locks. Το Wasm δεν έχει κανένα κέρδος σε I/O-bound πρωτόκολλα.                                                               |
| **ARIES WAL Recovery**         | **TypeScript (Host)**                                                | Κυριαρχεί το disk I/O (`datasync`, ανάγνωση αρχείων). Επιπλέον, το `node:crypto` (SHA-256) τρέχει ήδη σε native C++/OpenSSL.                                                           |
| **Vector Clocks**              | **TypeScript (Host)**                                                | Κάθε ρολόι έχει συνήθως 3–10 κόμβους. Η σύγκριση 5 ζευγών στη V8 παίρνει νανοδευτερόλεπτα — το κόστος κλήσης JS $\leftrightarrow$ Wasm θα ήταν μεγαλύτερο από τον ίδιο τον υπολογισμό. |
| **CRDTs (PN-Counter, OR-Set)** | **TypeScript** _(σε μικρή κλίμακα)_ / **Wasm** _(σε μεγάλη κλίμακα)_ | Για ένα καλάθι αγορών 10 προϊόντων ή 5 κόμβους, η TypeScript είναι ιδανική. Σε **μεγάλη κλίμακα** όμως, το Wasm αλλάζει το παιχνίδι.                                                   |

---

### Οι 2 περιπτώσεις όπου το Wasm αξίζει πραγματικά εδώ

1. **Large-Scale CRDTs (όπως Automerge & Loro):**
   Όταν ένα CRDT δεν κρατάει 10 προϊόντα αλλά **εκατοντάδες χιλιάδες στοιχεία/tombstones** (π.χ. collaborative text editor ή analytics counters σε χιλιάδες edge nodes), τα JS `Map`/`Set` καταναλώνουν τεράστια RAM και προκαλούν GC pauses. Εκεί το Wasm (με επίπεδους πίνακες ακεραίων, **Run-Length Encoding** στα tombstones και **SIMD `i32x4.max**` για merge χιλιάδων counters) δίνει 10x–50x κέρδος σε μνήμη και ταχύτητα.
2. **Binary WAL Framing + Wasm CRC32:**
   Στο `host/recovery.ts` χρησιμοποιήσαμε JSON γραμμές για εκπαιδευτική απλότητα. Σε μια production μηχανή, το WAL γράφεται σε **δυαδικό format** (fixed headers + payload + Wasm `CRC32` που ήδη έχουμε στο `assembly/`), ώστε η ανάγνωση και επαλήθευση εκατομμυρίων εγγραφών κατά το recovery να γίνεται χωρίς `JSON.parse`.

---

Τα **Merkle Trees** (όπως χρησιμοποιούνται στα **Amazon Dynamo, Cassandra και Riak**) επιτρέπουν σε δύο replicas να εντοπίσουν ποιες ακριβώς εγγραφές τους διαφέρουν μετά από ένα network partition, ανταλλάσσοντας αρχικά μόνο μικρά hashes ($O(\log N)$ κόμβους) αντί για ολόκληρη τη βάση.

Η υλοποίηση χωρίζεται ιδανικά σε **Wasm + TypeScript**:

1. **Wasm (`assembly/merkle.ts`):** Υπολογίζει τα 32-bit FNV-1a hashes, συνδυάζει ανεξαρτήτως σειράς εισαγωγής (με αντιμεταθετικό `XOR` πάνω σε 64-bit fingerprints) τα entries κάθε bucket στα φύλλα, και χτίζει το δυαδικό Merkle Tree μέχρι τη ρίζα στη linear memory.
2. **TypeScript (`host/merkle.ts`):** Συγκρίνει δύο replicas **top-down** ξεκινώντας από το Root Hash, κατεβαίνει _μόνο_ στα κλαδιά που διαφέρουν, και συγχρονίζει αποκλειστικά τα κλειδιά των «ύποπτων» buckets.

---

Συστήματα όπως τα **Automerge**, **Yjs** και **Loro** εγκαταλείπουν πλήρως τα αντικείμενα σωρού της JavaScript (`Map`, `Set`, strings ανά tag) και μεταφέρουν την κατάσταση των CRDTs στη γραμμική μνήμη του WebAssembly χρησιμοποιώντας **δύο βασικές τεχνικές**:

1. **SIMD Vectorized State Merge (`WasmSimdPNCounter`):** Αντί για hash map lookups ανά κόμβο, οι μετρητές χιλιάδων edge κόμβων αποθηκεύονται σε ευθυγραμμισμένους πίνακες `Int32Array` μέσα σε ένα Wasm Bump Arena. Το `merge()` εκτελεί την εντολή **`i32x4.max_s`**, συγχωνεύοντας **4 κόμβους ανά κύκλο ρολογιού**, ενώ το `value()` αθροίζει τις διαφορές με SIMD καταχωρητές (`i32x4.sub`, `i32x4.add`, `i32x4.extract_lane`).
2. **Run-Length Encoded (RLE) Tombstone / Causal Sets (`WasmRleTombstoneSet`):** Σε έναν συνεργατικό κειμενογράφο ή ένα μεγάλο `OR-Set`, όταν διαγράφονται 250.000 διαδοχικά στοιχεία, ένα απλό `Set` κρατάει 250.000 strings (~18 MB RAM). Με **RLE Interval Encoding**, οι διαδοχικές ή επικαλυπτόμενες διαγραφές συμπτύσσονται αυτόματα σε διαστήματα `[start, end)` των 8 bytes — ρίχνοντας τη μνήμη σε **μερικά Kilobytes** και μετατρέποντας το `merge()` σε γραμμική σάρωση δύο δεικτών ($O(R_A + R_B)$) και το `has(seq)` σε δυαδική αναζήτηση ($O(\log R)$).

---

Στις σύγχρονες αναλυτικές βάσεις (**DuckDB, ClickHouse, Apache Parquet**), τα δεδομένα αποθηκεύονται **ανά στήλη (Columnar)** αντί ανά γραμμή. Επειδή όλες οι τιμές μιας στήλης έχουν τον ίδιο τύπο και παρόμοια κατανομή, επιτυγχάνουμε τεράστια συμπίεση και **ταχύτερη εκτέλεση ερωτημάτων** συνδυάζοντας 3 θεμελιώδεις τεχνικές στη γραμμική μνήμη του Wasm:

1. **Run-Length Encoding (RLE) + SIMD Decode:** Ιδανικό για στήλες χαμηλής πληθικότητας ή ταξινομημένες τιμές (π.χ. `cityId`, `status`, `country`). Αποθηκεύει ζεύγη `(value, runLength)`. Κατά την αποσυμπίεση χρησιμοποιεί **`i32x4.splat`** γράφοντας 4 τιμές ανά εντολή SIMD, ενώ επιτρέπει και **απευθείας φιλτράρισμα πάνω στα συμπιεσμένα δεδομένα** χωρίς αποσυμπίεση!
2. **Bit-Packing (με Hardware `i32.clz` & SIMD OR):** Αν μια στήλη περιέχει αριθμούς από `0` έως `7` (π.χ. `paymentMethod` ή `rating`), αντί για 32 bits ανά ακέραιο, πακετάρει τις τιμές σε **3 bits** μέσα σε καταχωρητή 64-bit (`u64`), επιτυγχάνοντας συμπίεση άνω του **10x**.
3. **Delta + ZigZag + Bit-Packing:** Ιδανικό για `timestamps`, `orderId` και μετρήσεις αισθητήρων. Μετατρέπει τις μεγάλες τιμές σε μικρές διαφορές `delta = x[i] - x[i-1]`, τις χαρτογραφεί σε μη αρνητικούς ακεραίους με **ZigZag encoding** (ώστε να υποστηρίζει και μειούμενες τιμές) και τις συμπιέζει με **Bit-Packing**.

---

Το πρωτόκολλο **RESP2 (REdis Serialization Protocol)** τρέχει απευθείας πάνω σε ακατέργαστα **TCP sockets (`node:net`)** και είναι σχεδιασμένο για ελάχιστο κόστος parsing και **Pipelining** (αποστολή δεκάδων εντολών σε ένα μόνο TCP πακέτο χωρίς αναμονή round-trip).

Για να δουλεύει σωστά σε πραγματικές συνθήκες δικτύου (και με το επίσημο **`redis-cli`**), ο parser πρέπει να λύνει 3 κλασικές παγίδες του TCP:

1. **Binary-safe UTF-8 μήκη:** Το `$10\r\nΑθήνα\r\n` μετράει **bytes** (`Buffer.byteLength`), όχι χαρακτήρες JavaScript (`"Αθήνα".length === 5`).
2. **TCP Fragmentation:** Ένα μεγάλο `SET` μπορεί να φτάσει κομμένο σε 2 ή 3 ξεχωριστά `data` events — ο parser κρατάει τα ημιτελή frames μέχρι να συμπληρωθούν όλα τα bytes.
3. **TCP Pipelining:** Ένα μόνο `data` event μπορεί να περιέχει 500 εντολές μαζί — ο server τις αποδίδει σειριακά ανά σύνδεση και στέλνει απαντήσεις με την ακριβή σειρά.

---

Οι βάσεις χρονοσειρών (**InfluxDB, Prometheus TSDB, TimescaleDB, QuestDB**) βασίζονται στον αλγόριθμο **Gorilla** της Meta (VLDB 2015), ο οποίος εκμεταλλεύεται δύο βασικά χαρακτηριστικά των μετρικών (sensors, CPU, χρηματιστηριακές τιμές) για να ρίξει το μέγεθος κάθε σημείου `(timestamp, float64)` από **16 bytes σε ~1.3–2.0 bytes** χωρίς καμία απώλεια ακρίβειας:

1. **Delta-of-Delta για Timestamps:** Επειδή οι μετρήσεις έρχονται σε σχεδόν σταθερά διαστήματα (π.χ. ανά 10s ή 60s), η διαφορά των διαφορών $D = (t_i - t_{i-1}) - (t_{i-1} - t_{i-2})$ είναι τις περισσότερες φορές **`0`** (αποθηκεύεται σε **1 bit!**) ή πολύ μικρή λόγω jitter (`[-63, 64]` → **9 bits**).
2. **XOR IEEE-754 Float64 με Hardware `i64.clz` / `i64.ctz`:** Κάθε νέα `f64` τιμή γίνεται `XOR` σε επίπεδο 64-bit με την προηγούμενη (`reinterpret<u64>`). Αν δεν άλλαξε, γράφεται **1 bit (`0`)**. Αν άλλαξε ελάχιστα (π.χ. θερμοκρασία `24.50` → `24.55`), τα πρώτα bits (πρόσημο + εκθέτης) και τα τελευταία bits είναι μηδενικά· το Wasm μετράει τα leading/trailing zeros με τις εγγενείς εντολές CPU **`i64.clz`** και **`i64.ctz`** και αποθηκεύει μόνο τα ενεργά ενδιάμεσα bits.
3. **Zone-Mapped Chunks & Streaming Time-Buckets:** Τα δεδομένα χωρίζονται σε Gorilla Chunks με `[minTs, maxTs]` metadata (ώστε τα ερωτήματα να προσπερνούν ολόκληρα chunks σε $O(1)$), ενώ τα **Time-Window Rollups** (`AVG`, `MIN`, `MAX` ανά λεπτό) εκτελούνται απευθείας πάνω στο συμπιεσμένο bitstream στη μνήμη του Wasm χωρίς ενδιάμεσους πίνακες!

---

Στις κλασικές σχεσιακές βάσεις (**PostgreSQL, MySQL/InnoDB, SQL Server**), η απομόνωση συναλλαγών βασίζεται στο **Strict Two-Phase Locking (Strict 2PL)**:

1. **Φάση Ανάπτυξης (Growing Phase):** Κάθε συναλλαγή ζητά **Shared (`S`)** κλειδώματα πριν διαβάσει και **Exclusive (`X`)** κλειδώματα πριν γράψει (ή κάνει **Lock Upgrade `S → X**` αν διάβασε πρώτα το κλειδί και μετά αποφάσισε να το ενημερώσει).
2. **Φάση Συρρίκνωσης (Shrinking Phase):** Όλα τα κλειδώματα κρατούνται αυστηρά **μέχρι το `COMMIT` ή το `ABORT**`, αποτρέποντας τα dirty reads και τα cascading aborts.
3. **Wait-For Graph & Deadlock Detection:** Επειδή οι συναλλαγές περιμένουν σε ουρές αντί να αποτυγχάνουν αμέσως, μπορεί να σχηματιστεί κύκλος αναμονής (π.χ. $T_1 \to T_2 \to T_1$). Ο `LockManager` κατασκευάζει δυναμικά τον κατευθυνόμενο γράφο αναμονής (**Wait-For Graph**), εντοπίζει κύκλους με **DFS (3-color marking)** και επιλέγει ως θύμα τη **νεότερη συναλλαγή (Youngest-Victim policy)** ώστε οι παλαιότερες συναλλαγές να μην παθαίνουν starvation, κάνοντας αυτόματο rollback μέσω του **Undo Log** της.

| Κρατούμενο Lock ╲ Νέο Αίτημα | Shared (`S`)                | Exclusive (`X`)                                                   |
| ---------------------------- | --------------------------- | ----------------------------------------------------------------- |
| **Κανένα**                   | ✅ Άμεση αποδοχή            | ✅ Άμεση αποδοχή                                                  |
| **Shared (`S`)**             | ✅ Συμβατό (πολλοί readers) | ⏳ Αναμονή _(εκτός αν είμαστε ο μοναδικός `S` holder → Upgrade!)_ |
| **Exclusive (`X`)**          | ⏳ Αναμονή                  | ⏳ Αναμονή                                                        |

---

Συστήματα μεγάλης κλίμακας (**Redis, ClickHouse, PostgreSQL, DuckDB, BigQuery**) χρησιμοποιούν **Πιθανοτικές Δομές Δεδομένων (Probabilistic Sketches)** όταν η ακριβής καταμέτρηση με Hash Maps απαιτεί Gigabytes μνήμης:

1. **HyperLogLog (HLL) — `COUNT(DISTINCT)` σε 16 KB:** Εκτιμά το πλήθος μοναδικών στοιχείων μιας ροής εκατομμυρίων εγγραφών με τυπικό σφάλμα περίπου **0.81%** ($1.04 / \sqrt{m}$ για $m = 2^{14} = 16.384$ καταχωρητές του 1 byte). Βασίζεται στη μέτρηση των διαδοχικών μηδενικών bits (**leading zeros**) ενός 64-bit hash μέσω της εγγενούς εντολής CPU **`i64.clz`** στο Wasm, ενώ η συγχώνευση μεταξύ shards γίνεται με **SIMD `i8x16.max_u**` (16 καταχωρητές ανά εντολή!).
2. **Count-Min Sketch (CMS) — Εκτίμηση Συχνοτήτων & Heavy Hitters:** Κρατά έναν δισδιάστατο πίνακα $d \times w$ ακεραίων (π.χ. $4 \times 4096 = 64\text{ KB}$) με ανεξάρτητες συναρτήσεις κατακερματισμού (Kirsch-Mitzenmacher double hashing). Εγγυάται μαθηματικά **μηδενική υποεκτίμηση** (η εκτιμώμενη συχνότητα είναι πάντα μεγαλύτερη ή ίση της πραγματικής) και χρησιμοποιείται από τους **Cost-Based Query Optimizers** για εντοπισμό _skewed keys_ και από συστήματα δικτύου για ανίχνευση _top-K heavy hitters_. Η συγχώνευση από πολλαπλούς κόμβους εκτελείται με **SIMD `i32x4.add**`.

---

Τα κλασικά **B+ Trees** ταξινομούν κλειδιά σε **μία διάσταση (1D)**, οπότε ένα ερώτημα με δύο ανεξάρτητες συντεταγμένες (`WHERE lat BETWEEN ... AND lon BETWEEN ...`) αναγκάζει τη βάση να σαρώσει τεράστια τμήματα του δείκτη.

Το **Geohash** (όπως χρησιμοποιείται στα **Redis Geo, MongoDB και Elasticsearch**) λύνει το πρόβλημα χαρτογραφώντας το δισδιάστατο επίπεδο $(\text{lat}, \text{lon})$ πάνω σε μια μονοδιάστατη **καμπύλη πλήρωσης χώρου (Z-Order / Morton Curve)**:

1. **O(1) Magic-Bit Interleaving στο Wasm:** Κανονικοποιούμε τα `lat` $\in [-90, 90]$ και `lon` $\in [-180, 180]$ σε ακεραίους 30-bit και πλέκουμε τα bits τους εναλλάξ (`lon` στις άρτιες θέσεις, `lat` στις περιττές) με δυαδικές μάσκες 64-bit (`0x5555555555555555`) **χωρίς κανένα loop**, παράγοντας το Base32 Geohash μήκους 1 έως 12 χαρακτήρων (ακρίβεια $\sim 3.7\text{ cm}$).
2. **Επίλυση του Edge-Case των Συνόρων (9-Cell Search):** Δύο σημεία σε απόσταση 20 μέτρων μπορεί να πέσουν εκατέρωθεν του συνόρου δύο κελιών και να έχουν διαφορετικό prefix! Για **100% Recall**, επιλέγουμε δυναμικά το μήκος prefix του οποίου το κελί καλύπτει την ακτίνα $R$, υπολογίζουμε στο Wasm τόσο το κεντρικό κελί όσο και τους **8 γείτονές του** (N, NE, E, SE, S, SW, W, NW), και εκτελούμε **Range Scans** στα φύλλα του B+ Tree.
3. **Wasm Batch Haversine Filtering:** Τα υποψήφια σημεία από τα 9 κελιά φιλτράρονται στη γραμμική μνήμη του Wasm με τον ακριβή τριγωνομετρικό τύπο **Haversine** πάνω στη σφαίρα της Γης.

---

Στις σχεσιακές βάσεις, η εύρεση μονοπατιών πολλών επιπέδων (π.χ. _«φίλοι φίλων σε βάθος 4»_ ή ανίχνευση κυκλωμάτων απάτης) απαιτεί διαδοχικά self-`JOIN` που εκρήγνυνται σε μνήμη. Παράλληλα, στη JavaScript μια λίστα γειτνίασης (`number[][]`) δημιουργεί εκατοντάδες χιλιάδες διάσπαρτα αντικείμενα στον σωρό της V8, προκαλώντας συνεχή **CPU cache misses**.

Οι σύγχρονες Graph Engines (**Neo4j Graph Data Science, DuckPGQ, Kùzu**) αποθηκεύουν τον γράφο στη μορφή **Compressed Sparse Row (CSR)** πάνω σε **δύο επίπεδους πίνακες** στη γραμμική μνήμη:

1. **`rowOffsets` (μέγεθος $V + 1$):** Για κάθε κορυφή `u`, οι εξερχόμενες ακμές της βρίσκονται στις θέσεις `rowOffsets[u]` έως `rowOffsets[u + 1] - 1`.
2. **`colIndices` (μέγεθος $E$):** Όλοι οι γείτονες όλων των κορυφών αποθηκευμένοι **σειριακά στη μνήμη** (μηδέν pointers, μέγιστη αξιοποίηση της L1/L2 cache της CPU).

Πάνω στο CSR υλοποιούμε στο Wasm:

- **Κατασκευή CSR σε $O(V + E)$ (`graphBuildCsr`):** Counting-sort ομαδοποίηση ακμών κατευθείαν στη μνήμη του Wasm.
- **Shortest Path & K-Hop BFS:** Εύρεση συντομότερου μονοπατιού (με πλήρη ανακατασκευή διαδρομής) και γειτονιάς ακτίνας $K$ βημάτων χωρίς καμία δέσμευση μνήμης ανά ερώτημα.
- **SIMD PageRank (`f64x2`):** Επαναληπτικός αλγόριθμος PageRank με πλήρη χειρισμό _dangling nodes_ (κορυφές χωρίς εξερχόμενες ακμές) και **128-bit SIMD (`f64x2`)** ενημέρωση βαθμολογιών και έλεγχο σύγκλισης L1.

---

Στις αναλυτικές μηχανές και τις μηχανές αναζήτησης (**ClickHouse, Apache Lucene/Elasticsearch, Apache Druid, DuckDB**), όταν ένα ερώτημα συνδυάζει πολλαπλά φίλτρα (`WHERE (city = 'Αθήνα' OR city = 'Λάρισα') AND tier = 'PRO' AND status = 'PAID' AND NOT fraud = 1`), η βάση δεν σαρώνει γραμμές. Αντί γι' αυτό, συνδυάζει **Roaring Bitmaps** στη μνήμη με εντολές **SIMD**.

Τα κλασικά ασυμπίεστα bitmaps σπαταλούν μνήμη όταν μια τιμή είναι σπάνια (π.χ. 50 εγγραφές μέσα σε 50.000.000 IDs), ενώ οι λίστες ακεραίων γίνονται αργές όταν μια τιμή είναι συχνή. Τα **Roaring Bitmaps** λύνουν και τα δύο προβλήματα χωρίζοντας τον χώρο των 32-bit ακεραίων σε **blocks (chunks) των $2^{16} = 65.536$ τιμών** με βάση τα 16 υψηλότερα bits (`hi = x >>> 16`):

1. **Array Container (`cardinality <= 4096`):** Αποθηκεύει τα 16 χαμηλότερα bits (`lo = x & 0xFFFF`) σε έναν δυναμικό ταξινομημένο πίνακα `u16` (έως 8 KB). Ιδανικό για αραιές (sparse) τιμές.
2. **Bitset Container (`cardinality > 4096`):** Μόλις ένα chunk ξεπεράσει τα 4.096 στοιχεία, **αναβαθμίζεται αυτόματα (Promote)** σε σταθερό bitset 65.536 bits (**8 KB** = 512 καταχωρητές SIMD `v128`). Αν μετά από ένα `AND` ή `ANDNOT` τα στοιχεία πέσουν ξανά $\le 4096$, **υποβιβάζεται αυτόματα (Demote)** πίσω σε Array Container!
3. **Hardware Acceleration στο Wasm:**

- **Bitset $\cap / \cup / \setminus$ Bitset:** 512 εντολές **`v128.and` / `v128.or**` επεξεργάζονται 65.536 γραμμές μέσα σε νανοδευτερόλεπτα.
- **Cardinality (`COUNT(*)`):** Εγγενής εντολή επεξεργαστή **`i64.popcnt`**.
- **Εξαγωγή Row IDs:** Σάρωση μόνο των αναμμένων bits με **`i64.ctz`** (`w &= w - 1`).

---

Το **Change Data Capture (CDC)** και τα **Incremental Materialized Views (IVM)** (όπως στα **Debezium, Kafka Connect, Materialize και Feldera/DBSP**) επιτρέπουν στη βάση να ενημερώνει παράγωγους πίνακες, caches και αναλυτικά `GROUP BY` / `JOIN` σε **$O(1)$ ανά αλλαγή**, χωρίς να ξανασαρώνει ολόκληρο τον πίνακα (`REFRESH MATERIALIZED VIEW`).

Ο μηχανισμός στηρίζεται στην άλγεβρα **Z-Sets (Delta Records με βάρη $+1$ / $-1$)**:

1. **WAL-to-CDC Stream:** Κάθε πράξη πάνω σε έναν πίνακα παράγει ένα αμετάβλητο γεγονός με αύξοντα `lsn` (`INSERT`, `UPDATE`, `DELETE`), περιέχοντας το **`before`** και το **`after`** στιγμιότυπο της γραμμής.
2. **Αποσύνθεση σε Deltas ($\Delta R$):**

- `INSERT(new)` $\rightarrow$ `[ { row: new, weight: +1 } ]`
- `DELETE(old)` $\rightarrow$ `[ { row: old, weight: -1 } ]`
- `UPDATE(old, new)` $\rightarrow$ `[ { row: old, weight: -1 }, { row: new, weight: +1 } ]`

3. **Incremental Operators ($O(1)$):**

- **Incremental `GROUP BY`:** Προσθέτει `weight * value` στα `COUNT`/`SUM`/`AVG` και διατηρεί ταξινομημένο πολυσύνολο τιμών ανά ομάδα ώστε ακόμα και η διαγραφή του τρέχοντος `MIN` ή `MAX` να βρίσκει το επόμενο ακρότατο χωρίς full scan.
- **Incremental Equi-Join ($\Delta(R \bowtie S) = \Delta R \bowtie S \cup R \bowtie \Delta S$):** Όταν αλλάζει είτε μια παραγγελία είτε η πόλη ενός πελάτη, ενημερώνονται μόνο οι επηρεαζόμενες συζεύξεις μέσω hash index.

---

Όταν μια βάση δεδομένων εκτελεί `ORDER BY amount DESC, id ASC` πάνω σε δεκάδες Gigabytes δεδομένων έχοντας αυστηρό όριο μνήμης ανά ερώτημα — όπως η παράμετρος `work_mem` στην **PostgreSQL** ή ο Buffer Manager της **DuckDB** — δεν μπορεί να φορτώσει τον πίνακα στη RAM. Αντ' αυτού χρησιμοποιεί **External K-Way Merge Sort (Spill-to-Disk)** σε δύο φάσεις:

1. **Run Generation (In-Memory Sort & Spill):** Ο εκτελεστής γεμίζει ένα buffer μέχρι το όριο `workMemBytes`. Μόλις γεμίσει, ταξινομεί τις εγγραφές στη μνήμη με τον `Comparator` του ερωτήματος, τις σειριοποιεί σε δυαδική μορφή μήκους-προθέματος (`[byteLen: u32LE][payload]`) και τις γράφει σειριακά στον δίσκο ως ένα **Sorted Run** (`run_0000.bin`, `run_0001.bin`, ...), αδειάζοντας αμέσως τη RAM. _(Αν όλο το dataset χωρέσει εξαρχής στο `workMemBytes`, παρακάμπτει πλήρως τον δίσκο!)_
2. **Multi-Pass Streaming K-Way Merge:** Για να ενώσει $K$ ταξινομημένα αρχεία χωρίς να ξεπεράσει ξανά το `workMemBytes`, ανοίγει μικρά **Read-Ahead Page Buffers** (π.χ. 4 KB–16 KB ανά αρχείο) και συντηρεί ένα **Binary Min-Heap** μεγέθους $K$ που κρατά μόνο την επόμενη εγγραφή κάθε αρχείου:

- Αν τα αρχεία είναι πάρα πολλά (ώστε $K \times \text{pageSize}$ να υπερβαίνει το memory budget), εκτελεί **Multi-Pass Merge** κατά ομάδες των `maxFanIn` αρχείων, διαγράφοντας αμέσως τα ενδιάμεσα runs.
- Η τελική φάση υλοποιείται ως `AsyncGenerator`, ώστε ερωτήματα τύπου **`ORDER BY ... LIMIT 20`** να σταματούν ακαριαία μόλις παραχθούν οι 20 κορυφαίες εγγραφές, κλείνοντας αυτόματα τα `FileHandle`s!

---

Στις σύγχρονες μηχανές αναζήτησης (**Elasticsearch / Apache Lucene, Meilisearch, Typesense**), το στιγμιαίο **Autocomplete** και η ανοχή σε ορθογραφικά λάθη (**Fuzzy Search**) δεν υπολογίζουν την απόσταση Levenshtein ξεχωριστά για κάθε λέξη του λεξικού ($O(N \cdot L \cdot M)$), αλλά συνδυάζουν ένα **Prefix Trie** στη γραμμική μνήμη με έναν **Ντετερμινιστικό Ελεγκτή Καταστάσεων Levenshtein (Trie-Guided Levenshtein Automaton)**:

1. **LCRS Sorted-Edge Trie σε UTF-16 (`u16`):** Αποθηκεύοντας τις ακμές ως 16-bit κωδικούς UTF-16 σε δομή _Left-Child / Right-Sibling_ (24 bytes ανά κόμβο στο Wasm Arena, μηδενικό GC), τόσο οι λατινικοί όσο και οι ελληνικοί χαρακτήρες αντιστοιχούν σε **ακριβώς 1 ακμή ανά γράμμα**. Παράλληλα, κάθε κόμβος διατηρεί το μέγιστο βάρος του υποδέντρου του (`maxSubWeight`), επιτρέποντας στο **Top-K Autocomplete** να κλαδεύει ολόκληρα χαμηλόβαθμα κλαδιά σε $O(1)$.
2. **Damerau-Levenshtein Automaton με Δυναμικό Κλάδεμα (Branch Pruning):** Κατά τη διάσχιση του Trie σε βάθος $d$:

- Το κοινό πρόθεμα χιλιάδων λέξεων (π.χ. `"θεσσαλον..."`) υπολογίζει τη γραμμή Δυναμικού Προγραμματισμού `dp[d]` **μόνο μία φορά**.
- Υποστηρίζει αντιμετάθεση γειτονικών γραμμάτων (Damerau transposition) — π.χ. `"θσεσαλονικη"` $\rightarrow$ `"Θεσσαλονίκη"` ή `"compaciton"` $\rightarrow$ `"compaction"` με απόσταση **1** αντί για 2.
- **Μαθηματικό Κλάδεμα & Dynamic Radius Tightening:** Επειδή το ελάχιστο της γραμμής $\min_j \text{dp}[d][j]$ είναι μονοτονικά μη φθίνον σε κάθε βάθος, αν ξεπεράσει το `maxEdits`, **ολόκληρο το υποδέντρο απορρίπτεται ακαριαία**. Επιπλέον, μόλις γεμίσει το Top-K Min-Heap με αποτελέσματα απόστασης π.χ. `1`, η μέγιστη ακτίνα αναζήτησης συρρικνώνεται δυναμικά από `2` σε `1` εν ώρα εκτέλεσης!

---

Το **Product Quantization (PQ)** με **Asymmetric Distance Computation (ADC)** αποτελεί τον βασικό μηχανισμό συμπίεσης στις σύγχρονες Vector Databases (**Faiss, Milvus, Qdrant, LanceDB**), επιτρέποντας τη μείωση της μνήμης κατά **16x έως 64x** ώστε δεκάδες εκατομμύρια διανύσματα να χωράνε στη RAM και η αναζήτηση να τρέχει μέσα από την L1 Cache του επεξεργαστή:

1. **Διάσπαση σε Υποχώρους (Subspace Decomposition):** Ένα διάνυσμα $D$ διαστάσεων `Float32` (π.χ. $D = 128$, δηλαδή $512\text{ bytes}$) κόβεται σε $M$ ανεξάρτητα υπο-διανύσματα διάστασης $d_{\text{sub}} = D / M$ (π.χ. $M = 16$, $d_{\text{sub}} = 8$).
2. **Εκπαίδευση Codebooks με SIMD K-Means:** Για κάθε υποχώρο $m \in [0, M-1]$ εκπαιδεύουμε $K = 256$ κεντροειδή (`centroids`) με `f32x4` SIMD. Κάθε υπο-διάνυσμα αντικαθίσταται από το 1-byte ID (`0..255`) του κοντινότερου κεντροειδούς του. Έτσι το διάνυσμα πέφτει από τα **512 bytes στα 16 bytes (32x συμπίεση)** ή στα **8 bytes (64x συμπίεση)**!
3. **Asymmetric Distance Computation (ADC):**

- Το διάνυσμα ερωτήματος $q$ **παραμένει ασυμπίεστο (`Float32`)** για μέγιστη ακρίβεια.
- Υπολογίζουμε μία φορά ανά ερώτημα έναν πίνακα αποστάσεων **LUT (`distTable`)** μεγέθους $M \times 256$ floats ($16\text{ KB}$ για $M=16$, χωράει εξ ολοκλήρου στην **L1 CPU Cache**).
- Η απόσταση κάθε αποθηκευμένου διανύσματος υπολογίζεται με **$M$ απλές αναγνώσεις πίνακα και προσθέσεις** — χωρίς αποσυμπίεση και χωρίς πολλαπλασιασμούς:

$$\tilde{d}(q, x_i)^2 = \sum_{m=0}^{M-1} \text{LUT}[m, \text{code}_{i, m}]$$

---

Στις κατανεμημένες βάσεις δεδομένων (**Apache Cassandra, CockroachDB, ScyllaDB, HashiCorp Consul**), ένα κλασικό σύστημα All-to-All Heartbeats όπου κάθε κόμβος στέλνει παλμούς σε όλους τους υπόλοιπους παράγει **$O(N^2)$ μηνύματα ανά κύκλο** και καταρρέει μόλις το cluster φτάσει μερικές εκατοντάδες κόμβους.

Το πρωτόκολλο **SWIM (Scalable Weakly-consistent Infection-style Membership)** λύνει τόσο την **αυτόματη ανακάλυψη μελών** όσο και την **ανίχνευση βλαβών** με **σταθερό φορτίο $O(1)$ μηνυμάτων ανά κόμβο** και επιδημική σύγκλιση σε **$O(\log N)$ γύρους**:

1. **Randomized Round-Robin Probing (`PING`):** Σε κάθε χρονικό βήμα (tick), κάθε κόμβος επιλέγει έναν γείτονα από μια τυχαία μετάθεση (Fisher-Yates permutation) και του στέλνει `PING`. Έτσι εγγυάται μαθηματικά ότι κάθε κόμβος ελέγχεται το πολύ μέσα σε $2N - 1$ βήματα.
2. **Έμμεσος Έλεγχος (`PING-REQ`):** Αν το απευθείας `PING` από τον $A$ στον $B$ αποτύχει (π.χ. λόγω ασύμμετρης δικτυακής απώλειας μεταξύ $A$ και $B$), ο $A$ δεν κηρύσσει αμέσως τον $B$ νεκρό· ζητά από $k$ τυχαίους μεσάζοντες ($C_1 \dots C_k$) να ελέγξουν τον $B$ εκ μέρους του, εκμηδενίζοντας σχεδόν τα false positives.
3. **Μηχανισμός Υποψίας (`SUSPECT` → `DEAD`) & Incarnation Refutation:** Αν αποτύχει και το `PING-REQ`, ο $B$ μαρκάρεται προσωρινά ως `SUSPECT`. Αν ο $B$ είχε απλώς ένα σύντομο GC pause και λάβει τη φήμη υποψίας για τον εαυτό του, αυξάνει τον αριθμό ενσάρκωσης (**`incarnation + 1`**) και διαδίδει `ALIVE`, διαψεύδοντας ακαριαία την υποψία!
4. **Piggybacked Epidemic Gossip:** Δεν στέλνονται ξεχωριστά broadcast πακέτα. Οι αλλαγές κατάστασης (`JOIN` / `ALIVE`, `SUSPECT`, `DEAD`) «κάνουν ωτοστόπ» (piggyback) πάνω στα κανονικά πακέτα `PING`, `PING-REQ` και `ACK`, δίνοντας προτεραιότητα στις νεότερες φήμες μέχρι $\lceil \lambda \log_2(N + 1) \rceil$ αναμεταδόσεις.

---

Το **Adaptive Radix Tree (ART)** — σχεδιασμένο από τον Viktor Leis και την ομάδα της **HyPer / DuckDB / Umbra** — λύνει το κλασικό δίλημμα των in-memory δεικτών: τα B+ Trees κάνουν $O(\log N)$ συγκρίσεις κλειδιών με πολλά CPU cache misses στα strings, ενώ ένα απλό 256-way Radix Trie δεσμεύει $256 \times 4 = 1.024\text{ bytes}$ σε _κάθε_ κόμβο ακόμα κι αν έχει μόνο 1 ή 2 παιδιά.

Το ART επιτυγχάνει αναζήτηση **$O(k)$** (όπου $k$ το μήκος του κλειδιού, ανεξάρτητα από το αν υπάρχουν $1.000$ ή $100.000.000$ εγγραφές) διατηρώντας παράλληλα **λεξικογραφική διάταξη** για Prefix/Range Scans μέσω τεσσάρων μηχανισμών:

1. **Τέσσερις Δυναμικοί Τύποι Κόμβων (`Node4`, `Node16`, `Node48`, `Node256`):**

- **`Node4` (έως 4 παιδιά — 64 B):** Ταξινομημένος πίνακας 4 κλειδιών `u8` και 4 δεικτών.
- **`Node16` (5 έως 16 παιδιά — 112 B, Wasm SIMD):** Συγκρίνει **και τα 16 κλειδιά παράλληλα σε 1 κύκλο** με **`i8x16.eq` + `i8x16.bitmask` + `ctz**`.
- **`Node48` (17 έως 48 παιδιά — 480 B):** Πίνακας δεικτών `u8[256]` για $O(1)$ ευρετηρίαση πάνω σε μόλις 48 slots παιδιών (εξοικονομεί πάνω από το 50% της μνήμης ενός `Node256`).
- **`Node256` (49 έως 256 παιδιά — 1.056 B):** Άμεσος πίνακας `u32[256]` με 1 ανάγνωση μνήμης ανά byte.

2. **Hybrid Path Compression & Lazy Leaf Expansion:** Κοινά προθέματα (π.χ. `"[https://api.db.internal/v1/users/](https://api.db.internal/v1/users/)"`) συμπτύσσονται στον header του κόμβου (έως 16 bytes inline χωρίς έξτρα pointer chasing, ή δυναμικά στο Arena για μεγαλύτερα προθέματα), ενώ μοναχικά κλαδιά αποθηκεύονται απευθείας ως tagged `Leaf` δείκτες (`0x80000000 | offset`) χωρίς ενδιάμεσους κόμβους.
3. **Intrusive Size-Class Free-Lists:** Όταν ένας `Node4` μεγαλώνει σε `Node16` (ή `Node16` σε `Node48`), τα 64/112 bytes του παλιού κόμβου μπαίνουν σε free-list και **επαναχρησιμοποιούνται 100%** από επόμενες εισαγωγές.

---

Η **Διαφανής Κρυπτογράφηση Σελίδων (Transparent Page Encryption / TDE)** — όπως υλοποιείται στα **PostgreSQL TDE, MySQL InnoDB, SQL Server και CockroachDB** — τοποθετείται ακριβώς στο σύνορο ανάμεσα στον **`BufferPoolManager`** και τον **`DiskManager`**. Έτσι, οι δομές στη RAM και το Wasm (B+ Trees, Slotted Pages) επεξεργάζονται κανονικές ασυμπίεστες/αποκρυπτογραφημένες σελίδες `4 KB` χωρίς καμία αλλαγή κώδικα, ενώ στον δίσκο δεν γράφεται ποτέ ούτε ένα byte σε plaintext.

Για να είναι η κρυπτογράφηση πραγματικά ασφαλής σε επίπεδο μηχανής βάσεων δεδομένων, η αρχιτεκτονική επιλύει **4 κρίσιμα κρυπτογραφικά προβλήματα**:

1. **Envelope Encryption (Διπλή Ιεραρχία Κλειδιών `KEK` → `DEK`):** Οι σελίδες κρυπτογραφούνται με ένα τυχαίο 256-bit **Data Encryption Key (`DEK`)**, το οποίο αποθηκεύεται κρυπτογραφημένο (wrapped) στο File Header με το **Master Key (`KEK`)**. Έτσι, η αλλαγή κωδικού/Master Key (**Key Rotation**) γίνεται σε **$O(1)$ χρόνο** ξαναγράφοντας μόνο τα 4 KB του header, χωρίς επανακρυπτογράφηση Gigabytes δεδομένων!
2. **Μοναδικό Nonce/IV ανά Εγγραφή (`AES-256-GCM`):** Στο AES-GCM, αν η ίδια σελίδα ενημερωθεί και γραφτεί ξανά με το ίδιο IV, καταστρέφεται η εμπιστευτικότητα. Κάθε φυσική σελίδα `4.128 bytes` (`32 B Crypto Header + 4.096 B Ciphertext`) παράγει νέο 96-bit IV συνδυάζοντας το `pageId` με έναν αυστηρά αύξοντα 64-bit μετρητή εγγραφών.
3. **Προστασία από Page-Swap Attacks μέσω GCM `AAD`:** Αν ένας επιτιθέμενος αντιγράψει αυτούσια την έγκυρη κρυπτογραφημένη Σελίδα #5 πάνω στη θέση της Σελίδας #1 στον δίσκο, το απλό AES-GCM θα την αποκρυπτογραφούσε χωρίς σφάλμα! Δεσμεύοντας το `[tablespaceId, pageId]` ως **Additional Authenticated Data (`AAD`)**, οποιαδήποτε μετακίνηση ή αλλοίωση έστω και 1 bit προκαλεί άμεσο `PageTamperError`.
4. **Hardware Acceleration (AES-NI / ARMv8 Crypto):** Μέσω του εγγενούς `node:crypto` (OpenSSL), η κρυπτογράφηση τρέχει απευθείας στις εντολές υλικού της CPU με ρυθμό εκατοντάδων MB/s έως GB/s, ενώ τα hot pages αποκρυπτογραφούνται μόνο μία φορά κατά την είσοδό τους στο Buffer Pool.

---

Ο κλασικός αλγόριθμος **LRU (Least Recently Used)** παρουσιάζει μια σοβαρή αδυναμία στις βάσεις δεδομένων, γνωστή ως **Sequential Scan Pollution**: όταν εκτελείται ένα μεγάλο `SELECT *` (π.χ. σάρωση 10.000 σελίδων) πάνω σε έναν Buffer Pool 500 σελίδων, κάθε σελίδα που διαβάζεται **μόνο μία φορά** τοποθετείται στην κορυφή (MRU) και εκδιώκει όλες τις «ζεστές» σελίδες της βάσης (ρίζες και εσωτερικούς κόμβους B+ Tree, ενεργούς λογαριασμούς OLTP). Αμέσως μετά το scan, ο ρυθμός επιτυχίας (Hit Ratio) καταρρέει κοντά στο **0%**.

Ο αλγόριθμος **S3-FIFO** (_Simple, Scalable, Scan-Resistant FIFO_ — SOSP '23, υιοθετημένος σε σύγχρονες μηχανές caching και αποθήκευσης) επιλύει το πρόβλημα χρησιμοποιώντας αποκλειστικά **τρεις απλές ουρές FIFO** και έναν **μετρητή συχνότητας 2-bit (`freq` $\in \{0, 1, 2, 3\}$)**:

1. **Small FIFO (`S` — 10% της μνήμης):** Κάθε νέα σελίδα μπαίνει πρώτα στην ουρά `S` με `freq = 0`. Κατά τη διάρκεια ενός sequential scan, οι σελίδες «μίας χρήσης» (_one-hit wonders_) μπαίνουν στην `S` και αποβάλλονται κατευθείαν από την ουρά της `S` **χωρίς να αγγίξουν ποτέ το υπόλοιπο 90% του Buffer Pool**!
2. **Main FIFO (`M` — 90% της μνήμης):** Μόνο όσες σελίδες διαβαστούν εκ νέου ενώ βρίσκονται στην `S` (`freq` $\ge 1$) προάγονται στην `M`. Όταν η `M` χρειαστεί χώρο, λειτουργεί με **FIFO-Reinsertion (δεύτερη ευκαιρία)**: αν η παλαιότερη σελίδα έχει `freq` $\ge 1$, μειώνει το `freq` κατά 1 και ξαναμπαίνει στην αρχή της `M`· αποβάλλεται μόνο όταν το `freq` πέσει στο `0`.
3. **Ghost FIFO (`G` — μόνο ακέραια `pageId`s, 0 KB δεδομένων):** Αποθηκεύει τα IDs των σελίδων που αποβλήθηκαν πρόσφατα από την `S`. Αν μια σελίδα ζητηθεί ξανά σύντομα (π.χ. περιοδικό working set μεγαλύτερο από το 10%), αναγνωρίζεται στην `G` και εισάγεται **απευθείας στην `M**`!
4. **Μηδενικό Κότος σε Cache Hit:** Σε αντίθεση με το LRU που μετακινεί δείκτες διπλά συνδεδεμένης λίστας σε _κάθε_ ανάγνωση, το S3-FIFO κάνει απλώς `freq = min(3, freq + 1)`.

---

Τα κλασικά **Bloom Filters** έχουν δύο θεμελιώδεις περιορισμούς στις μηχανές αποθήκευσης: **δεν υποστηρίζουν διαγραφές (`DELETE`)** χωρίς κίνδυνο ψευδώς αρνητικών απαντήσεων (false negatives) και απαιτούν **$k$ ανεξάρτητες τυχαίες προσβάσεις μνήμης** (π.χ. $k = 7\text{–}12$ bit probes) σε κάθε θετική αναζήτηση, προκαλώντας CPU cache misses.

Δύο νεότερες πιθανοτικές δομές επιλύουν αυτά τα προβλήματα ανάλογα με το αν τα δεδομένα είναι **δυναμικά** ή **αμετάβλητα (immutable)**:

| Χαρακτηριστικό           | Bloom Filter ($k=7\text{–}12$) | Cuckoo Filter (4-way `u16`)               | Xor Filter (`Xor8` / `Xor16`)              |
| ------------------------ | ------------------------------ | ----------------------------------------- | ------------------------------------------ |
| **Δυναμικό `INSERT**`    | ✅ Ναι                         | ✅ Ναι (Partial-Key Cuckoo)               | ❌ Όχι (Εφάπαξ κατασκευή $O(N)$)           |
| **Υποστήριξη `DELETE**`  | ❌ Όχι                         | ✅ **Ναι ($O(1)$ χωρίς false negatives)** | ❌ Όχι (Ιδανικό για SSTables / Parquet)    |
| **Μνήμη για ~0.39% FPR** | ~11.5 bits/key                 | ~11–12 bits/key (12-bit)                  | **9.84 bits/key (`Xor8`)**                 |
| **Μνήμη για ~0.01% FPR** | ~19.0 bits/key ($k=13$)        | **~17.5 bits/key** (91.5% load)           | **19.68 bits/key (`Xor16` → 0.0015% FPR)** |
| **Memory Reads / Query** | Έως $k$ τυχαία bits            | **1 έως 2 buckets (8 bytes έκαστο)**      | **Σταθερά 3 (`B[h0] ^ B[h1] ^ B[h2]`)**    |

1. **Cuckoo Filter (Fan et al.):** Αποθηκεύει συμπαγή αποτυπώματα (`fingerprints`) σε κουβάδες 4 θέσεων (`4 × u16 = 8 bytes`, ευθυγραμμισμένα σε μία λέξη 64-bit). Χάρη στο **Partial-Key Cuckoo Hashing** ($i_2 = i_1 \oplus \text{hash}(\text{fp})$), αν ένας κουβάς γεμίσει, εκτοπίζει υπάρχοντα αποτυπώματα στην εναλλακτική τους θέση **χωρίς να αποθηκεύει τα αρχικά κλειδιά**, επιτρέποντας ασφαλές `DELETE` σε $O(1)$.
2. **Xor Filter (Graf & Lemire — RocksDB / DuckDB / Pinot):** Χαρτογραφεί τα $N$ κλειδιά σε έναν **3-ομοιόμορφο υπεργράφο** μεγέθους $\lfloor 1.23 N \rfloor + 32$ και εκτελεί **Hypergraph Peeling** σε $O(N)$ ώστε κάθε κλειδί να ικανοποιεί την εξίσωση `B[h0] ^ B[h1] ^ B[h2] == fp` με **μηδέν διακλαδώσεις (branchless)** κατά την αναζήτηση.

---

Στις σχεσιακές και αναλυτικές μηχανές (**PostgreSQL `JSONB`, DuckDB, SQLite JSONB, CockroachDB**), η αποθήκευση εγγράφων ως απλό κείμενο JSON αναγκάζει τη βάση να εκτελεί πλήρες συντακτικό parsing από το πρώτο byte (`JSON.parse`) και να δεσμεύει δεκάδες αντικείμενα στον σωρό (heap) ακόμα κι όταν το ερώτημα χρειάζεται **μόνο ένα εμφωλευμένο πεδίο** μέσα από ένα έγγραφο πολλών Kilobytes.

Η δυαδική μορφή **JSONB** εξαλείφει το parsing κατά την ανάγνωση αποθηκεύοντας κάθε κόμβο με **κεφαλίδα τύπου και πίνακα δεικτών (Offset Directory)**:

1. **$O(\log K)$ Δυαδική Αναζήτηση με Ταξινόμηση `(Μήκος, UTF-8 Bytes)`:** Όπως ακριβώς στον πυρήνα της PostgreSQL (`jsonb_util.c`), τα κλειδιά κάθε `OBJECT` ταξινομούνται κατά την εγγραφή **πρώτα ως προς το μήκος τους σε bytes (`keyLen`) και έπειτα λεξικογραφικά**. Έτσι, κατά τη δυαδική αναζήτηση στο Wasm, το ~85%–90% των συγκρίσεων απορρίπτεται με μία απλή σύγκριση ακεραίων (`eLen - targetLen`) χωρίς καν να διαβαστούν τα bytes του string!
2. **$O(1)$ Άλμα σε Πίνακες (`ARRAY` Offset Table):** Κάθε πίνακας ξεκινά με πίνακα σχετικών διευθύνσεων `u32[elemCount]`. Η πρόσβαση π.χ. στο `items[42]` ή στο τελευταίο στοιχείο `items[-1]` μεταπηδά απευθείας στη διεύθυνση του 42ου στοιχείου προσπερνώντας όλα τα προηγούμενα.
3. **Zero-Allocation Columnar Scans στο Wasm:** Ένα προ-μεταγλωττισμένο μονοπάτι (`CompiledJsonbPath`) εκτελεί φίλτρα και αθροίσεις πάνω σε χιλιάδες δυαδικά έγγραφα στη γραμμική μνήμη του Wasm χωρίς να δημιουργηθεί ούτε ένα JS αντικείμενο.

| Τύπος Κόμβου JSONB        | Tag (`u8`)      | Δυαδική Διάταξη στη Γραμμική Μνήμη (Little-Endian)                                        | Πολυπλοκότητα Πρόσβασης       |
| ------------------------- | --------------- | ----------------------------------------------------------------------------------------- | ----------------------------- |
| `NULL` / `FALSE` / `TRUE` | `0` / `1` / `2` | `[tag: 1B]`                                                                               | $O(1)$                        |
| `FLOAT64` (Number)        | `3`             | `[tag: 1B][ieee754_f64: 8B]` (9 bytes)                                                    | $O(1)$                        |
| `STRING` (UTF-8)          | `4`             | `[tag: 1B][byteLen: u32][utf8Bytes...]`                                                   | $O(1)$ slice                  |
| `ARRAY`                   | `5`             | `[tag: 1B][pad: 3B][count: u32][valOff: u32 × count][values...]`                          | **$O(1)$** μέσω index         |
| `OBJECT`                  | `6`             | `[tag: 1B][pad: 3B][count: u32][(keyOff, keyLen, valOff): 12B × count][keys & values...]` | **$O(\log K)$** binary search |

---

Το **Snapshot Isolation (SI)** αποτρέπει τα _Dirty Reads_, τα _Non-Repeatable Reads_ και τα _Lost Updates_, επιτρέποντας στις αναγνώσεις να μη μπλοκάρονται ποτέ από τις εγγραφές. Όμως, όπως απέδειξαν οι Cahill et al. (SIGMOD '08 — ο αλγόριθμος πίσω από το **`SERIALIZABLE`** επίπεδο απομόνωσης της **PostgreSQL**), το SI **δεν εγγυάται serializability** όταν δύο παράλληλες συναλλαγές διαβάζουν ένα κοινό σύνολο δεδομένων και γράφουν σε **διαφορετικά** αντικείμενα (**Write Skew**).

Το κλασικό παράδειγμα **εφημερίας γιατρών**: Υπάρχει κανόνας ασφαλείας ότι σε κάθε βάρδια πρέπει να βρίσκονται **τουλάχιστον 2 γιατροί σε εφημερία**. Τη στιγμή που είναι 2 γιατροί (`Dr. Αλέξης`, `Dr. Μαρία`), ξεκινούν ταυτόχρονα δύο συναλλαγές `T1` και `T2`:

- Και οι δύο διαβάζουν το ίδιο snapshot (`count = 2` on-call).
- Η `T1` βγάζει τον `Dr. Αλέξη` εκτός εφημερίας (`onCall = false`).
- Η `T2` βγάζει τη `Dr. Μαρία` εκτός εφημερίας (`onCall = false`).
- Στο απλό Snapshot Isolation και οι δύο κάνουν επιτυχές `COMMIT`, παραβιάζοντας τον κανόνα (`0` γιατροί σε εφημερία — καμία σειριακή εκτέλεση `T1 → T2` ή `T2 → T1` δεν θα μπορούσε ποτέ να συμβεί έτσι!).

### Πώς το λύνει το SSI (Read-Only Optimization + Dangerous Structures)

1. **Read-Only Transactions (`SET TRANSACTION READ ONLY`):** Συναλλαγές που δεν γράφουν ποτέ εκτελούνται σε καθαρό snapshot χωρίς να καταγράφουν read-locks ή να συμμετέχουν σε ανίχνευση κύκλων — μηδενικό overhead στα αναλυτικά reads.
2. **SIREAD Locks & Κύκλοι `rw`-antidependency (`T1 -rw-> T2 -rw-> T3`):**

- `T1 -rw-> T2` σημαίνει ότι η `T1` διάβασε μια έκδοση μιας γραμμής που η `T2` τροποποίησε/διέγραψε/έγραψε **μετά** την έναρξη του snapshot της `T1` (η `T1` _θα έπρεπε_ να έχει δει την αλλαγή της `T2` αν προηγούνταν, ή η `T2` να προηγείται χρονικά).
- Η επικίνδυνη δομή (**Dangerous Structure**) εμφανίζεται όταν μια συναλλαγή `T` έχει **και εισερχόμενο `rw`-τόξο (`inConflict`) και εξερχόμενο `rw`-τόξο (`outConflict`)**.
- **Commit-Time Check:** Όταν μια συναλλαγή `T` ζητά `COMMIT` και ανήκει σε επικίνδυνη δομή (με ενεργούς ή ήδη δεσμευμένους γείτονες στον κύκλο), ο συντονιστής ακυρώνει την `T` με **`SerializationFailure`**, αναγκάζοντας την εφαρμογή να κάνει retry πάνω στο ενημερωμένο snapshot!

---

Ο **Cost-Based Query Optimizer (CBO)** — ο «εγκέφαλος» των **PostgreSQL, DuckDB, Oracle και System R** — μετατρέπει ένα δηλωτικό ερώτημα (τι θέλουμε) στο φθηνότερο φυσικό πλάνο εκτέλεσης (πώς θα το εκτελέσουμε). Η απόδοση ενός πολύπλοκου Join μπορεί να διαφέρει κατά **10x έως 1.000x** ανάλογα με τη σειρά συνένωσης των πινάκων και την επιλογή `SeqScan` vs `IndexScan`.

Η αρχιτεκτονική του CBO βασίζεται σε **3 αλληλένδετα υποσυστήματα**:

1. **Στατιστικά Στηλών (`MCV` + Equi-Depth Histograms):** Η απλοϊκή υπόθεση ομοιόμορφης κατανομής καταρρέει σε πραγματικά (ασύμμετρα / skewed) δεδομένα. Όπως στο `ANALYZE` της PostgreSQL, κρατάμε ξεχωριστά τις **Most Common Values (`MCV`)** με την ακριβή τους συχνότητα, και κατανέμουμε τις υπόλοιπες τιμές σε **$B$ κάδους ίσου βάθους (Equi-Depth Histograms)** ώστε κάθε κάδος να περιέχει ίσο πλήθος εγγραφών.
2. **Μοντέλο Κόστους & Επιλογή Πρόσβασης (`SeqScan` vs `IndexScan`):** Εξισορροπεί το κόστος διαδοχικής ανάγνωσης δίσκου (`seqPageCost = 1.0`) έναντι τυχαίων προσβάσεων (`randomPageCost = 4.0`) και επεξεργασίας CPU (`cpuTupleCost = 0.01`). Αν ένα φίλτρο επιστρέφει 1% του πίνακα επιλέγει `IndexScan`· αν επιστρέφει 60%, προτιμά `SeqScan`.
3. **Δυναμικός Προγραμματισμός Σειράς Joins (Bottom-Up Bitmask DP):** Για $N$ πίνακες, εξετάζει συνδεδεμένα υποσύνολα $S \subseteq \{0 \dots N-1\}$ (αποφεύγοντας καρτεσιανά γινόμενα), εκτιμά την ενδιάμεση πληθικότητα με τον κανόνα $\frac{\vert{}A\vert{} \cdot \vert{}B\vert{}}{\max(\text{NDV}(A.k), \text{NDV}(B.k))}$, και επιλέγει σε κάθε βήμα τον φθηνότερο φυσικό τελεστή (**`HashJoin`** με build στη μικρότερη πλευρά ή **`NestedLoopJoin`**) δημιουργώντας τόσο left-deep όσο και bushy πλάνα.

---

Στις κατανεμημένες βάσεις δεδομένων (**Apache Cassandra, Amazon DynamoDB, Riak, TiKV**) και στους load balancers (**HAProxy, Envoy, Vimeo/Google Maglev**), η απλή κατανομή με modulo (`hash(key) % N`) καταρρέει μόλις αλλάξει το μέγεθος του cluster: η προσθήκη 1 κόμβου σε cluster 10 κόμβων μετακινεί **~91% όλων των κλειδιών**, προκαλώντας καταιγίδα δικτυακής κίνησης (rebalancing storm).

Το **Consistent Hashing Ring** με **Virtual Nodes** και **Bounded Loads** (Mirrokni et al. — Google Research) επιλύει και τα τρία θεμελιώδη προβλήματα του sharding:

1. **Ελάχιστη Μετακίνηση Κλειδιών ($O(K / N)$):** Τόσο οι κόμβοι όσο και τα κλειδιά χαρτογραφούνται στον ίδιο 32-bit δακτύλιο $[0, 2^{32}-1]$. Όταν προστίθεται ή αφαιρείται ένας κόμβος, μετακινούνται **μόνο $\approx \frac{1}{N}$ των κλειδιών**, ενώ **0 κλειδιά** μετακινούνται μεταξύ των υπόλοιπων υγιών κόμβων.
2. **Εικονικοί Κόμβοι (Virtual Nodes / VNodes) & Ετερογενή Βάρη:** Με 1 σημείο ανά φυσικό κόμβο, η τυχαία τοποθέτηση στον δακτύλιο δημιουργεί τεράστιες ανισορροπίες (ένας κόμβος μπορεί να πάρει 3x–4x περισσότερα δεδομένα). Τοποθετώντας `150–200` εικονικούς κόμβους ανά φυσικό μηχάνημα (ανάλογα με το `weight` του, π.χ. 2x για ισχυρότερο server), ο συντελεστής διακύμανσης (CV) πέφτει κάτω από **6%–8%**.
3. **Bounded Loads (Προστασία από Hot Keys):** Ακόμα και με τέλεια ισορροπία κλειδιών, ένα «καυτό» κλειδί (π.χ. viral προφίλ ή flash-sale προϊόν που δέχεται το 40% της κίνησης) μπορεί να ρίξει τον κόμβο που το φιλοξενεί. Θέτοντας αυστηρό άνω όριο φορτίου $c = 1 + \varepsilon$ (π.χ. $c = 1.25$), κανένας κόμβος δεν επιτρέπεται να ξεπεράσει το $\lceil c \cdot \frac{\text{totalLoad} + 1}{N} \rceil$· η πλεονάζουσα κίνηση εκτρέπεται ντετερμινιστικά στον επόμενο διαθέσιμο φυσικό κόμβο δεξιόστροφα στον δακτύλιο.

---

---

=============================================

- HyperLogLog & Count-Min Sketch στο Wasm
- Roaring Bitmaps στο Wasm (AND/OR Bitmap Indexes)
- Scan-Resistant Buffer Pool (S3-FIFO vs LRU Benchmark)
- Ενοποίηση όλων των νέων Tests & Wasm Benchmarks
- Binary JSONB Format & O(1) Path Extractor στο Wasm
-
- Cost-Based Query Optimizer (Join Ordering & Histograms)
- Vectorized Columnar Execution & Late Materialization στο Wasm
- Raft Consensus Log Replication & Leader Election

Έχετε ήδη καλύψει σχεδόν όλο το φάσμα μιας σύγχρονης βάσης δεδομένων (Storage Engines, Distributed Consensus, Transactions/Recovery, Vector/Hybrid Search, SQL Compiler & Vectorized Execution).

Αν θέλεις να πας το project ένα βήμα πιο πέρα, υπάρχουν **4 πολύ δυνατές προσθήκες** που ταιριάζουν ιδανικά στην υβριδική αρχιτεκτονική **Wasm + TypeScript**:

### 1. Columnar Compression στο Wasm (RLE, Delta & Bit-Packing)(DONE)

- **Τι είναι:** Ο λόγος που συστήματα όπως η DuckDB, η ClickHouse και το Apache Parquet συμπιέζουν gigabytes δεδομένων σε λίγα megabytes και διαβάζουν πιο γρήγορα από τον δίσκο.
- **Τι χτίζουμε:** Αλγόριθμους **Delta Encoding** (για timestamps/IDs), **Run-Length Encoding (RLE)** (για επαναλαμβανόμενες τιμές π.χ. `cityId`) και **Bit-Packing** σε AssemblyScript/Wasm, με benchmark συμπίεσης και ταχύτητας αποσυμπίεσης.

### 2. Πραγματικό Network Wire Protocol (TCP / Redis RESP)(DONE)

- **Τι είναι:** Μέχρι τώρα η βάση μιλάει μόνο μέσω Node.js API ή HTTP JSON. Οι πραγματικές βάσεις χρησιμοποιούν δυαδικά ή ελαφριά TCP πρωτόκολλα.
- **Τι χτίζουμε:** Έναν TCP server (`node:net`) που υλοποιεί το πρωτόκολλο **RESP** (του Redis) πάνω από το `LSMTreeDB` / `WasmBPlusTree`, ώστε να μπορείς να συνδεθείς στη βάση σου απευθείας από το terminal με **`redis-cli`** (`SET`, `GET`, `SCAN`, `DEL`)!

### 3. Time-Series Storage Engine (Gorilla Compression στο Wasm)(DONE)

- **Τι είναι:** Εξειδικευμένη μηχανή για metrics, sensors και οικονομικά δεδομένα (όπως InfluxDB / TimescaleDB).
- **Τι χτίζουμε:** **Delta-of-Delta** συμπίεση για timestamps και **XOR Float64** συμπίεση (αλγόριθμος Gorilla της Meta) στο Wasm, μαζί με γρήγορα time-window aggregations (π.χ. μέσος όρος ανά λεπτό).

### 4. Deadlock Detection (Wait-For Graph) & 2PL Locking(DONE)

- **Τι είναι:** Στο 2PC είδαμε lock conflicts με άμεσο abort. Στις κλασικές SQL βάσεις (PostgreSQL, MySQL), οι συναλλαγές περιμένουν η μία την άλλη (Two-Phase Locking) και ένας **Deadlock Detector** ψάχνει για κύκλους στον γράφο αναμονής (_Wait-For Graph_) ώστε να «σκοτώσει» τη νεότερη συναλλαγή.

---

Ναι — υπάρχουν **4 εντελώς διαφορετικές κατηγορίες** από τις συνηθισμένες (που χρησιμοποιούνται σε production βάσεις όπως Redis, Cassandra, PostGIS και Neo4j) και ταιριάζουν γάντι στο Wasm + TypeScript setup σου:

### 1. Merkle Trees (Anti-Entropy Sync μεταξύ Replicas)(DONE)

- **Τι λύνει:** Έχεις ήδη Dynamo Quorum και Vector Clocks, αλλά πώς εντοπίζουν δύο shards ποια ακριβώς κλειδιά τους διαφέρουν μετά από ένα μεγάλο network partition, **χωρίς** να στείλουν εκατομμύρια εγγραφές στο δίκτυο;
- **Πώς δουλεύει:** Κάθε κόμβος χτίζει ένα δέντρο από hashes (χρησιμοποιώντας τα `FNV-1a` / `MurmurHash3` του Wasm σου). Αν τα root hashes ταυτίζονται, οι κόμβοι είναι 100% συγχρονισμένοι. Αν διαφέρουν, κατεβαίνουν μόνο στα κλαδιά που διαφέρουν ($O(\log N)$ bandwidth). _(Χρησιμοποιείται σε DynamoDB, Cassandra, Riak)._

### 2. Probabilistic Data Structures στο Wasm (HyperLogLog & Count-Min Sketch)(DONE)

- **Τι λύνει:** Πώς υπολογίζει μια βάση `SELECT COUNT(DISTINCT user_id)` πάνω σε 100 εκατομμύρια γραμμές χρησιμοποιώντας μόλις **12 KB RAM** (αντί για gigabytes), ή πώς εκτιμά ο Query Optimizer τα πιο συχνά κλειδιά (_heavy hitters_);
- **Πώς δουλεύει:**
- **HyperLogLog (HLL):** Μετράει μοναδικά στοιχεία με `< 1%` σφάλμα μέσω bit-manipulation (`clz32` στο Wasm).
- **Count-Min Sketch:** Εκτιμά συχνότητες στοιχείων με σταθερή μνήμη.
  _(Χρησιμοποιούνται σε Redis, ClickHouse, PostgreSQL, BigQuery)._

### 3. Spatial Indexing (Geohash / R-Tree)(DONE)

- **Τι λύνει:** Γεωχωρικά ερωτήματα τύπου _«βρες όλα τα καταστήματα σε ακτίνα 2 km»_ ή _«μέσα σε αυτό το bounding box»_, όπου τα κλασικά B+ Trees αποτυγχάνουν (επειδή έχουν μόνο 1 διάσταση).
- **Πώς δουλεύει:** Το **Geohash** (bit-interleaving στο Wasm) μετατρέπει `(lat, lon)` σε ένα 1D string/integer που μπαίνει απευθείας στο υπάρχον `WasmBPlusTree` σου για range scans, ενώ το **R-Tree** οργανώνει 2D ορθογώνια (Bounding Boxes). _(Χρησιμοποιείται σε PostGIS, MongoDB, Redis Geo)._

### 4. Graph Engine (CSR Format + Shortest Path / PageRank στο Wasm)(DONE)

- **Τι λύνει:** Σχέσεις πολλών επιπέδων (_«φίλοι φίλων»_, fraud detection, dependency resolution) όπου τα πολλαπλά SQL `JOIN` γίνονται αργά.
- **Πώς δουλεύει:** Αποθήκευση του γράφου σε **Compressed Sparse Row (CSR)** μορφή (δύο επίπεδοι `Int32Array` στη linear memory του Wasm) και εκτέλεση **BFS / Dijkstra / PageRank** χωρίς GC.

---

Υπάρχουν ακόμη **4 εξαιρετικά ενδιαφέροντα κομμάτια** από τον κόσμο των σύγχρονων βάσεων δεδομένων (ClickHouse, PostgreSQL, Lucene, Cassandra) που δεν έχουμε αναφέρει ακόμα και κουμπώνουν πολύ ωραία πάνω σε όσα έχεις ήδη χτίσει:

### 1. Roaring Bitmaps στο Wasm (Fast Multi-Column Filtering)(DONE)

- **Τι λύνει:** Όταν έχεις ένα SQL ερώτημα με πολλά φίλτρα (`WHERE city = 'Αθήνα' AND active = true AND tier = 'PRO'`), αντί να σαρώνεις γραμμές, η βάση κρατάει ένα συμπιεσμένο **Bitmap Index** ανά τιμή και κάνει απλά **`AND` / `OR` bitwise operations** στο Wasm.
- **Γιατί είναι ξεχωριστό:** Τα **Roaring Bitmaps** χωρίζουν τα 32-bit IDs σε blocks των 65.536 και διαλέγουν δυναμικά ανάμεσα σε sorted array (για αραιά δεδομένα) ή bitset (για πυκνά). Είναι το μυστικό πίσω από την ταχύτητα των **Apache Lucene, ClickHouse, Druid και Pinot**.

### 2. Change Data Capture (CDC) & Incremental Materialized Views(DONE)

- **Τι λύνει:** Πώς ενημερώνονται σε πραγματικό χρόνο εξωτερικά συστήματα (search indexes, analytics, caches) ή ένα **Materialized View** (π.χ. _συνολικές πωλήσεις ανά πόλη_) χωρίς να ξανατρέχει το `GROUP BY` από την αρχή;
- **Πώς δουλεύει:** Ένας **CDC Streamer** διαβάζει ζωντανά το **WAL** που ήδη έχεις, εκπέμπει events (`INSERT` / `UPDATE` / `DELETE`) και το Materialized View εφαρμόζει μόνο το delta (`+newAmount - oldAmount`) σε $O(1)$. _(Η λογική πίσω από Debezium, Kafka Connect, Materialize)._

### 3. External Merge Sort (Spill-to-Disk)(DONE)

- **Τι λύνει:** Πώς εκτελεί μια βάση `ORDER BY amount DESC` πάνω σε 10 GB δεδομένων όταν έχει διαθέσιμα μόνο 64 MB RAM;
- **Πώς δουλεύει:** Διαβάζει κομμάτια που χωράνε στη RAM, τα ταξινομεί, τα γράφει σε προσωρινά αρχεία στον δίσκο (**Sorted Runs**) και στο τέλος κάνει **K-Way Merge** με ένα Min-Heap, διαβάζοντας streaming από όλα τα αρχεία ταυτόχρονα. _(Κλασικός μηχανισμός σε PostgreSQL, MySQL, DuckDB)._

### 4. Fuzzy Search (Levenshtein Automaton) & Prefix Trie στο Wasm(DONE)

- **Τι λύνει:** Αναζήτηση με **ορθογραφικά λάθη** (π.χ. γράφεις `"compakton"` και βρίσκει `"compaction"`) και στιγμιαίο **Autocomplete** πάνω στο Inverted Index σου.
- **Πώς δουλεύει:** Το **Trie** βρίσκει όλα τα prefix matches σε $O(L)$ (μήκος λέξης) και ο υπολογισμός **Levenshtein / Damerau-Levenshtein distance** στο Wasm φιλτράρει το λεξιλόγιο σε χιλιοστά του δευτερολέπτου, αναβαθμίζοντας το Hybrid Search σου σε επίπεδο **Meilisearch / Elasticsearch**.

---

Ναι — αν θέλεις να καλύψεις και τα τελευταία μεγάλα κεφάλαια των σύγχρονων production βάσεων (CockroachDB, Faiss/Milvus, DuckDB/HyPer, PostgreSQL Enterprise), υπάρχουν **4 ακόμη ξεχωριστά κομμάτια** που δεν έχουμε αγγίξει καθόλου:

### 1. Gossip Protocol (SWIM) — Cluster Membership & Failure Detection(DONE)

- **Τι λύνει:** Μέχρι τώρα οι κόμβοι στο Raft, το Dynamo και το 2PC δηλώνονται στατικά στον κώδικα. Πώς ανακαλύπτει ένα cluster αυτόματα ότι μπήκε ένας νέος κόμβος ή ότι «έπεσε» ένας παλιός, χωρίς κεντρικό server;
- **Πώς δουλεύει:** Κάθε κόμβος στέλνει περιοδικά `PING` σε έναν τυχαίο γείτονα. Αν δεν απαντήσει, ζητά από $k$ άλλους κόμβους να κάνουν `PING-REQ` (έμμεσο έλεγχο) πριν τον μαρκάρει `SUSPECT` $\rightarrow$ `DEAD`, και διαδίδει την αλλαγή σε όλο το cluster σε $O(\log N)$ γύρους. _(Χρησιμοποιείται σε Cassandra, CockroachDB, Consul)._

### 2. Product Quantization (PQ) στο Wasm — 32x–64x Συμπίεση Διανυσμάτων(DONE)

- **Τι λύνει:** Έχεις ήδη `Int8 Quantization` (4x συμπίεση), `IVF` και `HNSW`. Τι γίνεται όμως όταν έχεις 10 εκατομμύρια διανύσματα 1536 διαστάσεων (όπως του OpenAI) που δεν χωράνε στη RAM;
- **Πώς δουλεύει:** Κόβει κάθε διάνυσμα σε $M$ υπο-διανύσματα (π.χ. 8 κομμάτια), φτιάχνει ένα μικρό codebook (centroids) για κάθε κομμάτι και αποθηκεύει μόνο 1 byte ID ανά κομμάτι. Η αναζήτηση γίνεται με **Asymmetric Distance Computation (ADC)** μέσω lookup tables στο Wasm — χωρίς καν να αποσυμπιεστούν τα διανύσματα! _(Ο πυρήνας των Faiss, Milvus, Qdrant)._

### 3. Adaptive Radix Tree (ART) — Υπερταχύς In-Memory Index(DONE)

- **Τι λύνει:** Τα B+ Trees κάνουν πολλές συγκρίσεις κλειδιών και υποφέρουν από CPU cache misses όταν τα κλειδιά είναι strings (π.χ. URLs, UUIDs, prefixes).
- **Πώς δουλεύει:** Ένα prefix-compressed radix tree που προσαρμόζει δυναμικά το μέγεθος κάθε κόμβου ανάλογα με το πλήθος των παιδιών του (**Node4, Node16, Node48, Node256**). Προσφέρει $O(k)$ αναζήτηση (όπου $k$ το μήκος του κλειδιού, ανεξάρτητα από το αν έχεις 1.000 ή 100.000.000 εγγραφές). _(Χρησιμοποιείται σε DuckDB και HyPer)._

### 4. Transparent Page Encryption (Encryption-at-Rest) στο Buffer Pool(DONE)

- **Τι λύνει:** Αν κάποιος κλέψει τα αρχεία `.bpt` ή τα SSTables από τον δίσκο, μπορεί να διαβάσει τα δεδομένα σε plaintext.
- **Πώς δουλεύει:** Κρυπτογράφηση/αποκρυπτογράφηση **AES-256-GCM ανά σελίδα (4KB)** ακριβώς στο σύνορο ανάμεσα στον `BufferPoolManager` και τον δίσκο (με μοναδικό IV ανά `pageId` και authentication tag), ώστε η RAM και το Wasm να βλέπουν κανονικά τις σελίδες, αλλά ο δίσκος να περιέχει μόνο κρυπτογραφημένα bytes.

---

Ναι — υπάρχουν ακόμη **4 πολύ στοχευμένα κομμάτια** από τα «ενδότερα» σύγχρονων βάσεων (PostgreSQL, RocksDB, SQL Server) που αναβαθμίζουν απευθείας μηχανισμούς που ήδη έχεις φτιάξει:

### 1. Scan-Resistant Buffer Pool (LRU-K ή S3-FIFO)(DONE)

- **Τι λύνει:** Το κλασικό **LRU** που έχεις στον Buffer Pool έχει ένα διάσημο ελάττωμα (_Sequential Scan Pollution_): αν τρέξει ένα `PrefixScan` σε μεγάλο πίνακα, οι σελίδες που διαβάζονται μία φορά «πετάνε έξω» από τη RAM τις πραγματικά «ζεστές» σελίδες (π.χ. τη ρίζα του B+ Tree).
- **Πώς δουλεύει:** Το **LRU-K** (PostgreSQL / SQL Server) μετράει το χρόνο της $K$-οστής τελευταίας πρόσβασης, ενώ το σύγχρονο **S3-FIFO** χωρίζει τη μνήμη σε 2 μικρές FIFO ουρές (probation + main) + ghost queue, εξαλείφοντας το scan pollution με ελάχιστο κώδικα.

### 2. Cuckoo Filters & Xor Filters στο Wasm (Εξέλιξη των Bloom Filters)(DONE)

- **Τι λύνει:** Τα **Bloom Filters** που ήδη έχεις στο Wasm δεν υποστηρίζουν διαγραφές (`delete`) και καταναλώνουν ~10 bits/κλειδί για 1% false positives.
- **Πώς δουλεύει:**
- **Cuckoo Filter:** Κρατάει μικρά _fingerprints_ σε 2 πιθανά buckets (με cuckoo kicking) και υποστηρίζει κανονικά **`DELETE`**!
- **Xor / Binary Fuse Filter:** (Χρησιμοποιείται στο **RocksDB**) Καταλαμβάνει **~30% λιγότερη μνήμη** από τα Bloom Filters για στατικά SSTables και ελέγχει ύπαρξη με 3 απλά `XOR` στο Wasm.

### 3. Binary Document Format (JSONB) & Path Extractor στο Wasm(DONE)

- **Τι λύνει:** Στα `LSMTreeDB` και `BPlusTree` αποθηκεύουμε τις εγγραφές ως κείμενο JSON (`JSON.stringify` / `JSON.parse`), το οποίο είναι αργό όταν θέλεις να διαβάσεις μόνο 1 πεδίο (π.χ. `$.user.city`) μέσα σε ένα μεγάλο έγγραφο.
- **Πώς δουλεύει:** Όπως το **`JSONB` της PostgreSQL** ή το **`BSON` της MongoDB**, το έγγραφο αποθηκεύεται σε δυαδική μορφή με πίνακα offsets στην αρχή. Το Wasm πηδάει κατευθείαν στο ζητούμενο πεδίο σε $O(1)$ / $O(\log K)$ χωρίς να κάνει parse ολόκληρο το JSON.

### 4. Serializable Snapshot Isolation (SSI) — Προστασία από Write Skew(DONE)

- **Τι λύνει:** Το **MVCC** (Snapshot Isolation) που έχεις ήδη αποτρέπει τα dirty/non-repeatable reads, αλλά επιτρέπει τη διάσημη ανωμαλία **Write Skew** (π.χ. 2 γιατροί βλέπουν ταυτόχρονα ότι υπάρχουν 2 εφημερεύοντες και παραιτούνται και οι δύο από τη βάρδια, αφήνοντας 0!).
- **Πώς δουλεύει:** Όπως στην **PostgreSQL**, παρακολουθεί τις εξαρτήσεις ανάγνωσης-εγγραφής (_rw-antidependencies_ μέσω SIREAD locks) και εντοπίζει επικίνδυνες δομές (_dangerous structures_) κάνοντας abort τη μία συναλλαγή, πετυχαίνοντας πλήρη **Serializability** χωρίς να μπλοκάρει τους readers.

---

Write-Ahead Log (WAL) Recovery & Crash Simulation
Τι λύνει: Τι συμβαίνει αν κοπεί το ρεύμα (process.exit(1)) ενώ υπάρχουν Dirty σελίδες στη RAM του Wasm B+ Tree ή uncompacted εγγραφές στο MemTable;

Τι χτίζουμε: Ένα κλασικό ARIES-style Redo/Undo Recovery test όπου γράφουμε μισοτελειωμένες συναλλαγές στο WAL, «σκοτώνουμε» βίαια τη διεργασία, ξανανοίγουμε τη βάση και επαληθεύουμε ότι τα committed δεδομένα σώθηκαν και τα uncommitted απορρίφθηκαν.

3. Ενσωμάτωση & Unified Benchmark Suite (End-to-End)
   Τι λύνει: Να ενοποιήσουμε όλα τα νέα Wasm modules (WasmBPlusTree, WasmHybridEngine, WasmVectorizedEngine) στο κεντρικό npm run bench και npm test, ώστε με μία εντολή να βλέπεις συγκεντρωτικά όλα τα speedups (Pure TS vs Wasm Zero-Copy / SIMD) της βάσης.

- **Επόμενο βήμα (αν θέλεις):** Μπορείς να κουμπώσεις το `WasmHybridEngine` στο **Tab 3** του Web Dashboard (`host/server.ts` + `public/index.html`) ώστε να έχεις ταυτόχρονα **αναζήτηση κειμένου (BM25)** + **4D Sliders (Wasm SIMD)** + **RRF κατάταξη** σε πραγματικό χρόνο!

Interactive CLI (REPL): Ένα μικρό terminal interface (SET, GET, BEGIN, COMMIT, VSEARCH) για να δοκιμάζεις τη βάση ζωντανά από τη γραμμή εντολών.

Ενοποίηση (Unified Engine / _CLI_ ή Web UI): Ενώνεις τα modules σε ένα ενιαίο API (ή ένα μικρό διαδραστικό UI στον browser) για να βλέπεις οπτικά τον δακτύλιο του Consistent Hashing, τα SSTables και τις αναζητήσεις διανυσμάτων.

- Mini SQL / Volcano Query Engine (Scan, Filter, HashJoin)

---

- Hybrid Search (BM25 + VectorDB + Reciprocal Rank Fusion)
- B+ Tree & Buffer Pool (LRU Cache)

Έχεις καλύψει άριστα τον κόσμο των **Log-Structured** βάσεων (Bitcask, LSM), των **Distributed** συστημάτων και των **Vector** βάσεων. Για να κλείσεις τα μεγαλύτερα «κενά» που συναντάς σε πραγματικές βάσεις (όπως PostgreSQL, SQLite, Elasticsearch, CockroachDB), αυτές είναι οι πιο ουσιαστικές εκπαιδευτικές προσθήκες:

### 1. Storage Engine: Ο «άλλος» κόσμος (Page-Based)

- **B+ Tree & Buffer Pool (LRU Cache):** Μέχρι τώρα δούλεψες μόνο με append-only αρχεία. Οι κλασικές σχεσιακές βάσεις (PostgreSQL, MySQL/InnoDB, SQLite) γράφουν σε σταθερές **σελίδες 4KB** και κρατούν τα δεδομένα σε **B+ Trees** με ένα **Buffer Pool** στη RAM (που διώχνει σελίδες με LRU/Clock). Ένα μίνι B+ Tree θα σου δείξει γιατί οι LSM-Trees κερδίζουν στις εγγραφές και τα B+ Trees στις αναγνώσεις.

### 2. Query Engine & Hybrid Search

- **Hybrid Search (BM25 + Vector + RRF):** Πρόσθεσε ένα απλό **Inverted Index** για λέξεις-κλειδιά (με βαθμολογία **BM25**) και συνδύασέ το με το `VectorDB` μέσω **Reciprocal Rank Fusion (RRF)**. Αυτός ακριβώς είναι ο τρόπος που δουλεύουν τα σύγχρονα συστήματα RAG.
- **Mini Query Engine (Volcano Iterator Model):** Ένας μικρός εκτελεστής ερωτημάτων (`Scan` $\rightarrow$ `Filter` $\rightarrow$ `Project` $\rightarrow$ `HashJoin`) με lazy generators, για να καταλάβεις πώς οι SQL βάσεις επεξεργάζονται εκατομμύρια γραμμές χωρίς να γεμίζουν τη RAM.

### 3. Κατανεμημένα Συστήματα (Επόμενο Επίπεδο)

- **Two-Phase Commit (2PC):** Στο Επίπεδο 3 είχες συναλλαγές σε 1 κόμβο και στο Επίπεδο 4 είχες Sharding. Το **2PC** (Prepare $\rightarrow$ Commit) σου δείχνει πώς γίνεται μια ατομική συναλλαγή που αγγίζει **2 διαφορετικά shards** ταυτόχρονα.
- **Vector Clocks:** Αντικατάσταση του απλού `logicalClock` (Last-Write-Wins) στο Dynamo cluster με **Vector Clocks**, ώστε το σύστημα να ξεχωρίζει πότε δύο εγγραφές έγιναν _ταυτόχρονα_ (conflict) αντί να σβήνει σιωπηλά τη μία.

### 4. Wasm Hardware Acceleration

- **Wasm SIMD (`v128`):** Αναβάθμιση του `batchCosineSimilarity` και του `Int8` quantization με 128-bit SIMD εντολές της AssemblyScript (`v128.mul`, `f32x4`), ώστε να επεξεργάζεται **4 floats σε 1 κύκλο CPU**.
