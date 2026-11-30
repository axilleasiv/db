// 16-byte aligned Arena αποκλειστικά για τη Time-Series μηχανή (GC root)
let tsArena: ArrayBuffer = new ArrayBuffer(0);
let tsArenaPtr: usize = 0;
let tsArenaCap: i32 = 0;
let tsArenaOffset: i32 = 0;

export function tsInitArena(totalBytes: i32): u32 {
  const cap = (totalBytes + 15) & ~15;
  tsArena = new ArrayBuffer(cap);
  tsArenaPtr = changetype<usize>(tsArena);
  tsArenaCap = cap;
  tsArenaOffset = 0;
  return tsArenaPtr as u32;
}

export function tsResetArena(): void {
  tsArenaOffset = 0;
}

export function tsAllocAligned(byteLength: i32): u32 {
  const aligned = (byteLength + 15) & ~15;
  if (tsArenaOffset + aligned > tsArenaCap) {
    unreachable();
  }
  const ptr = tsArenaPtr + <usize>tsArenaOffset;
  memory.fill(ptr, 0, <usize>aligned);
  tsArenaOffset += aligned;
  return ptr as u32;
}

// =====================================================================
// 64-BIT BITSTREAM WRITER & READER (Zero-allocation Wasm globals)
// =====================================================================
let wBase: usize = 0;
let wOff: usize = 0;
let wBuf: u64 = 0;
let wBits: i32 = 0;

@inline
function wInit(ptr: usize): void {
  wBase = ptr;
  wOff = 0;
  wBuf = 0;
  wBits = 0;
}

@inline
function wWrite32(val: u32, numBits: i32): void {
  if (numBits <= 0) return;
  const mask: u64 = numBits == 32 ? 0xffffffff : ((<u64>1) << (<u64>numBits)) - 1;
  wBuf |= ((<u64>val) & mask) << (<u64>wBits);
  wBits += numBits;
  if (wBits >= 32) {
    store<u32>(wBase + wOff, <u32>wBuf);
    wOff += 4;
    wBuf >>>= 32;
    wBits -= 32;
  }
}

@inline
function wWrite64(val: u64, numBits: i32): void {
  if (numBits <= 32) {
    wWrite32(<u32>val, numBits);
  } else {
    wWrite32(<u32>val, 32);
    wWrite32(<u32>(val >>> 32), numBits - 32);
  }
}

@inline
function wFlush(): i32 {
  if (wBits > 0) {
    store<u32>(wBase + wOff, <u32>wBuf);
    wOff += 4;
    wBuf = 0;
    wBits = 0;
  }
  return <i32>wOff;
}

let rBase: usize = 0;
let rOff: usize = 0;
let rMax: usize = 0;
let rBuf: u64 = 0;
let rBits: i32 = 0;

@inline
function rInit(ptr: usize, byteLen: usize): void {
  rBase = ptr;
  rOff = 0;
  rMax = byteLen;
  rBuf = 0;
  rBits = 0;
}

@inline
function rRead32(numBits: i32): u32 {
  if (numBits <= 0) return 0;
  if (rBits < numBits) {
    const nextWord: u64 = rOff < rMax ? <u64>load<u32>(rBase + rOff) : 0;
    rOff += 4;
    rBuf |= nextWord << (<u64>rBits);
    rBits += 32;
  }
  const mask: u64 = numBits == 32 ? 0xffffffff : ((<u64>1) << (<u64>numBits)) - 1;
  const out: u32 = <u32>(rBuf & mask);
  rBuf >>>= <u64>numBits;
  rBits -= numBits;
  return out;
}

@inline
function rRead64(numBits: i32): u64 {
  if (numBits <= 32) {
    return <u64>rRead32(numBits);
  }
  const lo: u64 = <u64>rRead32(32);
  const hi: u64 = <u64>rRead32(numBits - 32);
  return lo | (hi << 32);
}

// =====================================================================
// GORILLA BLOCK ENCODER & DECODER
// Header (24 bytes): [count: u32, payloadBytes: u32, firstTs: i64, firstVal: f64]
// =====================================================================

/**
 * Συμπιέζει `count` ζεύγη (timestamp, value) σε ένα Gorilla Block.
 * Επιστρέφει το συνολικό μέγεθος του συμπιεσμένου block σε bytes.
 */
