// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let roarArena: ArrayBuffer = new ArrayBuffer(0);
let roarArenaPtr: usize = 0;
let roarArenaCap: i32 = 0;
let roarArenaOffset: i32 = 0;

// Scratch buffer 16 KB (χωράει ένωση 2x4096 u16 ή ένα 8KB Bitset)
let roarScratchPtr: usize = 0;

const CONT_ARRAY: u8 = 1;
const CONT_BITSET: u8 = 2;
const MAX_ARRAY_CARD: i32 = 4096;
const BITSET_BYTES: i32 = 8192; // 65,536 bits = 1024 x u64 = 512 x v128

export function roaringInitArena(totalBytes: i32): u32 {
  const cap = (totalBytes + 15) & ~15;
  roarArena = new ArrayBuffer(cap);
  roarArenaPtr = changetype<usize>(roarArena);
  roarArenaCap = cap;
  roarArenaOffset = 0;

  roarScratchPtr = roaringAllocAligned(16384) as usize;
  return roarArenaPtr as u32;
}

export function roaringResetArena(): void {
  roarArenaOffset = 0;
  roarScratchPtr = roaringAllocAligned(16384) as usize;
}

export function roaringAllocAligned(byteLength: i32): u32 {
  const aligned = (byteLength + 15) & ~15;
  if (roarArenaOffset + aligned > roarArenaCap) {
    unreachable();
  }
  const ptr = roarArenaPtr + (roarArenaOffset as usize);
  memory.fill(ptr, 0, aligned as usize);
  roarArenaOffset += aligned;
  return ptr as u32;
}

export function roaringCreate(initialChunks: i32 = 8): u32 {
  const cap = initialChunks < 4 ? 4 : initialChunks;
  const bmPtr = roaringAllocAligned(32) as usize;

  store<i32>(bmPtr, 0);
  store<i32>(bmPtr + 4, cap);
  store<u32>(bmPtr + 8, roaringAllocAligned(cap << 1));  // u16 keys
  store<u32>(bmPtr + 12, roaringAllocAligned(cap));      // u8 container types
  store<u32>(bmPtr + 16, roaringAllocAligned(cap << 2)); // i32 cardinalities
  store<u32>(bmPtr + 20, roaringAllocAligned(cap << 2)); // i32 array capacities
  store<u32>(bmPtr + 24, roaringAllocAligned(cap << 2)); // u32 container data ptrs

  return bmPtr as u32;
}

function ensureChunkCapacity(bmPtr: usize, needed: i32): void {
  const curCap = load<i32>(bmPtr + 4);
  if (needed <= curCap) return;

  let newCap = curCap << 1;
  if (newCap < needed) newCap = needed;

  const size = load<i32>(bmPtr);
  const oldKeys = load<u32>(bmPtr + 8) as usize;
  const oldTypes = load<u32>(bmPtr + 12) as usize;
  const oldCards = load<u32>(bmPtr + 16) as usize;
  const oldCaps = load<u32>(bmPtr + 20) as usize;
  const oldPtrs = load<u32>(bmPtr + 24) as usize;

  const newKeys = roaringAllocAligned(newCap << 1) as usize;
  const newTypes = roaringAllocAligned(newCap) as usize;
  const newCards = roaringAllocAligned(newCap << 2) as usize;
  const newCaps = roaringAllocAligned(newCap << 2) as usize;
  const newPtrs = roaringAllocAligned(newCap << 2) as usize;

  if (size > 0) {
    memory.copy(newKeys, oldKeys, (size << 1) as usize);
    memory.copy(newTypes, oldTypes, size as usize);
    memory.copy(newCards, oldCards, (size << 2) as usize);
    memory.copy(newCaps, oldCaps, (size << 2) as usize);
    memory.copy(newPtrs, oldPtrs, (size << 2) as usize);
  }

  store<i32>(bmPtr + 4, newCap);
  store<u32>(bmPtr + 8, newKeys as u32);
  store<u32>(bmPtr + 12, newTypes as u32);
  store<u32>(bmPtr + 16, newCards as u32);
  store<u32>(bmPtr + 20, newCaps as u32);
  store<u32>(bmPtr + 24, newPtrs as u32);
}

@inline
function binarySearchU16(ptr: usize, len: i32, target: u16): i32 {
  let lo: i32 = 0;
  let hi: i32 = len - 1;
  const t: i32 = target as i32;

  while (lo <= hi) {
    const mid: i32 = (lo + hi) >>> 1;
    const v: i32 = load<u16>(ptr + ((mid as usize) << 1)) as i32;
    if (v < t) lo = mid + 1;
    else if (v > t) hi = mid - 1;
    else return mid;
  }
  return ~lo;
}

