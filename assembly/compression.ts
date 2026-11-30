// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let compArena: ArrayBuffer = new ArrayBuffer(0);
let compArenaPtr: usize = 0;
let compArenaCap: i32 = 0;
let compArenaOffset: i32 = 0;

export function compInitArena(totalBytes: i32): u32 {
  const cap = (totalBytes + 15) & ~15;
  compArena = new ArrayBuffer(cap);
  compArenaPtr = changetype<usize>(compArena);
  compArenaCap = cap;
  compArenaOffset = 0;
  return compArenaPtr as u32;
}

export function compResetArena(): void {
  compArenaOffset = 0;
}

export function compAllocAligned(byteLength: i32): u32 {
  const aligned = (byteLength + 15) & ~15;
  if (compArenaOffset + aligned > compArenaCap) {
    unreachable();
  }
  const ptr = compArenaPtr + <usize>compArenaOffset;
  memory.fill(ptr, 0, <usize>aligned);
  compArenaOffset += aligned;
  return ptr as u32;
}

// =====================================================================
// 1. RUN-LENGTH ENCODING (RLE) + SIMD SPLAT DECODE + COMPRESSED SCAN
//    Format: [numRuns: u32] followed by numRuns * [value: i32, len: u32]
// =====================================================================

/**
 * Συμπιέζει στήλη i32 με RLE. Επιστρέφει το μέγεθος σε bytes.
 */
export function compRleEncodeI32(inPtr: usize, count: i32, outPtr: usize): i32 {
  if (count <= 0) {
    store<u32>(outPtr, 0);
    return 4;
  }

  let numRuns: i32 = 0;
  let curVal: i32 = load<i32>(inPtr);
  let curLen: u32 = 1;
  let writePtr: usize = outPtr + 4;

  for (let i: i32 = 1; i < count; i++) {
    const v: i32 = load<i32>(inPtr + ((<usize>i) << 2));
    if (v == curVal) {
      curLen++;
    } else {
      store<i32>(writePtr, curVal);
      store<u32>(writePtr + 4, curLen);
      writePtr += 8;
      numRuns++;
      curVal = v;
      curLen = 1;
    }
  }

  // Εγγραφή τελευταίου run
  store<i32>(writePtr, curVal);
  store<u32>(writePtr + 4, curLen);
  numRuns++;

  store<u32>(outPtr, <u32>numRuns);
  return 4 + (numRuns << 3);
}

/**
 * Αποσυμπιέζει RLE στήλη με SIMD i32x4.splat (4 ακέραιοι ανά store).
 * Επιστρέφει το πλήθος των αποσυμπιεσμένων στοιχείων.
 */
export function compRleDecodeSimdI32(inPtr: usize, outPtr: usize): i32 {
  const numRuns: i32 = <i32>load<u32>(inPtr);
  let readPtr: usize = inPtr + 4;
  let writePtr: usize = outPtr;
  let totalOut: i32 = 0;

  for (let r: i32 = 0; r < numRuns; r++) {
    const val: i32 = load<i32>(readPtr);
    let rem: i32 = <i32>load<u32>(readPtr + 4);
    readPtr += 8;
    totalOut += rem;

    if (rem >= 4) {
      const vec: v128 = i32x4.splat(val);
      while (rem >= 16) {
        v128.store(writePtr, vec);
        v128.store(writePtr + 16, vec);
        v128.store(writePtr + 32, vec);
        v128.store(writePtr + 48, vec);
        writePtr += 64;
        rem -= 16;
      }
      while (rem >= 4) {
        v128.store(writePtr, vec);
        writePtr += 16;
        rem -= 4;
      }
    }

    while (rem > 0) {
      store<i32>(writePtr, val);
      writePtr += 4;
      rem--;
    }
  }

  return totalOut;
}

/**
 * Query Pushdown (DuckDB/ClickHouse trick):
 * Μετράει πόσες γραμμές ισούνται με `target` ΑΠΕΥΘΕΙΑΣ πάνω στο RLE buffer
 * χωρίς να αποσυμπιέσει τη στήλη!
 */