export function gorillaEncodeBlock(
  tsInPtr: usize,
  valInPtr: usize,
  count: i32,
  outBlockPtr: usize
): i32 {
  if (count <= 0) {
    store<u32>(outBlockPtr, 0);
    store<u32>(outBlockPtr + 4, 0);
    return 8;
  }

  const firstTs: i64 = <i64>load<f64>(tsInPtr);
  const firstVal: f64 = load<f64>(valInPtr);

  store<u32>(outBlockPtr, <u32>count);
  store<i64>(outBlockPtr + 8, firstTs);
  store<f64>(outBlockPtr + 16, firstVal);

  if (count == 1) {
    store<u32>(outBlockPtr + 4, 0);
    return 24;
  }

  wInit(outBlockPtr + 24);

  let prevTs: i64 = firstTs;
  let prevDelta: i64 = 0;

  let prevValBits: u64 = reinterpret<u64>(firstVal);
  let prevLeading: i32 = -1;
  let prevTrailing: i32 = 0;

  for (let i: i32 = 1; i < count; i++) {
    const off: usize = <usize>i << 3;

    // --- 1. Timestamp: Delta-of-Delta ---
    const curTs: i64 = <i64>load<f64>(tsInPtr + off);
    const delta: i64 = curTs - prevTs;
    const dod: i64 = delta - prevDelta;
    prevTs = curTs;
    prevDelta = delta;

    if (dod == 0) {
      wWrite32(0, 1); // '0' -> 1 bit!
    } else if (dod >= -63 && dod <= 64) {
      wWrite32(0b01, 2);
      wWrite32(<u32>(dod + 63), 7);
    } else if (dod >= -255 && dod <= 256) {
      wWrite32(0b011, 3);
      wWrite32(<u32>(dod + 255), 9);
    } else if (dod >= -2047 && dod <= 2048) {
      wWrite32(0b0111, 4);
      wWrite32(<u32>(dod + 2047), 12);
    } else {
      wWrite32(0b1111, 4);
      wWrite64(<u64>dod, 64);
    }

    // --- 2. Float64 Value: XOR + Leading/Trailing Zeros ---
    const curVal: f64 = load<f64>(valInPtr + off);
    const curBits: u64 = reinterpret<u64>(curVal);
    const xor: u64 = prevValBits ^ curBits;
    prevValBits = curBits;

    if (xor == 0) {
      wWrite32(0, 1); // '0' -> 1 bit!
    } else {
      const trueLeading: i32 = <i32>clz<u64>(xor);
      const trailing: i32 = <i32>ctz<u64>(xor);

      if (prevLeading != -1 && trueLeading >= prevLeading && trailing >= prevTrailing) {
        // Επαναχρησιμοποίηση παραθύρου [prevLeading, prevTrailing] -> 2 control bits
        wWrite32(0b01, 2);
        const mBits: i32 = 64 - prevLeading - prevTrailing;
        wWrite64(xor >>> (<u64>prevTrailing), mBits);
      } else {
        // Νέο παράθυρο: 2 control bits + 5 bits leading + 6 bits (mBits - 1)
        const storedLeading: i32 = trueLeading > 31 ? 31 : trueLeading;
        const mBits: i32 = 64 - storedLeading - trailing;
        wWrite32(0b11, 2);
        wWrite32(<u32>storedLeading, 5);
        wWrite32(<u32>(mBits - 1), 6);
        wWrite64(xor >>> (<u64>trailing), mBits);
        prevLeading = storedLeading;
        prevTrailing = trailing;
      }
    }
  }

  const payloadBytes = wFlush();
  store<u32>(outBlockPtr + 4, <u32>payloadBytes);
  return 24 + payloadBytes;
}

@inline
function readDod(): i64 {
  if (rRead32(1) == 0) return 0;
  if (rRead32(1) == 0) return <i64>rRead32(7) - 63;
  if (rRead32(1) == 0) return <i64>rRead32(9) - 255;
  if (rRead32(1) == 0) return <i64>rRead32(12) - 2047;
  return <i64>rRead64(64);
}

/**
 * Πλήρης αποσυμπίεση ενός Gorilla Block πίσω σε πίνακες Float64.
 */