@inline
function bitsetTest(bsPtr: usize, lo: u16): bool {
  const wordOff: usize = ((lo >>> 6) as usize) << 3;
  const shift: u64 = (lo & 63) as u64;
  const mask: u64 = (1 as u64) << shift;
  return (load<u64>(bsPtr + wordOff) & mask) != 0;
}

@inline
function bitsetSet(bsPtr: usize, lo: u16): i32 {
  const wordOff: usize = ((lo >>> 6) as usize) << 3;
  const shift: u64 = (lo & 63) as u64;
  const mask: u64 = (1 as u64) << shift;
  const w: u64 = load<u64>(bsPtr + wordOff);
  if ((w & mask) != 0) return 0;
  store<u64>(bsPtr + wordOff, w | mask);
  return 1;
}

@inline
function popcntV128(v: v128): i32 {
  const lo: u64 = i64x2.extract_lane(v, 0) as u64;
  const hi: u64 = i64x2.extract_lane(v, 1) as u64;
  return (popcnt(lo) as i32) + (popcnt(hi) as i32);
}

@inline
function appendContainer(
  bmPtr: usize,
  key: u16,
  cType: u8,
  card: i32,
  cap: i32,
  dataPtr: usize
): void {
  const size = load<i32>(bmPtr);
  ensureChunkCapacity(bmPtr, size + 1);

  const keysPtr = load<u32>(bmPtr + 8) as usize;
  const typesPtr = load<u32>(bmPtr + 12) as usize;
  const cardsPtr = load<u32>(bmPtr + 16) as usize;
  const capsPtr = load<u32>(bmPtr + 20) as usize;
  const ptrsPtr = load<u32>(bmPtr + 24) as usize;

  const sz = size as usize;
  store<u16>(keysPtr + (sz << 1), key);
  store<u8>(typesPtr + sz, cType);
  store<i32>(cardsPtr + (sz << 2), card);
  store<i32>(capsPtr + (sz << 2), cap);
  store<u32>(ptrsPtr + (sz << 2), dataPtr as u32);
  store<i32>(bmPtr, size + 1);
}

function cloneAndAppendContainer(
  dstBm: usize,
  key: u16,
  cType: u8,
  card: i32,
  srcDataPtr: usize
): void {
  if (cType == CONT_ARRAY) {
    const bytes = card << 1;
    const newPtr = roaringAllocAligned(bytes) as usize;
    memory.copy(newPtr, srcDataPtr, bytes as usize);
    appendContainer(dstBm, key, CONT_ARRAY, card, card, newPtr);
  } else {
    const newPtr = roaringAllocAligned(BITSET_BYTES) as usize;
    memory.copy(newPtr, srcDataPtr, BITSET_BYTES as usize);
    appendContainer(dstBm, key, CONT_BITSET, card, MAX_ARRAY_CARD, newPtr);
  }
}

function demoteBitsetToArray(bsPtr: usize, card: i32): usize {
  const arrPtr = roaringAllocAligned(card << 1) as usize;
  let pos: usize = 0;

  for (let wIdx: i32 = 0; wIdx < 1024; wIdx++) {
    let w: u64 = load<u64>(bsPtr + ((wIdx as usize) << 3));
    const baseVal: i32 = wIdx << 6;
    while (w != 0) {
      const tz: i32 = ctz(w) as i32;
      store<u16>(arrPtr + pos, (baseVal + tz) as u16);
      pos += 2;
      w &= w - 1;
    }
  }
  return arrPtr;
}

// =====================================================================
// 1. INSERTION, LOOKUP & METADATA
// =====================================================================

