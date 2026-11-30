// 16-byte aligned Bump Arena στη γραμμική μνήμη του Wasm (GC root)
let sketchArena: ArrayBuffer = new ArrayBuffer(0);
let sketchArenaPtr: usize = 0;
let sketchArenaCap: i32 = 0;
let sketchArenaOffset: i32 = 0;

export function sketchInitArena(totalBytes: i32): u32 {
  const cap = (totalBytes + 15) & ~15;
  sketchArena = new ArrayBuffer(cap);
  sketchArenaPtr = changetype<usize>(sketchArena);
  sketchArenaCap = cap;
  sketchArenaOffset = 0;
  return sketchArenaPtr as u32;
}

export function sketchResetArena(): void {
  sketchArenaOffset = 0;
}

export function sketchAllocAligned(byteLength: i32): u32 {
  const aligned = (byteLength + 15) & ~15;
  if (sketchArenaOffset + aligned > sketchArenaCap) {
    unreachable();
  }
  const ptr = sketchArenaPtr + <usize>sketchArenaOffset;
  memory.fill(ptr, 0, <usize>aligned);
  sketchArenaOffset += aligned;
  return ptr as u32;
}

// =====================================================================
// 64-BIT HASHING (SplitMix64 + FNV-1a 64-bit με πλήρες avalanche)
// =====================================================================

@inline
function hash64Int(x: u64): u64 {
  x += 0x9e3779b97f4a7c15;
  x = (x ^ (x >>> 30)) * 0xbf58476d1ce4e5b9;
  x = (x ^ (x >>> 27)) * 0x94d049bb133111eb;
  return x ^ (x >>> 31);
}

@inline
function hash64Bytes(ptr: usize, byteLen: i32): u64 {
  let h: u64 = 0xcbf29ce484222325;
  for (let i: i32 = 0; i < byteLen; i++) {
    h ^= <u64>load<u8>(ptr + <usize>i);
    h *= 0x100000001b3;
  }
  return hash64Int(h);
}

// =====================================================================
// 1. HYPERLOGLOG (HLL) — Hardware i64.clz & SIMD i8x16.max_u Merge
// =====================================================================

@inline
function hllInsertHash(regPtr: usize, precision: i32, h: u64): void {
  // Τα πρώτα `precision` bits επιλέγουν τον καταχωρητή [0 .. 2^p - 1]
  const idx: usize = <usize>(h >>> (<u64>(64 - precision)));
  // Τα υπόλοιπα (64 - precision) bits μετριούνται για leading zeros μέσω i64.clz
  const w: u64 = (h << (<u64>precision)) | ((<u64>1) << (<u64>(precision - 1)));
  const rho: u8 = <u8>(clz<u64>(w) + 1);

  const cur: u8 = load<u8>(regPtr + idx);
  if (rho > cur) {
    store<u8>(regPtr + idx, rho);
  }
}

export function hllAddU32(regPtr: usize, precision: i32, value: u32): void {
  hllInsertHash(regPtr, precision, hash64Int(<u64>value));
}

export function hllAddBytes(
  regPtr: usize,
  precision: i32,
  strPtr: usize,
  byteLen: i32
): void {
  hllInsertHash(regPtr, precision, hash64Bytes(strPtr, byteLen));
}

/**
 * Μαζική εισαγωγή στήλης u32 (Zero-Copy Vectorized Ingestion).
 */
export function hllAddBatchU32(
  regPtr: usize,
  precision: i32,
  keysPtr: usize,
  count: i32
): void {
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + (<usize>i << 2));
    hllInsertHash(regPtr, precision, hash64Int(<u64>k));
  }
}

/**
 * Συγχωνεύει δύο HLL sketches (π.χ. από διαφορετικά Shards) χρησιμοποιώντας
 * Wasm SIMD `i8x16.max_u` (16 καταχωρητές ανά εντολή!).
 */
export function hllMergeSimd(dstPtr: usize, srcPtr: usize, numRegisters: i32): void {
  let i: i32 = 0;
  const simdLimit: i32 = numRegisters & ~15;

  while (i < simdLimit) {
    const off: usize = <usize>i;
    const va = v128.load(dstPtr + off);
    const vb = v128.load(srcPtr + off);
    v128.store(dstPtr + off, i8x16.max_u(va, vb));
    i += 16;
  }

  while (i < numRegisters) {
    const off: usize = <usize>i;
    const a = load<u8>(dstPtr + off);
    const b = load<u8>(srcPtr + off);
    if (b > a) store<u8>(dstPtr + off, b);
    i++;
  }
}

/**
 * Υπολογίζει την εκτιμώμενη πληθικότητα (Harmonic Mean + Small-Range LinearCounting).
 */
