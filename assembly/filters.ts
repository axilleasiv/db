// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let filterArena: ArrayBuffer = new ArrayBuffer(0);
let filterArenaPtr: usize = 0;
let filterArenaCap: i32 = 0;
let filterArenaOffset: i32 = 0;

const MAX_CUCKOO_KICKS: i32 = 500;

export function filterInitArena(totalBytes: i32): u32 {
  const cap: i32 = (totalBytes + 15) & ~15;
  filterArena = new ArrayBuffer(cap);
  filterArenaPtr = changetype<usize>(filterArena);
  filterArenaCap = cap;
  filterArenaOffset = 0;
  return filterArenaPtr as u32;
}

export function filterResetArena(): void {
  filterArenaOffset = 0;
}

export function filterGetArenaOffset(): i32 {
  return filterArenaOffset;
}

export function filterSetArenaOffset(offset: i32): void {
  filterArenaOffset = (offset + 15) & ~15;
}

export function filterAllocAligned(byteLength: i32): u32 {
  const aligned: i32 = (byteLength + 15) & ~15;
  if (filterArenaOffset + aligned > filterArenaCap) {
    unreachable();
  }
  const ptr: usize = filterArenaPtr + (filterArenaOffset as usize);
  memory.fill(ptr, 0, aligned as usize);
  filterArenaOffset += aligned;
  return ptr as u32;
}

// =====================================================================
// ΚΟΙΝΕΣ ΣΥΝΑΡΤΗΣΕΙΣ ΚΑΤΑΚΕΡΜΑΤΙΣΜΟΥ 64-BIT & FAST RANGE REDUCTION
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
    h ^= load<u8>(ptr + (i as usize)) as u64;
    h *= 0x100000001b3;
  }
  return hash64Int(h);
}

@inline
function mix64(k: u64): u64 {
  k ^= k >>> 33;
  k *= 0xff51afd7ed558ccd;
  k ^= k >>> 33;
  k *= 0xc4ceb9fe1a85ec53;
  k ^= k >>> 33;
  return k;
}

/** Χαρτογραφεί ομοιόμορφα ένα u32 στο [0 .. range - 1] χωρίς διαίρεση/modulo */
@inline
function fastRange32(word: u32, range: u32): u32 {
  return (((word as u64) * (range as u64)) >>> 32) as u32;
}

/** Μετατρέπει μαζικά πίνακα κλειδιών u32 σε 64-bit hashes (για κατασκευή Xor Filter) */
export function filterHashU32BatchToU64(
  keysPtr: usize,
  outHashes64Ptr: usize,
  count: i32
): void {
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + ((i as usize) << 2));
    store<u64>(outHashes64Ptr + ((i as usize) << 3), hash64Int(k as u64));
  }
}

export function filterHashBytesToU64(
  strPtr: usize,
  byteLen: i32,
  outHash64Ptr: usize
): void {
  store<u64>(outHash64Ptr, hash64Bytes(strPtr, byteLen));
}

// =====================================================================
// 1. WASM BLOOM FILTER (Baseline αναφοράς με Enhanced Double Hashing)
//    Header (16 bytes): [0]: numBits (u32), [4]: kHashes (u32), [8]: byteLen (u32)
//    [16..]: bit array
// =====================================================================

export function wBloomCreate(numBits: u32, kHashes: u32): u32 {
  const safeBits: u32 = numBits < 64 ? 64 : numBits;
  const byteLen: i32 = ((safeBits + 7) >>> 3) as i32;
  const bfPtr: usize = filterAllocAligned(16 + byteLen) as usize;

  store<u32>(bfPtr, safeBits);
  store<u32>(bfPtr + 4, kHashes < 1 ? 1 : kHashes);
  store<u32>(bfPtr + 8, byteLen as u32);
  return bfPtr as u32;
}

export function wBloomByteSize(bfPtr: usize): i32 {
  return load<i32>(bfPtr + 8);
}

