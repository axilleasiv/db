// Χρησιμοποιεί ένα 16 - byte aligned Bump Arena ώστε να μπορείς να φτιάχνεις
// πολλαπλά ανεξάρτητα CRDT instances στη μνήμη του Wasm με μηδενικό κόστος Garbage Collection:

// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let crdtArena: ArrayBuffer = new ArrayBuffer(0);
let crdtArenaPtr: usize = 0;
let crdtArenaCap: i32 = 0;
let crdtArenaOffset: i32 = 0;

// Βοηθητικό buffer 8 bytes για εισαγωγή μεμονωμένου διαστήματος [start, end)
let singleRangeBuf: ArrayBuffer = new ArrayBuffer(0);
let singleStartPtr: usize = 0;
let singleEndPtr: usize = 0;

/**
 * Δεσμεύει ενιαίο 16-byte aligned Arena στη μνήμη του Wasm.
 */
export function crdtInitArena(totalBytes: i32): u32 {
  const cap = (totalBytes + 15) & ~15;
  crdtArena = new ArrayBuffer(cap);
  crdtArenaPtr = changetype<usize>(crdtArena);
  crdtArenaCap = cap;
  crdtArenaOffset = 0;

  singleRangeBuf = new ArrayBuffer(8);
  singleStartPtr = changetype<usize>(singleRangeBuf);
  singleEndPtr = singleStartPtr + 4;

  return crdtArenaPtr as u32;
}

export function crdtAllocAligned(byteLength: i32): u32 {
  const alignedLen = (byteLength + 15) & ~15;
  if (crdtArenaOffset + alignedLen > crdtArenaCap) {
    unreachable();
  }
  const ptr = crdtArenaPtr + <usize>crdtArenaOffset;
  memory.fill(ptr, 0, <usize>alignedLen);
  crdtArenaOffset += alignedLen;
  return ptr as u32;
}

// =====================================================================
// 1. SIMD PN-Counter (Vectorized Merge & Aggregation για χιλιάδες κόμβους)
// =====================================================================

/**
 * Συγχωνεύει (in-place) τους πίνακες P και N ενός απομακρυσμένου κόμβου
 * στους τοπικούς πίνακες χρησιμοποιώντας Wasm SIMD i32x4.max_s (4 counters / εντολή).
 */
export function crdtPnMergeSimd(
  dstPPtr: usize,
  dstNPtr: usize,
  srcPPtr: usize,
  srcNPtr: usize,
  numNodes: i32,
): void {
  let i: i32 = 0;
  const simdLimit: i32 = numNodes & ~3;

  while (i < simdLimit) {
    const off: usize = (<usize>i) << 2;

    const dp = v128.load(dstPPtr + off);
    const sp = v128.load(srcPPtr + off);
    v128.store(dstPPtr + off, i32x4.max_s(dp, sp));

    const dn = v128.load(dstNPtr + off);
    const sn = v128.load(srcNPtr + off);
    v128.store(dstNPtr + off, i32x4.max_s(dn, sn));

    i += 4;
  }

  while (i < numNodes) {
    const off: usize = (<usize>i) << 2;
    const lp = load<i32>(dstPPtr + off);
    const rp = load<i32>(srcPPtr + off);
    if (rp > lp) store<i32>(dstPPtr + off, rp);

    const ln = load<i32>(dstNPtr + off);
    const rn = load<i32>(srcNPtr + off);
    if (rn > ln) store<i32>(dstNPtr + off, rn);

    i++;
  }
}

/**
 * Υπολογίζει Σ(P[i] - N[i]) με SIMD καταχωρητές 128-bit.
 */
export function crdtPnValueSimd(pPtr: usize, nPtr: usize, numNodes: i32): f64 {
  let i: i32 = 0;
  const simdLimit: i32 = numNodes & ~3;
  let acc: v128 = i32x4.splat(0);

  while (i < simdLimit) {
    const off: usize = (<usize>i) << 2;
    const diff = i32x4.sub(v128.load(pPtr + off), v128.load(nPtr + off));
    acc = i32x4.add(acc, diff);
    i += 4;
  }

  let total: i64 =
    <i64>i32x4.extract_lane(acc, 0) +
    <i64>i32x4.extract_lane(acc, 1) +
    <i64>i32x4.extract_lane(acc, 2) +
    <i64>i32x4.extract_lane(acc, 3);

  while (i < numNodes) {
    const off: usize = (<usize>i) << 2;
    total += <i64>load<i32>(pPtr + off) - <i64>load<i32>(nPtr + off);
    i++;
  }

  return <f64>total;
}

// =====================================================================
// 2. Run-Length Encoded (RLE) Tombstone / Causal Dot Set (Automerge/Loro style)
//    Κάθε run αναπαριστά το ημίκλειστο διάστημα [start, end) με 2 x i32 (8 bytes).
// =====================================================================

/**
 * Ενώνει δύο ταξινομημένα σύνολα RLE διαστημάτων σε O(countA + countB),
 * συμπτύσσοντας αυτόματα όλα τα επικαλυπτόμενα ή γειτονικά διαστήματα (nextStart <= lastEnd).
 * Επιστρέφει το νέο πλήθος runs στο A.
 */