export function gorillaDecodeBlock(
  blockPtr: usize,
  tsOutPtr: usize,
  valOutPtr: usize
): i32 {
  const count: i32 = <i32>load<u32>(blockPtr);
  if (count <= 0) return 0;

  const payloadBytes: usize = <usize>load<u32>(blockPtr + 4);
  let curTs: i64 = load<i64>(blockPtr + 8);
  const firstVal: f64 = load<f64>(blockPtr + 16);

  store<f64>(tsOutPtr, <f64>curTs);
  store<f64>(valOutPtr, firstVal);
  if (count == 1) return 1;

  rInit(blockPtr + 24, payloadBytes);

  let prevDelta: i64 = 0;
  let prevValBits: u64 = reinterpret<u64>(firstVal);
  let prevLeading: i32 = -1;
  let prevTrailing: i32 = 0;

  for (let i: i32 = 1; i < count; i++) {
    const off: usize = <usize>i << 3;

    const dod: i64 = readDod();
    prevDelta += dod;
    curTs += prevDelta;
    store<f64>(tsOutPtr + off, <f64>curTs);

    if (rRead32(1) != 0) {
      if (rRead32(1) == 0) {
        const mBits: i32 = 64 - prevLeading - prevTrailing;
        const sig: u64 = rRead64(mBits);
        prevValBits ^= sig << (<u64>prevTrailing);
      } else {
        prevLeading = <i32>rRead32(5);
        const mBits: i32 = <i32>rRead32(6) + 1;
        prevTrailing = 64 - prevLeading - mBits;
        const sig: u64 = rRead64(mBits);
        prevValBits ^= sig << (<u64>prevTrailing);
      }
    }
    store<f64>(valOutPtr + off, reinterpret<f64>(prevValBits));
  }

  return count;
}

// =====================================================================
// STREAMING QUERIES ΠΑΝΩ ΣΤΟ ΣΥΜΠΙΕΣΜΕΝΟ BITSTREAM (Χωρίς Array Allocation!)
// =====================================================================

/**
 * Υπολογίζει streaming [count, sum, min, max] για το παράθυρο [startTs, endTs]
 * απευθείας από το Gorilla Block (προσθέτοντας στα υπάρχοντα accumulators του outStatsPtr).
 */
export function gorillaAccumulateRangeAgg(
  blockPtr: usize,
  startTsF64: f64,
  endTsF64: f64,
  outStatsPtr: usize
): i32 {
  const count: i32 = <i32>load<u32>(blockPtr);
  if (count <= 0) return 0;

  const startTs: i64 = <i64>startTsF64;
  const endTs: i64 = <i64>endTsF64;

  let matched: i32 = 0;
  let accCount: f64 = load<f64>(outStatsPtr);
  let accSum: f64 = load<f64>(outStatsPtr + 8);
  let accMin: f64 = load<f64>(outStatsPtr + 16);
  let accMax: f64 = load<f64>(outStatsPtr + 24);

  const payloadBytes: usize = <usize>load<u32>(blockPtr + 4);
  let curTs: i64 = load<i64>(blockPtr + 8);
  let curVal: f64 = load<f64>(blockPtr + 16);

  if (curTs >= startTs && curTs <= endTs) {
    accCount += 1.0;
    accSum += curVal;
    if (curVal < accMin) accMin = curVal;
    if (curVal > accMax) accMax = curVal;
    matched++;
  }

  if (count > 1) {
    rInit(blockPtr + 24, payloadBytes);
    let prevDelta: i64 = 0;
    let prevValBits: u64 = reinterpret<u64>(curVal);
    let prevLeading: i32 = -1;
    let prevTrailing: i32 = 0;

    for (let i: i32 = 1; i < count; i++) {
      prevDelta += readDod();
      curTs += prevDelta;

      if (rRead32(1) != 0) {
        if (rRead32(1) == 0) {
          const mBits: i32 = 64 - prevLeading - prevTrailing;
          prevValBits ^= rRead64(mBits) << (<u64>prevTrailing);
        } else {
          prevLeading = <i32>rRead32(5);
          const mBits: i32 = <i32>rRead32(6) + 1;
          prevTrailing = 64 - prevLeading - mBits;
          prevValBits ^= rRead64(mBits) << (<u64>prevTrailing);
        }
      }

      if (curTs >= startTs && curTs <= endTs) {
        curVal = reinterpret<f64>(prevValBits);
        accCount += 1.0;
        accSum += curVal;
        if (curVal < accMin) accMin = curVal;
        if (curVal > accMax) accMax = curVal;
        matched++;
      }
    }
  }

  store<f64>(outStatsPtr, accCount);
  store<f64>(outStatsPtr + 8, accSum);
  store<f64>(outStatsPtr + 16, accMin);
  store<f64>(outStatsPtr + 24, accMax);
  return matched;
}