export function compRleCountEqualsI32(inPtr: usize, target: i32): i32 {
  const numRuns: i32 = <i32>load<u32>(inPtr);
  let readPtr: usize = inPtr + 4;
  let matches: i32 = 0;

  for (let r: i32 = 0; r < numRuns; r++) {
    const val: i32 = load<i32>(readPtr);
    const len: i32 = <i32>load<u32>(readPtr + 4);
    if (val == target) {
      matches += len;
    }
    readPtr += 8;
  }
  return matches;
}

// =====================================================================
// 2. BIT-PACKING (SIMD Bit-Width Detection + 64-bit Bitstream Register)
// =====================================================================

/**
 * Υπολογίζει με SIMD OR + Wasm `clz` το ελάχιστο bit-width (0..32)
 * που απαιτείται για να αναπαρασταθούν όλοι οι u32 της στήλης.
 */
export function compMaxBitWidthU32(inPtr: usize, count: i32): i32 {
  let i: i32 = 0;
  const simdLimit: i32 = count & ~3;
  let accVec: v128 = i32x4.splat(0);

  while (i < simdLimit) {
    accVec = v128.or(accVec, v128.load(inPtr + ((<usize>i) << 2)));
    i += 4;
  }

  let orAll: u32 =
    (<u32>i32x4.extract_lane(accVec, 0)) |
    (<u32>i32x4.extract_lane(accVec, 1)) |
    (<u32>i32x4.extract_lane(accVec, 2)) |
    (<u32>i32x4.extract_lane(accVec, 3));

  while (i < count) {
    orAll |= load<u32>(inPtr + ((<usize>i) << 2));
    i++;
  }

  if (orAll == 0) return 0;
  return 32 - <i32>clz(orAll);
}

/**
 * Πακετάρει `count` ακεραίους u32 χρησιμοποιώντας ακριβώς `bitWidth` bits ανά τιμή.
 * Επιστρέφει το πλήθος των bytes που γράφτηκαν στο `outPtr`.
 */
export function compBitPackU32(
  inPtr: usize,
  count: i32,
  bitWidth: i32,
  outPtr: usize,
): i32 {
  if (count <= 0 || bitWidth == 0) return 0;

  if (bitWidth == 32) {
    const bytes = count << 2;
    memory.copy(outPtr, inPtr, <usize>bytes);
    return bytes;
  }

  const mask: u64 = ((<u64>1) << (<u64>bitWidth)) - 1;
  let bitBuf: u64 = 0;
  let bitCount: i32 = 0;
  let outOffset: usize = 0;

  for (let i: i32 = 0; i < count; i++) {
    const v: u64 = (<u64>load<u32>(inPtr + ((<usize>i) << 2))) & mask;
    bitBuf |= v << (<u64>bitCount);
    bitCount += bitWidth;

    if (bitCount >= 32) {
      store<u32>(outPtr + outOffset, <u32>bitBuf);
      outOffset += 4;
      bitBuf >>= 32;
      bitCount -= 32;
    }
  }

  if (bitCount > 0) {
    store<u32>(outPtr + outOffset, <u32>bitBuf);
    outOffset += 4;
  }

  return <i32>outOffset;
}

/**
 * Ξεπακετάρει `count` ακεραίους u32 των `bitWidth` bits πίσω σε πίνακα 32-bit.
 */