export function roaringAdd(bmPtr: usize, val: u32): void {
  const hi: u16 = (val >>> 16) as u16;
  const lo: u16 = (val & 0xffff) as u16;

  const size = load<i32>(bmPtr);
  let keysPtr = load<u32>(bmPtr + 8) as usize;
  const found = binarySearchU16(keysPtr, size, hi);

  if (found < 0) {
    const insIdx: i32 = ~found;
    ensureChunkCapacity(bmPtr, size + 1);

    keysPtr = load<u32>(bmPtr + 8) as usize;
    const typesPtr = load<u32>(bmPtr + 12) as usize;
    const cardsPtr = load<u32>(bmPtr + 16) as usize;
    const capsPtr = load<u32>(bmPtr + 20) as usize;
    const ptrsPtr = load<u32>(bmPtr + 24) as usize;

    const moveCount = size - insIdx;
    const insU = insIdx as usize;
    if (moveCount > 0) {
      const mcU = moveCount as usize;
      memory.copy(keysPtr + ((insU + 1) << 1), keysPtr + (insU << 1), mcU << 1);
      memory.copy(typesPtr + insU + 1, typesPtr + insU, mcU);
      memory.copy(cardsPtr + ((insU + 1) << 2), cardsPtr + (insU << 2), mcU << 2);
      memory.copy(capsPtr + ((insU + 1) << 2), capsPtr + (insU << 2), mcU << 2);
      memory.copy(ptrsPtr + ((insU + 1) << 2), ptrsPtr + (insU << 2), mcU << 2);
    }

    const initCap: i32 = 16;
    const arrPtr = roaringAllocAligned(initCap << 1) as usize;
    store<u16>(arrPtr, lo);

    store<u16>(keysPtr + (insU << 1), hi);
    store<u8>(typesPtr + insU, CONT_ARRAY);
    store<i32>(cardsPtr + (insU << 2), 1);
    store<i32>(capsPtr + (insU << 2), initCap);
    store<u32>(ptrsPtr + (insU << 2), arrPtr as u32);
    store<i32>(bmPtr, size + 1);
    return;
  }

  const typesPtr = load<u32>(bmPtr + 12) as usize;
  const cardsPtr = load<u32>(bmPtr + 16) as usize;
  const capsPtr = load<u32>(bmPtr + 20) as usize;
  const ptrsPtr = load<u32>(bmPtr + 24) as usize;

  const foundU = found as usize;
  const cType: u8 = load<u8>(typesPtr + foundU);
  const cardOff: usize = foundU << 2;
  const card: i32 = load<i32>(cardsPtr + cardOff);
  let dataPtr: usize = load<u32>(ptrsPtr + cardOff) as usize;

  if (cType == CONT_BITSET) {
    const added = bitsetSet(dataPtr, lo);
    if (added != 0) {
      store<i32>(cardsPtr + cardOff, card + 1);
    }
    return;
  }

  const pos = binarySearchU16(dataPtr, card, lo);
  if (pos >= 0) return;

  const insPos: i32 = ~pos;

  // Promotion σε Bitset Container μόλις ξεπεραστεί το 4096
  if (card == MAX_ARRAY_CARD) {
    const bsPtr = roaringAllocAligned(BITSET_BYTES) as usize;
    for (let i: i32 = 0; i < MAX_ARRAY_CARD; i++) {
      bitsetSet(bsPtr, load<u16>(dataPtr + ((i as usize) << 1)));
    }
    bitsetSet(bsPtr, lo);

    store<u8>(typesPtr + foundU, CONT_BITSET);
    store<i32>(cardsPtr + cardOff, MAX_ARRAY_CARD + 1);
    store<i32>(capsPtr + cardOff, MAX_ARRAY_CARD);
    store<u32>(ptrsPtr + cardOff, bsPtr as u32);
    return;
  }

  let curArrCap = load<i32>(capsPtr + cardOff);
  if (card >= curArrCap) {
    let nextCap = curArrCap << 1;
    if (nextCap > MAX_ARRAY_CARD) nextCap = MAX_ARRAY_CARD;
    const newArrPtr = roaringAllocAligned(nextCap << 1) as usize;
    memory.copy(newArrPtr, dataPtr, (card << 1) as usize);
    dataPtr = newArrPtr;
    store<i32>(capsPtr + cardOff, nextCap);
    store<u32>(ptrsPtr + cardOff, dataPtr as u32);
  }

  const tailCount = card - insPos;
  const insPosU = insPos as usize;
  if (tailCount > 0) {
    memory.copy(
      dataPtr + ((insPosU + 1) << 1),
      dataPtr + (insPosU << 1),
      (tailCount << 1) as usize
    );
  }
  store<u16>(dataPtr + (insPosU << 1), lo);
  store<i32>(cardsPtr + cardOff, card + 1);
}

export function roaringAddMany(bmPtr: usize, valsPtr: usize, count: i32): void {
  for (let i: i32 = 0; i < count; i++) {
    roaringAdd(bmPtr, load<u32>(valsPtr + ((i as usize) << 2)));
  }
}

export function roaringContains(bmPtr: usize, val: u32): i32 {
  const hi: u16 = (val >>> 16) as u16;
  const lo: u16 = (val & 0xffff) as u16;
  const size = load<i32>(bmPtr);
  const keysPtr = load<u32>(bmPtr + 8) as usize;

  const idx = binarySearchU16(keysPtr, size, hi);
  if (idx < 0) return 0;

  const idxU = idx as usize;
  const cType = load<u8>((load<u32>(bmPtr + 12) as usize) + idxU);
  const dataPtr = load<u32>((load<u32>(bmPtr + 24) as usize) + (idxU << 2)) as usize;

  if (cType == CONT_BITSET) {
    return bitsetTest(dataPtr, lo) ? 1 : 0;
  }

  const card = load<i32>((load<u32>(bmPtr + 16) as usize) + (idxU << 2));
  return binarySearchU16(dataPtr, card, lo) >= 0 ? 1 : 0;
}

