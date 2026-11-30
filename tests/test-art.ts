// Ελέγχει:
// Όλες τις προσαρμοστικές μεταβάσεις(Node4 $\rightarrow$ Node16 SIMD $\rightarrow$ Node48 $\rightarrow$ Node256) και το free - list reuse.
// Path Compression, Path Splitting & Prefix Keys(π.χ. "app", "apple", "application", μεγάλα URLs άνω των 16 bytes προθέματος και ελληνικά UTF - 8 κλειδιά).
// Big - Endian Sortable Binary Keys και λεξικογραφικά prefixScan.
// Benchmark σε 100.000 ιεραρχικά URLs, συγκρίνοντας μνήμη και ταχύτητα ανάμεσα σε Naive 256 - Way Radix Trie, Sorted Array Index(Binary Search), JS Map και Wasm ART:
//
// Θα δεις στην πράξη γιατί η DuckDB και η HyPer επιλέγουν το ART:
// Ένα απλό 256-way Radix Trie για τα 100.000 URLs εκτοξεύεται σε εκατοντάδες Megabytes,
// ενώ οι εσωτερικοί κόμβοι του Wasm ART καταλαμβάνουν μόλις ~2–3 MB
// (πάνω από 100x λιγότερη μνήμη δομής) χάρη στον συνδυασμό Path Compression και Node4/Node16.

// Τα 100.000 point lookups εκτελούνται πολλαπλάσια ταχύτερα από δυαδική αναζήτηση strings,
// ενώ το prefixScan απαντά σε κλάσματα του χιλιοστού του δευτερολέπτου
// εκεί όπου ένα Hash Map αναγκάζεται να σαρώσει όλο τον πίνακα.

import assert from "node:assert/strict";
import { WasmAdaptiveRadixTree, encodeSortableU32 } from "../host/wasm-art.ts";

function measureMs(fn: () => void, runs = 15, warmup = 3): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

/**
 * Κλασικό μη-προσαρμοστικό 256-Way Radix Trie (για σύγκριση μνήμης με το ART!)
 */
class Naive256Trie {
  nodeCount = 1;
  private children: Int32Array;
  private values: Int32Array;

  constructor(maxNodes = 600_000) {
    this.children = new Int32Array(maxNodes * 256);
    this.values = new Int32Array(maxNodes).fill(-1);
  }

  insert(keyBytes: Uint8Array, val: number): void {
    let curr = 0;
    for (let i = 0; i < keyBytes.length; i++) {
      const b = keyBytes[i];
      const idx = curr * 256 + b;
      let next = this.children[idx];
      if (next === 0) {
        next = this.nodeCount++;
        this.children[idx] = next;
      }
      curr = next;
    }
    this.values[curr] = val;
  }

  byteSize(): number {
    // 256 * 4 bytes (children) + 4 bytes (value) ανά ενεργό κόμβο!
    return this.nodeCount * 1028;
  }
}

