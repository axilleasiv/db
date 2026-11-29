// Επαληθεύει πρώτα 100 % αριθμητική ταύτιση ανάμεσα στο Volcano Query Engine
// (MemoryScan $\rightarrow$ Filter $\rightarrow$ HashJoin $\rightarrow$ HashAggregate)
// και το Wasm Vectorized Engine, και έπειτα μετρά τον χρόνο εκτέλεσης
// σε 500.000 παραγγελίες × 10.000 χρήστες:

import assert from "node:assert/strict";
import {
  MemoryScan,
  Filter,
  HashJoin,
  HashAggregate,
  QueryExecutor,
  type Row,
} from "../host/query.ts";
import { WasmVectorizedEngine } from "../host/vectorized-query.ts";

function measureAsync(
  fn: () => Promise<void>,
  runs = 5,
  warmup = 1,
): Promise<number> {
  return (async () => {
    for (let i = 0; i < warmup; i++) await fn();
    const start = performance.now();
    for (let i = 0; i < runs; i++) await fn();
    return (performance.now() - start) / runs;
  })();
}

function measureSync(fn: () => void, runs = 10, warmup = 2): number {
  for (let i = 0; i < warmup; i++) fn();
  const start = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - start) / runs;
}

async function runBenchmark() {
  const USER_COUNT = 10_000;
  const ORDER_COUNT = 500_000;
  const CITY_COUNT = 10;
  const MIN_AMOUNT = 250;

  console.log(
    `📦 Προετοιμασία ${ORDER_COUNT.toLocaleString()} παραγγελιών & ${USER_COUNT.toLocaleString()} χρηστών (${CITY_COUNT} πόλεις)...\n`,
  );

  // 1. Row-oriented δεδομένα για το Volcano Iterator Engine
  const userRows: Row[] = new Array(USER_COUNT);
  const orderRows: Row[] = new Array(ORDER_COUNT);

  // 2. Columnar δεδομένα απευθείας στη μνήμη του Wasm Vectorized Engine
  const vecEngine = new WasmVectorizedEngine(
    USER_COUNT,
    ORDER_COUNT,
    CITY_COUNT,
  );

  for (let u = 0; u < USER_COUNT; u++) {
    const userId = u + 1;
    const cityId = u % CITY_COUNT;
    userRows[u] = { userId, cityId };

    vecEngine.buildKeysView[u] = userId;
    vecEngine.buildValsView[u] = cityId;
  }

  for (let o = 0; o < ORDER_COUNT; o++) {
    const userId = ((o * 7) % USER_COUNT) + 1;
    const amount = (o % 500) + 1; // 1 .. 500
    orderRows[o] = { orderId: o + 1, userId, amount };

    vecEngine.probeKeysView[o] = userId;
    vecEngine.probeAmountsView[o] = amount;
  }

  // ==================================================================
  // Α. Volcano Iterator Model (Tuple-at-a-Time AsyncGenerators)
  // ==================================================================
  const runVolcano = async () => {
    const plan = new HashAggregate(
      new HashJoin(
        new MemoryScan("users", userRows),
        new Filter(
          new MemoryScan("orders", orderRows),
          `amount >= ${MIN_AMOUNT}`,
          (r) => Number(r.amount) >= MIN_AMOUNT,
        ),
        "userId",
        "userId",
        (u, o) => ({ cityId: u.cityId, amount: o.amount }),
      ),
      "cityId",
      "amount",
    );
    return QueryExecutor.run(plan);
  };

  // ==================================================================
  // Β. Wasm Vectorized Columnar Engine (Selection Vectors + Wasm HashJoin)
  // ==================================================================
  const runVectorized = () =>
    vecEngine.runJoinGroupBy(USER_COUNT, ORDER_COUNT, MIN_AMOUNT);

  // 1. Επαλήθευση 100% ορθότητας ανάμεσα στις δύο μηχανές
  const volcanoRes = await runVolcano();
  const vecRes = runVectorized();

  const volcanoSorted = volcanoRes.rows
    .map((r) => ({
      cityId: Number(r.cityId),
      count: Number(r.count),
      totalAmount: Number(r.total_amount),
    }))
    .sort((a, b) => a.cityId - b.cityId);

  const vecSorted = [...vecRes].sort((a, b) => a.cityId - b.cityId);

  assert.deepEqual(
    vecSorted,
    volcanoSorted,
    "Τα αποτελέσματα του Wasm Vectorized Engine πρέπει να ταυτίζονται 100% με το Volcano Engine!",
  );
  console.log(
    "✅ Ορθότητα (100% ταύτιση GROUP BY cityId, COUNT, SUM(amount) σε 500k γραμμές): OK\n",
  );
  console.table(vecSorted.slice(0, 5));

  // 2. Σύγκριση Ταχύτητας (Volcano AsyncGenerators vs Wasm Vectorized Columnar)
  const msVolcano = await measureAsync(
    async () => {
      await runVolcano();
    },
    5,
    1,
  );

  const msVectorized = measureSync(
    () => {
      runVectorized();
    },
    15,
    3,
  );

  console.log(
    `\n⚡ Benchmark Query Execution (${ORDER_COUNT.toLocaleString()} orders ⋈ ${USER_COUNT.toLocaleString()} users):`,
  );
  console.table([
    {
      Architecture: "Volcano Tuple-at-a-Time (JS AsyncGenerators + Map)",
      "Μέσος Χρόνος (ms)": Number(msVolcano.toFixed(2)),
      Speedup: "1.00x",
    },
    {
      Architecture:
        "Wasm Vectorized Columnar (Selection Vector + Open-Addr HT)",
      "Μέσος Χρόνος (ms)": Number(msVectorized.toFixed(2)),
      Speedup: `${(msVolcano / msVectorized).toFixed(2)}x`,
    },
  ]);
}

runBenchmark().catch((err) => {
  console.error("\n❌ Αποτυχία benchmark:", err);
  process.exit(1);
});
