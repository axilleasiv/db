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
