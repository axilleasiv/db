// Ελέγχει bit -for-bit lossless ακρίβεια IEEE - 754(ακόμα και σε ακραίες τιμές,
// αρνητικά out - of - order jumps και spikes), επαληθεύει τα Zone Map skips
// και τα 1 - minute rollups, και συγκρίνει τη μνήμη και την ταχύτητα
// ερωτημάτων σε 200.000 σημεία τηλεμετρίας:
//
// Θα παρατηρήσεις:
// - Στο datacenter.temp, τα 200.000 σημεία(3.05 MB σε δυαδική μορφή
//   ή ~12 MB ως αντικείμενα JS) συμπιέζονται σε κάτω από 100 KB(~0.4–0.5
//   bytes / σημείο, πάνω από 30x συμπίεση) επειδή οι επαναλαμβανόμενες
//   μετρήσεις γράφονται κυριολεκτικά σε 2 bits(0 για timestamp + 0 για τιμή)!
// - Ακόμα και στο ευμετάβλητο server.cpu, το μέγεθος πέφτει γύρω στα ~1.8–2.3
//   bytes / σημείο(~7x–9x μικρότερο), ενώ τα ερωτήματα παραθύρου εκτελούνται
//   σε κλάσματα του χιλιοστού του δευτερολέπτου χάρη στον συνδυασμό Zone Map
//   Pruning + Wasm streaming decode.

import assert from "node:assert/strict";
import { WasmTimeSeriesEngine } from "../host/wasm-timeseries.ts";