export function roaringCardinality(bmPtr: usize): i32 {
  const size = load<i32>(bmPtr);
  const cardsPtr = load<u32>(bmPtr + 16) as usize;
  let total: i32 = 0;
  for (let i: i32 = 0; i < size; i++) {
    total += load<i32>(cardsPtr + ((i as usize) << 2));
  }
  return total;
}

export function roaringByteSize(bmPtr: usize): i32 {
  const size = load<i32>(bmPtr);
  const typesPtr = load<u32>(bmPtr + 12) as usize;
  const cardsPtr = load<u32>(bmPtr + 16) as usize;

  let bytes: i32 = 4 + (size << 2);
  for (let i: i32 = 0; i < size; i++) {
    const iU = i as usize;
    if (load<u8>(typesPtr + iU) == CONT_BITSET) {
      bytes += BITSET_BYTES;
    } else {
      bytes += load<i32>(cardsPtr + (iU << 2)) << 1;
    }
  }
  return bytes;
}

export function roaringContainerStats(bmPtr: usize, outStatsPtr: usize): void {
  const size = load<i32>(bmPtr);
  const typesPtr = load<u32>(bmPtr + 12) as usize;
  let arrCnt: i32 = 0;
  let bsCnt: i32 = 0;

  for (let i: i32 = 0; i < size; i++) {
    if (load<u8>(typesPtr + (i as usize)) == CONT_BITSET) bsCnt++;
    else arrCnt++;
  }
  store<i32>(outStatsPtr, arrCnt);
  store<i32>(outStatsPtr + 4, bsCnt);
}

export function roaringToArray(bmPtr: usize, outPtr: usize, maxOut: i32): i32 {
  const size = load<i32>(bmPtr);
  const keysPtr = load<u32>(bmPtr + 8) as usize;
  const typesPtr = load<u32>(bmPtr + 12) as usize;
  const cardsPtr = load<u32>(bmPtr + 16) as usize;
  const ptrsPtr = load<u32>(bmPtr + 24) as usize;

  let written: i32 = 0;

  for (let c: i32 = 0; c < size; c++) {
    const cU = c as usize;
    const hiShift: u32 = (load<u16>(keysPtr + (cU << 1)) as u32) << 16;
    const cType: u8 = load<u8>(typesPtr + cU);
    const dataPtr: usize = load<u32>(ptrsPtr + (cU << 2)) as usize;

    if (cType == CONT_ARRAY) {
      const card: i32 = load<i32>(cardsPtr + (cU << 2));
      for (let i: i32 = 0; i < card; i++) {
        if (written >= maxOut) return written;
        const lo: u32 = load<u16>(dataPtr + ((i as usize) << 1)) as u32;
        store<u32>(outPtr + ((written as usize) << 2), hiShift | lo);
        written++;
      }
    } else {
      for (let wIdx: i32 = 0; wIdx < 1024; wIdx++) {
        let w: u64 = load<u64>(dataPtr + ((wIdx as usize) << 3));
        const baseLo: u32 = (wIdx as u32) << 6;
        while (w != 0) {
          if (written >= maxOut) return written;
          const tz: u32 = ctz(w) as u32;
          store<u32>(outPtr + ((written as usize) << 2), hiShift | (baseLo + tz));
          written++;
          w &= w - 1;
        }
      }
    }
  }

  return written;
}

// =====================================================================
// 2. SIMD & HYBRID BOOLEAN OPERATIONS (AND / OR / ANDNOT / AND_COUNT)
// =====================================================================

function intersectArrayArray(
  ptrA: usize,
  cardA: i32,
  ptrB: usize,
  cardB: i32,
  outScratch: usize
): i32 {
  let i: i32 = 0;
  let j: i32 = 0;
  let outCnt: i32 = 0;

  while (i < cardA && j < cardB) {
    const a: u16 = load<u16>(ptrA + ((i as usize) << 1));
    const b: u16 = load<u16>(ptrB + ((j as usize) << 1));
    if (a == b) {
      store<u16>(outScratch + ((outCnt as usize) << 1), a);
      outCnt++;
      i++;
      j++;
    } else if (a < b) {
      i++;
    } else {
      j++;
    }
  }
  return outCnt;
}

