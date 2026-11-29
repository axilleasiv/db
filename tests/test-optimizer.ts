// Δοκιμάζει ένα «κακό» αρχικό πλάνο όπου: Ψάχνουμε έναν χρήστη με Filter(_key = "users:3")
// πάνω σε PrefixScan(ο Optimizer το μετατρέπει σε IndexPointLookup, ρίχνοντας
// τα rowsScanned από 3 σε 1).Κάνουμε HashJoin βάζοντας τον τεράστιο πίνακα orders
// (5.000 εγγραφές) αριστερά(buildSide) και τον μικρό users(3 εγγραφές) δεξιά(probeSide)
// — ο Optimizer το αντιστρέφει αυτόματα, μειώνοντας τη μνήμη του Hash Table κατά 1.666x!

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { LSMTreeDB } from "../host/lsm.ts";
import {
  PrefixScan,
  Filter,
  Project,
  HashJoin,
  QueryExecutor,
  QueryOptimizer,
  type TableCatalog,
} from "../host/query.ts";

const TEST_DIR = "optimizer-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log("🚀 Έναρξη δοκιμών Rule & Cost-Based Query Optimizer...\n");

  const db = new LSMTreeDB(TEST_DIR, 50);
  await db.init();

  // 3 χρήστες + 500 παραγγελίες
  await db.set("users:1", JSON.stringify({ userId: 1, name: "Ελένη" }));
  await db.set("users:2", JSON.stringify({ userId: 2, name: "Νίκος" }));
  await db.set("users:3", JSON.stringify({ userId: 3, name: "Μαρία" }));

  const ORDER_COUNT = 500;
  for (let i = 1; i <= ORDER_COUNT; i++) {
    const userId = (i % 3) + 1;
    await db.set(
      `orders:${String(i).padStart(4, "0")}`,
      JSON.stringify({ orderId: i, userId, amount: 10 }),
    );
  }

  const catalog: TableCatalog = {
    rowCounts: {
      users: 3,
      orders: ORDER_COUNT,
    },
  };

  // ==================================================================
  // 1. Rule-Based Optimization: PrefixScan + Filter(_key == X) -> IndexPointLookup
  // ==================================================================
  const unoptimizedLookup = new Project(
    new Filter(
      new PrefixScan("users", db, "users:"),
      "_key = 'users:3'",
      (r) => r._key === "users:3",
      "users:3",
    ),
    "name",
    (r) => ({ name: r.name }),
  );

  const beforeLookup = await QueryExecutor.run(unoptimizedLookup);
  assert.equal(
    beforeLookup.stats.rowsScanned,
    3,
    "Χωρίς Optimizer σαρώνει και τους 3 χρήστες",
  );

  const { optimizedPlan: optLookup, appliedRules: rules1 } =
    QueryOptimizer.optimize(unoptimizedLookup, catalog);
  console.log("📋 Εφαρμοσμένοι Κανόνες (Test 1):", rules1);
  console.log(
    "Βελτιστοποιημένο Πλάνο:\n" + QueryExecutor.explain(optLookup) + "\n",
  );

  const afterLookup = await QueryExecutor.run(optLookup);
  assert.equal(afterLookup.rows[0].name, "Μαρία");
  assert.equal(
    afterLookup.stats.rowsScanned,
    1,
    "Με IndexPointLookup διαβάζει ΜΟΝΟ 1 εγγραφή!",
  );
  console.log("✅ 1. IndexSelectionRule (rowsScanned: 3 -> 1): OK");

  // ==================================================================
  // 2. Cost-Based Optimization: Αντιστροφή Build/Probe Side στο HashJoin
  //    Επίτηδες βάζουμε τον μεγάλο πίνακα `orders` (500 rows) ως Build Side
  //    και τον μικρό `users` (3 rows) ως Probe Side!
  // ==================================================================
  const naiveJoinPlan = new Project(
    new HashJoin(
      new PrefixScan("orders", db, "orders:"), // 500 γραμμές (λάθος επιλογή για Hash Table!)
      new PrefixScan("users", db, "users:"), // 3 γραμμές (ιδανικό για Hash Table!)
      "userId",
      "userId",
      (orderRow, userRow) => ({
        orderId: orderRow.orderId,
        buyer: userRow.name,
      }),
    ),
    "orderId, buyer",
    (r) => ({ orderId: r.orderId, buyer: r.buyer }),
  );

  console.log("\n📋 Πλάνο ΠΡΙΝ τον Cost-Based Optimizer:");
  console.log(QueryExecutor.explain(naiveJoinPlan));

  const { optimizedPlan: optJoinPlan, appliedRules: rules2 } =
    QueryOptimizer.optimize(naiveJoinPlan, catalog);

  console.log("\n📋 Εφαρμοσμένοι Κανόνες (Test 2):", rules2);
  console.log("📋 Πλάνο ΜΕΤΑ τον Cost-Based Optimizer:");
  console.log(QueryExecutor.explain(optJoinPlan) + "\n");

  assert.equal(rules2.length, 1);
  assert.equal(rules2[0].rule, "CostBasedJoinSwap");

  // Επαλήθευση ότι τα αποτελέσματα του Join παραμένουν 100% ταυτόσημα μετά το swap!
  const naiveRes = await QueryExecutor.run(naiveJoinPlan);
  const optRes = await QueryExecutor.run(optJoinPlan);
  assert.equal(optRes.rows.length, ORDER_COUNT);

  const byOrderId = (a: any, b: any) => Number(a.orderId) - Number(b.orderId);
  assert.deepEqual(
    optRes.rows.sort(byOrderId),
    naiveRes.rows.sort(byOrderId),
    "Το swap του HashJoin πρέπει να επιστρέφει ακριβώς τα ίδια merged rows!",
  );
  console.log(
    "✅ 2. CostBasedJoinSwap (Build Side: 500 -> 3 rows, 100% ταύτιση αποτελεσμάτων): OK",
  );

  await db.close();
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log("\n🎉 Όλες οι δοκιμές του Query Optimizer πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
