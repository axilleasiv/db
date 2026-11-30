// Επαληθεύει:
// Incremental GROUP BY με UPDATE, DELETE του τρέχοντος MAX και εξαφάνιση άδειας ομάδας, καθώς και Late - Joining View μέσω CDC Offset Replay & Idempotency.
// Incremental JOIN + GROUP BY Pipeline(orders ⋈ customers): Όταν ένας πελάτης μετακομίζει από την "Αθήνα" στη "Λάρισα", όλες οι ιστορικές του παραγγελίες μεταφέρονται αυτόματα στο άθροισμα της Λάρισας σε $O(k)$ χωρίς σάρωση του πίνακα orders!
// Benchmark(100.000 Παραγγελίες, 500 Live Mutations + Queries): Κλασικό REFRESH MATERIALIZED VIEW(Full Scan) εναντίον CDC Incremental Delta Maintenance.

import assert from "node:assert/strict";
import {
  CdcLogBroker,
  CdcTrackedTable,
  IncrementalGroupByView,
  IncrementalEquiJoinView,
  type GroupStats,
} from "../host/cdc-mv.ts";

interface Order {
  orderId: string;
  customerId: string;
  category: string;
  amount: number;
  status: "PAID" | "CANCELLED";
}

interface Customer {
  customerId: string;
  name: string;
  city: string;
}

interface EnrichedOrder {
  orderId: string;
  city: string;
  amount: number;
  status: "PAID" | "CANCELLED";
}