export function compBitUnpackU32(
  inPtr: usize,
  count: i32,
  bitWidth: i32,
  outPtr: usize,
): void {
  if (count <= 0) return;

  if (bitWidth == 0) {
    memory.fill(outPtr, 0, <usize>(count << 2));
    return;
  }

  if (bitWidth == 32) {
    memory.copy(outPtr, inPtr, <usize>(count << 2));
    return;
  }

  const mask: u64 = ((<u64>1) << (<u64>bitWidth)) - 1;
  const totalWordsBytes: usize = <usize>(((count * bitWidth + 31) >>> 5) << 2);

  let bitBuf: u64 = 0;
  let bitCount: i32 = 0;
  let inOffset: usize = 0;

  for (let i: i32 = 0; i < count; i++) {
    if (bitCount < bitWidth) {
      const nextWord: u64 =
        inOffset < totalWordsBytes ? <u64>load<u32>(inPtr + inOffset) : 0;
      inOffset += 4;
      bitBuf |= nextWord << (<u64>bitCount);
      bitCount += 32;
    }

    store<u32>(outPtr + ((<usize>i) << 2), <u32>(bitBuf & mask));
    bitBuf >>= <u64>bitWidth;
    bitCount -= bitWidth;
  }
}

// =====================================================================
// 3. DELTA + ZIGZAG + BIT-PACKING PIPELINE (Για Timestamps / IDs / Metrics)
//    Header (12 bytes): [count: u32, firstValue: i32, bitWidth: u32]
// =====================================================================

/**
 * Κωδικοποιεί στήλη i32 με Delta + ZigZag + Bit-Packing.
 * Επιστρέφει το συνολικό μέγεθος σε bytes.
 */
export function compDeltaBitPackEncodeI32(
  inPtr: usize,
  count: i32,
  scratchPtr: usize,
  outPtr: usize,
): i32 {
  if (count <= 0) {
    store<u32>(outPtr, 0);
    return 4;
  }

  const firstVal: i32 = load<i32>(inPtr);
  store<u32>(outPtr, <u32>count);
  store<i32>(outPtr + 4, firstVal);

  if (count == 1) {
    store<u32>(outPtr + 8, 0);
    return 12;
  }

  // Υπολογισμός ZigZag deltas και εύρεση μέγιστου bit-width σε 1 πέρασμα
  let prev: i32 = firstVal;
  let orAll: u32 = 0;
  const deltaCount: i32 = count - 1;

  for (let i: i32 = 0; i < deltaCount; i++) {
    const cur: i32 = load<i32>(inPtr + ((<usize>(i + 1)) << 2));
    const delta: i32 = cur - prev;
    prev = cur;

    // ZigZag: 0 -> 0, -1 -> 1, 1 -> 2, -2 -> 3, ...
    const zz: u32 = <u32>((delta << 1) ^ (delta >> 31));
    store<u32>(scratchPtr + ((<usize>i) << 2), zz);
    orAll |= zz;
  }

  const bw: i32 = orAll == 0 ? 0 : 32 - <i32>clz(orAll);
  store<u32>(outPtr + 8, <u32>bw);

  const payloadBytes = compBitPackU32(scratchPtr, deltaCount, bw, outPtr + 12);
  return 12 + payloadBytes;
}

/**
 * Αποκωδικοποιεί στήλη Delta + ZigZag + Bit-Packing in-place (χωρίς scratch buffer).
 * Επιστρέφει το πλήθος των αποσυμπιεσμένων στοιχείων.
 */
export function compDeltaBitPackDecodeI32(inPtr: usize, outPtr: usize): i32 {
  const count: i32 = <i32>load<u32>(inPtr);
  if (count <= 0) return 0;

  const firstVal: i32 = load<i32>(inPtr + 4);
  store<i32>(outPtr, firstVal);
  if (count == 1) return 1;

  const bw: i32 = <i32>load<u32>(inPtr + 8);
  const deltaCount: i32 = count - 1;

  // Unpack των ZigZag τιμών απευθείας στο outPtr[1..count-1]
  compBitUnpackU32(inPtr + 12, deltaCount, bw, outPtr + 4);

  // In-place ZigZag decode + Prefix Sum (αθροιστική επαναφορά)
  let acc: i32 = firstVal;
  for (let i: i32 = 1; i < count; i++) {
    const off: usize = outPtr + ((<usize>i) << 2);
    const zz: u32 = load<u32>(off);
    const delta: i32 = (<i32>(zz >>> 1)) ^ -(<i32>(zz & 1));
    acc += delta;
    store<i32>(off, acc);
  }

  return count;
}
