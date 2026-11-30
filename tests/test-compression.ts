// Ελέγχει 100 % lossless αποσυμπίεση σε 500.000 γραμμές ανά στήλη
// (2MB ασυμπίεστα ανά στήλη) και συγκρίνει:
// - Λόγο Συμπίεσης(Compression Ratio) σε city_id(RLE),
//   payment_tier(Bit - Packing 3 - bit) και event_timestamp(Delta + ZigZag + Bit - Packing).
// - Ταχύτητα Αποσυμπίεσης (GB/s throughput) Pure JS εναντίον Wasm.
// - Compressed Execution(Predicate Pushdown): μέτρηση WHERE
// city_id = 3 απευθείας πάνω στο συμπιεσμένο RLE buffer εναντίον πλήρους σάρωσης Int32Array.
//
// Θα δεις τρία κλασικά αποτελέσματα αναλυτικών βάσεων:
// - Το city_id πέφτει από 2.00 MB σε ~5 KB(~400x μικρότερο) και
//   αποσυμπιέζεται με ταχύτητες πολλών GB / s χάρη στο i32x4.splat.
// - Τα payment_tier και event_ts συμπιέζονται 6.4x – 10.7x χωρίς καμία
//   απώλεια ακρίβειας.
// - Το ερώτημα WHERE city_id = 3 τρέχει δεκάδες έως εκατοντάδες φορές
//   γρηγορότερα πάνω στα συμπιεσμένα RLE δεδομένα απ' ό,τι πάνω σε
//   ασυμπίεστο πίνακα στη RAM!

import assert from "node:assert/strict";
import { WasmColumnCompressor } from "../host/wasm-compression.ts";

function measureMs(fn: () => void, runs = 30, warmup = 5): number {
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
}

// Pure JS reference decoders για δίκαιο συγκριτικό benchmark
function jsDecodeRle(
  runsVal: Int32Array,
  runsLen: Uint32Array,
  out: Int32Array,
): void {
  let pos = 0;
  for (let r = 0; r < runsVal.length; r++) {
    const v = runsVal[r];
    const len = runsLen[r];
    out.fill(v, pos, pos + len);
    pos += len;
  }
}

