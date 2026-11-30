// Επαληθεύει και τα 4 κρίσιμα σενάρια των πρωτοκόλλων membership σε πραγματικά
// clusters και συγκρίνει την κλιμάκωση μηνυμάτων $O(N)$ του SWIM απέναντι στα
// $O(N ^ 2)$ All - to - All Heartbeats μέχρι τους 256 κόμβους:
//
// Στον πίνακα αποτελεσμάτων θα δεις γιατί τα μεγάλα κατανεμημένα συστήματα
// βασίζονται στο SWIM:Στους 256 κόμβους, ένα κλασικό All - to - All Heartbeat
// στέλνει 65.280 μηνύματα ανά κύκλο, ενώ το SWIM χρειάζεται μόλις
// ~512 πακέτα ανά κύκλο(πάνω από 125x λιγότερη κίνηση δικτύου),
// διαδίδοντας κάθε αλλαγή σε όλο το cluster σε $O(\log_2 N) \approx 5\text{– } 8$ γύρους!

import assert from "node:assert/strict";
import { VirtualSwimNetwork, SwimNode } from "../host/swim-gossip.ts";

function createCluster(
  size: number,
  suspectTimeoutTicks = 8,
): {
  net: VirtualSwimNetwork;
  nodes: SwimNode[];
  startTick: number;
} {
  const net = new VirtualSwimNetwork();
  const nodes: SwimNode[] = [];

  for (let i = 0; i < size; i++) {
    nodes.push(
      new SwimNode(`node-${i}`, `10.0.0.${i + 1}:7946`, net, {
        indirectPeersK: 3,
        suspectTimeoutTicks,
        maxPiggybackPerMsg: 8,
        retransmitMult: 4,
        rngSeed: 1000 + i * 37,
      }),
    );
  }

  // Όλοι οι κόμβοι κάνουν bootstrap γνωρίζοντας ΜΟΝΟ τον Seed node-0!
  for (let i = 1; i < size; i++) {
    const ok = nodes[i].join("node-0", "10.0.0.1:7946", 0);
    assert.equal(ok, true);
  }

  return { net, nodes, startTick: 1 };
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Gossip Protocol (SWIM Membership & Failure Detection)...\n",
  );

  // ==================================================================
  // 1. Αυτόματη Ανακάλυψη Μελών (Single-Seed Bootstrap σε 32 Κόμβους)
  // ==================================================================
  const CLUSTER_SIZE = 32;
  const { net, nodes, startTick } = createCluster(CLUSTER_SIZE, 8);
  let tick = startTick;

  let convergedTicks = 0;
  for (; tick <= 30; tick++) {
    net.stepClusterTick(tick);
    const everyoneKnowsAll = nodes.every(
      (n) => n.getAliveMembers().length === CLUSTER_SIZE,
    );
    if (everyoneKnowsAll) {
      convergedTicks = tick;
      break;
    }
  }

  assert.ok(
    convergedTicks > 0 && convergedTicks <= 15,
    "Το cluster έπρεπε να συγκλίνει σε O(log N) γύρους!",
  );
  console.log(
    `✅ 1. Epidemic Membership Discovery (32 κόμβοι μέσω 1 seed συγκλίνανε πλήρως σε ${convergedTicks} ticks): OK`,
  );

  // ==================================================================
  // 2. Ασύμμετρο Network Partition & Διάσωση μέσω Indirect PING-REQ!
  //    Μπλοκάρουμε ΑΠΟΚΛΕΙΣΤΙΚΑ τη ζεύξη node-0 <-> node-1 (όλοι οι άλλοι βλέπουν τον node-1).
  // ==================================================================
  net.blockLink("node-0", "node-1", true);
  // Μπλοκάρουμε και τον node-2 <-> node-1 για να δυσκολέψουμε ακόμα περισσότερο το σενάριο!
  net.blockLink("node-2", "node-1", true);

  for (let i = 0; i < 45; i++) {
    net.stepClusterTick(++tick);
  }

  assert.ok(
    nodes[0].metrics.directPingFailures > 0,
    "Ο node-0 έπρεπε να αποτύχει στα απευθείας PING προς τον node-1!",
  );
  assert.ok(
    nodes[0].metrics.indirectSaves > 0,
    "Οι μεσάζοντες έπρεπε να διασώσουν τον node-1 μέσω PING-REQ!",
  );

  // ΚΑΝΕΝΑΣ κόμβος στο cluster δεν πρέπει να θεωρήσει τον node-1 SUSPECT ή DEAD!
  for (const n of nodes) {
    assert.equal(
      n.getMember("node-1")?.status,
      "ALIVE",
      `Ψευδής συναγερμός (false positive) στον ${n.nodeId} παρά το PING-REQ!`,
    );
  }
  console.log(
    `✅ 2. Indirect PING-REQ Rescue σε Ασύμμετρο Partition (Direct fails=${nodes[0].metrics.directPingFailures}, Indirect saves=${nodes[0].metrics.indirectSaves}, 0 False Positives): OK`,
  );

  net.healAll();

  // ==================================================================
  // 3. Παροδικό Πάγωμα (GC Pause) -> SUSPECT -> Incarnation Refutation!
  //    Ο node-5 παγώνει προσωρινά μέχρι να βγει SUSPECT (incarnation=0)
  //    και αμέσως επανέρχεται, διαψεύδοντας τη φήμη με incarnation=1!
  // ==================================================================
  const targetSuspect = nodes[5];
  assert.equal(targetSuspect.currentIncarnation, 0);

  net.crashNode("node-5");
  let suspectedAtTick = -1;
  for (let i = 0; i < 40; i++) {
    net.stepClusterTick(++tick);
    const someoneSuspects = nodes.some(
      (n) =>
        n.nodeId !== "node-5" && n.getMember("node-5")?.status === "SUSPECT",
    );
    if (someoneSuspects) {
      suspectedAtTick = tick;
      break;
    }
  }
  assert.ok(
    suspectedAtTick > 0,
    "Κάποιος κόμβος έπρεπε να μαρκάρει τον παγωμένο node-5 ως SUSPECT!",
  );

  // Ο node-5 ξεπαγώνει ΠΡΙΝ λήξει το suspectTimeoutTicks (= 8)!
  net.reviveNode("node-5");

  for (let i = 0; i < 16; i++) {
    net.stepClusterTick(++tick);
  }

  assert.ok(
    targetSuspect.currentIncarnation >= 1,
    "Ο node-5 έπρεπε να αυξήσει το incarnation του για να διαψεύσει την υποψία!",
  );
  assert.ok(targetSuspect.metrics.refutationsEmitted >= 1);

  for (const n of nodes) {
    const view = n.getMember("node-5")!;
    assert.equal(
      view.status,
      "ALIVE",
      `Ο ${n.nodeId} έπρεπε να γνωρίζει ότι ο node-5 είναι ALIVE!`,
    );
    assert.equal(view.incarnation, targetSuspect.currentIncarnation);
  }
  console.log(
    `✅ 3. Lifeguard Suspicion Refutation (SUSPECT -> ALIVE με αύξηση incarnation=${targetSuspect.currentIncarnation}): OK`,
  );

  // ==================================================================
  // 4. Πραγματική Πτώση Κόμβου (ALIVE -> SUSPECT -> DEAD Epidemic Spread)
  // ==================================================================
  net.crashNode("node-7");

  let sawSuspectPhase = false;
  let allSawDeadInTicks = 0;
  const crashTick = tick;

  for (let i = 0; i < 50; i++) {
    net.stepClusterTick(++tick);
    const survivors = nodes.filter((n) => n.nodeId !== "node-7");

    if (survivors.some((n) => n.getMember("node-7")?.status === "SUSPECT")) {
      sawSuspectPhase = true;
    }
    if (survivors.every((n) => n.getMember("node-7")?.status === "DEAD")) {
      allSawDeadInTicks = tick - crashTick;
      break;
    }
  }

  assert.equal(
    sawSuspectPhase,
    true,
    "Πρέπει να προηγηθεί η κατάσταση SUSPECT πριν το DEAD!",
  );
  assert.ok(
    allSawDeadInTicks > 0,
    "Όλοι οι επιζώντες κόμβοι έπρεπε να συγκλίνουν στο DEAD!",
  );
  console.log(
    `✅ 4. True Crash Detection & Epidemic Convergence (node-7 -> SUSPECT -> DEAD και στους 31 κόμβους σε ${allSawDeadInTicks} ticks): OK`,
  );

  // ==================================================================
  // 5. BENCHMARK ΚΛΙΜΑΚΩΣΗΣ: SWIM O(N) Messages/Tick & O(log N) Rounds
  //    εναντίον Κλασικού All-to-All Heartbeat O(N^2)!
  // ==================================================================
  const sizes = [16, 64, 128, 256];
  const tableRows: Array<Record<string, string | number>> = [];

  for (const N of sizes) {
    const sim = createCluster(N, 6);
    let t = sim.startTick;

    // Αρχική σύγκλιση του cluster
    while (t < 40) {
      sim.net.stepClusterTick(t++);
      if (sim.nodes.every((n) => n.getAliveMembers().length === N)) break;
    }

    sim.net.resetStats();

    // Ρίχνουμε τον τελευταίο κόμβο και μετράμε πόσα ticks & πακέτα χρειάζονται
    // από τη στιγμή που ανιχνεύεται μέχρι να ενημερωθούν ΚΑΙ οι N-1 κόμβοι!
    const crashedId = `node-${N - 1}`;
    sim.net.crashNode(crashedId);

    const startBenchTick = t;
    let firstSuspectTick = -1;
    let fullDeadConvergenceTick = -1;

    for (let step = 0; step < 80; step++) {
      sim.net.stepClusterTick(t);
      const survivors = sim.nodes.slice(0, N - 1);

      if (
        firstSuspectTick === -1 &&
        survivors.some((n) => n.getMember(crashedId)?.status === "SUSPECT")
      ) {
        firstSuspectTick = t;
      }

      if (survivors.every((n) => n.getMember(crashedId)?.status === "DEAD")) {
        fullDeadConvergenceTick = t;
        break;
      }
      t++;
    }

    assert.ok(fullDeadConvergenceTick > 0, `Αποτυχία σύγκλισης για N=${N}`);

    const totalTicksElapsed = fullDeadConvergenceTick - startBenchTick + 1;
    // Διάδοση μετά τη λήξη του suspect timeout (6 ticks): καθαρός χρόνος επιδημικού Gossip!
    const epidemicSpreadTicks = Math.max(
      1,
      fullDeadConvergenceTick - (firstSuspectTick + 6),
    );
    const swimMsgsPerTick = Math.round(
      sim.net.totalMessagesSent / totalTicksElapsed,
    );
    const allToAllMsgsPerTick = N * (N - 1); // Κάθε κόμβος στέλνει heartbeat σε N-1 κόμβους

    tableRows.push({
      "Μέγεθος Cluster (N)": N,
      "Epidemic Spread (Ticks)": `${epidemicSpreadTicks} ticks (~log2=${Math.log2(N).toFixed(0)})`,
      "SWIM Μηνύματα / Tick": swimMsgsPerTick.toLocaleString(),
      "All-to-All Heartbeats / Tick": allToAllMsgsPerTick.toLocaleString(),
      "Μείωση Δικτυακού Φορτίου": `${(allToAllMsgsPerTick / swimMsgsPerTick).toFixed(1)}x λιγότερα`,
    });
  }

  console.log(
    "\n📊 Benchmark Κλιμάκωσης: SWIM Epidemic Gossip vs All-to-All Heartbeats:",
  );
  console.table(tableRows);

  console.log(
    "\n🎉 Όλες οι δοκιμές του SWIM Gossip Protocol πέρασαν επιτυχώς!",
  );
}

runTests();