@inline
function bloomInsertHash(bfPtr: usize, h: u64): void {
  const numBits: u32 = load<u32>(bfPtr);
  const kHashes: u32 = load<u32>(bfPtr + 4);
  const bitsBase: usize = bfPtr + 16;

  const h1: u32 = h as u32;
  const h2: u32 = ((h >>> 32) as u32) | 1;

  for (let i: u32 = 0; i < kHashes; i++) {
    const combined: u32 = h1 + i * h2 + i * i;
    const bitIdx: u32 = fastRange32(combined, numBits);
    const bytePtr: usize = bitsBase + ((bitIdx >>> 3) as usize);
    const mask: u8 = ((1 as u32) << (bitIdx & 7)) as u8;
    store<u8>(bytePtr, load<u8>(bytePtr) | mask);
  }
}

@inline
function bloomQueryHash(bfPtr: usize, h: u64): i32 {
  const numBits: u32 = load<u32>(bfPtr);
  const kHashes: u32 = load<u32>(bfPtr + 4);
  const bitsBase: usize = bfPtr + 16;

  const h1: u32 = h as u32;
  const h2: u32 = ((h >>> 32) as u32) | 1;

  for (let i: u32 = 0; i < kHashes; i++) {
    const combined: u32 = h1 + i * h2 + i * i;
    const bitIdx: u32 = fastRange32(combined, numBits);
    const byteVal: u8 = load<u8>(bitsBase + ((bitIdx >>> 3) as usize));
    const mask: u8 = ((1 as u32) << (bitIdx & 7)) as u8;
    if ((byteVal & mask) == 0) return 0; // Early exit σε αρνητικό hit
  }
  return 1;
}

export function wBloomAddU32(bfPtr: usize, key: u32): void {
  bloomInsertHash(bfPtr, hash64Int(key as u64));
}

export function wBloomAddBytes(bfPtr: usize, strPtr: usize, byteLen: i32): void {
  bloomInsertHash(bfPtr, hash64Bytes(strPtr, byteLen));
}

export function wBloomAddBatchU32(
  bfPtr: usize,
  keysPtr: usize,
  count: i32
): void {
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + ((i as usize) << 2));
    bloomInsertHash(bfPtr, hash64Int(k as u64));
  }
}

export function wBloomContainsU32(bfPtr: usize, key: u32): i32 {
  return bloomQueryHash(bfPtr, hash64Int(key as u64));
}

export function wBloomContainsBytes(
  bfPtr: usize,
  strPtr: usize,
  byteLen: i32
): i32 {
  return bloomQueryHash(bfPtr, hash64Bytes(strPtr, byteLen));
}

export function wBloomContainsBatchU32(
  bfPtr: usize,
  keysPtr: usize,
  count: i32
): i32 {
  let hits: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + ((i as usize) << 2));
    hits += bloomQueryHash(bfPtr, hash64Int(k as u64));
  }
  return hits;
}

// =====================================================================
// 2. WASM CUCKOO FILTER (4-way Buckets x 16-bit Fingerprints + Victim Cache)
//    Header (32 bytes):
//      [0]: numBuckets (u32, power of 2), [4]: bucketMask (u32),
//      [8]: itemCount (u32), [12]: victimActive (u32),
//      [16]: victimIdx (u32), [20]: victimFp (u16), [24]: rngState (u32)
//      [32..]: buckets (numBuckets * 8 bytes = 4 x u16 ανά bucket)
// =====================================================================

export function cuckooCreate(numBucketsPow2: u32): u32 {
  let b: u32 = 2;
  while (b < numBucketsPow2) b <<= 1;

  const bucketsBytes: i32 = (b << 3) as i32; // 8 bytes (4 x u16) ανά bucket
  const cfPtr: usize = filterAllocAligned(32 + bucketsBytes) as usize;

  store<u32>(cfPtr, b);
  store<u32>(cfPtr + 4, b - 1);
  store<u32>(cfPtr + 8, 0);
  store<u32>(cfPtr + 12, 0);
  store<u32>(cfPtr + 16, 0);
  store<u16>(cfPtr + 20, 0);
  store<u32>(cfPtr + 24, 0x9e3779b9);
  return cfPtr as u32;
}

