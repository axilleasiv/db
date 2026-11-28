// Φτιάχνουμε έναν ** Unified Server(`host/server.ts`) ** χωρίς εξωτερικές βιβλιοθήκες(μόνο`node:http`)
// και ένα διαδραστικό ** Web Dashboard(`public/index.html`) ** με 3 ζωντανές οθόνες:

// 1. ** Consistent Hashing Ring(SVG):** Βλέπεις τον κύκλο με τους κόμβους,
//   πληκτρολογείς ένα κλειδί για να δεις πού «πέφτει» και ποιους 3 replicas επιλέγει,
//     προσθέτεις κόμβους(`rebalance`) ή ρίχνεις / επαναφέρεις κόμβους(`kill` / `revive`).
// 2. ** LSM - Tree Storage Explorer:** Κάνεις`SET`, `GET`, `DELETE` και βλέπεις ζωντανά
//     τα αποθηκευμένα κλειδιά και τη δομή των αρχείων στον δίσκο(WAL + SSTables).
// 3. ** Vector Search Playground(Wasm):** Πειραματίζεσαι με sliders σε 4D embeddings
//   (`[Φύση, Τεχνολογία, Φαγητό, Ζώα]`) και βλέπεις σε πραγματικό χρόνο τα ** Cosine Similarity ** scores από το WebAssembly.

// * Στο ** Tab 1 **, πάτα`Kill` σε έναν κόμβο και κάνε`Quorum SET`(θα πετύχει στους 2 / 3)
//   — μετά πάτα `Kill` και σε δεύτερο για να δεις το Quorum error.
// * Στο **Tab 2**, βάλε 5–6 κλειδιά για να δεις να εμφανίζονται ζωντανά τα νέα `sstable-*.sst` αρχεία στον δίσκο.
// * Στο **Tab 3**, σύρε τα sliders για να βλέπεις το Wasm `batchCosineSimilarity` να ανακατατάσσει τα documents σε < 1ms.
// Κάνε 1–2 Propose στον Leader — θα δεις τις εγγραφές να εμφανίζονται πράσινες (✔ committed) και στους 5 κόμβους.
// Στο ** Tab 4 ** Πάτα Crash Node πάνω στον κόμβο με το 👑 Leader — μέσα σε κλάσματα δευτερολέπτου το Term αυξάνεται
// και ένας άλλος κόμβος παίρνει το στέμμα.Ρίξε 3 κόμβους ταυτόχρονα(ώστε να μείνουν 2 / 5 ζωντανοί) και πάτα Propose:
// αν υπάρχει ακόμα παλιός Leader, η εγγραφή θα μείνει πορτοκαλί(⏳ uncommitted) επειδή δεν υπάρχει πλειοψηφία(3 / 5)
// — και μόλις πατήσεις Reconnect στον 3ο κόμβο, θα γίνει αυτόματα πράσινη(✔) σε όλους!
// Μπες στο 5. B+ Tree & Buffer Pool:Πάτα 2–3 φορές το +5 Τυχαία Κλειδιά:
// θα δεις τις σελίδες να σπάνε (Leaf Splits $\rightarrow$ Internal Splits),
// το δέντρο να ψηλώνει σε 3 επίπεδα, και τα κουτιά των σελίδων να αλλάζουν χρώμα
// ανάμεσα σε 🟢 RAM (οι 5 πιο πρόσφατες σελίδες, όπου η Root μένει σχεδόν μόνιμα στη RAM!)
// και ⚪ Disk.Κάνε GET σε ένα κλειδί που βρίσκεται σε γκρι σελίδα (⚪ Disk):
// θα δεις τη σελίδα να γίνεται πράσινη (🟢 RAM), ενώ η παλαιότερη σελίδα
// (τέρμα αριστερά στη λίστα LRU) εκδιώκεται αυτόματα αυξάνοντας το LRU Evictions!
// Πάτα Flush Dirty για να δεις όλες τις ✏️ Dirty σελίδες στη RAM να γράφονται στον δίσκο
// και να γίνονται ✔ Clean.

import http from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { LSMTreeDB } from "./lsm.ts";
import { ShardedCluster } from "./cluster.ts";
import { VectorDB } from "./vector.ts";
import { BPlusTree } from "./bptree.ts";
import { RaftNetwork, RaftNode } from "./raft.ts";
import { fnv1a32 } from "../build/release.js";

const PORT = 3000;
const encoder = new TextEncoder();

// ------------------------------------------------------------------
// Ενιαία Αρχικοποίηση των 3 Engines
// ------------------------------------------------------------------
const LSM_DIR = "ui-data/lsm";
const CLUSTER_DIR = "ui-data/cluster";
const VECTOR_DIR = "ui-data/vector";
const BPTREE_FILE = "ui-data/bptree/index.bpt";
// Επιλέγουμε επίτηδες μικρό maxKeys = 4 και bufferPoolFrames = 5,
// ώστε με λίγα κλικ στο UI να βλέπεις αμέσως Page Splits (ύψος 2–3 επίπεδα) και LRU Evictions!
const bptree = new BPlusTree(BPTREE_FILE, 4, 5); // maxKeys=4, 5 σελίδες RAM (20KB)