function measureMs(fn: () => void, runs = 25, warmup = 5): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm Gorilla Time-Series Engine...\n",
  );

  const engine = new WasmTimeSeriesEngine(24 * 1024 * 1024, 4096, 4096);

  // ==================================================================
  // 1. Έλεγχος 100% Bit-Exact Lossless σε ακραίες περιπτώσεις
  //    (σταθερά διαστήματα, jitter, τεράστια άλματα, αρνητικές τιμές, spikes)
  // ==================================================================
  const edgeTs = new Float64Array([
    1_760_000_000,
    1_760_000_010, // +10s
    1_760_000_020, // dod = 0 (1 bit!)
    1_760_000_031, // dod = +1 (9 bits)
    1_760_000_250, // dod = +208 (12 bits)
    1_760_002_000, // dod = +1531 (16 bits)
    1_760_900_000, // dod = +896250 (68 bits full i64!)
    1_760_899_995, // Αρνητικό out-of-order timestamp!
  ]);
  const edgeVals = new Float64Array([
    24.5,
    24.5, // xor = 0 (1 bit!)
    24.625,
    -0.0, // Έλεγχος διατήρησης πρόσημου IEEE-754 (-0.0)
    0.0,
    999999.123456789,
    -42.0000001,
    Math.PI,
  ]);

  engine.ingestBatch("edge:test", edgeTs, edgeVals);
  const decodedEdge = engine.decodeAll("edge:test");

  assert.equal(decodedEdge.timestamps.length, edgeTs.length);
  for (let i = 0; i < edgeTs.length; i++) {
    assert.equal(
      decodedEdge.timestamps[i],
      edgeTs[i],
      `Timestamp mismatch at ${i}`,
    );
    assert.equal(
      Object.is(decodedEdge.values[i], edgeVals[i]),
      true,
      `Bit-exact IEEE-754 value mismatch at ${i}`,
    );
  }
  console.log(
    "✅ 1. Bit-Exact IEEE-754 Lossless Gorilla Codec (όλα τα buckets + -0.0 + out-of-order): OK",
  );

  // ==================================================================
  // 2. Προσομοίωση 200.000 σημείων Server Telemetry (CPU & Sensor Temp)
  // ==================================================================
  const N = 200_000;
  const tsCpu = new Float64Array(N);
  const valCpu = new Float64Array(N);

  const tsTemp = new Float64Array(N);
  const valTemp = new Float64Array(N);

  // JS Object array baseline (όπως αποθηκεύονται συνήθως στη Node.js μνήμη)
  const jsObjects: Array<{ ts: number; val: number }> = new Array(N);

  let t = 1_760_000_000; // Έναρξη Unix seconds
  let temp = 22.5;
  let cpu = 35.0;

  for (let i = 0; i < N; i++) {
    // Σχεδόν σταθερό βήμα 10s (με 5% πιθανότητα μικρού network jitter +/- 1s)
    const step = i % 20 === 0 ? 11 : i % 20 === 1 ? 9 : 10;
    t += step;
    tsCpu[i] = t;
    tsTemp[i] = t;

    // 1. Θερμοκρασία datacenter: αλλάζει αργά ανά 0.25°C (πολλά ίδια διαδοχικά δείγματα)
    if (i % 6 === 0) {
      temp = 20.0 + ((i * 7) % 24) * 0.25;
    }
    valTemp[i] = temp;

    // 2. CPU usage: συνεχείς μικροδιακυμάνσεις με δεκαδικά 0.1%
    cpu = Math.round((30 + Math.sin(i * 0.05) * 15 + (i % 7) * 0.5) * 10) / 10;
    valCpu[i] = cpu;

    jsObjects[i] = { ts: t, val: cpu };
  }

  engine.ingestBatch("datacenter.temp", tsTemp, valTemp);
  engine.ingestBatch("server.cpu", tsCpu, valCpu);

  // Επαλήθευση 100% lossless στα 200.000 σημεία
  const decCpu = engine.decodeAll("server.cpu");
  assert.deepEqual(decCpu.timestamps, tsCpu);
  assert.deepEqual(decCpu.values, valCpu);
  console.log(
    `✅ 2. Lossless αποσυμπίεση ${N.toLocaleString()} σημείων σε ${engine.getCompressionStats("server.cpu").numChunks} Gorilla Chunks: OK`,
  );

  // ==================================================================
  // 3. Έλεγχος Zone Map Pruning & Time-Bucket Rollups (ανά 60s = 1 λεπτό)
  // ==================================================================
  // Παράθυρο 1 ώρας (3600s) στη μέση του dataset
  const winStart = tsCpu[100_000];
  const winEnd = winStart + 3600;

  const wasmAgg = engine.queryRange("server.cpu", winStart, winEnd);

  // Υπολογισμός αναφοράς σε JS
  let refCount = 0;
  let refSum = 0;
  let refMin = Infinity;
  let refMax = -Infinity;
  for (let i = 0; i < N; i++) {
    if (tsCpu[i] >= winStart && tsCpu[i] <= winEnd) {
      refCount++;
      refSum += valCpu[i];
      if (valCpu[i] < refMin) refMin = valCpu[i];
      if (valCpu[i] > refMax) refMax = valCpu[i];
    }
  }

  assert.equal(wasmAgg.count, refCount);
  assert.ok(Math.abs(wasmAgg.sum - refSum) < 1e-9);
  assert.equal(wasmAgg.min, refMin);
  assert.equal(wasmAgg.max, refMax);
  assert.ok(
    wasmAgg.chunksSkipped >= 45,
    "Το Zone Map έπρεπε να προσπεράσει σχεδόν όλα τα εκτός εύρους chunks!",
  );
  console.log(
    `✅ 3. Zone Map Pruning (Scanned: ${wasmAgg.chunksScanned} chunks, Skipped: ${wasmAgg.chunksSkipped} chunks): OK`,
  );

  // Έλεγχος Downsampling ανά 1 λεπτό (60 buckets των 60 δευτερολέπτων = 1 ώρα)
  const buckets = engine.downsample("server.cpu", winStart, 60, 60);
  assert.equal(
    buckets.length,
    60,
    "Κάθε λεπτό της ώρας έπρεπε να έχει μετρήσεις (~6 δείγματα/λεπτό)",
  );

  // Επαλήθευση πρώτου bucket [winStart, winStart + 60)
  let b0Sum = 0;
  let b0Cnt = 0;
  for (let i = 0; i < N; i++) {
    if (tsCpu[i] >= winStart && tsCpu[i] < winStart + 60) {
      b0Cnt++;
      b0Sum += valCpu[i];
    }
  }
  assert.equal(buckets[0].count, b0Cnt);
  assert.ok(Math.abs(buckets[0].avg - b0Sum / b0Cnt) < 1e-9);
  console.log(
    `✅ 4. Streaming 1-Minute Time-Bucket Rollups (60 buckets, avg[0]=${buckets[0].avg.toFixed(2)}%): OK`,
  );

  // ==================================================================
  // 4. BENCHMARKS: Συμπίεση & Ταχύτητα Χρονικών Ερωτημάτων
  // ==================================================================
  const statsTemp = engine.getCompressionStats("datacenter.temp");
  const statsCpu = engine.getCompressionStats("server.cpu");

  console.log(
    `\n📊 Πίνακας 1: Αποτελέσματα Συμπίεσης Gorilla (${N.toLocaleString()} σημεία = 3.05 MB raw binary / ~12.2 MB JS Objects):`,
  );
  console.table([
    {
      Χρονοσειρά: "datacenter.temp (Sensor Telemetry)",
      "Raw Binary (16 B/pt)": `${(statsTemp.rawBytes / (1024 * 1024)).toFixed(2)} MB`,
      "Wasm Gorilla": `${(statsTemp.compressedBytes / 1024).toFixed(1)} KB`,
      "Bytes / Point": statsTemp.bytesPerPoint.toFixed(2),
      "Λόγος Συμπίεσης": `${statsTemp.compressionRatio.toFixed(1)}x`,
    },
    {
      Χρονοσειρά: "server.cpu (Volatile CPU Metric)",
      "Raw Binary (16 B/pt)": `${(statsCpu.rawBytes / (1024 * 1024)).toFixed(2)} MB`,
      "Wasm Gorilla": `${(statsCpu.compressedBytes / 1024).toFixed(1)} KB`,
      "Bytes / Point": statsCpu.bytesPerPoint.toFixed(2),
      "Λόγος Συμπίεσης": `${statsCpu.compressionRatio.toFixed(1)}x`,
    },
  ]);

  // Benchmark Α: 1-Hour Window Aggregation (JS Array<{ts, val}> scan vs Wasm Gorilla + Zone Maps)
  let sink = 0;
  const msJsRange = measureMs(
    () => {
      let s = 0;
      for (let i = 0; i < N; i++) {
        const pt = jsObjects[i];
        if (pt.ts >= winStart && pt.ts <= winEnd) s += pt.val;
      }
      sink += s;
    },
    25,
    5,
  );

  const msWasmRange = measureMs(
    () => {
      const r = engine.queryRange("server.cpu", winStart, winEnd);
      sink += r.sum;
    },
    50,
    5,
  );

  // Benchmark Β: Πλήρης σάρωση & Downsampling 24 ωρών (1.440 buckets του 1 λεπτού)
  const dayBuckets = 1440;
  const dayStart = tsCpu[20_000];
  const dayEnd = dayStart + dayBuckets * 60;

  const msJsDownsample = measureMs(
    () => {
      const sums = new Float64Array(dayBuckets);
      const counts = new Int32Array(dayBuckets);
      for (let i = 0; i < N; i++) {
        const pt = jsObjects[i];
        if (pt.ts >= dayStart && pt.ts < dayEnd) {
          const b = Math.trunc((pt.ts - dayStart) / 60);
          sums[b] += pt.val;
          counts[b]++;
        }
      }
      sink += sums[0] + counts[0];
    },
    20,
    4,
  );

  const msWasmDownsample = measureMs(
    () => {
      const rows = engine.downsample("server.cpu", dayStart, 60, dayBuckets);
      sink += rows[0].avg;
    },
    30,
    5,
  );

  if (sink === -999999) console.log(sink);

  console.log("⚡ Πίνακας 2: Ταχύτητα Αναλυτικών Ερωτημάτων Χρονοσειρών:");
  console.table([
    {
      Ερώτημα: "1-Hour Window AVG/MIN/MAX (μέσα σε 200k points)",
      "Naive JS Objects": `${msJsRange.toFixed(3)} ms`,
      "Wasm Gorilla + Zone Maps": `${msWasmRange.toFixed(3)} ms`,
      Speedup: `${(msJsRange / msWasmRange).toFixed(1)}x`,
    },
    {
      Ερώτημα: "24-Hour Rollup σε 1.440 buckets (ανά 1 λεπτό)",
      "Naive JS Objects": `${msJsDownsample.toFixed(3)} ms`,
      "Wasm Gorilla Streaming": `${msWasmDownsample.toFixed(3)} ms`,
      Speedup: `${(msJsDownsample / msWasmDownsample).toFixed(1)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές του Wasm Gorilla Time-Series Engine πέρασαν επιτυχώς!",
  );
}

runTests();
