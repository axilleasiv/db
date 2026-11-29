// Cross-Engine HashJoin: Συνδυάζει έναν πίνακα users αποθηκευμένο στο LSM-Tree
// με έναν πίνακα orders αποθηκευμένο στο B+ Tree.
// Early Termination (LIMIT): Αποδεικνύει ότι πάνω σε ένα stream 1.000.000 εγγραφών,
// ένα query με Filter + Limit(3) διαβάζει μόνο τις ελάχιστες γραμμές που χρειάζεται
// (λίγες δεκάδες) και τερματίζει ακαριαία χωρίς να αγγίξει τις υπόλοιπες 999.900+ γραμμές.
// Index Point Lookup vs Full Scan: Δείχνει τη διαφορά ανάμεσα στο να σαρώνεις
// όλο τον πίνακα vs απευθείας B+ Tree lookup (rowsScanned === 1).
// GROUP BY & Aggregation + εκτύπωση EXPLAIN.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { LSMTreeDB } from "../host/lsm.ts";
import { BPlusTree } from "../host/bptree.ts";
import {
  PrefixScan,
  IndexPointLookup,
  MemoryScan,
  Filter,
  Project,
  Limit,
  HashJoin,
  HashAggregate,
  QueryExecutor,
  type KeyValueStoreAdapter,
  type Row,
} from "../host/query.ts";