function intersectArrayBitset(
  arrPtr: usize,
  arrCard: i32,
  bsPtr: usize,
  outScratch: usize
): i32 {
  let outCnt: i32 = 0;
  for (let i: i32 = 0; i < arrCard; i++) {
    const lo: u16 = load<u16>(arrPtr + ((i as usize) << 1));
    if (bitsetTest(bsPtr, lo)) {
      store<u16>(outScratch + ((outCnt as usize) << 1), lo);
      outCnt++;
    }
  }
  return outCnt;
}

export function roaringAnd(bmA: usize, bmB: usize): u32 {
  const sizeA = load<i32>(bmA);
  const sizeB = load<i32>(bmB);
  const minChunks = sizeA < sizeB ? sizeA : sizeB;
  const outBm = roaringCreate(minChunks) as usize;

  const keysA = load<u32>(bmA + 8) as usize;
  const typesA = load<u32>(bmA + 12) as usize;
  const cardsA = load<u32>(bmA + 16) as usize;
  const ptrsA = load<u32>(bmA + 24) as usize;

  const keysB = load<u32>(bmB + 8) as usize;
  const typesB = load<u32>(bmB + 12) as usize;
  const cardsB = load<u32>(bmB + 16) as usize;
  const ptrsB = load<u32>(bmB + 24) as usize;

  let i: i32 = 0;
  let j: i32 = 0;

  while (i < sizeA && j < sizeB) {
    const iU = i as usize;
    const jU = j as usize;
    const kA: u16 = load<u16>(keysA + (iU << 1));
    const kB: u16 = load<u16>(keysB + (jU << 1));

    if (kA < kB) {
      i++;
    } else if (kA > kB) {
      j++;
    } else {
      const tA: u8 = load<u8>(typesA + iU);
      const tB: u8 = load<u8>(typesB + jU);
      const pA: usize = load<u32>(ptrsA + (iU << 2)) as usize;
      const pB: usize = load<u32>(ptrsB + (jU << 2)) as usize;

      if (tA == CONT_BITSET && tB == CONT_BITSET) {
        let newCard: i32 = 0;
        const limit = BITSET_BYTES as usize;
        for (let off: usize = 0; off < limit; off += 16) {
          const v = v128.and(v128.load(pA + off), v128.load(pB + off));
          v128.store(roarScratchPtr + off, v);
          newCard += popcntV128(v);
        }

        if (newCard > MAX_ARRAY_CARD) {
          const bsOut = roaringAllocAligned(BITSET_BYTES) as usize;
          memory.copy(bsOut, roarScratchPtr, limit);
          appendContainer(outBm, kA, CONT_BITSET, newCard, MAX_ARRAY_CARD, bsOut);
        } else if (newCard > 0) {
          const arrOut = demoteBitsetToArray(roarScratchPtr, newCard);
          appendContainer(outBm, kA, CONT_ARRAY, newCard, newCard, arrOut);
        }
      } else {
        let newCard: i32 = 0;
        if (tA == CONT_ARRAY && tB == CONT_ARRAY) {
          const cA = load<i32>(cardsA + (iU << 2));
          const cB = load<i32>(cardsB + (jU << 2));
          newCard = intersectArrayArray(pA, cA, pB, cB, roarScratchPtr);
        } else if (tA == CONT_ARRAY) {
          const cA = load<i32>(cardsA + (iU << 2));
          newCard = intersectArrayBitset(pA, cA, pB, roarScratchPtr);
        } else {
          const cB = load<i32>(cardsB + (jU << 2));
          newCard = intersectArrayBitset(pB, cB, pA, roarScratchPtr);
        }

        if (newCard > 0) {
          const bytes = newCard << 1;
          const arrOut = roaringAllocAligned(bytes) as usize;
          memory.copy(arrOut, roarScratchPtr, bytes as usize);
          appendContainer(outBm, kA, CONT_ARRAY, newCard, newCard, arrOut);
        }
      }

      i++;
      j++;
    }
  }

  return outBm as u32;
}

