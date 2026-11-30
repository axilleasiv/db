import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";

const TESTS = [
  "tests/test-bitcask.ts",
  "tests/test-lsm.ts",
  "tests/test-tx.ts",
  "tests/test-quorum.ts",
  "tests/test-cluster.ts",
  "tests/test-raft.ts",
  "tests/test-vector.ts",
  "tests/test-quantization.ts",
  "tests/test-ivf.ts",
  "tests/test-hnsw.ts",
  "tests/test-wasm-bptree.ts",
  "tests/test-bptree.ts",
  "tests/test-hybrid.ts",
  "tests/test-wasm-hybrid.ts",
  "tests/test-optimizer.ts",
  "tests/test-query.ts",
  "tests/test-sql.ts",
  "tests/test-vectorized-query.ts",
  "tests/test-2pc.ts",
  "tests/test-recovery.ts",
  "tests/test-vector-clock.ts",
  "tests/test-crdt.ts",
  "tests/test-merkle.ts",
  "tests/test-wasm-crdt.ts",
  "tests/test-compression.ts",
  "tests/test-resp.ts",
  "tests/test-timeseries.ts",
  "tests/test-2pl-deadlock.ts",
  "tests/test-sketches.ts",
  "tests/test-spatial.ts",
  "tests/test-graph.ts",
  "tests/test-roaring.ts",
  "tests/test-cdc-mv.ts",
  "tests/test-external-sort.ts",
  "tests/test-fuzzy.ts",
  "tests/test-pq.ts",
  "tests/test-swim-gossip.ts",
  "tests/test-art.ts",
  "tests/test-page-encryption.ts",
  "tests/test-s3fifo.ts",
  "tests/test-filters.ts",
  "tests/test-ssi.ts",
  "tests/test-cbo.ts",
  "tests/test-consistent-hashing.ts",
];

// Προσωρινοί φάκελοι δεδομένων που καθαρίζονται στο τέλος
const TEMP_DIRS = [
  "bitcask-test-data",
  "lsm-test-data",
  "tx-test-data",
  "cluster-test-data",
  "quorum-test-data",
  "vector-test-data",
  "hybrid-test-data",
  "optimizer-test-data",
  "query-test-data",
  "sql-test-data",
  "recovery-test-data",
  "merkle-test-data",
  "spatial-test-data",
  "external-sort-test-data",
  "tde-test-data",
];

async function runAll() {
  console.log("🧪 Εκτέλεση όλων των test suites...\n");
  const startAll = performance.now();
  let failed = 0;

  for (const file of TESTS) {
    const start = performance.now();
    console.log(`▶ ${file}`);

    const res = spawnSync(process.execPath, [file], { stdio: "inherit" });
    const ms = (performance.now() - start).toFixed(0);

    if (res.status !== 0) {
      console.error(`❌ Απέτυχε: ${file} (${ms}ms)\n`);
      failed++;
    } else {
      console.log(`✔ Ολοκληρώθηκε: ${file} (${ms}ms)\n`);
    }
  }

  // Καθαρισμός προσωρινών φακέλων
  await Promise.all(
    TEMP_DIRS.map((dir) => rm(dir, { recursive: true, force: true })),
  );

  const totalMs = (performance.now() - startAll).toFixed(0);
  console.log("─".repeat(50));
  if (failed > 0) {
    console.error(
      `❌ Απέτυχαν ${failed}/${TESTS.length} suites (${totalMs}ms)`,
    );
    process.exit(1);
  } else {
    console.log(
      `🎉 Πέρασαν όλα τα ${TESTS.length}/${TESTS.length} suites σε ${totalMs}ms!`,
    );
  }
}

runAll();