function jsDecodeDeltaBitPack(
  packedWords: Uint32Array,
  count: number,
  firstVal: number,
  bw: number,
  out: Int32Array,
): void {
  out[0] = firstVal;
  const mask = bw === 32 ? 0xffffffff : (1 << bw) - 1;
  let bitBuf = 0n;
  let bitCount = 0;
  let wordIdx = 0;
  let acc = firstVal;
  const bwBig = BigInt(bw);
  const maskBig = BigInt(mask >>> 0);

  for (let i = 1; i < count; i++) {
    if (bitCount < bw) {
      const next =
        wordIdx < packedWords.length
          ? BigInt(packedWords[wordIdx++] >>> 0)
          : 0n;
      bitBuf |= next << BigInt(bitCount);
      bitCount += 32;
    }
    const zz = Number(bitBuf & maskBig) >>> 0;
    bitBuf >>= bwBig;
    bitCount -= bw;

    const delta = (zz >>> 1) ^ -(zz & 1);
    acc = (acc + delta) | 0;
    out[i] = acc;
  }
}

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών & Benchmarks Wasm Columnar Compression (DuckDB/Parquet style)...\n",
  );

  const N = 500_000; // 500.000 γραμμές = 2.000.000 bytes (2 MB) ανά στήλη
  const rawBytes = N * 4;
  const engine = new WasmColumnCompressor(N);

  // ==================================================================
  // ΣΤΗΛΗ 1: city_id (Ταξινομημένα partitions / χαμηλή πληθικότητα -> RLE)
  // ==================================================================
  const cityCol = new Int32Array(N);
  let idx = 0;
  let cityId = 1;
  while (idx < N) {
    // Runs μήκους 400..1200 γραμμών
    const runLen = Math.min(N - idx, 400 + ((cityId * 137) % 800));
    cityCol.fill(cityId % 12, idx, idx + runLen);
    idx += runLen;
    cityId++;
  }

  engine.loadColumnI32(cityCol);
  const rleBlock = engine.encodeRle(N);
  const rleDecodedCount = engine.decodeRleSimd();
  assert.equal(rleDecodedCount, N);
  assert.deepEqual(
    engine.getDecompressedI32(N),
    cityCol,
    "Το RLE decode πρέπει να είναι 100% lossless!",
  );

  // Έλεγχος Direct Query πάνω στο συμπιεσμένο RLE χωρίς αποσυμπίεση!
  let expectedMatches = 0;
  for (let i = 0; i < N; i++) if (cityCol[i] === 3) expectedMatches++;
  const rleMatches = engine.countEqualsOnCompressedRle(3);
  assert.equal(
    rleMatches,
    expectedMatches,
    "Το RLE Compressed Pushdown έδωσε λάθος πλήθος!",
  );
  console.log(
    `✅ 1. RLE Lossless + Compressed Scan Pushdown (matches=${rleMatches.toLocaleString()}): OK`,
  );

  // ==================================================================
  // ΣΤΗΛΗ 2: payment_tier (Τιμές 0..6 -> 3-bit Bit-Packing)
  // ==================================================================
  const tierCol = new Uint32Array(N);
  for (let i = 0; i < N; i++) {
    tierCol[i] = (i * 2654435761) % 7; // Τιμές [0..6] -> χωράνε σε 3 bits!
  }

  engine.loadColumnU32(tierCol);
  const bpBlock = engine.encodeBitPack(N);
  assert.equal(
    bpBlock.bitWidth,
    3,
    "Οι τιμές 0..6 έπρεπε να ανιχνευθούν ως 3-bit!",
  );
  const bpDecodedCount = engine.decodeBitPack();
  assert.equal(bpDecodedCount, N);
  assert.deepEqual(
    engine.getDecompressedU32(N),
    tierCol,
    "Το Bit-Packing πρέπει να είναι 100% lossless!",
  );
  console.log(
    `✅ 2. SIMD Bit-Width Detection (${bpBlock.bitWidth} bits) & 64-bit Bit-Packing: OK`,
  );

  // ==================================================================
  // ΣΤΗΛΗ 3: sensor_ts / metric (Timestamps με μικρές +/- διακυμάνσεις -> Delta + ZigZag + BitPack)
  // ==================================================================
  const tsCol = new Int32Array(N);
  let curTs = 1_760_000_000;
  for (let i = 0; i < N; i++) {
    // Μικρά θετικά ΚΑΙ αρνητικά out-of-order jitter [-3 .. +12] -> ZigZag < 32 (5 bits)!
    const jitter = ((i * 31) % 16) - 3;
    curTs += jitter;
    tsCol[i] = curTs;
  }

  engine.loadColumnI32(tsCol);
  const deltaBlock = engine.encodeDeltaBitPack(N);
  const deltaDecodedCount = engine.decodeDeltaBitPack();
  assert.equal(deltaDecodedCount, N);
  assert.deepEqual(
    engine.getDecompressedI32(N),
    tsCol,
    "Το Delta + ZigZag + Bit-Packing πρέπει να είναι 100% lossless (και για αρνητικά deltas)!",
  );
  console.log(
    `✅ 3. Delta + ZigZag + Bit-Packing (${deltaBlock.bitWidth}-bit deltas με αρνητικό jitter): OK`,
  );

  // ==================================================================
  // BENCHMARKS: Συμπίεση, Ταχύτητα Decode & Direct Compressed Scan
  // ==================================================================
  // 1. Μέτρηση Decode ταχύτητας για Delta+BitPack (JS vs Wasm)
  engine.loadColumnI32(tsCol);
  engine.encodeDeltaBitPack(N);

  const wasmCompWords = new Uint32Array(
    engine.getDecompressedI32(1).buffer,
    deltaBlock.ptr + 12,
    Math.ceil((deltaBlock.byteLength - 12) / 4),
  ).slice();
  const jsOut = new Int32Array(N);

  const msJsDeltaDecode = measureMs(
    () => {
      jsDecodeDeltaBitPack(
        wasmCompWords,
        N,
        tsCol[0],
        deltaBlock.bitWidth!,
        jsOut,
      );
    },
    15,
    3,
  );

  const msWasmDeltaDecode = measureMs(
    () => {
      engine.decodeDeltaBitPack();
    },
    30,
    5,
  );

  // 2. Μέτρηση RLE Decode & Direct RLE Filter Scan vs Uncompressed Array Scan
  engine.loadColumnI32(cityCol);
  engine.encodeRle(N);
  const msWasmRleDecode = measureMs(
    () => {
      engine.decodeRleSimd();
    },
    40,
    5,
  );

  let sink = 0;
  const msRawScan = measureMs(
    () => {
      let c = 0;
      for (let i = 0; i < N; i++) if (cityCol[i] === 3) c++;
      sink ^= c;
    },
    40,
    5,
  );

  const msCompressedRleScan = measureMs(
    () => {
      sink ^= engine.countEqualsOnCompressedRle(3);
    },
    40,
    5,
  );
  if (sink === 42424242) console.log(sink);

  // 3. Μέτρηση BitPack Decode
  engine.loadColumnU32(tierCol);
  engine.encodeBitPack(N);
  const msWasmBpDecode = measureMs(
    () => {
      engine.decodeBitPack();
    },
    30,
    5,
  );

  const fmtSize = (b: number) =>
    b < 1024 * 100
      ? `${(b / 1024).toFixed(1)} KB`
      : `${(b / (1024 * 1024)).toFixed(2)} MB`;
  const fmtThroughput = (ms: number) =>
    `${(rawBytes / (1024 * 1024 * 1024) / (ms / 1000)).toFixed(2)} GB/s`;

  console.log(
    `\n📊 Πίνακας 1: Συμπίεση & Ρυθμός Αποσυμπίεσης (${N.toLocaleString()} γραμμές = 2.00 MB / στήλη):`,
  );
  console.table([
    {
      Στήλη: "city_id (Sorted Partitions)",
      Αλγόριθμος: "Wasm RLE + SIMD Splat",
      "Αρχικό Μέγεθος": fmtSize(rawBytes),
      Συμπιεσμένο: fmtSize(rleBlock.byteLength),
      "Λόγος Συμπίεσης": `${(rawBytes / rleBlock.byteLength).toFixed(1)}x`,
      "Decode Time": `${msWasmRleDecode.toFixed(3)} ms`,
      Throughput: fmtThroughput(msWasmRleDecode),
    },
    {
      Στήλη: "payment_tier (Values 0..6)",
      Αλγόριθμος: `Wasm Bit-Packing (${bpBlock.bitWidth}-bit)`,
      "Αρχικό Μέγεθος": fmtSize(rawBytes),
      Συμπιεσμένο: fmtSize(bpBlock.byteLength),
      "Λόγος Συμπίεσης": `${(rawBytes / bpBlock.byteLength).toFixed(1)}x`,
      "Decode Time": `${msWasmBpDecode.toFixed(3)} ms`,
      Throughput: fmtThroughput(msWasmBpDecode),
    },
    {
      Στήλη: "event_ts (Timestamps + Jitter)",
      Αλγόριθμος: `Wasm Delta + ZigZag + ${deltaBlock.bitWidth}-bit Pack`,
      "Αρχικό Μέγεθος": fmtSize(rawBytes),
      Συμπιεσμένο: fmtSize(deltaBlock.byteLength),
      "Λόγος Συμπίεσης": `${(rawBytes / deltaBlock.byteLength).toFixed(1)}x`,
      "Decode Time": `${msWasmDeltaDecode.toFixed(3)} ms`,
      Throughput: fmtThroughput(msWasmDeltaDecode),
    },
  ]);

  console.log(
    "⚡ Πίνακας 2: Συγκρίσεις Ταχύτητας (JS vs Wasm & Compressed Execution):",
  );
  console.table([
    {
      Δοκιμή: "Delta + ZigZag + BitPack Decode (500k rows)",
      Baseline: `Pure JS (${msJsDeltaDecode.toFixed(3)} ms)`,
      Wasm: `Wasm 64-bit Register (${msWasmDeltaDecode.toFixed(3)} ms)`,
      Speedup: `${(msJsDeltaDecode / msWasmDeltaDecode).toFixed(1)}x`,
    },
    {
      Δοκιμή: "SELECT COUNT(*) WHERE city_id = 3 (500k rows)",
      Baseline: `Raw Int32Array Scan (${msRawScan.toFixed(4)} ms)`,
      Wasm: `Direct Scan on Wasm RLE (${msCompressedRleScan.toFixed(4)} ms)`,
      Speedup: `${(msRawScan / msCompressedRleScan).toFixed(0)}x`,
    },
  ]);

  console.log(
    "\n🎉 Όλες οι δοκιμές Wasm Columnar Compression πέρασαν επιτυχώς!",
  );
}

runTests();