export function roaringAndCount(bmA: usize, bmB: usize): i32 {
  const sizeA = load<i32>(bmA);
  const sizeB = load<i32>(bmB);

  const keysA = load<u32>(bmA + 8) as usize;
  const typesA = load<u32>(bmA + 12) as usize;
  const cardsA = load<u32>(bmA + 16) as usize;
  const ptrsA = load<u32>(bmA + 24) as usize;

  const keysB = load<u32>(bmB + 8) as usize;
  const typesB = load<u32>(bmB + 12) as usize;
  const cardsB = load<u32>(bmB + 16) as usize;
  const ptrsB = load<u32>(bmB + 24) as usize;

  let i: i32 = 0;
  let j: i32 = 0;
  let total: i32 = 0;

  while (i < sizeA && j < sizeB) {
    const iU = i as usize;
    const jU = j as usize;
    const kA: u16 = load<u16>(keysA + (iU << 1));
    const kB: u16 = load<u16>(keysB + (jU << 1));

    if (kA < kB) {
      i++;
    } else if (kA > kB) {
      j++;
    } else {
      const tA: u8 = load<u8>(typesA + iU);
      const tB: u8 = load<u8>(typesB + jU);
      const pA: usize = load<u32>(ptrsA + (iU << 2)) as usize;
      const pB: usize = load<u32>(ptrsB + (jU << 2)) as usize;

      if (tA == CONT_BITSET && tB == CONT_BITSET) {
        const limit = BITSET_BYTES as usize;
        for (let off: usize = 0; off < limit; off += 16) {
          const v = v128.and(v128.load(pA + off), v128.load(pB + off));
          total += popcntV128(v);
        }
      } else if (tA == CONT_ARRAY && tB == CONT_ARRAY) {
        const cA = load<i32>(cardsA + (iU << 2));
        const cB = load<i32>(cardsB + (jU << 2));
        total += intersectArrayArray(pA, cA, pB, cB, roarScratchPtr);
      } else if (tA == CONT_ARRAY) {
        const cA = load<i32>(cardsA + (iU << 2));
        for (let x: i32 = 0; x < cA; x++) {
          if (bitsetTest(pB, load<u16>(pA + ((x as usize) << 1)))) total++;
        }
      } else {
        const cB = load<i32>(cardsB + (jU << 2));
        for (let x: i32 = 0; x < cB; x++) {
          if (bitsetTest(pA, load<u16>(pB + ((x as usize) << 1)))) total++;
        }
      }

      i++;
      j++;
    }
  }

  return total;
}

