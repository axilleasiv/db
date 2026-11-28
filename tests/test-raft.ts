// Αυτόματη εκλογή Leader σε cluster 3 κόμβων.
// Log Replication & Commit σε όλους τους κόμβους.
// Leader Crash & Automatic Failover (ρίχνουμε τον Leader και εκλέγεται νέος σε μεγαλύτερο Term).
// Recovery (Catch-up) — ξαναφέρνουμε τον παλιό Leader πίσω και συγχρονίζεται αυτόματα με τις νέες εγγραφές.

import assert from "node:assert/strict";
import { RaftNetwork, RaftNode } from "../host/raft.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function findLeader(nodes: RaftNode[]): RaftNode | undefined {
  return nodes.find((n) => n.role === "Leader");
}

async function waitForLeader(
  nodes: RaftNode[],
  timeoutMs = 2000,
): Promise<RaftNode> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const leaders = nodes.filter((n) => n.role === "Leader");
    if (leaders.length === 1) return leaders[0];
    await sleep(30);
  }
  throw new Error("Δεν εκλέχθηκε Leader εντός του χρονικού ορίου!");
}

async function runTests() {
  console.log("🚀 Έναρξη δοκιμών Bonus Επιπέδου 4 (Raft Consensus)...\n");

  const network = new RaftNetwork();
  const nodes = [
    new RaftNode("node-1", network),
    new RaftNode("node-2", network),
    new RaftNode("node-3", network),
  ];

  // Εκκίνηση και των 3 κόμβων
  nodes.forEach((n) => n.start());

  try {
    // ------------------------------------------------------------------
    // 1. Leader Election
    // ------------------------------------------------------------------
    const leader1 = await waitForLeader(nodes);
    console.log(
      `✅ 1. Εκλέχθηκε Leader: ${leader1.id} (Term ${leader1.currentTerm})`,
    );

    // ------------------------------------------------------------------
    // 2. Log Replication & Quorum Commit
    // ------------------------------------------------------------------
    const committed1 = leader1.propose("config:theme", "dark");
    const committed2 = leader1.propose("config:lang", "el");
    assert.equal(committed1, true);
    assert.equal(committed2, true);

    // Δίνουμε ένα heartbeat (80ms) ώστε όλοι οι Followers να λάβουν το νέο commitIndex
    await sleep(80);

    for (const node of nodes) {
      assert.equal(node.stateMachine.get("config:theme"), "dark");
      assert.equal(node.stateMachine.get("config:lang"), "el");
    }
    console.log("✅ 2. Log Replication & Commit σε όλους τους κόμβους: OK");

    // ------------------------------------------------------------------
    // 3. Leader Crash & Automatic Failover
    // ------------------------------------------------------------------
    const oldLeaderId = leader1.id;
    const oldTerm = leader1.currentTerm;
    console.log(`\n💥 Προσομοίωση crash στον Leader (${oldLeaderId})...`);
    network.disconnect(oldLeaderId);

    const aliveNodes = nodes.filter((n) => n.id !== oldLeaderId);
    const leader2 = await waitForLeader(aliveNodes);

    assert.notEqual(leader2.id, oldLeaderId);
    assert.ok(
      leader2.currentTerm > oldTerm,
      "Ο νέος Leader πρέπει να έχει μεγαλύτερο Term",
    );
    console.log(
      `✅ 3. Automatic Failover -> Νέος Leader: ${leader2.id} (Term ${leader2.currentTerm})`,
    );

    // ------------------------------------------------------------------
    // 4. Νέες εγγραφές στον νέο Leader & Catch-up του παλιού κόμβου
    // ------------------------------------------------------------------
    const committed3 = leader2.propose("status", "recovered");
    assert.equal(
      committed3,
      true,
      "Το cluster (2/3 κόμβοι) έπρεπε να έχει ακόμα Quorum!",
    );

    // Επαναφέρουμε τον παλιό Leader — πρέπει να γίνει Follower και να συγχρονιστεί
    console.log(`🔄 Επαναφορά του ${oldLeaderId} στο δίκτυο...`);
    network.reconnect(oldLeaderId);
    await sleep(150); // Χρόνος για 2-3 heartbeats από τον leader2

    const revivedNode = nodes.find((n) => n.id === oldLeaderId)!;
    assert.equal(revivedNode.role, "Follower");
    assert.equal(revivedNode.stateMachine.get("status"), "recovered");
    assert.equal(findLeader(nodes)?.id, leader2.id);
    console.log(`✅ 4. Recovery & Log Catch-up του ${oldLeaderId}: OK`);

    console.log("\n🎉 Όλες οι δοκιμές του Raft Consensus πέρασαν επιτυχώς!");
  } finally {
    // Καθαρισμός όλων των timers για να τερματίσει το Node process
    nodes.forEach((n) => n.stop());
  }
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
