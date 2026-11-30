// Συγκρίνει: 4.096 Edge Nodes PN - Counter: Pure JS PNCounter
// (Map ανά κόμβο) εναντίον WasmSimdPNCounter(i32x4.max_s).
// 300.000 Tombstones(Collaborative Document Deletions):
// Pure JS Set με string tags("actor1:0", "actor1:1", ...)
// εναντίον WasmRleTombstoneSet, μετρώντας τόσο ταχύτητα merge() όσο και κατανάλωση μνήμης.

import assert from "node:assert/strict";
import { PNCounter } from "../host/crdt.ts";
import {
  initWasmCrdtArena,
  WasmSimdPNCounter,
  WasmRleTombstoneSet,
} from "../host/wasm-crdt.ts";

function measureSync(fn: () => void, runs = 20, warmup = 5): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Large-Scale Wasm CRDTs (Automerge/Loro style)...\n",
  );

  initWasmCrdtArena(8 * 1024 * 1024);

  // ==================================================================
  // 1. SIMD PN-Counter σε 4.096 Edge Nodes
  // ==================================================================
  const NUM_NODES = 4096;

  // Α) Pure JS PNCounter (από το host/crdt.ts)
  const jsCounterA = new PNCounter("node-0");
  const jsCounterB = new PNCounter("node-1");

  // Β) Wasm SIMD PNCounter
  const wasmCounterA = new WasmSimdPNCounter(0, NUM_NODES);
  const wasmCounterB = new WasmSimdPNCounter(1, NUM_NODES);

  for (let i = 0; i < NUM_NODES; i++) {
    const id = `node-${i}`;
    const incA = (i * 7) % 100;
    const decA = (i * 3) % 40;
    const incB = (i * 11) % 100;
    const decB = (i * 5) % 40;

    // Ενημέρωση εσωτερικής κατάστασης των 4.096 κόμβων
    const tmpA = new PNCounter(id);
    tmpA.increment(incA);
    tmpA.decrement(decA);
    jsCounterA.merge(tmpA);

    const tmpB = new PNCounter(id);
    tmpB.increment(incB);
    tmpB.decrement(decB);
    jsCounterB.merge(tmpB);

    wasmCounterA.addAtNode(i, incA, decA);
    wasmCounterB.addAtNode(i, incB, decB);
  }

  jsCounterA.merge(jsCounterB);
  wasmCounterA.merge(wasmCounterB);

  assert.equal(
    wasmCounterA.value(),
    jsCounterA.value(),
    "Το Wasm SIMD PN-Counter πρέπει να δίνει 100% το ίδιο άθροισμα με το JS PNCounter!",
  );
  console.log(
    `✅ 1. Ορθότητα Wasm SIMD PN-Counter σε ${NUM_NODES} κόμβους (value = ${wasmCounterA.value()}): OK`,
  );

  // Benchmark 100 Gossip Merges (4.096 counters ανά merge)
  const msJsPn = measureSync(
    () => {
      for (let r = 0; r < 100; r++) {
        jsCounterA.merge(jsCounterB);
      }
    },
    10,
    2,
  );

  const msWasmPn = measureSync(
    () => {
      for (let r = 0; r < 100; r++) {
        wasmCounterA.merge(wasmCounterB);
      }
    },
    10,
    2,
  );

  console.log(
    `\n⚡ Benchmark 1: 100x PN-Counter Merges (${NUM_NODES.toLocaleString()} Edge Nodes):`,
  );
  console.table([
    {
      Implementation: "Pure JS PNCounter (Map<nodeId, number>)",
      "Χρόνος 100 Merges (ms)": Number(msJsPn.toFixed(3)),
      "Μνήμη ανά Replica": "~380 KB (JS Map + Strings)",
      Speedup: "1.0x",
    },
    {
      Implementation: "Wasm SIMD PNCounter (i32x4.max_s Zero-Copy)",
      "Χρόνος 100 Merges (ms)": Number(msWasmPn.toFixed(3)),
      "Μνήμη ανά Replica": `${(wasmCounterA.byteSize() / 1024).toFixed(1)} KB (Flat Int32)`,
      Speedup: `${(msJsPn / msWasmPn).toFixed(1)}x`,
    },
  ]);

  // ==================================================================
  // 2. Collaborative Editing Tombstones: 300.000 διαγραφές (JS Set vs Wasm RLE)
  //    Προσομοίωση 300 editing blocks των 1.000 χαρακτήρων με επικαλύψεις!
  // ==================================================================
  const BLOCKS = 300;
  const BLOCK_LEN = 1_000;

  const jsTombstonesA = new Set<string>();
  const jsTombstonesB = new Set<string>();

  const scratch = WasmRleTombstoneSet.createScratch(4096);
  const rleA = new WasmRleTombstoneSet(4096, scratch);
  const rleB = new WasmRleTombstoneSet(4096, scratch);

  // Replica A: διαγράφει ζυγά blocks [0..1000), [2000..3000), ...
  // Replica B: διαγράφει μονά blocks [1000..2000), [3000..4000), ... (ώστε στο merge να ενωθούν!)
  //            + μερικά διάσπαρτα blocks με κενά
  for (let b = 0; b < BLOCKS; b++) {
    const start = b * (BLOCK_LEN + (b % 5 === 0 ? 50 : 0)); // Μικρά κενά κάθε 5 blocks
    if (b % 2 === 0) {
      for (let k = 0; k < BLOCK_LEN; k++)
        jsTombstonesA.add(`actor1:${start + k}`);
      // Προσθήκη στοιχείων ένα-ένα για να δοκιμαστεί και το O(1) RLE coalescing!
      for (let k = 0; k < BLOCK_LEN; k++) rleA.add(start + k);
    } else {
      for (let k = 0; k < BLOCK_LEN; k++)
        jsTombstonesB.add(`actor1:${start + k}`);
      rleB.addRange(start, BLOCK_LEN);
    }
  }

  // Επαλήθευση merge + σύμπτυξης γειτονικών διαστημάτων
  const rleMergedTest = new WasmRleTombstoneSet(4096, scratch);
  rleMergedTest.merge(rleA);
  rleMergedTest.merge(rleB);
  rleMergedTest.merge(rleA); // Idempotency check!

  const jsMergedTest = new Set<string>(jsTombstonesA);
  for (const tag of jsTombstonesB) jsMergedTest.add(tag);

  assert.equal(
    rleMergedTest.cardinality(),
    jsMergedTest.size,
    "Το πλήθος των tombstones μετά το RLE merge πρέπει να ταυτίζεται 100% με το JS Set!",
  );

  // Δειγματοληπτικός έλεγχος membership (has) σε 5.000 σημεία (εντός και εκτός κενών)
  for (let probe = 0; probe < 310_000; probe += 61) {
    assert.equal(
      rleMergedTest.has(probe),
      jsMergedTest.has(`actor1:${probe}`),
      `Ασυμφωνία membership στο seq=${probe}`,
    );
  }

  console.log(
    `✅ 2. Ορθότητα Wasm RLE Tombstones (${rleMergedTest.cardinality().toLocaleString()} tombstones συμπιέστηκαν σε μόλις ${rleMergedTest.runCount} RLE runs!): OK`,
  );

  // Benchmark Merge 300.000 Tombstones: JS Set Union vs Wasm RLE Two-Pointer Merge
  const msJsSetMerge = measureSync(
    () => {
      const merged = new Set<string>(jsTombstonesA);
      for (const tag of jsTombstonesB) merged.add(tag);
    },
    5,
    1,
  );

  const rleTarget = new WasmRleTombstoneSet(4096, scratch);
  const msWasmRleMerge = measureSync(
    () => {
      // Επαναφορά στο rleA και ένωση με rleB
      (rleTarget as any)._runCount = 0;
      rleTarget.merge(rleA);
      rleTarget.merge(rleB);
    },
    50,
    5,
  );

  const approxJsBytes = jsMergedTest.size * 64; // ~64 bytes/entry (V8 string + Set bucket overhead)
  const wasmActiveBytes = rleMergedTest.activeBytes();

  console.log(
    `\n⚡ Benchmark 2: Merge ${jsMergedTest.size.toLocaleString()} Tombstones (Collaborative Doc):`,
  );
  console.table([
    {
      Implementation: "Naive JS OR-Set Tombstones (Set<string>)",
      "Χρόνος Merge (ms)": Number(msJsSetMerge.toFixed(3)),
      "Μνήμη Tombstones": `~${(approxJsBytes / (1024 * 1024)).toFixed(1)} MB`,
      "RLE Runs": "300,000 entries",
      Speedup: "1.0x",
    },
    {
      Implementation: "Wasm RLE Tombstone Set (Automerge/Loro style)",
      "Χρόνος Merge (ms)": Number(msWasmRleMerge.toFixed(4)),
      "Μνήμη Tombstones": `${wasmActiveBytes} Bytes (${(approxJsBytes / wasmActiveBytes).toFixed(0)}x μικρότερο!)`,
      "RLE Runs": `${rleMergedTest.runCount} runs`,
      Speedup: `${(msJsSetMerge / msWasmRleMerge).toFixed(0)}x`,
    },
  ]);

  console.log("\n🎉 Όλες οι δοκιμές Large-Scale Wasm CRDTs πέρασαν επιτυχώς!");
}

runTests();