export function roaringOr(bmA: usize, bmB: usize): u32 {
  const sizeA = load<i32>(bmA);
  const sizeB = load<i32>(bmB);
  const outBm = roaringCreate(sizeA + sizeB) as usize;

  const keysA = load<u32>(bmA + 8) as usize;
  const typesA = load<u32>(bmA + 12) as usize;
  const cardsA = load<u32>(bmA + 16) as usize;
  const ptrsA = load<u32>(bmA + 24) as usize;

  const keysB = load<u32>(bmB + 8) as usize;
  const typesB = load<u32>(bmB + 12) as usize;
  const cardsB = load<u32>(bmB + 16) as usize;
  const ptrsB = load<u32>(bmB + 24) as usize;

  let i: i32 = 0;
  let j: i32 = 0;

  while (i < sizeA && j < sizeB) {
    const iU = i as usize;
    const jU = j as usize;
    const kA: u16 = load<u16>(keysA + (iU << 1));
    const kB: u16 = load<u16>(keysB + (jU << 1));

    if (kA < kB) {
      cloneAndAppendContainer(
        outBm,
        kA,
        load<u8>(typesA + iU),
        load<i32>(cardsA + (iU << 2)),
        load<u32>(ptrsA + (iU << 2)) as usize
      );
      i++;
    } else if (kA > kB) {
      cloneAndAppendContainer(
        outBm,
        kB,
        load<u8>(typesB + jU),
        load<i32>(cardsB + (jU << 2)),
        load<u32>(ptrsB + (jU << 2)) as usize
      );
      j++;
    } else {
      const tA: u8 = load<u8>(typesA + iU);
      const tB: u8 = load<u8>(typesB + jU);
      const cA: i32 = load<i32>(cardsA + (iU << 2));
      const cB: i32 = load<i32>(cardsB + (jU << 2));
      const pA: usize = load<u32>(ptrsA + (iU << 2)) as usize;
      const pB: usize = load<u32>(ptrsB + (jU << 2)) as usize;

      if (tA == CONT_BITSET && tB == CONT_BITSET) {
        const bsOut = roaringAllocAligned(BITSET_BYTES) as usize;
        let newCard: i32 = 0;
        const limit = BITSET_BYTES as usize;
        for (let off: usize = 0; off < limit; off += 16) {
          const v = v128.or(v128.load(pA + off), v128.load(pB + off));
          v128.store(bsOut + off, v);
          newCard += popcntV128(v);
        }
        appendContainer(outBm, kA, CONT_BITSET, newCard, MAX_ARRAY_CARD, bsOut);
      } else if (tA == CONT_ARRAY && tB == CONT_ARRAY) {
        let x: i32 = 0;
        let y: i32 = 0;
        let outCnt: i32 = 0;
        while (x < cA && y < cB) {
          const va: u16 = load<u16>(pA + ((x as usize) << 1));
          const vb: u16 = load<u16>(pB + ((y as usize) << 1));
          if (va == vb) {
            store<u16>(roarScratchPtr + ((outCnt as usize) << 1), va);
            outCnt++;
            x++;
            y++;
          } else if (va < vb) {
            store<u16>(roarScratchPtr + ((outCnt as usize) << 1), va);
            outCnt++;
            x++;
          } else {
            store<u16>(roarScratchPtr + ((outCnt as usize) << 1), vb);
            outCnt++;
            y++;
          }
        }
        while (x < cA) {
          store<u16>(
            roarScratchPtr + ((outCnt as usize) << 1),
            load<u16>(pA + ((x as usize) << 1))
          );
          outCnt++;
          x++;
        }
        while (y < cB) {
          store<u16>(
            roarScratchPtr + ((outCnt as usize) << 1),
            load<u16>(pB + ((y as usize) << 1))
          );
          outCnt++;
          y++;
        }

        if (outCnt <= MAX_ARRAY_CARD) {
          const bytes = outCnt << 1;
          const arrOut = roaringAllocAligned(bytes) as usize;
          memory.copy(arrOut, roarScratchPtr, bytes as usize);
          appendContainer(outBm, kA, CONT_ARRAY, outCnt, outCnt, arrOut);
        } else {
          const bsOut = roaringAllocAligned(BITSET_BYTES) as usize;
          for (let m: i32 = 0; m < outCnt; m++) {
            bitsetSet(bsOut, load<u16>(roarScratchPtr + ((m as usize) << 1)));
          }
          appendContainer(outBm, kA, CONT_BITSET, outCnt, MAX_ARRAY_CARD, bsOut);
        }
      } else {
        const bsSrc = tA == CONT_BITSET ? pA : pB;
        const bsCard = tA == CONT_BITSET ? cA : cB;
        const arrSrc = tA == CONT_ARRAY ? pA : pB;
        const arrCard = tA == CONT_ARRAY ? cA : cB;

        const bsOut = roaringAllocAligned(BITSET_BYTES) as usize;
        memory.copy(bsOut, bsSrc, BITSET_BYTES as usize);
        let newCard = bsCard;
        for (let m: i32 = 0; m < arrCard; m++) {
          newCard += bitsetSet(bsOut, load<u16>(arrSrc + ((m as usize) << 1)));
        }
        appendContainer(outBm, kA, CONT_BITSET, newCard, MAX_ARRAY_CARD, bsOut);
      }

      i++;
      j++;
    }
  }

  while (i < sizeA) {
    const iU = i as usize;
    cloneAndAppendContainer(
      outBm,
      load<u16>(keysA + (iU << 1)),
      load<u8>(typesA + iU),
      load<i32>(cardsA + (iU << 2)),
      load<u32>(ptrsA + (iU << 2)) as usize
    );
    i++;
  }
  while (j < sizeB) {
    const jU = j as usize;
    cloneAndAppendContainer(
      outBm,
      load<u16>(keysB + (jU << 1)),
      load<u8>(typesB + jU),
      load<i32>(cardsB + (jU << 2)),
      load<u32>(ptrsB + (jU << 2)) as usize
    );
    j++;
  }

  return outBm as u32;
}