/**
 * Αρχικοποιεί τους πίνακες Time-Bucket Downsampling (min=+Inf, max=-Inf, count=0, sum=0).
 */
export function gorillaInitBuckets(
  numBuckets: i32,
  countsPtr: usize,
  sumsPtr: usize,
  minsPtr: usize,
  maxsPtr: usize
): void {
  memory.fill(countsPtr, 0, <usize>(numBuckets << 2));
  memory.fill(sumsPtr, 0, <usize>(numBuckets << 3));
  for (let b: i32 = 0; b < numBuckets; b++) {
    const off: usize = <usize>b << 3;
    store<f64>(minsPtr + off, Infinity);
    store<f64>(maxsPtr + off, -Infinity);
  }
}

/**
 * Streaming Downsampling (π.χ. ανά λεπτό / 60s): ομαδοποιεί απευθείας από το Gorilla Block
 * σε `numBuckets` χρονικά παράθυρα πλάτους `bucketWidth`.
 */
export function gorillaAccumulateBuckets(
  blockPtr: usize,
  startTsF64: f64,
  bucketWidthF64: f64,
  numBuckets: i32,
  countsPtr: usize,
  sumsPtr: usize,
  minsPtr: usize,
  maxsPtr: usize
): i32 {
  const count: i32 = <i32>load<u32>(blockPtr);
  if (count <= 0 || numBuckets <= 0) return 0;

  const startTs: i64 = <i64>startTsF64;
  const bucketWidth: i64 = <i64>bucketWidthF64;
  const endExclusive: i64 = startTs + bucketWidth * (<i64>numBuckets);

  let matched: i32 = 0;
  const payloadBytes: usize = <usize>load<u32>(blockPtr + 4);
  let curTs: i64 = load<i64>(blockPtr + 8);
  let curVal: f64 = load<f64>(blockPtr + 16);

  if (curTs >= startTs && curTs < endExclusive) {
    const bIdx: i32 = <i32>((curTs - startTs) / bucketWidth);
    const off4: usize = <usize>bIdx << 2;
    const off8: usize = <usize>bIdx << 3;
    store<i32>(countsPtr + off4, load<i32>(countsPtr + off4) + 1);
    store<f64>(sumsPtr + off8, load<f64>(sumsPtr + off8) + curVal);
    if (curVal < load<f64>(minsPtr + off8)) store<f64>(minsPtr + off8, curVal);
    if (curVal > load<f64>(maxsPtr + off8)) store<f64>(maxsPtr + off8, curVal);
    matched++;
  }

  if (count > 1) {
    rInit(blockPtr + 24, payloadBytes);
    let prevDelta: i64 = 0;
    let prevValBits: u64 = reinterpret<u64>(curVal);
    let prevLeading: i32 = -1;
    let prevTrailing: i32 = 0;

    for (let i: i32 = 1; i < count; i++) {
      prevDelta += readDod();
      curTs += prevDelta;

      if (rRead32(1) != 0) {
        if (rRead32(1) == 0) {
          const mBits: i32 = 64 - prevLeading - prevTrailing;
          prevValBits ^= rRead64(mBits) << (<u64>prevTrailing);
        } else {
          prevLeading = <i32>rRead32(5);
          const mBits: i32 = <i32>rRead32(6) + 1;
          prevTrailing = 64 - prevLeading - mBits;
          prevValBits ^= rRead64(mBits) << (<u64>prevTrailing);
        }
      }

      if (curTs >= startTs && curTs < endExclusive) {
        curVal = reinterpret<f64>(prevValBits);
        const bIdx: i32 = <i32>((curTs - startTs) / bucketWidth);
        const off4: usize = <usize>bIdx << 2;
        const off8: usize = <usize>bIdx << 3;
        store<i32>(countsPtr + off4, load<i32>(countsPtr + off4) + 1);
        store<f64>(sumsPtr + off8, load<f64>(sumsPtr + off8) + curVal);
        if (curVal < load<f64>(minsPtr + off8)) store<f64>(minsPtr + off8, curVal);
        if (curVal > load<f64>(maxsPtr + off8)) store<f64>(maxsPtr + off8, curVal);
        matched++;
      }
    }
  }

  return matched;
}
