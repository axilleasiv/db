import assert from "node:assert/strict";
import { VectorClock, DynamoVCCluster } from "../host/vector-clock.ts";

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών Vector Clocks & Conflict Detection (Siblings)...\n",
  );

  // ==================================================================
  // 1. Βασικές πράξεις VectorClock (increment, compare, merge)
  // ==================================================================
  const c0 = new VectorClock();
  const c1 = c0.increment("node-A"); // {node-A: 1}
  const c2 = c1.increment("node-A"); // {node-A: 2}
  const c3 = c1.increment("node-B"); // {node-A: 1, node-B: 1}

  assert.equal(c1.compare(c2), "BEFORE");
  assert.equal(c2.compare(c1), "AFTER");
  assert.equal(c2.compare(c2.clone()), "EQUAL");
  assert.equal(
    c2.compare(c3),
    "CONCURRENT",
    "c2={A:2} και c3={A:1, B:1} είναι concurrent!",
  );

  const merged = c2.merge(c3); // {node-A: 2, node-B: 1}
  assert.deepEqual(merged.toRecord(), { "node-A": 2, "node-B": 1 });
  assert.equal(c2.compare(merged), "BEFORE");
  assert.equal(c3.compare(merged), "BEFORE");
  console.log(
    "✅ 1. VectorClock math (BEFORE / AFTER / EQUAL / CONCURRENT / merge): OK",
  );

  // ==================================================================
  // 2. Κανονική αιτιακή ενημέρωση (χωρίς partition -> 0 conflicts)
  // ==================================================================
  const cluster = new DynamoVCCluster<string[]>(["node-A", "node-B", "node-C"]);

  const v1 = cluster.write("node-A", "cart:42", ["Ψωμί"]);
  const v2 = cluster.write("node-B", "cart:42", ["Ψωμί", "Τυρί"], v1.clock);

  const readNormal = cluster.read("node-C", "cart:42");
  assert.equal(
    readNormal.siblings.length,
    1,
    "Δεν πρέπει να υπάρχουν siblings σε αιτιακή ενημέρωση",
  );
  assert.deepEqual(readNormal.siblings[0].value, ["Ψωμί", "Τυρί"]);
  console.log(
    `✅ 2. Causal Update (1 έκδοση, clock=${v2.clock.toString()}): OK`,
  );

  // ==================================================================
  // 3. Network Partition -> Ταυτόχρονες εγγραφές -> Siblings -> Client Merge!
  // ==================================================================
  // Κόβουμε την επικοινωνία ανάμεσα σε node-A και node-B
  cluster.partition("node-A", "node-B");
  cluster.partition("node-A", "node-C");

  // Χρήστης από κινητό (γράφει στον node-A βασισμένος στο v2.clock)
  const branchA = cluster.write(
    "node-A",
    "cart:42",
    ["Ψωμί", "Τυρί", "Αυγά"],
    v2.clock,
  );
  // Ίδιος χρήστης από laptop (γράφει στον node-B βασισμένος επίσης στο v2.clock!)
  const branchB = cluster.write(
    "node-B",
    "cart:42",
    ["Ψωμί", "Τυρί", "Γάλα"],
    v2.clock,
  );

  assert.equal(branchA.clock.compare(branchB.clock), "CONCURRENT");

  // Το δίκτυο επανέρχεται (Partition Heals)
  cluster.healAll();

  const conflictRead = cluster.read("node-C", "cart:42");
  assert.equal(
    conflictRead.siblings.length,
    2,
    "Μετά το partition, το read πρέπει να εντοπίσει 2 concurrent siblings!",
  );

  console.log(
    "\n⚠️  Εντοπίστηκε Conflict (2 Siblings μετά το Network Partition):",
  );
  console.table(
    conflictRead.siblings.map((s, i) => ({
      Sibling: `#${i + 1}`,
      Cart: s.value.join(", "),
      VectorClock: s.clock.toString(),
    })),
  );

  // Επίλυση σύγκρουσης από τον Client (ένωση των 2 καλαθιών + mergedClock!)
  const unionItems = Array.from(
    new Set(conflictRead.siblings.flatMap((s) => s.value)),
  );
  const resolved = cluster.write(
    "node-C",
    "cart:42",
    unionItems,
    conflictRead.mergedClock,
  );

  // Μετά το resolution, όλοι οι κόμβοι έχουν πλέον 1 ενιαία έκδοση
  const finalRead = cluster.read("node-A", "cart:42");
  assert.equal(
    finalRead.siblings.length,
    1,
    "Μετά το client merge πρέπει να μείνει μόνο 1 έκδοση!",
  );
  assert.deepEqual(finalRead.siblings[0].value, [
    "Ψωμί",
    "Τυρί",
    "Αυγά",
    "Γάλα",
  ]);
  console.log(
    `✅ 3. Conflict Resolution & Read-Repair (1 έκδοση: [${finalRead.siblings[0].value.join(", ")}], clock=${resolved.clock.toString()}): OK`,
  );

  console.log("\n🎉 Όλες οι δοκιμές Vector Clocks πέρασαν επιτυχώς!");
}

runTests();
