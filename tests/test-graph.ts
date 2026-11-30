// Ελέγχει:
// Ορθότητα CSR, BFS Shortest Path & K - Hop Reachability σε ελληνικό σιδηροδρομικό / οδικό γράφο με απομονωμένο νησί.
// Ακρίβεια PageRank & Διατήρηση Πιθανότητας($\sum P = 1.0$) σε κατευθυνόμενο γράφο με dangling authority node.
// Large - Scale Benchmark(100.000 κορυφές, 1.000.000 ακμές): Μνήμη και ταχύτητα Pure JS Adjacency List(number[][]) απέναντι σε Wasm CSR + SIMD f64x2 τόσο για BFS όσο και για 20 επαναλήψεις PageRank.

import assert from "node:assert/strict";
import { WasmCsrGraph } from "../host/wasm-graph.ts";

function measureMs(fn: () => void, runs = 15, warmup = 3): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

// Reference υλοποίηση BFS σε Pure JS Adjacency List
function jsBfsTraverseAll(adj: number[][], source: number): number {
  const V = adj.length;
  const visited = new Uint8Array(V);
  const queue = new Int32Array(V);
  visited[source] = 1;
  queue[0] = source;
  let head = 0;
  let tail = 1;

  while (head < tail) {
    const u = queue[head++];
    const neighbors = adj[u];
    for (let i = 0; i < neighbors.length; i++) {
      const v = neighbors[i];
      if (visited[v] === 0) {
        visited[v] = 1;
        queue[tail++] = v;
      }
    }
  }
  return tail;
}

