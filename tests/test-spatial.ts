// Ελέγχει:
// - Την πιστότητα του Wasm Geohash encoder / decoder σε πραγματικές ελληνικές συντεταγμένες
//   (Αθήνα "swbb5f", Λάρισα "srpcw0").
// - Το Boundary Crossing Test: δύο καταστήματα σε απόσταση ~22 μέτρων που βρίσκονται
//   σε διαφορετικά Geohash κελιά.
// - 100 % Recall σε 50.000 σημεία πάνω στο B + Tree(καθώς και επαλήθευση συμβατότητας
//   με το LSMTreeDB), συγκρίνοντας με εξαντλητική σάρωση Haversine.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import {
  GeohashBPlusTree,
  WasmSpatialEngine,
  type SpatialPoint,
} from "../host/wasm-spatial.ts";
import { LSMTreeDB } from "../host/lsm.ts";

const TEST_DIR = "spatial-test-data";

function measureSyncOrAsync(
  fn: () => Promise<void>,
  runs = 15,
  warmup = 3,
): Promise<number> {
  return (async () => {
    for (let i = 0; i < warmup; i++) await fn();
    const t0 = performance.now();
    for (let i = 0; i < runs; i++) await fn();
    return (performance.now() - t0) / runs;
  })();
}

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm Geohash + B+ Tree Spatial Indexing...\n",
  );

  const btree = new GeohashBPlusTree(64);
  const spatial = new WasmSpatialEngine(btree, 60_000);

  // ==================================================================
  // 1. Έλεγχος Wasm Geohash Encoding / Decoding & Γνωστών Σημείων
  // ==================================================================
  const ghAthens = spatial.encode(37.9838, 23.7275, 6);
  const ghLarissa = spatial.encode(39.639, 22.4191, 6);

  assert.equal(
    ghAthens,
    "swbb5f",
    "Το Geohash-6 του Συντάγματος (Αθήνα) είναι swbb5f",
  );
  assert.equal(ghLarissa, "srpcw0", "Το Geohash-6 της Λάρισας είναι srpcw0");

  const gh12 = spatial.encode(39.639, 22.4191, 12);
  const decoded = spatial.decode(gh12);
  assert.ok(Math.abs(decoded.centerLat - 39.639) < 1e-6);
  assert.ok(Math.abs(decoded.centerLon - 22.4191) < 1e-6);
  console.log(
    `✅ 1. Wasm O(1) Geohash Codec (Αθήνα="${ghAthens}", Λάρισα="${ghLarissa}", 12-char="${gh12}"): OK`,
  );

  // ==================================================================
  // 2. Boundary Edge-Case Test: 2 σημεία ~22m δίπλα, αλλά σε ΔΙΑΦΟΡΕΤΙΚΟ κελί!
  // ==================================================================
  const cellBounds = spatial.decode("srpcw0");
  // Τοποθετούμε τον χρήστη 10m δυτικά από το ανατολικό σύνορο του κελιού srpcw0
  // και ένα καφέ 10m ανατολικά (μέσα στο γειτονικό κελί!)
  const borderLat = cellBounds.centerLat;
  const userLon = cellBounds.maxLon - 0.00012;
  const cafeLon = cellBounds.maxLon + 0.00012;

  const boundaryEngine = new WasmSpatialEngine(new GeohashBPlusTree(16));
  await boundaryEngine.insertPoint({
    id: "cafe-across-border",
    name: "Borderline Espresso",
    lat: borderLat,
    lon: cafeLon,
  });

  const userCell6 = boundaryEngine.encode(borderLat, userLon, 6);
  const cafeCell6 = boundaryEngine.encode(borderLat, cafeLon, 6);
  assert.notEqual(
    userCell6,
    cafeCell6,
    "Τα δύο σημεία πρέπει να ανήκουν σε διαφορετικά Geohash-6 κελιά!",
  );

  const borderRes = await boundaryEngine.nearbySearch(borderLat, userLon, 100);
  assert.equal(
    borderRes.results.length,
    1,
    "Το 9-Cell search πρέπει να βρει το σημείο πέρα από το σύνορο!",
  );
  console.log(
    `✅ 2. Cell Boundary Crossing (${userCell6} <-> ${cafeCell6}, απόσταση=${borderRes.results[0].distanceMeters.toFixed(1)}m): OK`,
  );

  // ==================================================================
  // 3. 50.000 POIs σε όλη την Ελλάδα μέσα στο B+ Tree (100% Recall Check)
  // ==================================================================
  const NUM_POIS = 50_000;
  const allPois: SpatialPoint[] = new Array(NUM_POIS);

  // Γεννήτρια ντετερμινιστικών σημείων στην ελληνική επικράτεια: lat [35..41.5], lon [19.5..26.5]
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let i = 0; i < NUM_POIS; i++) {
    const p: SpatialPoint = {
      id: `poi-${i}`,
      name: `Κατάστημα #${i}`,
      lat: 35.0 + nextRand() * 6.5,
      lon: 19.5 + nextRand() * 7.0,
    };
    allPois[i] = p;
    await spatial.insertPoint(p);
  }

  // Ερώτημα: Όλα τα σημεία σε ακτίνα 3.5 km (3500m) γύρω από το κέντρο της Λάρισας
  const qLat = 39.639;
  const qLon = 22.4191;
  const radiusM = 3_500;

  const btreeReport = await spatial.nearbySearch(qLat, qLon, radiusM);

  // Brute-force Haversine επαλήθευση πάνω σε όλα τα 50.000 σημεία
  const bruteForceIds: string[] = [];
  for (let i = 0; i < NUM_POIS; i++) {
    const d = spatial.distanceMeters(
      qLat,
      qLon,
      allPois[i].lat,
      allPois[i].lon,
    );
    if (d <= radiusM) bruteForceIds.push(allPois[i].id);
  }

  assert.equal(
    btreeReport.results.length,
    bruteForceIds.length,
    "Το 9-Cell Geohash B+ Tree search πρέπει να έχει 100% Recall (0 χαμένα σημεία)!",
  );
  assert.deepEqual(
    btreeReport.results.map((r) => r.id).sort(),
    bruteForceIds.sort(),
  );
  console.log(
    `✅ 3. 100% Exact Recall σε 50.000 POIs (Βρέθηκαν: ${btreeReport.results.length}, Leaves visited: ${btreeReport.btreeLeavesVisited}/${btreeReport.totalBtreeLeaves}): OK`,
  );

  // ==================================================================
  // 4. Έλεγχος Plug-and-Play Συμβατότητας και με το Disk LSMTreeDB
  // ==================================================================
  const lsm = new LSMTreeDB(TEST_DIR, 64);
  await lsm.init();
  const lsmSpatial = new WasmSpatialEngine(lsm, 1000);
  await lsmSpatial.insertPoint({
    id: "athens-1",
    name: "Ακρόπολη",
    lat: 37.9715,
    lon: 23.7257,
  });
  await lsmSpatial.insertPoint({
    id: "athens-2",
    name: "Μοναστηράκι",
    lat: 37.9763,
    lon: 23.7259,
  });
  await lsmSpatial.insertPoint({
    id: "thess-1",
    name: "Λευκός Πύργος",
    lat: 40.6264,
    lon: 22.9484,
  });

  const athensNearby = await lsmSpatial.nearbySearch(37.975, 23.726, 1_500);
  assert.equal(athensNearby.results.length, 2);
  await lsm.close();
  console.log("✅ 4. Ενοποίηση WasmSpatialEngine πάνω από Disk LSMTreeDB: OK");

  // ==================================================================
  // 5. BENCHMARK: Pure JS Full Scan vs B+ Tree Geohash + Wasm Haversine
  // ==================================================================
  const jsHaversine = (
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number => {
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return 6371008.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };

  let sink = 0;
  const msFullScanJs = await measureSyncOrAsync(
    async () => {
      const found: SpatialPoint[] = [];
      for (let i = 0; i < NUM_POIS; i++) {
        const p = allPois[i];
        if (jsHaversine(qLat, qLon, p.lat, p.lon) <= radiusM) {
          found.push(p);
        }
      }
      sink += found.length;
    },
    20,
    4,
  );

  const msBtreeWasm = await measureSyncOrAsync(
    async () => {
      const rep = await spatial.nearbySearch(qLat, qLon, radiusM);
      sink += rep.results.length;
    },
    30,
    5,
  );
  if (sink === -1) console.log(sink);

  console.log(
    `\n📊 Απόδοση Nearby Search (Ακτίνα 3.5 km σε ${NUM_POIS.toLocaleString()} POIs):`,
  );
  console.table([
    {
      Μέθοδος: "Full Table Scan (JS Haversine σε 50k POIs)",
      "Φύλλα B+ Tree": "N/A (Full Scan)",
      "Υποψήφια Σημεία": NUM_POIS.toLocaleString(),
      "Χρόνος (ms)": Number(msFullScanJs.toFixed(3)),
      Speedup: "1.0x",
    },
    {
      Μέθοδος: `9-Cell Geohash-${btreeReport.precisionUsed} B+ Tree + Wasm Haversine`,
      "Φύλλα B+ Tree": `${btreeReport.btreeLeavesVisited} / ${btreeReport.totalBtreeLeaves}`,
      "Υποψήφια Σημεία": btreeReport.candidatesEvaluated.toLocaleString(),
      "Χρόνος (ms)": Number(msBtreeWasm.toFixed(3)),
      Speedup: `${(msFullScanJs / msBtreeWasm).toFixed(1)}x`,
    },
  ]);

  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "\n🎉 Όλες οι δοκιμές Wasm Geohash & Spatial Indexing πέρασαν επιτυχώς!",
  );
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
