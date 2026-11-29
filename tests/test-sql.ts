import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { LSMTreeDB } from "../host/lsm.ts";
import { WasmBPlusTree } from "../host/wasm-bptree.ts";
import { QueryExecutor, type KeyValueStoreAdapter } from "../host/query.ts";
import { SQLCompiler, type DatabaseCatalog } from "../host/sql.ts";

const TEST_DIR = "sql-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών SQL Parser -> AST -> Optimized Volcano Plan...\n",
  );

  // 1. Users στο LSM-Tree & Orders στο Wasm Slotted Page B+ Tree
  const usersDb = new LSMTreeDB(`${TEST_DIR}/users`, 32);
  await usersDb.init();

  const ordersDb = new WasmBPlusTree(`${TEST_DIR}/orders.bpt`, 32);
  await ordersDb.init();
  const ordersAdapter: KeyValueStoreAdapter = {
    get: (k) => ordersDb.get(k),
    scan: (s, e) => ordersDb.rangeScan(s, e),
  };

  await usersDb.set(
    "users:1",
    JSON.stringify({ userId: 1, name: "Ελένη", active: true }),
  );
  await usersDb.set(
    "users:2",
    JSON.stringify({ userId: 2, name: "Νίκος", active: true }),
  );
  await usersDb.set(
    "users:3",
    JSON.stringify({ userId: 3, name: "Μαρία", active: false }),
  );

  for (let i = 1; i <= 100; i++) {
    const userId = (i % 3) + 1;
    await ordersDb.set(
      `orders:${String(i).padStart(4, "0")}`,
      JSON.stringify({ orderId: i, userId, amount: i * 10 }),
    );
  }

  const catalog: DatabaseCatalog = {
    tables: {
      users: { store: usersDb, prefix: "users:", primaryKeyField: "userId" },
      orders: { store: ordersAdapter, prefix: "orders:" },
    },
    rowCounts: {
      users: 3,
      orders: 100,
    },
  };

  // ==================================================================
  // Query 1: Point Lookup μέσω SQL WHERE userId = 2
  //          (AST -> Filter -> IndexSelectionRule -> IndexPointLookup)
  // ==================================================================
  const sql1 = "SELECT name, active FROM users WHERE userId = 2;";
  const compiled1 = SQLCompiler.compile(sql1, catalog);

  console.log("SQL 1:", sql1);
  console.log("Applied Rules:", compiled1.appliedRules);
  console.log(
    "Execution Plan:\n" + QueryExecutor.explain(compiled1.optimizedPlan) + "\n",
  );

  const res1 = await QueryExecutor.run(compiled1.optimizedPlan);
  assert.equal(res1.rows.length, 1);
  assert.equal(res1.rows[0].name, "Νίκος");
  assert.equal(
    res1.stats.rowsScanned,
    1,
    "Ο IndexSelectionRule μετέτρεψε το SQL WHERE σε 1 disk lookup!",
  );
  console.log(
    "✅ 1. SQL Point Lookup (IndexSelectionRule -> rowsScanned = 1): OK\n",
  );

  // ==================================================================
  // Query 2: Cross-Engine JOIN με Predicate Pushdown + Cost-Based Swap + LIMIT
  //          Επίτηδες γράφουμε "FROM orders o JOIN users u" (μεγάλος πίνακας πρώτος!)
  // ==================================================================
  const sql2 = `
    SELECT u.name AS customer, o.orderId, o.amount
    FROM orders o
    JOIN users u ON o.userId = u.userId
    WHERE u.active = true AND o.amount >= 900
    LIMIT 3;
  `;
  const compiled2 = SQLCompiler.compile(sql2, catalog);

  console.log("SQL 2:", sql2.trim().replace(/\s+/g, " "));
  console.log("Applied Rules:", compiled2.appliedRules);
  console.log(
    "Optimized Plan:\n" + QueryExecutor.explain(compiled2.optimizedPlan) + "\n",
  );

  assert.equal(compiled2.appliedRules[0].rule, "CostBasedJoinSwap");

  const res2 = await QueryExecutor.run(compiled2.optimizedPlan);
  console.table(res2.rows);
  assert.equal(
    res2.rows.length,
    3,
    "Το LIMIT 3 πρέπει να επιστρέψει ακριβώς 3 γραμμές",
  );
  for (const r of res2.rows) {
    assert.ok(Number(r.amount) >= 900);
    assert.notEqual(
      r.customer,
      "Μαρία",
      "Η Μαρία (active = false) φιλτραρίστηκε πριν το Join!",
    );
  }
  console.log(
    "✅ 2. SQL JOIN + Predicate Pushdown + CostBasedJoinSwap + LIMIT: OK",
  );

  await usersDb.close();
  await ordersDb.close();
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές του SQL Parser & Compiler πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
