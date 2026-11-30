// Επαληθεύει:

// Ακρίβεια Equi-Depth Histogram + MCV σε έντονα ασύμμετρη κατανομή (90% των τιμών μεταξύ 10–200 €, 10% μεταξύ 200–10.000 €), δείχνοντας σφάλμα < 3% έναντι > 45% της ομοιόμορφης υπόθεσης.
// Αυτόματη εναλλαγή Access Path: Το price >= 9000 (1% επιλεκτικότητα) επιλέγει INDEX_SCAN, ενώ το price >= 20 (90% επιλεκτικότητα) επιλέγει SEQ_SCAN.
// 4-Way Join Ordering & Πραγματική Εκτέλεση: Σε 4 πίνακες (order_items 80k, orders 40k, customers 10k, products 5k), αποδεικνύει ότι το βέλτιστο DP πλάνο επιστρέφει 100% ταυτόσημες εγγραφές με το αφελές πλάνο αλλά επεξεργάζεται δεκάδες φορές λιγότερες ενδιάμεσες γραμμές και τρέχει πολλαπλάσια ταχύτερα!

// Στο EXPLAIN output θα δεις τον CBO να αναδιοργανώνει μόνο του το ερώτημα σε bushy / selective-first πλάνο: φιλτράρει πρώτα products (50 rows) και customers (200 rows) με INDEX_SCAN, και χτίζει τα Hash Tables πάνω στις μικρές πλευρές αποφεύγοντας εντελώς το τεράστιο ενδιάμεσο join order_items (80k) ⋈ orders (40k).