// Reference Full-Scan υπολογισμός GROUP BY (όπως το κλασικό REFRESH MATERIALIZED VIEW)
function computeFullScanSalesByCategory(orders: Iterable<Order>): GroupStats[] {
  const map = new Map<string, number[]>();
  for (const o of orders) {
    if (o.status !== "PAID") continue;
    let list = map.get(o.category);
    if (!list) {
      list = [];
      map.set(o.category, list);
    }
    list.push(o.amount);
  }

  const out: GroupStats[] = [];
  for (const key of Array.from(map.keys()).sort()) {
    const vals = map.get(key)!;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const v of vals) {
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    out.push({
      groupKey: key,
      count: vals.length,
      sum,
      avg: sum / vals.length,
      min,
      max,
    });
  }
  return out;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Change Data Capture (CDC) & Incremental MVs...\n",
  );

  const broker = new CdcLogBroker();
  const ordersTable = new CdcTrackedTable<Order>("orders", broker);
  const customersTable = new CdcTrackedTable<Customer>("customers", broker);

  // ==================================================================
  // 1. Incremental GROUP BY + WHERE Filter + Extrema Retraction (DELETE MAX)
  // ==================================================================
  const categorySalesMv = new IncrementalGroupByView<Order>({
    where: (o) => o.status === "PAID",
    groupBy: (o) => o.category,
    metric: (o) => o.amount,
  });
  categorySalesMv.attach(broker, "orders");

  ordersTable.put("o1", {
    orderId: "o1",
    customerId: "c1",
    category: "Books",
    amount: 30,
    status: "PAID",
  });
  ordersTable.put("o2", {
    orderId: "o2",
    customerId: "c1",
    category: "Books",
    amount: 90,
    status: "PAID",
  });
  ordersTable.put("o3", {
    orderId: "o3",
    customerId: "c2",
    category: "Hardware",
    amount: 500,
    status: "PAID",
  });
  ordersTable.put("o4", {
    orderId: "o4",
    customerId: "c3",
    category: "Gadgets",
    amount: 120,
    status: "PAID",
  });

  // UPDATE: αλλαγή ποσού o1 (30 -> 50)
  ordersTable.put("o1", {
    orderId: "o1",
    customerId: "c1",
    category: "Books",
    amount: 50,
    status: "PAID",
  });

  // DELETE του τρέχοντος MAX (90) στα Books -> το MAX πρέπει να πέσει αυτόματα στο 50!
  ordersTable.delete("o2");

  // UPDATE κατάστασης (PAID -> CANCELLED) της μοναδικής παραγγελίας στα Gadgets -> η ομάδα πρέπει να διαγραφεί!
  ordersTable.put("o4", {
    orderId: "o4",
    customerId: "c3",
    category: "Gadgets",
    amount: 120,
    status: "CANCELLED",
  });

  assert.deepEqual(
    categorySalesMv.snapshot(),
    computeFullScanSalesByCategory(ordersTable.values()),
    "Το Incremental MV πρέπει να ταυτίζεται 100% με το Full-Scan GROUP BY μετά από INSERT/UPDATE/DELETE!",
  );
  assert.equal(categorySalesMv.getGroup("Books")?.max, 50);
  assert.equal(
    categorySalesMv.getGroup("Gadgets"),
    null,
    "Η άδεια ομάδα Gadgets έπρεπε να καθαριστεί!",
  );
  console.log(
    "✅ 1. Incremental GROUP BY (INSERT / UPDATE / DELETE MAX / Group GC): OK",
  );

  // ==================================================================
  // 2. Late-Joining Consumer Replay & LSN Idempotency
  // ==================================================================
  const replicaMv = new IncrementalGroupByView<Order>({
    where: (o) => o.status === "PAID",
    groupBy: (o) => o.category,
    metric: (o) => o.amount,
  });
  // Συνδέεται ΑΦΟΥ έχουν ήδη εκτελεστεί 7 CDC events -> κάνει catch-up από LSN=0!
  replicaMv.attach(broker, "orders", true);

  // Δοκιμή διπλής παράδοσης (At-Least-Once delivery): ξαναστέλνουμε παλιά events -> αγνοούνται!
  for (const oldEv of broker.readFrom(0, "orders")) {
    replicaMv.applyEvent(oldEv);
  }

  assert.deepEqual(replicaMv.snapshot(), categorySalesMv.snapshot());
  console.log(
    `✅ 2. CDC Offset Replay & LSN Idempotency (Synced up to LSN=${replicaMv.checkpointLsn()}): OK`,
  );

  // ==================================================================
  // 3. Incremental Stream-Table Equi-Join Pipeline: orders ⋈ customers
  // ==================================================================
  const revenueByCityMv = new IncrementalGroupByView<EnrichedOrder>({
    where: (eo) => eo.status === "PAID",
    groupBy: (eo) => eo.city,
    metric: (eo) => eo.amount,
  });

  const orderCustomerJoin = new IncrementalEquiJoinView<
    Order,
    Customer,
    EnrichedOrder
  >({
    leftTable: "orders",
    rightTable: "customers",
    leftKey: (o) => o.customerId,
    rightKey: (c) => c.customerId,
    project: (o, c) => ({
      orderId: o.orderId,
      city: c.city,
      amount: o.amount,
      status: o.status,
    }),
  }).pipeTo((deltas) => revenueByCityMv.applyDeltas(deltas));

  orderCustomerJoin.attach(broker, true);

  // Προσθήκη πελατών (έρχονται ΜΕΤΑ τις παραγγελίες o1, o3 -> το ΔR ενώνεται αμέσως με το L!)
  customersTable.put("c1", { customerId: "c1", name: "Μαρία", city: "Αθήνα" }); // έχει o1 = 50€
  customersTable.put("c2", {
    customerId: "c2",
    name: "Νίκος",
    city: "Θεσσαλονίκη",
  }); // έχει o3 = 500€
  ordersTable.put("o5", {
    orderId: "o5",
    customerId: "c1",
    category: "Books",
    amount: 150,
    status: "PAID",
  }); // Μαρία +150€ -> Αθήνα = 200€

  assert.equal(revenueByCityMv.getGroup("Αθήνα")?.sum, 200);
  assert.equal(revenueByCityMv.getGroup("Θεσσαλονίκη")?.sum, 500);

  // Κρίσιμο τεστ: Η Μαρία (c1) μετακομίζει από την "Αθήνα" στη "Λάρισα"!
  // Χωρίς να αγγίξουμε τον πίνακα orders, το Incremental Join εκπέμπει:
  //   -1 για (o1, Αθήνα), -1 για (o5, Αθήνα) ΚΑΙ +1 για (o1, Λάρισα), +1 για (o5, Λάρισα)!
  customersTable.put("c1", { customerId: "c1", name: "Μαρία", city: "Λάρισα" });

  assert.equal(
    revenueByCityMv.getGroup("Αθήνα"),
    null,
    "Τα έσοδα της Αθήνας έπρεπε να μηδενιστούν και να αφαιρεθούν!",
  );
  assert.equal(
    revenueByCityMv.getGroup("Λάρισα")?.sum,
    200,
    "Τα 200€ των παραγγελιών της Μαρίας μεταφέρθηκαν στη Λάρισα!",
  );
  assert.equal(revenueByCityMv.getGroup("Λάρισα")?.count, 2);
  console.log(
    "✅ 3. Incremental Equi-Join + GroupBy Pipeline (Αυτόματη μεταφορά σε αλλαγή Dimension): OK",
  );

  // ==================================================================
  // 4. BENCHMARK: 100,000 Γραμμές + 500 Live Mutations & Dashboard Reads
  // ==================================================================
  const benchBroker = new CdcLogBroker();
  const benchOrders = new CdcTrackedTable<Order>("orders", benchBroker);
  const benchMv = new IncrementalGroupByView<Order>({
    where: (o) => o.status === "PAID",
    groupBy: (o) => o.category,
    metric: (o) => o.amount,
  });
  benchMv.attach(benchBroker, "orders", false);

  const CATEGORIES = [
    "Cloud",
    "Database",
    "AI",
    "Networking",
    "Security",
    "Storage",
    "Analytics",
    "IoT",
  ];
  const BASE_ROWS = 100_000;
  const MUTATIONS = 500;

  for (let i = 0; i < BASE_ROWS; i++) {
    benchOrders.put(`ord-${i}`, {
      orderId: `ord-${i}`,
      customerId: `cust-${i % 5000}`,
      category: CATEGORIES[i % CATEGORIES.length],
      amount: 10 + (i % 200),
      status: "PAID",
    });
  }

  // Α) Μέτρηση Naive Full-Refresh (500 αλλαγές όπου μετά από κάθε αλλαγή διαβάζουμε το view με full scan)
  let sink = 0;
  const rawBackingMap = new Map<string, Order>();
  for (const o of benchOrders.values()) rawBackingMap.set(o.orderId, o);

  const tNaive0 = performance.now();
  for (let m = 0; m < MUTATIONS; m++) {
    const id = `ord-${(m * 197) % BASE_ROWS}`;
    const updated: Order = {
      orderId: id,
      customerId: `cust-${m}`,
      category: CATEGORIES[(m + 3) % CATEGORIES.length],
      amount: 50 + (m % 300),
      status: m % 10 === 0 ? "CANCELLED" : "PAID",
    };
    rawBackingMap.set(id, updated);

    const refreshed = computeFullScanSalesByCategory(rawBackingMap.values());
    sink += refreshed[0].sum;
  }
  const naiveMs = performance.now() - tNaive0;

  // Β) Μέτρηση CDC + Incremental Materialized View (οι ίδιες ακριβώς 500 αλλαγές + O(1) snapshot reads!)
  const tInc0 = performance.now();
  for (let m = 0; m < MUTATIONS; m++) {
    const id = `ord-${(m * 197) % BASE_ROWS}`;
    benchOrders.put(id, {
      orderId: id,
      customerId: `cust-${m}`,
      category: CATEGORIES[(m + 3) % CATEGORIES.length],
      amount: 50 + (m % 300),
      status: m % 10 === 0 ? "CANCELLED" : "PAID",
    });

    const snap = benchMv.snapshot();
    sink += snap[0].sum;
  }
  const incMs = performance.now() - tInc0;
  if (sink === -999999) console.log(sink);

  // Τελική επαλήθευση 100% ταύτισης μετά και τις 500 μεταλλάξεις πάνω στις 100.000 γραμμές!
  assert.deepEqual(
    benchMv.snapshot(),
    computeFullScanSalesByCategory(benchOrders.values()),
    "Μετά από 100,500 events, το Incremental MV πρέπει να συμφωνεί 100% με το Full Scan!",
  );

  console.log(
    `\n⚡ Benchmark: ${MUTATIONS} Live Updates + View Reads πάνω σε ${BASE_ROWS.toLocaleString()} Γραμμές:`,
  );
  console.table([
    {
      Στρατηγική: "REFRESH MATERIALIZED VIEW (Full Scan σε κάθε αλλαγή)",
      "Συνολικός Χρόνος (ms)": Number(naiveMs.toFixed(2)),
      "Μέσος Χρόνος / Update+Query": `${(naiveMs / MUTATIONS).toFixed(3)} ms`,
      Speedup: "1.0x",
    },
    {
      Στρατηγική: "CDC Stream + Incremental Z-Set View (O(1) Delta)",
      "Συνολικός Χρόνος (ms)": Number(incMs.toFixed(2)),
      "Μέσος Χρόνος / Update+Query": `${(incMs / MUTATIONS).toFixed(4)} ms`,
      Speedup: `${(naiveMs / incMs).toFixed(0)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές CDC & Incremental Materialized Views πέρασαν επιτυχώς!",
  );
}

runTests();