const lsm = new LSMTreeDB(LSM_DIR, 5); // Μικρό threshold (5) για να βλέπεις γρήγορα τα SSTables!
const cluster = new ShardedCluster(CLUSTER_DIR, 20, 3, 2, 2);
const vectorDb = new VectorDB(VECTOR_DIR, 4);

const activeNodes = new Set<string>(["node-1", "node-2", "node-3"]);
const deadNodes = new Set<string>();

// ------------------------------------------------------------------
// Raft Consensus Cluster (5 κόμβοι -> Quorum = 3)
// ------------------------------------------------------------------
const raftNetwork = new RaftNetwork();
const raftNodes = [
  new RaftNode("raft-1", raftNetwork),
  new RaftNode("raft-2", raftNetwork),
  new RaftNode("raft-3", raftNetwork),
  new RaftNode("raft-4", raftNetwork),
  new RaftNode("raft-5", raftNetwork),
];
const raftOffline = new Set<string>();

async function initEngines() {
  await lsm.init();
  raftNodes.forEach((node) => node.start());

  await bptree.init();
  const existingBp = await bptree.rangeScan("", "\uffff");
  if (existingBp.length === 0) {
    for (const k of [10, 20, 30, 40, 50, 60, 70]) {
      await bptree.set(`k:${String(k).padStart(3, "0")}`, `val-${k}`);
    }
  }

  for (const id of activeNodes) {
    await cluster.addNode(id);
  }
  // Αρχικά δεδομένα στο cluster αν είναι άδειο
  const dist = await cluster.getDistribution();
  const totalClusterKeys = Object.values(dist).reduce((a, b) => a + b, 0);
  if (totalClusterKeys === 0) {
    for (let i = 1; i <= 12; i++) {
      await cluster.set(`user:${i}`, `data-${i}`);
    }
  }

  await vectorDb.init();
  // Αρχικά 4D embeddings: [Φύση, Τεχνολογία, Φαγητό, Ζώα]
  if (vectorDb.search([1, 1, 1, 1], 1).length === 0) {
    await vectorDb.upsert("doc:wasm", [0.05, 0.98, 0.0, 0.0], {
      title: "WebAssembly & AssemblyScript",
    });
    await vectorDb.upsert("doc:db", [0.0, 0.92, 0.05, 0.0], {
      title: "LSM-Tree & B+ Tree Internals",
    });
    await vectorDb.upsert("doc:olympus", [0.95, 0.0, 0.1, 0.85], {
      title: "Άγρια πανίδα του Ολύμπου",
    });
    await vectorDb.upsert("doc:food", [0.15, 0.0, 0.98, 0.05], {
      title: "Παραδοσιακή ελληνική κουζίνα",
    });
    await vectorDb.upsert("doc:ai-chef", [0.1, 0.75, 0.8, 0.0], {
      title: "AI Συνταγές Μαγειρικής",
    });
    await vectorDb.upsert("doc:pets", [0.5, 0.05, 0.3, 0.95], {
      title: "Φροντίδα κατοικίδιων ζώων",
    });
  }
}

// Βοηθητική: ανάγνωση JSON body
async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: http.ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