export function crdtRleMerge(
  startsAPtr: usize,
  endsAPtr: usize,
  countA: i32,
  startsBPtr: usize,
  endsBPtr: usize,
  countB: i32,
  scratchStartsPtr: usize,
  scratchEndsPtr: usize,
  maxRuns: i32,
): i32 {
  if (countB == 0) return countA;

  let i: i32 = 0;
  let j: i32 = 0;
  let outCount: i32 = 0;

  while (i < countA || j < countB) {
    let nextStart: i32 = 0;
    let nextEnd: i32 = 0;

    if (
      j >= countB ||
      (i < countA &&
        load<i32>(startsAPtr + ((<usize>i) << 2)) <=
          load<i32>(startsBPtr + ((<usize>j) << 2)))
    ) {
      nextStart = load<i32>(startsAPtr + ((<usize>i) << 2));
      nextEnd = load<i32>(endsAPtr + ((<usize>i) << 2));
      i++;
    } else {
      nextStart = load<i32>(startsBPtr + ((<usize>j) << 2));
      nextEnd = load<i32>(endsBPtr + ((<usize>j) << 2));
      j++;
    }

    if (outCount == 0) {
      store<i32>(scratchStartsPtr, nextStart);
      store<i32>(scratchEndsPtr, nextEnd);
      outCount = 1;
    } else {
      const lastOff: usize = (<usize>(outCount - 1)) << 2;
      const lastEnd = load<i32>(scratchEndsPtr + lastOff);

      // Επικάλυψη ή συνέχεια (π.χ. [10, 20) + [20, 35) -> [10, 35))
      if (nextStart <= lastEnd) {
        if (nextEnd > lastEnd) {
          store<i32>(scratchEndsPtr + lastOff, nextEnd);
        }
      } else {
        const outOff: usize = (<usize>outCount) << 2;
        store<i32>(scratchStartsPtr + outOff, nextStart);
        store<i32>(scratchEndsPtr + outOff, nextEnd);
        outCount++;
      }
    }
  }

  const finalCount = outCount <= maxRuns ? outCount : maxRuns;
  const copyBytes: usize = (<usize>finalCount) << 2;
  memory.copy(startsAPtr, scratchStartsPtr, copyBytes);
  memory.copy(endsAPtr, scratchEndsPtr, copyBytes);

  return finalCount;
}

/**
 * Προσθέτει διάστημα [start, start + len) με O(1) fast-path για σειριακές εγγραφές
 * (η συνηθέστερη περίπτωση σε collaborative editing) και fallback σε crdtRleMerge.
 */
export function crdtRleAddRange(
  startsPtr: usize,
  endsPtr: usize,
  count: i32,
  start: i32,
  len: i32,
  scratchStartsPtr: usize,
  scratchEndsPtr: usize,
  maxRuns: i32,
): i32 {
  if (len <= 0) return count;
  const end: i32 = start + len;

  if (count == 0) {
    store<i32>(startsPtr, start);
    store<i32>(endsPtr, end);
    return 1;
  }

  const lastOff: usize = (<usize>(count - 1)) << 2;
  const lastStart = load<i32>(startsPtr + lastOff);
  const lastEnd = load<i32>(endsPtr + lastOff);

  // Fast-path 1: επέκταση του τελευταίου διαστήματος σε O(1)
  if (start >= lastStart && start <= lastEnd) {
    if (end > lastEnd) {
      store<i32>(endsPtr + lastOff, end);
    }
    return count;
  }

  // Fast-path 2: νέο διάστημα αυστηρά μετά το τέλος σε O(1)
  if (start > lastEnd && count < maxRuns) {
    const newOff: usize = (<usize>count) << 2;
    store<i32>(startsPtr + newOff, start);
    store<i32>(endsPtr + newOff, end);
    return count + 1;
  }

  // Γενική περίπτωση (out-of-order): συγχώνευση ενός διαστήματος
  store<i32>(singleStartPtr, start);
  store<i32>(singleEndPtr, end);
  return crdtRleMerge(
    startsPtr,
    endsPtr,
    count,
    singleStartPtr,
    singleEndPtr,
    1,
    scratchStartsPtr,
    scratchEndsPtr,
    maxRuns,
  );
}

/**
 * Έλεγχος ύπαρξης (has) με δυαδική αναζήτηση O(log R) πάνω στα συμπιεσμένα runs.
 */
export function crdtRleContains(
  startsPtr: usize,
  endsPtr: usize,
  count: i32,
  seq: i32,
): i32 {
  let lo: i32 = 0;
  let hi: i32 = count - 1;

  while (lo <= hi) {
    const mid: i32 = (lo + hi) >>> 1;
    const off: usize = (<usize>mid) << 2;
    const s = load<i32>(startsPtr + off);
    const e = load<i32>(endsPtr + off);

    if (seq < s) {
      hi = mid - 1;
    } else if (seq >= e) {
      lo = mid + 1;
    } else {
      return 1;
    }
  }
  return 0;
}

/**
 * Συνολικό πλήθος στοιχείων (tombstones) σε O(R) αντί για O(N).
 */
export function crdtRleCardinality(
  startsPtr: usize,
  endsPtr: usize,
  count: i32,
): i32 {
  let total: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    const off: usize = (<usize>i) << 2;
    total += load<i32>(endsPtr + off) - load<i32>(startsPtr + off);
  }
  return total;
}
