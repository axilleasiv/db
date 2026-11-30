// Επαληθεύει και μετρά:

// Επίδραση Virtual Nodes στην Ισορροπία (vnodes = 1 vs 16 vs 150): Σε 100.000 κλειδιά και 10 κόμβους, αποδεικνύει τη δραματική μείωση της διακύμανσης (CV).

// Ελάχιστη Μετακίνηση Κλειδιών (Churn) σε Add/Remove κόμβου vs Modulo Hashing (hash % N): Αποδεικνύει ότι το Consistent Hashing μετακινεί ~9% των κλειδιών (έναντι ~91% του modulo) και 0 κλειδιά μεταξύ των υγιών κόμβων όταν αφαιρείται ένας κόμβος.

// Διακριτά Replicas (RF = 3) & Ετερογενή Βάρη (weight = 3 vs weight = 1).

// Bounded Loads (c = 1.25) υπό Ακραία Hot-Key Traffic: Το 40% της κίνησης χτυπά ένα μόνο καυτό κλειδί. Χωρίς Bounded Loads ο υπεύθυνος κόμβος δέχεται ~4.6x το μέσο φορτίο, ενώ με Bounded Loads κανένας κόμβος δεν ξεπερνά το 1.25x!

// Throughput Benchmark: Εκατομμύρια δρομολογήσεις/δευτερόλεπτο σε δακτύλιο 50 κόμβων (7.500 vnodes).

// Θα δεις και τις τρεις ιδιότητες να αποδεικνύονται αριθμητικά:Με 150 VNodes, το Max / Min Ratio πέφτει από ~3x–5x κοντά στο ~1.2x–1.3x (CV ~6%–8%).Στην προσθήκη 11ου κόμβου, μετακινούνται μόνο ~9.1% των κλειδιών έναντι ~90.9% του modulo, με 0 άσκοπες μετακινήσεις.Υπό 40% Hot-Key traffic, ο πιο φορτωμένος κόμβος συγκρατείται αυστηρά στο $\le 1.25\times$ του μέσου όρου (6.250 αντί για ~23.000 αιτήματα).

