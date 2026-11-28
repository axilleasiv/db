// Επειδή μια πραγματική Slotted Page χωράει όσα κλειδιά χωράνε στα 4096 bytes
//   (και όχι τεχνητό όριο maxKeys = 6), στο test βάζουμε 600 εγγραφές με
// payload ~120 bytes ώστε να προκληθούν δεκάδες πραγματικά 4KB Page Splits
//   (ύψος 3 επίπεδα), και στο τέλος μετράμε 10.000 Point Lookups απέναντι
// στο Pure TS BPlusTree(με μεγάλο maxKeys = 28 ώστε και τα δύο να γεμίζουν
// πραγματικά τις 4KB σελίδες τους δίκαια!):

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { WasmBPlusTree } from "../host/wasm-bptree.ts";
import { BPlusTree } from "../host/bptree.ts";

const TEST_DIR = "wasm-bptree-test-data";
const WASM_FILE = `${TEST_DIR}/wasm.bpt`;
const JS_FILE = `${TEST_DIR}/js.bpt`;

function makeKey(n: number): string {
  return `account:${String(n).padStart(6, "0")}`;
}

function makeVal(n: number): string {
  return `payload-${n}-${"x".repeat(100)}`; // ~115 bytes ανά τιμή -> ~28 εγγραφές ανά 4KB σελίδα!
}

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmark: Wasm Slotted Page B+ Tree (Zero-Copy 4KB)...\n",
  );

  // ------------------------------------------------------------------
  // 1. Ορθότητα: 600 εγγραφές, πραγματικά 4KB Splits, Updates & Evictions
  // ------------------------------------------------------------------
  const TOTAL = 600;
  // Δίνουμε μόλις 12 frames (48KB RAM) για ~25-30 σελίδες -> συνεχές Zero-Copy LRU Eviction!
  const wasmTree = new WasmBPlusTree(WASM_FILE, 12);
  await wasmTree.init();

  for (let i = 0; i < TOTAL; i++) {
    const shuffled = (i * 173) % TOTAL;
    await wasmTree.set(makeKey(shuffled), makeVal(shuffled));
  }

  // Update με μεγαλύτερη τιμή (δοκιμάζει και το in-page compaction!)
  await wasmTree.set(makeKey(42), "updated-42-" + "Z".repeat(140));

  const info = await wasmTree.getTreeInfo();
  console.log("Δομή Wasm Slotted B+ Tree:", info);
  console.log("Buffer Pool Evictions:", wasmTree.pool.evictions);

  assert.ok(
    info.totalPages >= 20,
    "Έπρεπε να έχουν δημιουργηθεί >= 20 Slotted Pages των 4KB",
  );
  assert.ok(
    info.height >= 2,
    "Το δέντρο έπρεπε να έχει κάνει τουλάχιστον 1 επίπεδο split",
  );
  assert.ok(
    wasmTree.pool.evictions > 50,
    "Έπρεπε να έχουν γίνει δεκάδες Zero-Copy evictions",
  );

  for (let i = 0; i < TOTAL; i++) {
    const actual = await wasmTree.get(makeKey(i));
    const expected = i === 42 ? "updated-42-" + "Z".repeat(140) : makeVal(i);
    assert.equal(actual, expected, `Αναντιστοιχία στο κλειδί ${makeKey(i)}`);
  }
  assert.equal(await wasmTree.get("account:999999"), null);
  console.log(
    "✅ 1. Slotted Page Binary Search, Splits, Compaction & Zero-Copy I/O: OK",
  );

  // ------------------------------------------------------------------
  // 2. Range Scan & Disk Persistence
  // ------------------------------------------------------------------
  const scan = await wasmTree.rangeScan(makeKey(100), makeKey(124));
  assert.equal(scan.length, 25);
  assert.equal(scan[0][0], makeKey(100));
  assert.equal(scan[24][0], makeKey(124));
  console.log("✅ 2. Range Scan πάνω στις Slotted Leaf Pages: OK");

  await wasmTree.close();

  const reopened = new WasmBPlusTree(WASM_FILE, 64);
  await reopened.init();
  assert.equal(
    await reopened.get(makeKey(42)),
    "updated-42-" + "Z".repeat(140),
  );
  assert.equal(await reopened.get(makeKey(599)), makeVal(599));
  console.log("✅ 3. Disk Persistence & Reopen επαλήθευση: OK");

  // ------------------------------------------------------------------
  // 3. Benchmark: Pure TS B+ Tree (decodeNode) vs Wasm Slotted Pages
  //    (Και τα δύο με 64 frames ώστε όλες οι σελίδες να χωράνε στο Buffer Pool
  //     και να μετρήσουμε καθαρά την ταχύτητα της CPU + Memory Layout!)
  // ------------------------------------------------------------------
  const jsTree = new BPlusTree(JS_FILE, 26, 64); // ~26 κλειδιά ανά 4KB σελίδα (ίδιο fanout)
  await jsTree.init();
  for (let i = 0; i < TOTAL; i++) {
    await jsTree.set(makeKey(i), makeVal(i));
  }

  // Προθέρμανση (Warmup) και των δύο Buffer Pools
  for (let i = 0; i < TOTAL; i++) {
    await jsTree.get(makeKey(i));
    await reopened.get(makeKey(i));
  }

  const LOOKUPS = 10_000;

  const t0Js = performance.now();
  for (let i = 0; i < LOOKUPS; i++) {
    await jsTree.get(makeKey(i % TOTAL));
  }
  const msJs = performance.now() - t0Js;

  const t0Wasm = performance.now();
  for (let i = 0; i < LOOKUPS; i++) {
    await reopened.get(makeKey(i % TOTAL));
  }
  const msWasm = performance.now() - t0Wasm;

  console.log(
    `\n⚡ Benchmark (${LOOKUPS.toLocaleString()} Point Lookups σε 4KB Pages):`,
  );
  console.table([
    {
      Engine: "Pure TS B+ Tree (decodeNode σε κάθε κόμβο)",
      "Χρόνος (ms)": Number(msJs.toFixed(2)),
      Speedup: "1.00x",
    },
    {
      Engine: "Wasm Zero-Copy Slotted Pages (Binary Search)",
      "Χρόνος (ms)": Number(msWasm.toFixed(2)),
      Speedup: `${(msJs / msWasm).toFixed(2)}x`,
    },
  ]);

  await jsTree.close();
  await reopened.close();
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές του Wasm Slotted B+ Tree πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