export function cuckooCount(cfPtr: usize): u32 {
  return load<u32>(cfPtr + 8);
}

export function cuckooByteSize(cfPtr: usize): i32 {
  // 8 bytes ανά bucket + 8 bytes victim metadata
  return ((load<u32>(cfPtr) << 3) as i32) + 8;
}

export function cuckooLoadFactor(cfPtr: usize): f64 {
  const slots: f64 = (load<u32>(cfPtr) as f64) * 4.0;
  return (load<u32>(cfPtr + 8) as f64) / slots;
}

@inline
function cuckooFingerprint16(h: u64): u16 {
  const raw: u32 = ((h >>> 32) as u32) & 0xffff;
  return (raw == 0 ? 1 : raw) as u16;
}

/**
 * Partial-Key Cuckoo Hashing: i2 = (i1 ^ hash(fp)) & mask.
 * Εξασφαλίζει ότι delta != 0 (άρα i2 != i1) και ότι alt(alt(i1, fp), fp) == i1!
 */
@inline
function cuckooAltIndex(idx: u32, fp: u16, mask: u32): u32 {
  let mix: u32 = (fp as u32) * 0x85ebca6b;
  mix ^= mix >>> 13;
  mix *= 0xc2b2ae35;
  mix ^= mix >>> 16;
  let delta: u32 = mix & mask;
  if (delta == 0) delta = 1;
  return (idx ^ delta) & mask;
}

@inline
function bucketTryInsert(bucketPtr: usize, fp: u16): bool {
  if (load<u16>(bucketPtr) == 0) {
    store<u16>(bucketPtr, fp);
    return true;
  }
  if (load<u16>(bucketPtr + 2) == 0) {
    store<u16>(bucketPtr + 2, fp);
    return true;
  }
  if (load<u16>(bucketPtr + 4) == 0) {
    store<u16>(bucketPtr + 4, fp);
    return true;
  }
  if (load<u16>(bucketPtr + 6) == 0) {
    store<u16>(bucketPtr + 6, fp);
    return true;
  }
  return false;
}

@inline
function bucketHasFp(bucketPtr: usize, fp: u16): bool {
  return (
    load<u16>(bucketPtr) == fp ||
    load<u16>(bucketPtr + 2) == fp ||
    load<u16>(bucketPtr + 4) == fp ||
    load<u16>(bucketPtr + 6) == fp
  );
}

@inline
function bucketDeleteFp(bucketPtr: usize, fp: u16): bool {
  if (load<u16>(bucketPtr) == fp) {
    store<u16>(bucketPtr, 0);
    return true;
  }
  if (load<u16>(bucketPtr + 2) == fp) {
    store<u16>(bucketPtr + 2, 0);
    return true;
  }
  if (load<u16>(bucketPtr + 4) == fp) {
    store<u16>(bucketPtr + 4, 0);
    return true;
  }
  if (load<u16>(bucketPtr + 6) == fp) {
    store<u16>(bucketPtr + 6, 0);
    return true;
  }
  return false;
}