import assert from "node:assert/strict";
import {
  ConsistentHashRing,
  murmurHash3_32,
} from "../host/consistent-hashing.ts";

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Consistent Hashing Ring (VNodes & Bounded Loads)...\n",
  );

  const NUM_KEYS = 100_000;
  const keys: string[] = new Array(NUM_KEYS);
  for (let i = 0; i < NUM_KEYS; i++) {
    keys[i] = `tenant:${i % 500}:order:${i}`;
  }

  // ==================================================================
  // 1. Μέτρηση Ισορροπίας: Επίδραση των Virtual Nodes (1 vs 16 vs 150)
  // ==================================================================
  const vnodeConfigs = [1, 16, 150];
  const balanceRows: Array<Record<string, string | number>> = [];
  const reports = new Map<
    number,
    ReturnType<ConsistentHashRing["measureBalance"]>
  >();

  for (const vn of vnodeConfigs) {
    const ring = new ConsistentHashRing({ vnodesPerUnitWeight: vn });
    for (let n = 0; n < 10; n++) ring.addNode(`shard-${n}`);

    const rep = ring.measureBalance(keys);
    reports.set(vn, rep);

    balanceRows.push({
      "VNodes / Κόμβο": vn,
      "Σύνολο VNodes": rep.totalVnodes,
      "Min Κλειδιά": rep.minKeys.toLocaleString(),
      "Max Κλειδιά": rep.maxKeys.toLocaleString(),
      "Max / Min Ratio": `${rep.maxToMinRatio.toFixed(2)}x`,
      "Διακύμανση (CV %)": `${rep.coefficientOfVariationPct.toFixed(2)}%`,
    });
  }

  const cv1 = reports.get(1)!.coefficientOfVariationPct;
  const cv150 = reports.get(150)!.coefficientOfVariationPct;
  assert.ok(
    cv150 < 12.0 && cv150 < cv1 / 3,
    `Τα 150 VNodes έπρεπε να μειώσουν δραματικά τη διακύμανση (CV1=${cv1.toFixed(1)}%, CV150=${cv150.toFixed(1)}%)`,
  );
  console.log(
    `✅ 1. Ισορροπία Virtual Nodes σε 100k κλειδιά (CV: 1 vnode=${cv1.toFixed(1)}% -> 150 vnodes=${cv150.toFixed(2)}%): OK`,
  );

  // ==================================================================
  // 2. Μετακίνηση Κλειδιών (Key Churn): Modulo Hashing vs Consistent Hashing
  //    α) Προσθήκη 11ου κόμβου (10 -> 11)
  //    β) Αφαίρεση του 11ου κόμβου (11 -> 10) -> 0 περιττές μετακινήσεις!
  // ==================================================================
  const ring10 = new ConsistentHashRing({ vnodesPerUnitWeight: 150 });
  for (let n = 0; n < 10; n++) ring10.addNode(`shard-${n}`);

  const beforeCh = new Array<string>(NUM_KEYS);
  const beforeMod = new Int32Array(NUM_KEYS);
  for (let i = 0; i < NUM_KEYS; i++) {
    beforeCh[i] = ring10.getNodeForKey(keys[i]);
    beforeMod[i] = murmurHash3_32(keys[i]) % 10;
  }

  // Προσθήκη 11ου κόμβου!
  ring10.addNode("shard-10");

  let movedChAdd = 0;
  let movedModAdd = 0;
  let movedBetweenOldNodes = 0;

  const afterAddCh = new Array<string>(NUM_KEYS);
  for (let i = 0; i < NUM_KEYS; i++) {
    const newOwner = ring10.getNodeForKey(keys[i]);
    afterAddCh[i] = newOwner;
    if (newOwner !== beforeCh[i]) {
      movedChAdd++;
      if (newOwner !== "shard-10") movedBetweenOldNodes++;
    }
    if (murmurHash3_32(keys[i]) % 11 !== beforeMod[i]) {
      movedModAdd++;
    }
  }

  const movedChPct = (movedChAdd / NUM_KEYS) * 100;
  const movedModPct = (movedModAdd / NUM_KEYS) * 100;

  assert.equal(
    movedBetweenOldNodes,
    0,
    "Κατά την προσθήκη νέου κόμβου, ΚΑΝΕΝΑ κλειδί δεν πρέπει να μετακινηθεί ανάμεσα στους παλιούς κόμβους!",
  );
  assert.ok(
    movedChPct > 6.0 && movedChPct < 13.0,
    `Το Consistent Hashing έπρεπε να μετακινήσει ~9.09% των κλειδιών (μετακινήθηκαν ${movedChPct.toFixed(2)}%)`,
  );
  assert.ok(
    movedModPct > 85.0,
    `Το Modulo Hashing μετακινεί ~91% των κλειδιών (μετακινήθηκαν ${movedModPct.toFixed(2)}%)`,
  );

  // Αφαίρεση του shard-3 (από 11 -> 10 κόμβους)
  ring10.removeNode("shard-3");
  let movedFromHealthyOnRemove = 0;
  let reassignedFromRemoved = 0;
  for (let i = 0; i < NUM_KEYS; i++) {
    const ownerAfterRem = ring10.getNodeForKey(keys[i]);
    if (afterAddCh[i] === "shard-3") {
      reassignedFromRemoved++;
      assert.notEqual(ownerAfterRem, "shard-3");
    } else if (ownerAfterRem !== afterAddCh[i]) {
      movedFromHealthyOnRemove++;
    }
  }
  assert.equal(
    movedFromHealthyOnRemove,
    0,
    "Η πτώση ενός κόμβου δεν πρέπει να μετακινήσει ούτε 1 κλειδί των υπόλοιπων υγιών κόμβων!",
  );

  console.log(
    `✅ 2. Ελάχιστο Rebalancing Churn 10->11 κόμβοι (Consistent Hashing=${movedChPct.toFixed(2)}% vs Modulo=${movedModPct.toFixed(2)}%, 0 άσκοπες μετακινήσεις): OK`,
  );

  // ==================================================================
  // 3. Διακριτά Replicas (RF = 3) & Ετερογενή Βάρη (Weighted Shards)
  // ==================================================================
  for (let i = 0; i < 1_000; i++) {
    const replicas = ring10.getNodesForKey(keys[i], 3);
    assert.equal(replicas.length, 3);
    assert.equal(
      new Set(replicas).size,
      3,
      "Τα 3 replicas πρέπει να βρίσκονται σε 3 ΔΙΑΚΡΙΤΟΥΣ φυσικούς κόμβους!",
    );
  }

  const weightedRing = new ConsistentHashRing({ vnodesPerUnitWeight: 150 });
  weightedRing.addNode({ nodeId: "small-A", weight: 1 });
  weightedRing.addNode({ nodeId: "small-B", weight: 1 });
  weightedRing.addNode({ nodeId: "large-C", weight: 3 }); // 60% της χωρητικότητας!

  let largeCount = 0;
  for (let i = 0; i < 50_000; i++) {
    if (weightedRing.getNodeForKey(keys[i]) === "large-C") largeCount++;
  }
  const largeSharePct = (largeCount / 50_000) * 100;
  assert.ok(
    largeSharePct > 55 && largeSharePct < 65,
    `Ο κόμβος με βάρος 3/5 έπρεπε να πάρει ~60% των κλειδιών (πήρε ${largeSharePct.toFixed(1)}%)`,
  );
  console.log(
    `✅ 3. Distinct Replicas (RF=3) & Weighted Nodes (weight 3/5 -> ${largeSharePct.toFixed(1)}% των κλειδιών): OK`,
  );

  // ==================================================================
  // 4. Bounded Loads (c = 1.25) υπό Ακραίο Hot-Key Traffic (40% σε 1 κλειδί!)
  // ==================================================================
  const BOUND_C = 1.25;
  const boundedRing = new ConsistentHashRing({
    vnodesPerUnitWeight: 150,
    boundFactor: BOUND_C,
  });
  for (let n = 0; n < 10; n++) boundedRing.addNode(`node-${n}`);

  const TOTAL_REQS = 50_000;
  const HOT_KEY = "hot:flash_sale:item_001";
  const naiveLoads = new Map<string, number>();
  for (let n = 0; n < 10; n++) naiveLoads.set(`node-${n}`, 0);

  let spilledCount = 0;
  let totalHops = 0;

  for (let r = 0; r < TOTAL_REQS; r++) {
    // 40% της κίνησης χτυπά το ΙΔΙΟ καυτό κλειδί, 60% τυχαία κλειδιά!
    const reqKey = r % 5 < 2 ? HOT_KEY : `req:normal:${r}`;

    // Α) Χωρίς Bounded Loads (απλό Consistent Hashing)
    const naiveOwner = boundedRing.getNodeForKey(reqKey);
    naiveLoads.set(naiveOwner, (naiveLoads.get(naiveOwner) ?? 0) + 1);

    // Β) Με Bounded Loads (c = 1.25)
    const routed = boundedRing.routeWithBoundedLoad(reqKey, 1);
    if (routed.spilledOver) {
      spilledCount++;
      totalHops += routed.hops;
    }
  }

  const avgLoad = TOTAL_REQS / 10; // 5.000 requests / node
  const theoreticalCap = Math.ceil(BOUND_C * avgLoad); // 6.250 requests / node

  const naiveMax = Math.max(...naiveLoads.values());
  const boundedSnap = boundedRing.getLoadSnapshot();
  const boundedMax = Math.max(...boundedSnap.values());
  const boundedMin = Math.min(...boundedSnap.values());

  assert.ok(
    naiveMax > 20_000,
    `Χωρίς Bounded Loads ο hot κόμβος έπρεπε να υπερφορτωθεί (>20k, βρέθηκε ${naiveMax})`,
  );
  assert.ok(
    boundedMax <= theoreticalCap,
    `Με Bounded Loads (c=1.25) κανένας κόμβος δεν επιτρέπεται να ξεπεράσει το ${theoreticalCap} (max=${boundedMax})!`,
  );

  // Έλεγχος releaseLoad
  const hotPrimary = boundedRing.getNodeForKey(HOT_KEY);
  const loadBeforeRel = boundedRing.getLoadSnapshot().get(hotPrimary)!;
  boundedRing.releaseLoad(hotPrimary, 100);
  assert.equal(
    boundedRing.getLoadSnapshot().get(hotPrimary)!,
    loadBeforeRel - 100,
  );

  console.log(
    `✅ 4. Bounded Loads (c=${BOUND_C}) σε 40% Hot-Key Traffic (Max Node Load: Χωρίς=${naiveMax.toLocaleString()} vs Με Bounded=${boundedMax.toLocaleString()} <= cap ${theoreticalCap.toLocaleString()}): OK`,
  );

  // ==================================================================
  // 5. Lookup Throughput Benchmark (50 Κόμβοι = 7.500 VNodes)
  // ==================================================================
  const benchRing = new ConsistentHashRing({ vnodesPerUnitWeight: 150 });
  for (let n = 0; n < 50; n++) benchRing.addNode(`cluster-node-${n}`);
  // Warmup build & JIT
  benchRing.getNodeForKey("warmup");
  for (let i = 0; i < 10_000; i++) benchRing.getNodeForKey(keys[i]);

  let sink = 0;
  const t0 = performance.now();
  for (let i = 0; i < NUM_KEYS; i++) {
    sink += benchRing.getNodeForKey(keys[i]).length;
  }
  const lookupMs = performance.now() - t0;
  if (sink === -1) console.log(sink);
  const opsPerSec = NUM_KEYS / (lookupMs / 1000) / 1e6;

  // Εκτύπωση συγκεντρωτικών πινάκων
  console.log(
    "\n📊 Πίνακας 1: Ισορροπία Κατανομής 100.000 Κλειδιών σε 10 Κόμβους (Επίδραση VNodes):",
  );
  console.table(balanceRows);

  console.log(
    "📊 Πίνακας 2: Μετακίνηση Κλειδιών (Churn) κατά την προσθήκη 11ου Κόμβου:",
  );
  console.table([
    {
      Μέθοδος: "Modulo Hashing (hash(k) % N)",
      "Κλειδιά που Μετακινήθηκαν": `${movedModAdd.toLocaleString()} (${movedModPct.toFixed(2)}%)`,
      "Θεωρητικό Ιδανικό (1/11)": "9.09%",
      "Άσκοπες Μετακινήσεις": "~82%",
    },
    {
      Μέθοδος: "Consistent Hashing (150 VNodes)",
      "Κλειδιά που Μετακινήθηκαν": `${movedChAdd.toLocaleString()} (${movedChPct.toFixed(2)}%)`,
      "Θεωρητικό Ιδανικό (1/11)": "9.09%",
      "Άσκοπες Μετακινήσεις": "0 (0.00%!)",
    },
  ]);

  console.log(
    "📊 Πίνακας 3: Αντοχή σε Hot-Key (50.000 Αιτήματα, 40% στο ίδιο κλειδί, 10 Κόμβοι):",
  );
  console.table([
    {
      Στρατηγική: "Απλό Consistent Hashing",
      "Max Load Κόμβου": `${naiveMax.toLocaleString()} (${(naiveMax / avgLoad).toFixed(2)}x avg)`,
      "Min Load Κόμβου": Math.min(...naiveLoads.values()).toLocaleString(),
      "Spilled Requests": "0",
    },
    {
      Στρατηγική: "Consistent Hashing + Bounded Loads (c=1.25)",
      "Max Load Κόμβου": `${boundedMax.toLocaleString()} (${(boundedMax / avgLoad).toFixed(2)}x avg <= 1.25x)`,
      "Min Load Κόμβου": boundedMin.toLocaleString(),
      "Spilled Requests": `${spilledCount.toLocaleString()} (avg ${(totalHops / Math.max(1, spilledCount)).toFixed(2)} hops)`,
    },
  ]);

  console.log(
    `\n⚡ Ταχύτητα Δρομολόγησης (50 κόμβοι / 7.500 VNodes): ${NUM_KEYS.toLocaleString()} lookups σε ${lookupMs.toFixed(2)} ms (${opsPerSec.toFixed(2)} M ops/s)`,
  );
  console.log(
    "\n🎉 Όλες οι δοκιμές του Consistent Hashing Ring (VNodes & Bounded Loads) πέρασαν επιτυχώς!",
  );
}

runTests();