// ------------------------------------------------------------------
// HTTP Router
// ------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    // 1. Εξυπηρέτηση του Frontend (public/index.html)
    if (req.method === "GET" && path === "/") {
      const html = await readFile(
        join(process.cwd(), "public/index.html"),
        "utf8",
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    // ================================================================
    // API: Consistent Hashing Cluster
    // ================================================================
    if (req.method === "GET" && path === "/api/cluster/state") {
      const distribution = await cluster.getDistribution();
      // Υπολογισμός θέσεων στον κύκλο (0..1) για το SVG
      const ringPoints: Array<{ nodeId: string; angle: number; hash: number }> =
        [];
      for (const nodeId of activeNodes) {
        for (let i = 0; i < 6; i++) {
          const h = fnv1a32(encoder.encode(`${nodeId}#${i}`));
          ringPoints.push({ nodeId, hash: h, angle: h / 0xffffffff });
        }
      }
      ringPoints.sort((a, b) => a.angle - b.angle);

      return sendJson(res, {
        nodes: Array.from(activeNodes),
        deadNodes: Array.from(deadNodes),
        distribution,
        ringPoints,
      });
    }

    if (req.method === "GET" && path === "/api/cluster/lookup") {
      const key = url.searchParams.get("key") ?? "";
      const hash = fnv1a32(encoder.encode(key));
      const replicas = cluster.getNodesForKey(key);
      let value: string | null = null;
      let error: string | null = null;
      try {
        value = await cluster.get(key);
      } catch (e: any) {
        error = e.message;
      }
      return sendJson(res, {
        key,
        hash,
        angle: hash / 0xffffffff,
        replicas,
        value,
        error,
      });
    }

    if (req.method === "POST" && path === "/api/cluster/set") {
      const { key, value } = await readJson(req);
      const acked = await cluster.set(key, value);
      return sendJson(res, { ok: true, acked });
    }

    if (req.method === "POST" && path === "/api/cluster/add-node") {
      const nextId = `node-${activeNodes.size + 1}`;
      activeNodes.add(nextId);
      await cluster.addNode(nextId);
      const moved = await cluster.rebalance();
      return sendJson(res, { ok: true, nodeId: nextId, moved });
    }

    if (req.method === "POST" && path === "/api/cluster/toggle-node") {
      const { nodeId } = await readJson(req);
      if (deadNodes.has(nodeId)) {
        deadNodes.delete(nodeId);
        cluster.reviveNode(nodeId);
      } else {
        deadNodes.add(nodeId);
        cluster.killNode(nodeId);
      }
      return sendJson(res, { ok: true, deadNodes: Array.from(deadNodes) });
    }

    // ================================================================
    // API: LSM-Tree Explorer
    // ================================================================
    if (req.method === "GET" && path === "/api/lsm/state") {
      const entries = await lsm.scan("", "\uffff");
      let files: string[] = [];
      try {
        files = (await readdir(LSM_DIR)).sort();
      } catch {
        files = [];
      }
      return sendJson(res, {
        entries: entries.map(([key, value]) => ({ key, value })),
        files,
      });
    }

    if (req.method === "POST" && path === "/api/lsm/set") {
      const { key, value } = await readJson(req);
      await lsm.set(key, value);
      return sendJson(res, { ok: true });
    }

    if (req.method === "POST" && path === "/api/lsm/delete") {
      const { key } = await readJson(req);
      await lsm.delete(key);
      return sendJson(res, { ok: true });
    }

    // ================================================================
    // API: Vector Search (Wasm)
    // ================================================================
    if (req.method === "POST" && path === "/api/vector/search") {
      const { query, topK = 5 } = await readJson(req);
      const t0 = performance.now();
      const results = vectorDb.search(query, topK);
      const ms = Number((performance.now() - t0).toFixed(3));
      return sendJson(res, { results, ms });
    }

    if (req.method === "POST" && path === "/api/vector/upsert") {
      const { id, title, vector } = await readJson(req);
      await vectorDb.upsert(id, vector, { title });
      return sendJson(res, { ok: true });
    }

    // ================================================================
    // API: Raft Consensus Visualizer
    // ================================================================
    if (req.method === "GET" && path === "/api/raft/state") {
      return sendJson(res, {
        nodes: raftNodes.map((n) => ({
          id: n.id,
          offline: raftOffline.has(n.id),
          role: raftOffline.has(n.id) ? "Offline" : n.role,
          term: n.currentTerm,
          votedFor: n.votedFor,
          commitIndex: n.commitIndex,
          log: n.log,
          stateMachine: Object.fromEntries(n.stateMachine),
        })),
      });
    }

    if (req.method === "POST" && path === "/api/raft/propose") {
      const { key, value } = await readJson(req);
      const leader = raftNodes.find(
        (n) => !raftOffline.has(n.id) && n.role === "Leader",
      );
      if (!leader) {
        return sendJson(
          res,
          {
            error:
              "Δεν υπάρχει ενεργός Leader αυτή τη στιγμή (έλλειψη Quorum)!",
          },
          400,
        );
      }
      const committed = leader.propose(key, value);
      return sendJson(res, { ok: true, leaderId: leader.id, committed });
    }

    if (req.method === "POST" && path === "/api/raft/toggle-node") {
      const { nodeId } = await readJson(req);
      if (raftOffline.has(nodeId)) {
        raftOffline.delete(nodeId);
        raftNetwork.reconnect(nodeId);
      } else {
        raftOffline.add(nodeId);
        raftNetwork.disconnect(nodeId);
      }
      return sendJson(res, { ok: true, offline: Array.from(raftOffline) });
    }

    // ================================================================
    // API: B+ Tree & LRU Buffer Pool Visualizer
    // ================================================================
    if (req.method === "GET" && path === "/api/bptree/state") {
      const levels = await bptree.dumpLevels();
      const stats = bptree.pool.getStats();
      const frames = bptree.pool.inspectFrames();
      return sendJson(res, {
        height: levels.length,
        stats,
        frames,
        levels,
      });
    }

    if (req.method === "POST" && path === "/api/bptree/set") {
      const { key, value } = await readJson(req);
      await bptree.set(key, value);
      return sendJson(res, { ok: true });
    }

    if (req.method === "GET" && path === "/api/bptree/get") {
      const key = url.searchParams.get("key") ?? "";
      const value = await bptree.get(key);
      return sendJson(res, { key, value });
    }

    if (req.method === "POST" && path === "/api/bptree/flush") {
      await bptree.pool.flushAll();
      return sendJson(res, { ok: true });
    }

    sendJson(res, { error: "Not Found" }, 404);
  } catch (err: any) {
    sendJson(res, { error: err?.message ?? String(err) }, 400);
  }
});

initEngines().then(() => {
  server.listen(PORT, () => {
    console.log(`🚀 Unified DB Dashboard τρέχει στο: http://localhost:${PORT}`);
  });
});