export function hllEstimate(regPtr: usize, precision: i32): f64 {
  const m: i32 = 1 << precision;
  const mF64: f64 = <f64>m;

  let alpha: f64;
  if (m == 16) alpha = 0.673;
  else if (m == 32) alpha = 0.697;
  else if (m == 64) alpha = 0.709;
  else alpha = 0.7213 / (1.0 + 1.079 / mF64);

  let harmonicSum: f64 = 0.0;
  let zeroRegs: i32 = 0;

  for (let i: i32 = 0; i < m; i++) {
    const r: i32 = <i32>load<u8>(regPtr + <usize>i);
    if (r == 0) {
      zeroRegs++;
      harmonicSum += 1.0; // 2^0 = 1
    } else {
      // Ακριβής δύναμη 2^(-r) μέσω bit-shift (για r <= 62)
      harmonicSum += 1.0 / <f64>((<u64>1) << (<u64>r));
    }
  }

  const rawEstimate: f64 = (alpha * mF64 * mF64) / harmonicSum;

  // Small-range διόρθωση (LinearCounting) όταν υπάρχουν άδειοι καταχωρητές
  if (rawEstimate <= 2.5 * mF64 && zeroRegs > 0) {
    return mF64 * Math.log(mF64 / <f64>zeroRegs);
  }

  return rawEstimate;
}

// =====================================================================
// 2. COUNT-MIN SKETCH (CMS) — Double Hashing & SIMD i32x4.add Merge
// =====================================================================

@inline
function cmsUpdateHash(
  tablePtr: usize,
  depth: i32,
  width: i32,
  h: u64,
  delta: u32
): void {
  const mask: u32 = <u32>(width - 1);
  const h1: u32 = <u32>h;
  const h2: u32 = (<u32>(h >>> 32)) | 1;

  for (let r: i32 = 0; r < depth; r++) {
    const col: u32 = (h1 + (<u32>r) * h2) & mask;
    const idx: usize = (<usize>(r * width) + <usize>col) << 2;
    store<u32>(tablePtr + idx, load<u32>(tablePtr + idx) + delta);
  }
}

@inline
function cmsQueryHash(
  tablePtr: usize,
  depth: i32,
  width: i32,
  h: u64
): u32 {
  const mask: u32 = <u32>(width - 1);
  const h1: u32 = <u32>h;
  const h2: u32 = (<u32>(h >>> 32)) | 1;
  let minCount: u32 = 0xffffffff;

  for (let r: i32 = 0; r < depth; r++) {
    const col: u32 = (h1 + (<u32>r) * h2) & mask;
    const idx: usize = (<usize>(r * width) + <usize>col) << 2;
    const c: u32 = load<u32>(tablePtr + idx);
    if (c < minCount) minCount = c;
  }

  return minCount;
}

export function cmsAddU32(
  tablePtr: usize,
  depth: i32,
  width: i32,
  key: u32,
  delta: u32
): void {
  cmsUpdateHash(tablePtr, depth, width, hash64Int(<u64>key), delta);
}

export function cmsAddBytes(
  tablePtr: usize,
  depth: i32,
  width: i32,
  strPtr: usize,
  byteLen: i32,
  delta: u32
): void {
  cmsUpdateHash(tablePtr, depth, width, hash64Bytes(strPtr, byteLen), delta);
}

export function cmsAddBatchU32(
  tablePtr: usize,
  depth: i32,
  width: i32,
  keysPtr: usize,
  count: i32
): void {
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + (<usize>i << 2));
    cmsUpdateHash(tablePtr, depth, width, hash64Int(<u64>k), 1);
  }
}

export function cmsEstimateU32(
  tablePtr: usize,
  depth: i32,
  width: i32,
  key: u32
): u32 {
  return cmsQueryHash(tablePtr, depth, width, hash64Int(<u64>key));
}

export function cmsEstimateBytes(
  tablePtr: usize,
  depth: i32,
  width: i32,
  strPtr: usize,
  byteLen: i32
): u32 {
  return cmsQueryHash(tablePtr, depth, width, hash64Bytes(strPtr, byteLen));
}

/**
 * Συγχωνεύει δύο Count-Min Sketches με Wasm SIMD `i32x4.add` (4 μετρητές ανά εντολή).
 */
export function cmsMergeSimd(
  dstPtr: usize,
  srcPtr: usize,
  totalCells: i32
): void {
  let i: i32 = 0;
  const simdLimit: i32 = totalCells & ~3;

  while (i < simdLimit) {
    const off: usize = <usize>i << 2;
    const va = v128.load(dstPtr + off);
    const vb = v128.load(srcPtr + off);
    v128.store(dstPtr + off, i32x4.add(va, vb));
    i += 4;
  }

  while (i < totalCells) {
    const off: usize = <usize>i << 2;
    store<u32>(dstPtr + off, load<u32>(dstPtr + off) + load<u32>(srcPtr + off));
    i++;
  }
}