function cuckooInsertHash(cfPtr: usize, h: u64): i32 {
  const mask: u32 = load<u32>(cfPtr + 4);
  const bucketsBase: usize = cfPtr + 32;

  const i1: u32 = (h as u32) & mask;
  const fp: u16 = cuckooFingerprint16(h);

  const b1Ptr: usize = bucketsBase + ((i1 as usize) << 3);
  if (bucketTryInsert(b1Ptr, fp)) {
    store<u32>(cfPtr + 8, load<u32>(cfPtr + 8) + 1);
    return 1;
  }

  const i2: u32 = cuckooAltIndex(i1, fp, mask);
  const b2Ptr: usize = bucketsBase + ((i2 as usize) << 3);
  if (bucketTryInsert(b2Ptr, fp)) {
    store<u32>(cfPtr + 8, load<u32>(cfPtr + 8) + 1);
    return 1;
  }

  // Και οι δύο κουβάδες είναι γεμάτοι -> Cuckoo Kick Eviction Loop!
  let rng: u32 = load<u32>(cfPtr + 24);
  rng ^= rng << 13;
  rng ^= rng >>> 17;
  rng ^= rng << 5;

  let curIdx: u32 = (rng & 1) == 0 ? i1 : i2;
  let curFp: u16 = fp;

  for (let kick: i32 = 0; kick < MAX_CUCKOO_KICKS; kick++) {
    rng ^= rng << 13;
    rng ^= rng >>> 17;
    rng ^= rng << 5;

    const slotOff: usize = ((rng & 3) << 1) as usize;
    const bPtr: usize = bucketsBase + ((curIdx as usize) << 3);

    const evictedFp: u16 = load<u16>(bPtr + slotOff);
    store<u16>(bPtr + slotOff, curFp);
    curFp = evictedFp;

    curIdx = cuckooAltIndex(curIdx, curFp, mask);
    const altBPtr: usize = bucketsBase + ((curIdx as usize) << 3);

    if (bucketTryInsert(altBPtr, curFp)) {
      store<u32>(cfPtr + 24, rng);
      store<u32>(cfPtr + 8, load<u32>(cfPtr + 8) + 1);
      return 1;
    }
  }

  store<u32>(cfPtr + 24, rng);

  // Χρήση του 1-slot Victim Cache αν είναι ελεύθερο
  if (load<u32>(cfPtr + 12) == 0) {
    store<u32>(cfPtr + 12, 1);
    store<u32>(cfPtr + 16, curIdx);
    store<u16>(cfPtr + 20, curFp);
    store<u32>(cfPtr + 8, load<u32>(cfPtr + 8) + 1);
    return 1;
  }

  return 0; // Πλήρης πίνακας (>95.5% load factor)
}

@inline
function cuckooQueryHash(cfPtr: usize, h: u64): i32 {
  const mask: u32 = load<u32>(cfPtr + 4);
  const bucketsBase: usize = cfPtr + 32;

  const i1: u32 = (h as u32) & mask;
  const fp: u16 = cuckooFingerprint16(h);

  if (bucketHasFp(bucketsBase + ((i1 as usize) << 3), fp)) return 1;

  const i2: u32 = cuckooAltIndex(i1, fp, mask);
  if (bucketHasFp(bucketsBase + ((i2 as usize) << 3), fp)) return 1;

  if (load<u32>(cfPtr + 12) != 0 && load<u16>(cfPtr + 20) == fp) {
    const vIdx: u32 = load<u32>(cfPtr + 16);
    if (vIdx == i1 || vIdx == i2) return 1;
  }

  return 0;
}