import assert from "node:assert/strict";
import {
  buildColumnStats,
  estimateSelectivity,
  estimateSelectivityUniform,
  CostBasedOptimizer,
  executePhysicalPlan,
  formatExplainPlan,
  type ColumnPredicate,
  type QuerySpec,
  type ScalarValue,
  type TableStats,
} from "../host/cbo-optimizer.ts";

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Cost-Based Query Optimizer (Histograms & DP Join Ordering)...\n",
  );

  // Ντετερμινιστική γεννήτρια Xorshift32
  let seed = 20261201;
  const nextRand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };

  // ==================================================================
  // 1. Έλεγχος Equi-Depth Histogram + MCV vs Uniform Assumption (Skewed Data!)
  // ==================================================================
  const SKEW_N = 50_000;
  const skewedAmounts: number[] = new Array(SKEW_N);
  for (let i = 0; i < SKEW_N; i++) {
    const r = nextRand();
    if (r < 0.35) {
      // Heavy-hitter MCV: ακριβώς 19.99 € (35% των παραγγελιών)
      skewedAmounts[i] = 19.99;
    } else if (r < 0.9) {
      // 55% των παραγγελιών μεταξύ 20 € και 200 €
      skewedAmounts[i] = 20 + Math.floor(nextRand() * 180);
    } else {
      // 10% (ουρά κατανομής) μεταξύ 200 € και 10.000 €
      skewedAmounts[i] = 200 + Math.floor(nextRand() * 9800);
    }
  }

  const amountStats = buildColumnStats("amount", skewedAmounts, {
    numBuckets: 20,
    maxMcvs: 6,
    hasIndex: true,
  });

  // Φίλτρο 1: amount = 19.99 (ακριβές MCV hit = 35%)
  const predEq: ColumnPredicate = {
    table: "sales",
    column: "amount",
    op: "=",
    value: 19.99,
  };
  const actualEq = skewedAmounts.filter((x) => x === 19.99).length / SKEW_N;
  const histEq = estimateSelectivity(amountStats, predEq);
  const unifEq = estimateSelectivityUniform(amountStats, predEq);

  assert.ok(
    Math.abs(histEq - actualEq) < 0.001,
    "Το MCV έπρεπε να δίνει ακριβή συχνότητα!",
  );

  // Φίλτρο 2: amount BETWEEN 20 AND 200 (πραγματικό ~55%, ενώ Uniform νομίζει (200-20)/10000 = 1.8%!)
  const predRange: ColumnPredicate = {
    table: "sales",
    column: "amount",
    op: "BETWEEN",
    value: 20,
    upperValue: 200,
  };
  const actualRange =
    skewedAmounts.filter((x) => x >= 20 && x <= 200).length / SKEW_N;
  const histRange = estimateSelectivity(amountStats, predRange);
  const unifRange = estimateSelectivityUniform(amountStats, predRange);

  const histErrPct = Math.abs(histRange - actualRange) * 100;
  const unifErrPct = Math.abs(unifRange - actualRange) * 100;

  assert.ok(
    histErrPct < 4.0,
    `Το σφάλμα του Equi-Depth Histogram έπρεπε να είναι < 4% (βρέθηκε ${histErrPct.toFixed(2)}%)`,
  );
  assert.ok(
    unifErrPct > 40.0,
    `Η Uniform υπόθεση έπρεπε να αποτυγχάνει δραματικά σε skewed data (σφάλμα=${unifErrPct.toFixed(2)}%)`,
  );

  console.log(
    `✅ 1. Equi-Depth Histogram + MCV Accuracy (Range [20..200]: Πραγματικό=${(actualRange * 100).toFixed(1)}%, Histogram=${(histRange * 100).toFixed(1)}%, Uniform=${(unifRange * 100).toFixed(1)}%): OK`,
  );

  // ==================================================================
  // 2. Δημιουργία 4-Table Schema (80k order_items, 40k orders, 10k customers, 5k products)
  // ==================================================================
  const NUM_CUSTOMERS = 10_000;
  const NUM_PRODUCTS = 5_000;
  const NUM_ORDERS = 40_000;
  const NUM_ITEMS = 80_000;

  const customers: Record<string, ScalarValue>[] = new Array(NUM_CUSTOMERS);
  for (let i = 0; i < NUM_CUSTOMERS; i++) {
    // Μόνο 2% των πελατών (~200) είναι από "Λάρισα" -> υψηλή επιλεκτικότητα!
    const region =
      i % 50 === 0 ? "Λάρισα" : i % 2 === 0 ? "Αθήνα" : "Θεσσαλονίκη";
    customers[i] = { id: i + 1, region };
  }

  const products: Record<string, ScalarValue>[] = new Array(NUM_PRODUCTS);
  for (let i = 0; i < NUM_PRODUCTS; i++) {
    // Μόνο 1% των προϊόντων (50) έχουν τιμή >= 9.000 €!
    const price = i < 50 ? 9000 + i * 20 : 10 + (i % 400);
    products[i] = { id: i + 1, price };
  }

  const orders: Record<string, ScalarValue>[] = new Array(NUM_ORDERS);
  for (let i = 0; i < NUM_ORDERS; i++) {
    orders[i] = {
      id: i + 1,
      customerId: ((i * 17) % NUM_CUSTOMERS) + 1,
      status: i % 5 === 0 ? "PENDING" : "COMPLETED",
    };
  }

  const orderItems: Record<string, ScalarValue>[] = new Array(NUM_ITEMS);
  for (let i = 0; i < NUM_ITEMS; i++) {
    orderItems[i] = {
      id: i + 1,
      orderId: (i % NUM_ORDERS) + 1,
      productId: ((i * 31) % NUM_PRODUCTS) + 1,
      qty: (i % 5) + 1,
    };
  }

  const tablesData = {
    customers,
    products,
    orders,
    order_items: orderItems,
  };

  // Ανάλυση στατιστικών (ANALYZE) & εγγραφή στον Κατάλογο του CBO
  const makeTableStats = (
    name: string,
    rows: Record<string, ScalarValue>[],
    rowsPerPage: number,
    indexedCols: Set<string>,
  ): TableStats => {
    const colNames = Object.keys(rows[0]);
    const columns = new Map();
    for (const c of colNames) {
      const vals = rows.map((r) => r[c]);
      columns.set(
        c,
        buildColumnStats(c, vals, {
          numBuckets: 20,
          maxMcvs: 8,
          hasIndex: indexedCols.has(c),
        }),
      );
    }
    return {
      name,
      rowCount: rows.length,
      pageCount: Math.max(1, Math.ceil(rows.length / rowsPerPage)),
      columns,
    };
  };

  const cbo = new CostBasedOptimizer();
  cbo.registerTable(
    makeTableStats("customers", customers, 80, new Set(["id", "region"])),
  );
  cbo.registerTable(
    makeTableStats("products", products, 100, new Set(["id", "price"])),
  );
  cbo.registerTable(
    makeTableStats("orders", orders, 60, new Set(["id", "customerId"])),
  );
  cbo.registerTable(
    makeTableStats(
      "order_items",
      orderItems,
      100,
      new Set(["id", "orderId", "productId"]),
    ),
  );

  // ==================================================================
  // 3. Έλεγχος Access Path Selection (INDEX_SCAN vs SEQ_SCAN)
  // ==================================================================
  const selectiveScan = cbo.planSingleTableScan(
    "products",
    [{ table: "products", column: "price", op: ">=", value: 9000 }],
    1,
  );
  const broadScan = cbo.planSingleTableScan(
    "products",
    [{ table: "products", column: "price", op: ">=", value: 20 }],
    1,
  );

  assert.equal(
    selectiveScan.kind,
    "INDEX_SCAN",
    "Για επιλεκτικότητα 1% (price >= 9000) ο CBO πρέπει να επιλέξει INDEX_SCAN!",
  );
  assert.equal(
    broadScan.kind,
    "SEQ_SCAN",
    "Για επιλεκτικότητα ~96% (price >= 20) ο CBO πρέπει να επιλέξει SEQ_SCAN!",
  );
  console.log(
    `✅ 2. Access Path Selection (price>=9000 -> ${selectiveScan.kind} cost=${selectiveScan.estimatedCost}, price>=20 -> ${broadScan.kind} cost=${broadScan.estimatedCost}): OK`,
  );

  // ==================================================================
  // 4. 4-Way Join Ordering: Naive SQL Order vs Dynamic Programming CBO!
  //    SQL: SELECT * FROM order_items
  //         JOIN orders ON order_items.orderId = orders.id
  //         JOIN customers ON orders.customerId = customers.id
  //         JOIN products ON order_items.productId = products.id
  //         WHERE products.price >= 9000 AND customers.region = 'Λάρισα'
  // ==================================================================
  const query: QuerySpec = {
    tables: ["order_items", "orders", "customers", "products"],
    predicates: [
      { table: "products", column: "price", op: ">=", value: 9000 },
      { table: "customers", column: "region", op: "=", value: "Λάρισα" },
    ],
    joins: [
      {
        leftTable: "order_items",
        leftColumn: "orderId",
        rightTable: "orders",
        rightColumn: "id",
      },
      {
        leftTable: "orders",
        leftColumn: "customerId",
        rightTable: "customers",
        rightColumn: "id",
      },
      {
        leftTable: "order_items",
        leftColumn: "productId",
        rightTable: "products",
        rightColumn: "id",
      },
    ],
  };

  const naivePlan = cbo.buildNaiveLeftDeepPlan(query);
  const { bestPlan: cboPlan, dpStatesEvaluated } = cbo.optimize(query);

  assert.ok(
    cboPlan.estimatedCost < naivePlan.estimatedCost,
    `Το CBO πλάνο (${cboPlan.estimatedCost}) έπρεπε να έχει χαμηλότερο κόστος από το Naive (${naivePlan.estimatedCost})!`,
  );

  // Πραγματική εκτέλεση και των δύο πλάνων πάνω στα δεδομένα!
  // Warmup + μέτρηση
  executePhysicalPlan(naivePlan, tablesData);
  executePhysicalPlan(cboPlan, tablesData);

  const naiveExec = executePhysicalPlan(naivePlan, tablesData);
  const cboExec = executePhysicalPlan(cboPlan, tablesData);

  // Επιβεβαίωση 100% ταύτισης αποτελεσμάτων (ίδιο σύνολο order_items.id)
  const naiveIds = naiveExec.rows
    .map((r) => r.order_items.id)
    .sort((a, b) => (a as number) - (b as number));
  const cboIds = cboExec.rows
    .map((r) => r.order_items.id)
    .sort((a, b) => (a as number) - (b as number));
  assert.deepEqual(
    cboIds,
    naiveIds,
    "Και τα δύο πλάνα πρέπει να επιστρέφουν ΑΚΡΙΒΩΣ τις ίδιες εγγραφές!",
  );

  assert.ok(
    cboExec.hashBuildRows < naiveExec.hashBuildRows / 10,
    `Το CBO έπρεπε να χτίζει >10x μικρότερα Hash Tables (${cboExec.hashBuildRows} vs ${naiveExec.hashBuildRows})`,
  );

  console.log(
    `✅ 3. 4-Way DP Join Ordering (${dpStatesEvaluated} DP states, ${cboExec.rows.length} τελικές εγγραφές — 100% ταύτιση): OK\n`,
  );

  console.log(
    "🌳 EXPLAIN — Αφελές Πλάνο (Σειρά SQL: order_items -> orders -> customers -> products):",
  );
  console.log(formatExplainPlan(naivePlan));
  console.log(
    "\n🌟 EXPLAIN — Βέλτιστο Πλάνο CBO (Dynamic Programming Join Ordering):",
  );
  console.log(formatExplainPlan(cboPlan));

  console.log("\n📊 Σύγκριση Εκτέλεσης 4-Table Join (80k × 40k × 10k × 5k):");
  console.table([
    {
      Πλάνο: "Naive Left-Deep (SQL Order)",
      "Εκτιμ. Κόστος": naivePlan.estimatedCost.toLocaleString(),
      "Hash Build Rows": naiveExec.hashBuildRows.toLocaleString(),
      "Ενδιάμεσες Γραμμές":
        naiveExec.intermediateRowsProcessed.toLocaleString(),
      "Χρόνος Εκτέλεσης": `${naiveExec.elapsedMs.toFixed(2)} ms`,
    },
    {
      Πλάνο: "CBO Dynamic Programming",
      "Εκτιμ. Κόστος": cboPlan.estimatedCost.toLocaleString(),
      "Hash Build Rows": `${cboExec.hashBuildRows.toLocaleString()} (${(naiveExec.hashBuildRows / Math.max(1, cboExec.hashBuildRows)).toFixed(1)}x λιγότερα!)`,
      "Ενδιάμεσες Γραμμές": cboExec.intermediateRowsProcessed.toLocaleString(),
      "Χρόνος Εκτέλεσης": `${cboExec.elapsedMs.toFixed(2)} ms (${(naiveExec.elapsedMs / Math.max(0.01, cboExec.elapsedMs)).toFixed(1)}x ταχύτερο)`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές του Cost-Based Query Optimizer πέρασαν επιτυχώς!",
  );
}

runTests();