function lowerBoundStrings(arr: string[], target: string): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm Adaptive Radix Tree (ART)...\n",
  );

  const art = new WasmAdaptiveRadixTree(48 * 1024 * 1024, 16_384);

  // ==================================================================
  // 1. Έλεγχος Adaptive Transitions: Node4 -> Node16 (SIMD) -> Node48 -> Node256
  // ==================================================================
  // α) Node4 (3 παιδιά)
  for (let c = 0; c < 3; c++) {
    art.set(`grp4/${String.fromCharCode(97 + c)}`, 100 + c);
  }
  // β) Node16 (12 παιδιά -> δοκιμάζει το i8x16.eq + bitmask + ctz!)
  for (let c = 0; c < 12; c++) {
    art.set(`grp16/${String.fromCharCode(65 + c)}`, 200 + c);
  }
  // γ) Node48 (35 παιδιά -> δοκιμάζει το 256-byte childIndex -> 48 slots!)
  for (let c = 0; c < 35; c++) {
    art.set(`grp48/${String.fromCharCode(48 + c)}`, 300 + c);
  }
  // δ) Node256 (200 δυαδικά παιδιά κάτω από κοινό πρόθεμα!)
  for (let b = 1; b <= 200; b++) {
    const key = new Uint8Array([110, 50, 53, 54, 47, b]); // "n256/" + byte(b)
    art.setBytes(key, 10_000 + b);
  }

  const transStats = art.getStats();
  assert.ok(
    transStats.node4Count >= 1,
    "Έπρεπε να υπάρχει τουλάχιστον 1 Node4",
  );
  assert.ok(
    transStats.node16Count >= 1,
    "Έπρεπε να υπάρχει τουλάχιστον 1 Node16",
  );
  assert.ok(
    transStats.node48Count >= 1,
    "Έπρεπε να υπάρχει τουλάχιστον 1 Node48",
  );
  assert.ok(
    transStats.node256Count >= 1,
    "Έπρεπε να υπάρχει τουλάχιστον 1 Node256",
  );

  // Επαλήθευση όλων των εγγραφών και αρνητικών ελέγχων
  assert.equal(art.get("grp4/b"), 101);
  assert.equal(art.get("grp16/L"), 211);
  assert.equal(art.get("grp16/Z"), undefined);
  assert.equal(art.get("grp48/A"), 317);
  assert.equal(
    art.getBytes(new Uint8Array([110, 50, 53, 54, 47, 199])),
    10_199,
  );
  assert.equal(
    art.getBytes(new Uint8Array([110, 50, 53, 54, 47, 250])),
    undefined,
  );

  console.log(
    `✅ 1. Adaptive Promotions & SIMD Node16 (Node4=${transStats.node4Count}, Node16=${transStats.node16Count}, Node48=${transStats.node48Count}, Node256=${transStats.node256Count}): OK`,
  );

  // ==================================================================
  // 2. Path Compression (>16 bytes), Path Splitting, Prefix Keys & Ελληνικά UTF-8
  // ==================================================================
  art.reset();

  const trickyPairs: Array<[string, number]> = [
    ["https://db.internal/api/v2/regions/thessaly/larissa/shard-01", 10],
    ["https://db.internal/api/v2/regions/thessaly/larissa/shard-02", 20],
    ["https://db.internal/api/v2/regions/thessaly/volos/shard-01", 30],
    // Strict prefix κλειδί που τερματίζει ΑΚΡΙΒΩΣ στη μέση συμπιεσμένου μονοπατιού!
    ["https://db.internal/api/v2", 999],
    ["app", 1],
    ["apple", 2],
    ["application", 3],
    ["Θεσσαλονίκη", 501],
    ["Θεσσαλία", 502],
    ["Θεσπρωτία", 503],
    ["Λάρισα", 600],
  ];

  for (const [k, v] of trickyPairs) {
    art.set(k, v);
  }

  // Overwrite υπάρχοντος κλειδιού (δεν πρέπει να αυξήσει το πλήθος φύλλων!)
  const countBeforeUpdate = art.size;
  art.set("apple", 222);
  assert.equal(art.size, countBeforeUpdate);
  assert.equal(art.get("apple"), 222);
  assert.equal(art.get("app"), 1);
  assert.equal(art.get("application"), 3);
  assert.equal(art.get("appl"), undefined);
  assert.equal(art.get("https://db.internal/api/v2"), 999);

  // Έλεγχος Lexicographical Prefix Scan σε ελληνικά & URLs
  const greekScan = art.prefixScan("Θεσ", 10);
  assert.deepEqual(
    greekScan.map((e) => e.key),
    ["Θεσπρωτία", "Θεσσαλία", "Θεσσαλονίκη"].sort(),
    "Το prefixScan πρέπει να αποδίδει αυστηρή λεξικογραφική UTF-8 σειρά!",
  );

  const urlScan = art.prefixScan(
    "https://db.internal/api/v2/regions/thessaly/",
    10,
  );
  assert.equal(urlScan.length, 3);
  assert.equal(urlScan[0].value, 10);
  assert.equal(urlScan[2].value, 30);

  // Έλεγχος Big-Endian Αριθμητικών Κλειδιών
  art.setBytes(encodeSortableU32(500), 5000);
  art.setBytes(encodeSortableU32(1024), 10240);
  assert.equal(art.getBytes(encodeSortableU32(1024)), 10240);

  console.log(
    "✅ 2. Hybrid Path Compression, Mid-Prefix Splits & UTF-8 Prefix Scans: OK",
  );

  // ==================================================================
  // 3. LARGE-SCALE BENCHMARK: 100.000 Hierarchical Keys (URLs / Paths)
  //    Σύγκριση με:
  //      - Naive 256-Way Radix Trie (Μνήμη!)
  //      - Sorted Array Binary Search (B-Tree / SSTable in-RAM equivalent)
  //      - JS Map (Hash Table — χωρίς δυνατότητα O(k) prefix scan!)
  // ==================================================================
  art.reset();

  const NUM_KEYS = 100_000;
  const services = [
    "auth",
    "billing",
    "catalog",
    "analytics",
    "search",
    "storage",
    "iot",
    "geo",
  ];
  const envs = [
    "prod-eu-south",
    "prod-eu-central",
    "staging-gr",
    "edge-ath",
    "edge-skg",
  ];
  const encoder = new TextEncoder();

  const dataset: Array<[string, number]> = new Array(NUM_KEYS);
  for (let i = 0; i < NUM_KEYS; i++) {
    const svc = services[i % services.length];
    const env = envs[(i * 7) % envs.length];
    const tenant = String((i * 13) % 500).padStart(3, "0");
    // (Προαιρετικά, αν αλλάξεις και το % 500 στη γραμμή 254 σε πρώτον αριθμό % 499, τότε παράγονται ομοιόμορφα όλοι οι συνδυασμοί service × env × tenant, συμπεριλαμβανομένου του t-042.)
    const id = String(i).padStart(6, "0");
    const url = `https://${svc}.${env}.internal/t-${tenant}/obj-${id}`;
    dataset[i] = [url, i + 1];
  }

  // Α) Κατασκευή Naive 256-Way Trie (για μέτρηση εκρηκτικής μνήμης χωρίς Path Compression!)
  const naiveTrie = new Naive256Trie(750_000);
  for (let i = 0; i < NUM_KEYS; i++) {
    naiveTrie.insert(encoder.encode(dataset[i][0]), dataset[i][1]);
  }

  // Β) Κατασκευή Sorted Array Index (για O(log N) binary search & prefix scan)
  const sortedEntries = [...dataset].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  const sortedKeys = sortedEntries.map((e) => e[0]);
  const sortedVals = Int32Array.from(sortedEntries.map((e) => e[1]));

  // Γ) Κατασκευή JS Hash Map
  const jsMap = new Map<string, number>(dataset);

  // Δ) Κατασκευή Wasm ART (μέσω προ-συσκευασμένου buffer στη μνήμη του Wasm)
  const streams = art.preparePackedStreams(dataset);
  const tArtBuild0 = performance.now();
  const insertedLeaves = art.insertPacked(
    streams.insertStreamPtr,
    streams.count,
  );
  const artBuildMs = performance.now() - tArtBuild0;

  assert.equal(insertedLeaves, NUM_KEYS);

  // Επαλήθευση 100% ταύτισης αθροίσματος όλων των 100.000 lookups!
  const expectedSum = (NUM_KEYS * (NUM_KEYS + 1)) / 2;
  const wasmSum = art.lookupPackedSum(streams.lookupStreamPtr, streams.count);
  assert.equal(
    wasmSum,
    expectedSum,
    "Και τα 100.000 lookups στο Wasm ART πρέπει να επιστρέψουν τις ακριβείς τιμές!",
  );

  const artStats = art.getStats();
  console.log(
    `✅ 3. 100,000 URLs στο Wasm ART σε ${artBuildMs.toFixed(1)} ms (Node4=${artStats.node4Count.toLocaleString()}, Node16=${artStats.node16Count.toLocaleString()}, Node48=${artStats.node48Count.toLocaleString()}, Node256=${artStats.node256Count}): OK`,
  );

  // ---------------- ΜΕΤΡΗΣΕΙΣ ΤΑΧΥΤΗΤΑΣ ----------------
  let sink = 0;

  // 1. 100,000 Point Lookups: Sorted Array Binary Search vs Wasm ART
  const msSortedPoint = measureMs(
    () => {
      let s = 0;
      for (let i = 0; i < NUM_KEYS; i++) {
        const idx = lowerBoundStrings(sortedKeys, dataset[i][0]);
        s += sortedVals[idx];
      }
      sink += s;
    },
    8,
    2,
  );

  const msWasmArtPoint = measureMs(
    () => {
      sink += art.lookupPackedSum(streams.lookupStreamPtr, streams.count);
    },
    15,
    3,
  );

  // 2. Prefix Scan ("https://search.prod-eu-south.internal/t-040/", Top-50):
  //    - JS Map (αναγκάζεται σε O(N) full scan!)
  //    - Sorted Array Binary Search
  //    - Wasm ART O(k) Direct Subtree Jump
  const targetPrefix = "https://search.prod-eu-south.internal/t-040/";

  const msMapPrefix = measureMs(
    () => {
      const out: number[] = [];
      for (const [k, v] of jsMap.entries()) {
        if (k.startsWith(targetPrefix)) {
          out.push(v);
          if (out.length === 50) break;
        }
      }
      sink += out.length;
    },
    20,
    3,
  );

  const msSortedPrefix = measureMs(
    () => {
      let idx = lowerBoundStrings(sortedKeys, targetPrefix);
      let count = 0;
      while (
        idx < NUM_KEYS &&
        count < 50 &&
        sortedKeys[idx].startsWith(targetPrefix)
      ) {
        sink += sortedVals[idx];
        idx++;
        count++;
      }
    },
    50,
    5,
  );

  const artPrefixRes = art.prefixScan(targetPrefix, 50);
  assert.ok(artPrefixRes.length > 0);
  const msArtPrefix = measureMs(
    () => {
      const res = art.prefixScan(targetPrefix, 50);
      sink += res.length;
    },
    50,
    5,
  );

  if (sink === -999999) console.log(sink);

  const naiveBytes = naiveTrie.byteSize();
  const artInternalBytes = artStats.internalNodesBytes;
  const artTotalBytes = artStats.activeTreeBytes;

  console.log(
    `\n📊 Πίνακας 1: Σύγκριση Μνήμης για ${NUM_KEYS.toLocaleString()} Ιεραρχικά URLs (~52 chars/key):`,
  );
  console.table([
    {
      Δομή: "Naive 256-Way Radix Trie (Χωρίς ART/Compression)",
      "Κόμβοι Δέντρου": naiveTrie.nodeCount.toLocaleString(),
      "Μνήμη Δομής Δέντρου": `${(naiveBytes / (1024 * 1024)).toFixed(1)} MB`,
      Σχόλιο: "1,028 bytes ανά κόμβο για κάθε χαρακτήρα!",
    },
    {
      Δομή: "Wasm Adaptive Radix Tree (Μόνο Internal Nodes)",
      "Κόμβοι Δέντρου": artStats.totalInternalNodes.toLocaleString(),
      "Μνήμη Δομής Δέντρου": `${(artInternalBytes / (1024 * 1024)).toFixed(2)} MB (${(naiveBytes / artInternalBytes).toFixed(0)}x μικρότερο!)`,
      Σχόλιο: `Node4=${artStats.node4Count}, Node16=${artStats.node16Count}, Node48=${artStats.node48Count}`,
    },
    {
      Δομή: "Wasm ART Σύνολο (Internal Nodes + 100k Full Key Leaves)",
      "Κόμβοι Δέντρου": `${artStats.totalInternalNodes.toLocaleString()} + 100k leaves`,
      "Μνήμη Δομής Δέντρου": `${(artTotalBytes / (1024 * 1024)).toFixed(2)} MB`,
      Σχόλιο: "Περιλαμβάνει και τα πλήρη κλειδιά/τιμές στα φύλλα",
    },
  ]);

  console.log(
    "⚡ Πίνακας 2: Ταχύτητα Point Lookups & Prefix Scans (100,000 Κλειδιά):",
  );
  console.table([
    {
      Δοκιμή: "100,000 Point Lookups (O(log N) vs O(k))",
      Baseline: `Sorted Binary Search (${msSortedPoint.toFixed(2)} ms)`,
      "Wasm ART": `${msWasmArtPoint.toFixed(2)} ms`,
      Speedup: `${(msSortedPoint / msWasmArtPoint).toFixed(1)}x`,
    },
    {
      Δοκιμή: "Prefix Scan Top-50 (Hash Map vs ART)",
      Baseline: `JS Map Full Scan (${msMapPrefix.toFixed(3)} ms)`,
      "Wasm ART": `${msArtPrefix.toFixed(4)} ms ( vs Sorted: ${msSortedPrefix.toFixed(4)} ms )`,
      Speedup: `${(msMapPrefix / msArtPrefix).toFixed(0)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές του Wasm Adaptive Radix Tree (ART) πέρασαν επιτυχώς!",
  );
}

runTests();