function cuckooDeleteHash(cfPtr: usize, h: u64): i32 {
  const mask: u32 = load<u32>(cfPtr + 4);
  const bucketsBase: usize = cfPtr + 32;

  const i1: u32 = (h as u32) & mask;
  const fp: u16 = cuckooFingerprint16(h);
  const i2: u32 = cuckooAltIndex(i1, fp, mask);

  const b1Ptr: usize = bucketsBase + ((i1 as usize) << 3);
  let removedFromBucket: i32 = -1;

  if (bucketDeleteFp(b1Ptr, fp)) {
    removedFromBucket = i1 as i32;
  } else {
    const b2Ptr: usize = bucketsBase + ((i2 as usize) << 3);
    if (bucketDeleteFp(b2Ptr, fp)) {
      removedFromBucket = i2 as i32;
    }
  }

  if (removedFromBucket >= 0) {
    store<u32>(cfPtr + 8, load<u32>(cfPtr + 8) - 1);

    // Αν υπήρχε στοιχείο στο Victim Cache που ταιριάζει στον κουβά που μόλις άδειασε, το απορροφούμε!
    if (load<u32>(cfPtr + 12) != 0) {
      const vIdx: u32 = load<u32>(cfPtr + 16);
      const vFp: u16 = load<u16>(cfPtr + 20);
      const vAlt: u32 = cuckooAltIndex(vIdx, vFp, mask);
      const freedU: u32 = removedFromBucket as u32;
      if (vIdx == freedU || vAlt == freedU) {
        bucketTryInsert(bucketsBase + ((freedU as usize) << 3), vFp);
        store<u32>(cfPtr + 12, 0);
      }
    }
    return 1;
  }

  if (load<u32>(cfPtr + 12) != 0 && load<u16>(cfPtr + 20) == fp) {
    const vIdx: u32 = load<u32>(cfPtr + 16);
    if (vIdx == i1 || vIdx == i2) {
      store<u32>(cfPtr + 12, 0);
      store<u32>(cfPtr + 8, load<u32>(cfPtr + 8) - 1);
      return 1;
    }
  }

  return 0;
}

export function cuckooInsertU32(cfPtr: usize, key: u32): i32 {
  return cuckooInsertHash(cfPtr, hash64Int(key as u64));
}

export function cuckooInsertBytes(cfPtr: usize, strPtr: usize, byteLen: i32): i32 {
  return cuckooInsertHash(cfPtr, hash64Bytes(strPtr, byteLen));
}

export function cuckooInsertBatchU32(
  cfPtr: usize,
  keysPtr: usize,
  count: i32
): i32 {
  let okCount: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + ((i as usize) << 2));
    if (cuckooInsertHash(cfPtr, hash64Int(k as u64)) == 0) break;
    okCount++;
  }
  return okCount;
}

export function cuckooContainsU32(cfPtr: usize, key: u32): i32 {
  return cuckooQueryHash(cfPtr, hash64Int(key as u64));
}

export function cuckooContainsBytes(
  cfPtr: usize,
  strPtr: usize,
  byteLen: i32
): i32 {
  return cuckooQueryHash(cfPtr, hash64Bytes(strPtr, byteLen));
}

export function cuckooContainsBatchU32(
  cfPtr: usize,
  keysPtr: usize,
  count: i32
): i32 {
  let hits: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + ((i as usize) << 2));
    hits += cuckooQueryHash(cfPtr, hash64Int(k as u64));
  }
  return hits;
}

export function cuckooDeleteU32(cfPtr: usize, key: u32): i32 {
  return cuckooDeleteHash(cfPtr, hash64Int(key as u64));
}

export function cuckooDeleteBytes(
  cfPtr: usize,
  strPtr: usize,
  byteLen: i32
): i32 {
  return cuckooDeleteHash(cfPtr, hash64Bytes(strPtr, byteLen));
}

export function cuckooDeleteBatchU32(
  cfPtr: usize,
  keysPtr: usize,
  count: i32
): i32 {
  let removed: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + ((i as usize) << 2));
    removed += cuckooDeleteHash(cfPtr, hash64Int(k as u64));
  }
  return removed;
}

// =====================================================================
// 3. WASM XOR FILTER (Graf & Lemire — Xor8: 9.84 b/k & Xor16: 19.68 b/k)
//    Header (16 bytes):
//      [0]: blockLen (u32), [4]: bitsPerFp (u32: 8 ή 16), [8]: seed (u64)
//      [16..]: fingerprints B[0 .. 3 * blockLen - 1]
// =====================================================================

export function xorComputeBlockLen(numKeys: i32): u32 {
  // capacity = floor(1.23 * N) + 32 -> blockLen = floor(capacity / 3)
  const cap: i32 = (((numKeys as f64) * 1.23) as i32) + 32;
  const bl: i32 = cap / 3;
  return (bl < 11 ? 11 : bl) as u32;
}