export function roaringAndNot(bmA: usize, bmB: usize): u32 {
  const sizeA = load<i32>(bmA);
  const sizeB = load<i32>(bmB);
  const outBm = roaringCreate(sizeA) as usize;

  const keysA = load<u32>(bmA + 8) as usize;
  const typesA = load<u32>(bmA + 12) as usize;
  const cardsA = load<u32>(bmA + 16) as usize;
  const ptrsA = load<u32>(bmA + 24) as usize;

  const keysB = load<u32>(bmB + 8) as usize;
  const typesB = load<u32>(bmB + 12) as usize;
  const cardsB = load<u32>(bmB + 16) as usize;
  const ptrsB = load<u32>(bmB + 24) as usize;

  let i: i32 = 0;
  let j: i32 = 0;

  while (i < sizeA && j < sizeB) {
    const iU = i as usize;
    const jU = j as usize;
    const kA: u16 = load<u16>(keysA + (iU << 1));
    const kB: u16 = load<u16>(keysB + (jU << 1));

    if (kA < kB) {
      cloneAndAppendContainer(
        outBm,
        kA,
        load<u8>(typesA + iU),
        load<i32>(cardsA + (iU << 2)),
        load<u32>(ptrsA + (iU << 2)) as usize
      );
      i++;
    } else if (kA > kB) {
      j++;
    } else {
      const tA: u8 = load<u8>(typesA + iU);
      const tB: u8 = load<u8>(typesB + jU);
      const cA: i32 = load<i32>(cardsA + (iU << 2));
      const cB: i32 = load<i32>(cardsB + (jU << 2));
      const pA: usize = load<u32>(ptrsA + (iU << 2)) as usize;
      const pB: usize = load<u32>(ptrsB + (jU << 2)) as usize;

      if (tA == CONT_BITSET && tB == CONT_BITSET) {
        let newCard: i32 = 0;
        const limit = BITSET_BYTES as usize;
        for (let off: usize = 0; off < limit; off += 16) {
          const v = v128.and(v128.load(pA + off), v128.not(v128.load(pB + off)));
          v128.store(roarScratchPtr + off, v);
          newCard += popcntV128(v);
        }
        if (newCard > MAX_ARRAY_CARD) {
          const bsOut = roaringAllocAligned(BITSET_BYTES) as usize;
          memory.copy(bsOut, roarScratchPtr, limit);
          appendContainer(outBm, kA, CONT_BITSET, newCard, MAX_ARRAY_CARD, bsOut);
        } else if (newCard > 0) {
          const arrOut = demoteBitsetToArray(roarScratchPtr, newCard);
          appendContainer(outBm, kA, CONT_ARRAY, newCard, newCard, arrOut);
        }
      } else if (tA == CONT_BITSET && tB == CONT_ARRAY) {
        memory.copy(roarScratchPtr, pA, BITSET_BYTES as usize);
        let newCard = cA;
        for (let m: i32 = 0; m < cB; m++) {
          const lo: u16 = load<u16>(pB + ((m as usize) << 1));
          const wOff: usize = ((lo >>> 6) as usize) << 3;
          const shift: u64 = (lo & 63) as u64;
          const mask: u64 = (1 as u64) << shift;
          const w: u64 = load<u64>(roarScratchPtr + wOff);
          if ((w & mask) != 0) {
            store<u64>(roarScratchPtr + wOff, w & ~mask);
            newCard--;
          }
        }
        if (newCard > MAX_ARRAY_CARD) {
          const bsOut = roaringAllocAligned(BITSET_BYTES) as usize;
          memory.copy(bsOut, roarScratchPtr, BITSET_BYTES as usize);
          appendContainer(outBm, kA, CONT_BITSET, newCard, MAX_ARRAY_CARD, bsOut);
        } else if (newCard > 0) {
          const arrOut = demoteBitsetToArray(roarScratchPtr, newCard);
          appendContainer(outBm, kA, CONT_ARRAY, newCard, newCard, arrOut);
        }
      } else if (tA == CONT_ARRAY && tB == CONT_BITSET) {
        let outCnt: i32 = 0;
        for (let m: i32 = 0; m < cA; m++) {
          const lo: u16 = load<u16>(pA + ((m as usize) << 1));
          if (!bitsetTest(pB, lo)) {
            store<u16>(roarScratchPtr + ((outCnt as usize) << 1), lo);
            outCnt++;
          }
        }
        if (outCnt > 0) {
          const bytes = outCnt << 1;
          const arrOut = roaringAllocAligned(bytes) as usize;
          memory.copy(arrOut, roarScratchPtr, bytes as usize);
          appendContainer(outBm, kA, CONT_ARRAY, outCnt, outCnt, arrOut);
        }
      } else {
        let x: i32 = 0;
        let y: i32 = 0;
        let outCnt: i32 = 0;
        while (x < cA && y < cB) {
          const va: u16 = load<u16>(pA + ((x as usize) << 1));
          const vb: u16 = load<u16>(pB + ((y as usize) << 1));
          if (va == vb) {
            x++;
            y++;
          } else if (va < vb) {
            store<u16>(roarScratchPtr + ((outCnt as usize) << 1), va);
            outCnt++;
            x++;
          } else {
            y++;
          }
        }
        while (x < cA) {
          store<u16>(
            roarScratchPtr + ((outCnt as usize) << 1),
            load<u16>(pA + ((x as usize) << 1))
          );
          outCnt++;
          x++;
        }
        if (outCnt > 0) {
          const bytes = outCnt << 1;
          const arrOut = roaringAllocAligned(bytes) as usize;
          memory.copy(arrOut, roarScratchPtr, bytes as usize);
          appendContainer(outBm, kA, CONT_ARRAY, outCnt, outCnt, arrOut);
        }
      }

      i++;
      j++;
    }
  }

  while (i < sizeA) {
    const iU = i as usize;
    cloneAndAppendContainer(
      outBm,
      load<u16>(keysA + (iU << 1)),
      load<u8>(typesA + iU),
      load<i32>(cardsA + (iU << 2)),
      load<u32>(ptrsA + (iU << 2)) as usize
    );
    i++;
  }

  return outBm as u32;
}