// Reference υλοποίηση PageRank σε Pure JS Adjacency List
function jsPageRank(
  adj: number[][],
  damping: number,
  maxIter: number,
  tolerance: number,
): Float64Array {
  const V = adj.length;
  const invN = 1.0 / V;
  const ranks = new Float64Array(V).fill(invN);
  const next = new Float64Array(V);

  for (let iter = 0; iter < maxIter; iter++) {
    next.fill(0);
    let danglingSum = 0;

    for (let u = 0; u < V; u++) {
      const neighbors = adj[u];
      const deg = neighbors.length;
      if (deg === 0) {
        danglingSum += ranks[u];
      } else {
        const contrib = ranks[u] / deg;
        for (let i = 0; i < deg; i++) {
          next[neighbors[i]] += contrib;
        }
      }
    }

    const baseScore = (1.0 - damping + damping * danglingSum) * invN;
    let diff = 0;
    for (let v = 0; v < V; v++) {
      const newVal = baseScore + damping * next[v];
      diff += Math.abs(newVal - ranks[v]);
      ranks[v] = newVal;
    }
    if (diff < tolerance) break;
  }
  return ranks;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm CSR Graph Engine (BFS & SIMD PageRank)...\n",
  );

  // ==================================================================
  // 1. Έλεγχος Shortest Path (BFS) & K-Hop Reachability σε Οδικό Δίκτυο
  // ==================================================================
  const roadGraph = WasmCsrGraph.fromNamedEdges(
    [
      ["Αθήνα", "Θήβα"],
      ["Θήβα", "Λαμία"],
      ["Λαμία", "Λάρισα"],
      ["Λάρισα", "Θεσσαλονίκη"],
      ["Λάρισα", "Βόλος"],
      ["Λάρισα", "Τρίκαλα"],
      ["Τρίκαλα", "Ιωάννινα"],
      ["Αθήνα", "Κόρινθος"],
      ["Κόρινθος", "Πάτρα"],
      ["Πάτρα", "Ιωάννινα"], // Εναλλακτικό συντομότερο μονοπάτι Αθήνα -> Ιωάννινα (3 hops αντί 5!)
      ["Ηράκλειο", "Χανιά"], // Απομονωμένο νησί (Κρήτη)
    ],
    true, // Μη κατευθυνόμενος (αμφίδρομος) γράφος
  );

  const pathAthLar = roadGraph.shortestPathNamed("Αθήνα", "Λάρισα");
  assert.equal(pathAthLar.distance, 3);
  assert.deepEqual(pathAthLar.path, ["Αθήνα", "Θήβα", "Λαμία", "Λάρισα"]);

  const pathAthIoan = roadGraph.shortestPathNamed("Αθήνα", "Ιωάννινα");
  assert.equal(pathAthIoan.distance, 3);
  assert.deepEqual(pathAthIoan.path, [
    "Αθήνα",
    "Κόρινθος",
    "Πάτρα",
    "Ιωάννινα",
  ]);

  const unreachable = roadGraph.shortestPathNamed("Λάρισα", "Ηράκλειο");
  assert.equal(unreachable.distance, -1);
  assert.deepEqual(unreachable.path, []);

  const sameNode = roadGraph.shortestPathNamed("Λάρισα", "Λάρισα");
  assert.equal(sameNode.distance, 0);
  assert.deepEqual(sameNode.path, ["Λάρισα"]);

  console.log(
    `✅ 1. CSR BFS Shortest Path (${pathAthLar.path.join(" -> ")}, hops=${pathAthLar.distance}): OK`,
  );

  // ==================================================================
  // 2. Έλεγχος PageRank (Authority Graph + Dangling Sink Node)
  // ==================================================================
  const citationGraph = WasmCsrGraph.fromNamedEdges([
    ["Blog-A", "Paper-LSM"],
    ["Blog-B", "Paper-LSM"],
    ["Blog-C", "Paper-LSM"],
    ["Blog-A", "Blog-B"],
    ["Paper-LSM", "Dynamo-Paper"], // Όλοι οδηγούν έμμεσα στο Dynamo-Paper!
    ["Paper-Raft", "Dynamo-Paper"],
    // Σημείωση: Το "Dynamo-Paper" είναι Dangling Sink (0 εξερχόμενες ακμές)!
  ]);

  const { ranks, iterations } = citationGraph.pageRank(0.85, 100, 1e-9);
  const probSum = ranks.reduce((a, b) => a + b, 0);
  assert.ok(
    Math.abs(probSum - 1.0) < 1e-9,
    `Το άθροισμα πιθανοτήτων PageRank πρέπει να είναι 1.0 (βρέθηκε ${probSum})`,
  );

  const topNodes = citationGraph.topKPageRank(3, 0.85, 100, 1e-9);
  assert.equal(
    topNodes[0].name,
    "Dynamo-Paper",
    "Ο κεντρικός κόμβος αναφοράς πρέπει να είναι #1!",
  );
  assert.equal(
    topNodes[1].name,
    "Paper-LSM",
    "Το Paper-LSM με 3 εισερχόμενες αναφορές πρέπει να είναι #2!",
  );
  console.log(
    `✅ 2. SIMD PageRank & Dangling Mass Conservation (Σ=${probSum.toFixed(6)}, #1=${topNodes[0].name} [${topNodes[0].score.toFixed(4)}], iters=${iterations}): OK`,
  );

  // ==================================================================
  // 3. LARGE-SCALE BENCHMARK: 100,000 Κορυφές & 1,000,000 Ακμές
  // ==================================================================
  const V = 100_000;
  const E = 1_000_000;

  const srcEdges = new Int32Array(E);
  const dstEdges = new Int32Array(E);
  const jsAdj: number[][] = Array.from({ length: V }, () => []);

  // Ντετερμινιστικός γράφος με hubs (power-law-like) + τυχαίες συνδέσεις
  let seed = 424242;
  const nextU32 = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };

  for (let e = 0; e < E; e++) {
    const u = nextU32() % V;
    // 30% των ακμών κατευθύνονται σε 1.000 δημοφιλείς "hub" κόμβους!
    const v = e % 10 < 3 ? nextU32() % 1_000 : nextU32() % V;
    srcEdges[e] = u;
    dstEdges[e] = v;
    jsAdj[u].push(v);
  }

  const tBuild0 = performance.now();
  const largeGraph = WasmCsrGraph.fromEdges(V, srcEdges, dstEdges);
  const buildMs = performance.now() - tBuild0;

  // Διασταύρωση 100% ταύτισης με τις Pure JS reference υλοποιήσεις!
  const jsVisited = jsBfsTraverseAll(jsAdj, 0);
  const wasmVisited = largeGraph.bfsTraverseAll(0);
  assert.equal(
    wasmVisited,
    jsVisited,
    "Το Wasm BFS πρέπει να επισκεφθεί ακριβώς τους ίδιους κόμβους με το JS BFS!",
  );

  // Έλεγχος 2-Hop και 3-Hop γειτονιάς
  const hops2 = largeGraph.kHopCount(0, 2);
  const hops3 = largeGraph.kHopCount(0, 3);
  assert.ok(hops3 >= hops2 && hops2 > 0);

  // Διασταύρωση 100% αριθμητικής ταύτισης PageRank (20 επαναλήψεις)
  const jsPr = jsPageRank(jsAdj, 0.85, 20, 0.0); // tolerance=0 -> ακριβώς 20 επαναλήψεις
  const wasmPr = largeGraph.pageRank(0.85, 20, 0.0).ranks;

  let maxDiff = 0;
  for (let i = 0; i < V; i++) {
    const d = Math.abs(jsPr[i] - wasmPr[i]);
    if (d > maxDiff) maxDiff = d;
  }
  assert.ok(maxDiff < 1e-12, `Αριθμητική απόκλιση PageRank: ${maxDiff}`);
  console.log(
    `✅ 3. Επαλήθευση σε 100k κορυφές / 1M ακμές (CSR Build: ${buildMs.toFixed(1)} ms, Visited: ${wasmVisited.toLocaleString()}, Max PR Diff: ${maxDiff.toExponential(2)}): OK`,
  );

  // Μετρήσεις ταχύτητας
  let sink = 0;
  const msJsBfs = measureMs(
    () => {
      sink += jsBfsTraverseAll(jsAdj, 0);
    },
    15,
    3,
  );

  const msWasmBfs = measureMs(
    () => {
      sink += largeGraph.bfsTraverseAll(0);
    },
    20,
    4,
  );

  const msJsPr = measureMs(
    () => {
      const r = jsPageRank(jsAdj, 0.85, 20, 0.0);
      sink += r[0];
    },
    8,
    2,
  );

  const msWasmPr = measureMs(
    () => {
      const r = largeGraph.pageRank(0.85, 20, 0.0);
      sink += r.ranks[0];
    },
    12,
    3,
  );

  if (sink === -999999) console.log(sink);

  // Εκτίμηση μνήμης JS Adjacency List: 100k V8 Array headers (~64B) + 1M SMI elements (8B)
  const approxJsBytes = V * 64 + E * 8;
  const csrBytes = largeGraph.csrByteSize();

  console.log(
    `\n📊 Πίνακας 1: Σύγκριση Μνήμης Γράφου (${V.toLocaleString()} κορυφές, ${E.toLocaleString()} ακμές):`,
  );
  console.table([
    {
      Αναπαράσταση: "JS Adjacency List (Array<number[]>)",
      Μνήμη: `~${(approxJsBytes / (1024 * 1024)).toFixed(2)} MB (100,000 V8 Heap Arrays)`,
      "Cache Locality": "Χαμηλή (Pointer Chasing)",
    },
    {
      Αναπαράσταση: "Wasm CSR (rowOffsets + colIndices)",
      Μνήμη: `${(csrBytes / (1024 * 1024)).toFixed(2)} MB (${(approxJsBytes / csrBytes).toFixed(1)}x μικρότερο!)`,
      "Cache Locality": "Μέγιστη (2 Συνεχόμενα Int32 Buffers)",
    },
  ]);

  console.log(
    "⚡ Πίνακας 2: Ταχύτητα Αλγορίθμων Γράφων (100k Vertices / 1M Edges):",
  );
  console.table([
    {
      Αλγόριθμος: "Full Graph BFS Traversal (1M edges)",
      "Pure JS (number[][])": `${msJsBfs.toFixed(2)} ms`,
      "Wasm CSR + SIMD": `${msWasmBfs.toFixed(2)} ms`,
      Speedup: `${(msJsBfs / msWasmBfs).toFixed(1)}x`,
    },
    {
      Αλγόριθμος: "PageRank (20 iterations = 20M edge traversals)",
      "Pure JS (number[][])": `${msJsPr.toFixed(2)} ms`,
      "Wasm CSR + SIMD f64x2": `${msWasmPr.toFixed(2)} ms`,
      Speedup: `${(msJsPr / msWasmPr).toFixed(1)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές του Wasm CSR Graph Engine πέρασαν επιτυχώς!",
  );
}

runTests();