export function xorCreate(numKeys: i32, bitsPerFp: u32): u32 {
  const bl: u32 = xorComputeBlockLen(numKeys);
  const totalSlots: u32 = bl * 3;
  const fpBytes: i32 = (bitsPerFp == 16 ? totalSlots << 1 : totalSlots) as i32;
  const xfPtr: usize = filterAllocAligned(16 + fpBytes) as usize;

  store<u32>(xfPtr, bl);
  store<u32>(xfPtr + 4, bitsPerFp == 16 ? 16 : 8);
  store<u64>(xfPtr + 8, 0);
  return xfPtr as u32;
}

export function xorByteSize(xfPtr: usize): i32 {
  const totalSlots: i32 = (load<u32>(xfPtr) * 3) as i32;
  const bits: u32 = load<u32>(xfPtr + 4);
  return bits == 16 ? totalSlots << 1 : totalSlots;
}

/**
 * Κατασκευάζει το Xor8 ή Xor16 Filter μέσω Hypergraph Peeling σε O(N).
 * Τα προσωρινά buffers (t2count, t2hash, queue, stackH, stackSlot) μπορούν να
 * αποδεσμευτούν αμέσως μετά την επιστροφή της συνάρτησης!
 * Επιστρέφει τον αριθμό προσπαθειών (>= 1 = επιτυχία, 0 = αποτυχία λόγω διπλότυπων).
 */