const TEST_DIR = "query-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών Volcano Query Engine (Scan -> Filter -> HashJoin -> Project)...\n",
  );

  // ------------------------------------------------------------------
  // Προετοιμασία 2 διαφορετικών Storage Engines (LSM-Tree + B+ Tree)
  // ------------------------------------------------------------------
  const usersLsm = new LSMTreeDB(`${TEST_DIR}/users-lsm`, 10);
  await usersLsm.init();

  const ordersBp = new BPlusTree(`${TEST_DIR}/orders.bpt`, 8, 16);
  await ordersBp.init();

  // Προσαρμογή BPlusTree (που έχει rangeScan) στο KeyValueStoreAdapter (scan)
  const ordersAdapter: KeyValueStoreAdapter = {
    get: (k) => ordersBp.get(k),
    scan: (start, end) => ordersBp.rangeScan(start, end),
  };

  // Εισαγωγή χρηστών στο LSM-Tree
  await usersLsm.set(
    "users:1",
    JSON.stringify({ userId: 1, name: "Ελένη", city: "Αθήνα", active: true }),
  );
  await usersLsm.set(
    "users:2",
    JSON.stringify({
      userId: 2,
      name: "Νίκος",
      city: "Θεσσαλονίκη",
      active: true,
    }),
  );
  await usersLsm.set(
    "users:3",
    JSON.stringify({ userId: 3, name: "Μαρία", city: "Αθήνα", active: false }),
  );

  // Εισαγωγή παραγγελιών στο B+ Tree
  await ordersBp.set(
    "orders:101",
    JSON.stringify({ orderId: 101, userId: 1, amount: 120 }),
  );
  await ordersBp.set(
    "orders:102",
    JSON.stringify({ orderId: 102, userId: 1, amount: 80 }),
  );
  await ordersBp.set(
    "orders:103",
    JSON.stringify({ orderId: 103, userId: 2, amount: 250 }),
  );
  await ordersBp.set(
    "orders:104",
    JSON.stringify({ orderId: 104, userId: 3, amount: 500 }),
  ); // ανενεργή χρήστης

  // ------------------------------------------------------------------
  // 1. Cross-Engine SQL Query:
  //    SELECT u.name, u.city, o.orderId, o.amount
  //    FROM users u JOIN orders o ON u.userId = o.userId
  //    WHERE u.active = true AND o.amount >= 100
  // ------------------------------------------------------------------
  const activeUsersScan = new Filter(
    new PrefixScan("users", usersLsm, "users:"),
    "u.active = true",
    (r) => r.active === true,
  );

  const bigOrdersScan = new Filter(
    new PrefixScan("orders", ordersAdapter, "orders:"),
    "o.amount >= 100",
    (r) => Number(r.amount) >= 100,
  );

  const joinPlan = new Project(
    new HashJoin(
      activeUsersScan,
      bigOrdersScan,
      "userId",
      "userId",
      (u, o) => ({
        name: u.name,
        city: u.city,
        orderId: o.orderId,
        amount: o.amount,
      }),
    ),
    "name, city, orderId, amount",
    (r) => ({
      name: r.name,
      city: r.city,
      orderId: r.orderId,
      amount: r.amount,
    }),
  );

  console.log("📋 EXPLAIN Execution Plan:");
  console.log(QueryExecutor.explain(joinPlan));
  console.log("");

  const { rows: joinedRows, stats: joinStats } =
    await QueryExecutor.run(joinPlan);
  console.table(joinedRows);
  assert.equal(
    joinedRows.length,
    2,
    "Πρέπει να επιστραφούν 2 παραγγελίες (Ελένη #101 & Νίκος #103)",
  );
  assert.equal(joinStats.rowsJoined, 2);
  console.log(
    "✅ 1. Cross-Engine HashJoin (LSM-Tree + B+ Tree) & Filter/Project: OK",
  );

  // ------------------------------------------------------------------
  // 2. Lazy Streaming & Early Termination (LIMIT 3 πάνω σε 1.000.000 γραμμές!)
  // ------------------------------------------------------------------
  function* millionRowsGenerator(): Generator<Row> {
    for (let i = 1; i <= 1_000_000; i++) {
      yield { id: i, score: i * 10 };
    }
  }

  const limitPlan = new Limit(
    new Filter(
      new MemoryScan("huge_stream", millionRowsGenerator()),
      "id % 25 === 0",
      (r) => Number(r.id) % 25 === 0,
    ),
    3,
  );

  const {
    rows: top3,
    stats: limitStats,
    ms: limitMs,
  } = await QueryExecutor.run(limitPlan);
  assert.equal(top3.length, 3);
  assert.deepEqual(
    top3.map((r) => r.id),
    [25, 50, 75],
  );
  // Διαβάστηκαν ΜΟΝΟ 75 γραμμές από το 1.000.000!
  assert.equal(
    limitStats.rowsScanned,
    75,
    "Ο lazy iterator έπρεπε να σταματήσει ακριβώς στη γραμμή 75!",
  );
  console.log(
    `✅ 2. Lazy Streaming + LIMIT 3 σε 1.000.000 γραμμές (σαρώθηκαν μόνο ${limitStats.rowsScanned} γραμμές σε ${limitMs}ms): OK`,
  );

  // ------------------------------------------------------------------
  // 3. Index Point Lookup (WHERE _key = 'orders:103') -> O(log N) αντί για Scan
  // ------------------------------------------------------------------
  const pointPlan = new Project(
    new IndexPointLookup("orders", ordersAdapter, "orders:103"),
    "orderId, amount",
    (r) => ({ orderId: r.orderId, amount: r.amount }),
  );
  const { rows: pointRows, stats: pointStats } =
    await QueryExecutor.run(pointPlan);
  assert.equal(pointRows.length, 1);
  assert.equal(pointRows[0].amount, 250);
  assert.equal(
    pointStats.rowsScanned,
    1,
    "Το IndexPointLookup έπρεπε να διαβάσει ακριβώς 1 εγγραφή!",
  );
  console.log("✅ 3. IndexPointLookup (rowsScanned = 1): OK");

  // ------------------------------------------------------------------
  // 4. GROUP BY & Aggregation (SUM ανά πόλη)
  // ------------------------------------------------------------------
  const aggPlan = new HashAggregate(
    new HashJoin(
      new PrefixScan("users", usersLsm, "users:"),
      new PrefixScan("orders", ordersAdapter, "orders:"),
      "userId",
      "userId",
    ),
    "city",
    "amount",
  );
  const { rows: cityStats } = await QueryExecutor.run(aggPlan);
  const athens = cityStats.find((r) => r.city === "Αθήνα");
  const thess = cityStats.find((r) => r.city === "Θεσσαλονίκη");
  assert.equal(athens?.total_amount, 700); // 120 + 80 + 500
  assert.equal(thess?.total_amount, 250);
  console.log("✅ 4. HashAggregate (GROUP BY city, SUM(amount)): OK");

  await usersLsm.close();
  await ordersBp.close();
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές του Volcano Query Engine πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