export function xorBuildFromHashes64(
  xfPtr: usize,
  hashes64Ptr: usize,
  numKeys: i32,
  t2countPtr: usize,
  t2hashPtr: usize,
  queuePtr: usize,
  stackHPtr: usize,
  stackSlotPtr: usize
): i32 {
  const blockLen: u32 = load<u32>(xfPtr);
  const bitsPerFp: u32 = load<u32>(xfPtr + 4);
  const totalSlots: u32 = blockLen * 3;
  const fpBase: usize = xfPtr + 16;

  if (numKeys <= 0) {
    store<u64>(xfPtr + 8, 0x13579bdf2468ace0);
    return 1;
  }

  let seed: u64 = 0x726f785f7761736d; // "wasm_xor"

  for (let attempt: i32 = 1; attempt <= 64; attempt++) {
    memory.fill(t2countPtr, 0, (totalSlots as usize) << 2);
    memory.fill(t2hashPtr, 0, (totalSlots as usize) << 3);

    // Βήμα Α: Γέμισμα του 3-μερούς υπεργράφου (XOR trick)
    for (let i: i32 = 0; i < numKeys; i++) {
      const kh: u64 = load<u64>(hashes64Ptr + ((i as usize) << 3));
      const hA: u64 = mix64(kh ^ seed);
      const hB: u64 = mix64(hA + 0x9e3779b97f4a7c15);

      const h0: usize = fastRange32(hA as u32, blockLen) as usize;
      const h1: usize = (blockLen + fastRange32((hA >>> 32) as u32, blockLen)) as usize;
      const h2: usize = ((blockLen << 1) + fastRange32(hB as u32, blockLen)) as usize;

      store<u32>(t2countPtr + (h0 << 2), load<u32>(t2countPtr + (h0 << 2)) + 1);
      store<u64>(t2hashPtr + (h0 << 3), load<u64>(t2hashPtr + (h0 << 3)) ^ kh);

      store<u32>(t2countPtr + (h1 << 2), load<u32>(t2countPtr + (h1 << 2)) + 1);
      store<u64>(t2hashPtr + (h1 << 3), load<u64>(t2hashPtr + (h1 << 3)) ^ kh);

      store<u32>(t2countPtr + (h2 << 2), load<u32>(t2countPtr + (h2 << 2)) + 1);
      store<u64>(t2hashPtr + (h2 << 3), load<u64>(t2hashPtr + (h2 << 3)) ^ kh);
    }

    // Βήμα Β: Εντοπισμός όλων των κορυφών βαθμού 1
    let qHead: i32 = 0;
    let qTail: i32 = 0;
    for (let v: u32 = 0; v < totalSlots; v++) {
      if (load<u32>(t2countPtr + ((v as usize) << 2)) == 1) {
        store<u32>(queuePtr + ((qTail as usize) << 2), v);
        qTail++;
      }
    }

    // Βήμα Γ: Peeling (Ξεφλούδισμα υπεργράφου)
    let stackSize: i32 = 0;
    while (qHead < qTail) {
      const v: u32 = load<u32>(queuePtr + ((qHead as usize) << 2));
      qHead++;

      const vCountOff: usize = (v as usize) << 2;
      if (load<u32>(t2countPtr + vCountOff) != 1) continue;

      const kh: u64 = load<u64>(t2hashPtr + ((v as usize) << 3));
      const sU: usize = stackSize as usize;
      store<u64>(stackHPtr + (sU << 3), kh);
      store<u32>(stackSlotPtr + (sU << 2), v);
      stackSize++;

      const hA: u64 = mix64(kh ^ seed);
      const hB: u64 = mix64(hA + 0x9e3779b97f4a7c15);

      const u0: u32 = fastRange32(hA as u32, blockLen);
      const u1: u32 = blockLen + fastRange32((hA >>> 32) as u32, blockLen);
      const u2: u32 = (blockLen << 1) + fastRange32(hB as u32, blockLen);

      // Αφαίρεση ακμής από u0, u1, u2
      const c0Off: usize = (u0 as usize) << 2;
      const rem0: u32 = load<u32>(t2countPtr + c0Off) - 1;
      store<u32>(t2countPtr + c0Off, rem0);
      store<u64>(t2hashPtr + ((u0 as usize) << 3), load<u64>(t2hashPtr + ((u0 as usize) << 3)) ^ kh);
      if (rem0 == 1) {
        store<u32>(queuePtr + ((qTail as usize) << 2), u0);
        qTail++;
      }

      const c1Off: usize = (u1 as usize) << 2;
      const rem1: u32 = load<u32>(t2countPtr + c1Off) - 1;
      store<u32>(t2countPtr + c1Off, rem1);
      store<u64>(t2hashPtr + ((u1 as usize) << 3), load<u64>(t2hashPtr + ((u1 as usize) << 3)) ^ kh);
      if (rem1 == 1) {
        store<u32>(queuePtr + ((qTail as usize) << 2), u1);
        qTail++;
      }

      const c2Off: usize = (u2 as usize) << 2;
      const rem2: u32 = load<u32>(t2countPtr + c2Off) - 1;
      store<u32>(t2countPtr + c2Off, rem2);
      store<u64>(t2hashPtr + ((u2 as usize) << 3), load<u64>(t2hashPtr + ((u2 as usize) << 3)) ^ kh);
      if (rem2 == 1) {
        store<u32>(queuePtr + ((qTail as usize) << 2), u2);
        qTail++;
      }
    }

    if (stackSize == numKeys) {
      // Βήμα Δ: Επιτυχές Peeling! Ανάθεση τιμών με αντίστροφη σειρά!
      store<u64>(xfPtr + 8, seed);
      const fpByteLen: usize =
        bitsPerFp == 16 ? ((totalSlots as usize) << 1) : (totalSlots as usize);
      memory.fill(fpBase, 0, fpByteLen);

      if (bitsPerFp == 8) {
        for (let s: i32 = numKeys - 1; s >= 0; s--) {
          const sU: usize = s as usize;
          const kh: u64 = load<u64>(stackHPtr + (sU << 3));
          const pivot: usize = load<u32>(stackSlotPtr + (sU << 2)) as usize;

          const hA: u64 = mix64(kh ^ seed);
          const hB: u64 = mix64(hA + 0x9e3779b97f4a7c15);

          const h0: usize = fastRange32(hA as u32, blockLen) as usize;
          const h1: usize = (blockLen + fastRange32((hA >>> 32) as u32, blockLen)) as usize;
          const h2: usize = ((blockLen << 1) + fastRange32(hB as u32, blockLen)) as usize;
          const fp8: u8 = (hB >>> 32) as u8;

          const assignVal: u8 =
            fp8 ^
            load<u8>(fpBase + h0) ^
            load<u8>(fpBase + h1) ^
            load<u8>(fpBase + h2);
          store<u8>(fpBase + pivot, assignVal);
        }
      } else {
        for (let s: i32 = numKeys - 1; s >= 0; s--) {
          const sU: usize = s as usize;
          const kh: u64 = load<u64>(stackHPtr + (sU << 3));
          const pivot: usize = (load<u32>(stackSlotPtr + (sU << 2)) as usize) << 1;

          const hA: u64 = mix64(kh ^ seed);
          const hB: u64 = mix64(hA + 0x9e3779b97f4a7c15);

          const h0: usize = (fastRange32(hA as u32, blockLen) as usize) << 1;
          const h1: usize = ((blockLen + fastRange32((hA >>> 32) as u32, blockLen)) as usize) << 1;
          const h2: usize = (((blockLen << 1) + fastRange32(hB as u32, blockLen)) as usize) << 1;
          const fp16: u16 = (hB >>> 32) as u16;

          const assignVal16: u16 =
            fp16 ^
            load<u16>(fpBase + h0) ^
            load<u16>(fpBase + h1) ^
            load<u16>(fpBase + h2);
          store<u16>(fpBase + pivot, assignVal16);
        }
      }

      return attempt;
    }

    // Δοκιμή επόμενου seed αν παρουσιάστηκε 2-core στον υπεργράφο
    seed += 0x9e3779b97f4a7c15;
  }

  return 0;
}

@inline
function xorQueryHash(xfPtr: usize, kh: u64): i32 {
  const blockLen: u32 = load<u32>(xfPtr);
  const bitsPerFp: u32 = load<u32>(xfPtr + 4);
  const seed: u64 = load<u64>(xfPtr + 8);
  const fpBase: usize = xfPtr + 16;

  const hA: u64 = mix64(kh ^ seed);
  const hB: u64 = mix64(hA + 0x9e3779b97f4a7c15);

  const i0: usize = fastRange32(hA as u32, blockLen) as usize;
  const i1: usize = (blockLen + fastRange32((hA >>> 32) as u32, blockLen)) as usize;
  const i2: usize = ((blockLen << 1) + fastRange32(hB as u32, blockLen)) as usize;

  if (bitsPerFp == 8) {
    const fp8: u8 = (hB >>> 32) as u8;
    const xorVal: u8 =
      load<u8>(fpBase + i0) ^
      load<u8>(fpBase + i1) ^
      load<u8>(fpBase + i2);
    return xorVal == fp8 ? 1 : 0;
  }

  const fp16: u16 = (hB >>> 32) as u16;
  const xorVal16: u16 =
    load<u16>(fpBase + (i0 << 1)) ^
    load<u16>(fpBase + (i1 << 1)) ^
    load<u16>(fpBase + (i2 << 1));
  return xorVal16 == fp16 ? 1 : 0;
}

export function xorContainsU32(xfPtr: usize, key: u32): i32 {
  return xorQueryHash(xfPtr, hash64Int(key as u64));
}

export function xorContainsBytes(
  xfPtr: usize,
  strPtr: usize,
  byteLen: i32
): i32 {
  return xorQueryHash(xfPtr, hash64Bytes(strPtr, byteLen));
}

export function xorContainsBatchU32(
  xfPtr: usize,
  keysPtr: usize,
  count: i32
): i32 {
  let hits: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    const k: u32 = load<u32>(keysPtr + ((i as usize) << 2));
    hits += xorQueryHash(xfPtr, hash64Int(k as u64));
  }
  return hits;
}
