// Adaptive Radix Tree Engine
// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let artArena: ArrayBuffer = new ArrayBuffer(0);
let artArenaPtr: usize = 0;
let artArenaCap: i32 = 0;
let artArenaOffset: i32 = 0;

// Root handle (0 = άδειο, bit 31 = Leaf offset, αλλιώς byte offset εσωτερικού κόμβου)
let rootHandle: u32 = 0;

// Intrusive Free-Lists ανά κλάση μεγέθους (μηδενική σπατάλη μνήμης κατά τα promotions!)
let freeNode4Head: u32 = 0;
let freeNode16Head: u32 = 0;
let freeNode48Head: u32 = 0;

// Workspaces επικοινωνίας με το TypeScript Host
let keyScratchPtr: usize = 0;
let outLeavesPtr: usize = 0;
let statsBufPtr: usize = 0;
let maxScanCap: i32 = 0;
let scanCollected: i32 = 0;

// Μετρητές δομής & ενεργής μνήμης
let countNode4: i32 = 0;
let countNode16: i32 = 0;
let countNode48: i32 = 0;
let countNode256: i32 = 0;
let countLeaves: i32 = 0;
let activeTreeBytes: i32 = 0;
let lastLookupFound: i32 = 0;

const LEAF_BIT: u32 = 0x80000000;
const OFFSET_MASK: u32 = 0x7fffffff;

const NODE_4: u8 = 1;
const NODE_16: u8 = 2;
const NODE_48: u8 = 3;
const NODE_256: u8 = 4;

const SIZE_NODE4: i32 = 64;
const SIZE_NODE16: i32 = 112;
const SIZE_NODE48: i32 = 480;
const SIZE_NODE256: i32 = 1056;
const INLINE_PREFIX_CAP: i32 = 16;

// =====================================================================
// ΔΙΑΧΕΙΡΙΣΗ ARENA & FREE-LIST ALLOCATORS
// =====================================================================

export function artAllocAligned(byteLength: i32): u32 {
  const aligned: i32 = (byteLength + 15) & ~15;
  if (artArenaOffset + aligned > artArenaCap) {
    unreachable();
  }
  const off: i32 = artArenaOffset;
  const ptr: usize = artArenaPtr + (off as usize);
  memory.fill(ptr, 0, aligned as usize);
  artArenaOffset += aligned;
  return off as u32;
}

export function artInitArena(
  totalBytes: i32 = 32 * 1024 * 1024,
  maxScanResults: i32 = 16384
): u32 {
  const cap: i32 = (totalBytes + 15) & ~15;
  artArena = new ArrayBuffer(cap);
  artArenaPtr = changetype<usize>(artArena);
  artArenaCap = cap;
  maxScanCap = maxScanResults;

  artReset();
  return artArenaPtr as u32;
}

export function artReset(): void {
  // Το offset 0 δεσμεύεται αυστηρά ως NULL handle!
  artArenaOffset = 16;
  rootHandle = 0;
  freeNode4Head = 0;
  freeNode16Head = 0;
  freeNode48Head = 0;

  countNode4 = 0;
  countNode16 = 0;
  countNode48 = 0;
  countNode256 = 0;
  countLeaves = 0;
  activeTreeBytes = 0;
  lastLookupFound = 0;

  keyScratchPtr = artArenaPtr + (artAllocAligned(512) as usize);
  outLeavesPtr = artArenaPtr + (artAllocAligned(maxScanCap << 2) as usize);
  statsBufPtr = artArenaPtr + (artAllocAligned(32) as usize);
}

export function artGetArenaBasePtr(): u32 { return artArenaPtr as u32; }
export function artGetKeyScratchPtr(): u32 { return keyScratchPtr as u32; }
export function artGetOutLeavesPtr(): u32 { return outLeavesPtr as u32; }
export function artWasFound(): i32 { return lastLookupFound; }

export function artGetStatsPtr(): u32 {
  store<i32>(statsBufPtr, countNode4);
  store<i32>(statsBufPtr + 4, countNode16);
  store<i32>(statsBufPtr + 8, countNode48);
  store<i32>(statsBufPtr + 12, countNode256);
  store<i32>(statsBufPtr + 16, countLeaves);
  store<i32>(statsBufPtr + 20, activeTreeBytes);
  return statsBufPtr as u32;
}

// =====================================================================
// ΔΟΜΗ LEAF & INTERNAL HEADER (32 bytes, 16-byte aligned)
// Leaf Layout: [0]: value (i32), [4]: keyLen (i32), [8..]: keyBytes (u8[])
// Node Header:
//   [0]: nodeType (u8), [2]: numChildren (u16), [4]: terminalLeaf (u32),
//   [8]: prefixLen (i32), [12]: prefixOff (u32), [16..31]: inlinePrefix (u8[16])
// =====================================================================

function allocLeaf(keyPtr: usize, keyLen: i32, value: i32): u32 {
  const bytesNeeded: i32 = 8 + keyLen;
  const off: u32 = artAllocAligned(bytesNeeded);
  const ptr: usize = artArenaPtr + (off as usize);

  store<i32>(ptr, value);
  store<i32>(ptr + 4, keyLen);
  if (keyLen > 0) {
    memory.copy(ptr + 8, keyPtr, keyLen as usize);
  }

  countLeaves++;
  activeTreeBytes += bytesNeeded;
  return LEAF_BIT | off;
}

@inline
function initNodeHeader(off: u32, nType: u8): void {
  const ptr: usize = artArenaPtr + (off as usize);
  store<u8>(ptr, nType);
  store<u16>(ptr + 2, 0);
  store<u32>(ptr + 4, 0);
  store<i32>(ptr + 8, 0);
  store<u32>(ptr + 12, off + 16);
}

function allocNode4(): u32 {
  let off: u32 = 0;
  if (freeNode4Head != 0) {
    off = freeNode4Head;
    const ptr: usize = artArenaPtr + (off as usize);
    freeNode4Head = load<u32>(ptr);
    memory.fill(ptr, 0, SIZE_NODE4 as usize);
  } else {
    off = artAllocAligned(SIZE_NODE4);
  }
  initNodeHeader(off, NODE_4);
  countNode4++;
  activeTreeBytes += SIZE_NODE4;
  return off;
}

function freeNode4(off: u32): void {
  store<u32>(artArenaPtr + (off as usize), freeNode4Head);
  freeNode4Head = off;
  countNode4--;
  activeTreeBytes -= SIZE_NODE4;
}

function allocNode16(): u32 {
  let off: u32 = 0;
  if (freeNode16Head != 0) {
    off = freeNode16Head;
    const ptr: usize = artArenaPtr + (off as usize);
    freeNode16Head = load<u32>(ptr);
    memory.fill(ptr, 0, SIZE_NODE16 as usize);
  } else {
    off = artAllocAligned(SIZE_NODE16);
  }
  initNodeHeader(off, NODE_16);
  countNode16++;
  activeTreeBytes += SIZE_NODE16;
  return off;
}

function freeNode16(off: u32): void {
  store<u32>(artArenaPtr + (off as usize), freeNode16Head);
  freeNode16Head = off;
  countNode16--;
  activeTreeBytes -= SIZE_NODE16;
}

function allocNode48(): u32 {
  let off: u32 = 0;
  if (freeNode48Head != 0) {
    off = freeNode48Head;
    const ptr: usize = artArenaPtr + (off as usize);
    freeNode48Head = load<u32>(ptr);
    memory.fill(ptr, 0, SIZE_NODE48 as usize);
  } else {
    off = artAllocAligned(SIZE_NODE48);
  }
  initNodeHeader(off, NODE_48);
  countNode48++;
  activeTreeBytes += SIZE_NODE48;
  return off;
}

function freeNode48(off: u32): void {
  store<u32>(artArenaPtr + (off as usize), freeNode48Head);
  freeNode48Head = off;
  countNode48--;
  activeTreeBytes -= SIZE_NODE48;
}

function allocNode256(): u32 {
  const off: u32 = artAllocAligned(SIZE_NODE256);
  initNodeHeader(off, NODE_256);
  countNode256++;
  activeTreeBytes += SIZE_NODE256;
  return off;
}

function setNodePrefix(nodeOff: u32, srcPtr: usize, len: i32): void {
  const nodePtr: usize = artArenaPtr + (nodeOff as usize);
  store<i32>(nodePtr + 8, len);

  if (len <= 0) {
    store<u32>(nodePtr + 12, nodeOff + 16);
    return;
  }

  if (len <= INLINE_PREFIX_CAP) {
    memory.copy(nodePtr + 16, srcPtr, len as usize);
    store<u32>(nodePtr + 12, nodeOff + 16);
  } else {
    const extOff: u32 = artAllocAligned(len);
    memory.copy(artArenaPtr + (extOff as usize), srcPtr, len as usize);
    store<u32>(nodePtr + 12, extOff);
    activeTreeBytes += len;
  }
}

@inline
function copyNodeHeader(dstOff: u32, srcOff: u32, newType: u8): void {
  const dstPtr: usize = artArenaPtr + (dstOff as usize);
  const srcPtr: usize = artArenaPtr + (srcOff as usize);
  memory.copy(dstPtr, srcPtr, 32);
  store<u8>(dstPtr, newType);
  const pLen: i32 = load<i32>(dstPtr + 8);
  if (pLen <= INLINE_PREFIX_CAP) {
    store<u32>(dstPtr + 12, dstOff + 16);
  }
}

@inline
function bytesEqual(ptrA: usize, ptrB: usize, len: i32): bool {
  let i: i32 = 0;
  const wordLimit: i32 = len & ~3;
  while (i < wordLimit) {
    const off: usize = i as usize;
    if (load<u32>(ptrA + off) != load<u32>(ptrB + off)) return false;
    i += 4;
  }
  while (i < len) {
    const off: usize = i as usize;
    if (load<u8>(ptrA + off) != load<u8>(ptrB + off)) return false;
    i++;
  }
  return true;
}

// =====================================================================
// ΑΝΑΖΗΤΗΣΗ, ΕΝΗΜΕΡΩΣΗ & ΠΡΟΣΘΗΚΗ ΠΑΙΔΙΟΥ (Node4 / SIMD Node16 / Node48 / Node256)
// =====================================================================

@inline
function findChild(nodePtr: usize, edgeByte: u8): u32 {
  const nType: u8 = load<u8>(nodePtr);
  const count: i32 = load<u16>(nodePtr + 2) as i32;

  if (nType == NODE_4) {
    for (let i: i32 = 0; i < count; i++) {
      if (load<u8>(nodePtr + 32 + (i as usize)) == edgeByte) {
        return load<u32>(nodePtr + 48 + ((i as usize) << 2));
      }
    }
    return 0;
  }

  if (nType == NODE_16) {
    // Wasm 128-bit SIMD παράλληλη σύγκριση και των 16 κλειδιών σε 1 εντολή!
    const keysVec: v128 = v128.load(nodePtr + 32);
    const needleVec: v128 = i8x16.splat(edgeByte as i8);
    const eqVec: v128 = i8x16.eq(keysVec, needleVec);
    const validMask: i32 = (1 << count) - 1;
    const bitmask: i32 = i8x16.bitmask(eqVec) & validMask;
    if (bitmask == 0) return 0;
    const idx: i32 = ctz(bitmask);
    return load<u32>(nodePtr + 48 + ((idx as usize) << 2));
  }

  if (nType == NODE_48) {
    const slotPlusOne: i32 = load<u8>(nodePtr + 32 + (edgeByte as usize)) as i32;
    if (slotPlusOne == 0) return 0;
    return load<u32>(nodePtr + 288 + (((slotPlusOne - 1) as usize) << 2));
  }

  // NODE_256
  return load<u32>(nodePtr + 32 + ((edgeByte as usize) << 2));
}

function replaceChild(nodePtr: usize, edgeByte: u8, newChild: u32): void {
  const nType: u8 = load<u8>(nodePtr);
  const count: i32 = load<u16>(nodePtr + 2) as i32;

  if (nType == NODE_4) {
    for (let i: i32 = 0; i < count; i++) {
      if (load<u8>(nodePtr + 32 + (i as usize)) == edgeByte) {
        store<u32>(nodePtr + 48 + ((i as usize) << 2), newChild);
        return;
      }
    }
    return;
  }

  if (nType == NODE_16) {
    const eqVec: v128 = i8x16.eq(v128.load(nodePtr + 32), i8x16.splat(edgeByte as i8));
    const mask: i32 = i8x16.bitmask(eqVec) & ((1 << count) - 1);
    if (mask != 0) {
      const idx: i32 = ctz(mask);
      store<u32>(nodePtr + 48 + ((idx as usize) << 2), newChild);
    }
    return;
  }

  if (nType == NODE_48) {
    const slotPlusOne: i32 = load<u8>(nodePtr + 32 + (edgeByte as usize)) as i32;
    if (slotPlusOne != 0) {
      store<u32>(nodePtr + 288 + (((slotPlusOne - 1) as usize) << 2), newChild);
    }
    return;
  }

  store<u32>(nodePtr + 32 + ((edgeByte as usize) << 2), newChild);
}

/**
 * Προσθέτει νέο παιδί διατηρώντας τη λεξικογραφική ταξινόμηση και αναβαθμίζοντας
 * αυτόματα τον κόμβο (Node4 -> Node16 -> Node48 -> Node256) αν γεμίσει!
 */
function addChild(nodeOff: u32, edgeByte: u8, childHandle: u32): u32 {
  let nodePtr: usize = artArenaPtr + (nodeOff as usize);
  const nType: u8 = load<u8>(nodePtr);
  const count: i32 = load<u16>(nodePtr + 2) as i32;

  if (nType == NODE_4) {
    if (count < 4) {
      let pos: i32 = 0;
      while (pos < count && load<u8>(nodePtr + 32 + (pos as usize)) < edgeByte) {
        pos++;
      }
      for (let i: i32 = count; i > pos; i--) {
        store<u8>(
          nodePtr + 32 + (i as usize),
          load<u8>(nodePtr + 32 + ((i - 1) as usize))
        );
        store<u32>(
          nodePtr + 48 + ((i as usize) << 2),
          load<u32>(nodePtr + 48 + (((i - 1) as usize) << 2))
        );
      }
      store<u8>(nodePtr + 32 + (pos as usize), edgeByte);
      store<u32>(nodePtr + 48 + ((pos as usize) << 2), childHandle);
      store<u16>(nodePtr + 2, (count + 1) as u16);
      return nodeOff;
    }

    // Αυτόματη αναβάθμιση Node4 -> Node16!
    const n16Off: u32 = allocNode16();
    const n16Ptr: usize = artArenaPtr + (n16Off as usize);
    copyNodeHeader(n16Off, nodeOff, NODE_16);
    memory.copy(n16Ptr + 32, nodePtr + 32, 4);
    memory.copy(n16Ptr + 48, nodePtr + 48, 16);
    freeNode4(nodeOff);
    return addChild(n16Off, edgeByte, childHandle);
  }

  if (nType == NODE_16) {
    if (count < 16) {
      let pos: i32 = 0;
      while (pos < count && load<u8>(nodePtr + 32 + (pos as usize)) < edgeByte) {
        pos++;
      }
      for (let i: i32 = count; i > pos; i--) {
        store<u8>(
          nodePtr + 32 + (i as usize),
          load<u8>(nodePtr + 32 + ((i - 1) as usize))
        );
        store<u32>(
          nodePtr + 48 + ((i as usize) << 2),
          load<u32>(nodePtr + 48 + (((i - 1) as usize) << 2))
        );
      }
      store<u8>(nodePtr + 32 + (pos as usize), edgeByte);
      store<u32>(nodePtr + 48 + ((pos as usize) << 2), childHandle);
      store<u16>(nodePtr + 2, (count + 1) as u16);
      return nodeOff;
    }

    // Αυτόματη αναβάθμιση Node16 -> Node48!
    const n48Off: u32 = allocNode48();
    const n48Ptr: usize = artArenaPtr + (n48Off as usize);
    copyNodeHeader(n48Off, nodeOff, NODE_48);

    for (let i: i32 = 0; i < 16; i++) {
      const k: u8 = load<u8>(nodePtr + 32 + (i as usize));
      const ch: u32 = load<u32>(nodePtr + 48 + ((i as usize) << 2));
      store<u8>(n48Ptr + 32 + (k as usize), (i + 1) as u8);
      store<u32>(n48Ptr + 288 + ((i as usize) << 2), ch);
    }
    freeNode16(nodeOff);
    return addChild(n48Off, edgeByte, childHandle);
  }

  if (nType == NODE_48) {
    if (count < 48) {
      store<u8>(nodePtr + 32 + (edgeByte as usize), (count + 1) as u8);
      store<u32>(nodePtr + 288 + ((count as usize) << 2), childHandle);
      store<u16>(nodePtr + 2, (count + 1) as u16);
      return nodeOff;
    }

    // Αυτόματη αναβάθμιση Node48 -> Node256!
    const n256Off: u32 = allocNode256();
    const n256Ptr: usize = artArenaPtr + (n256Off as usize);
    copyNodeHeader(n256Off, nodeOff, NODE_256);

    for (let b: i32 = 0; b < 256; b++) {
      const slotPlusOne: i32 = load<u8>(nodePtr + 32 + (b as usize)) as i32;
      if (slotPlusOne != 0) {
        const ch: u32 = load<u32>(nodePtr + 288 + (((slotPlusOne - 1) as usize) << 2));
        store<u32>(n256Ptr + 32 + ((b as usize) << 2), ch);
      }
    }
    freeNode48(nodeOff);
    return addChild(n256Off, edgeByte, childHandle);
  }

  // NODE_256
  store<u32>(nodePtr + 32 + ((edgeByte as usize) << 2), childHandle);
  store<u16>(nodePtr + 2, (count + 1) as u16);
  return nodeOff;
}

// =====================================================================
// 1. ΑΝΑΔΡΟΜΙΚΗ ΕΙΣΑΓΩΓΗ ΜΕ PATH COMPRESSION & LAZY EXPANSION
// =====================================================================

function insertRecursive(
  curHandle: u32,
  keyPtr: usize,
  keyLen: i32,
  value: i32,
  depth: i32
): u32 {
  // 1. Κενό υποδέντρο -> Άμεσο Lazy Leaf!
  if (curHandle == 0) {
    return allocLeaf(keyPtr, keyLen, value);
  }

  // 2. Υπάρχον Lazy Leaf -> Έλεγχος ταύτισης ή Lazy Expansion σε Node4!
  if ((curHandle & LEAF_BIT) != 0) {
    const existLeafOff: usize = (curHandle & OFFSET_MASK) as usize;
    const existLeafPtr: usize = artArenaPtr + existLeafOff;
    const existLen: i32 = load<i32>(existLeafPtr + 4);
    const existKeyPtr: usize = existLeafPtr + 8;

    const remExist: i32 = existLen - depth;
    const remNew: i32 = keyLen - depth;
    const maxLcp: i32 = remExist < remNew ? remExist : remNew;

    let lcp: i32 = 0;
    while (lcp < maxLcp) {
      const idx: usize = (depth + lcp) as usize;
      if (load<u8>(existKeyPtr + idx) != load<u8>(keyPtr + idx)) break;
      lcp++;
    }

    // Ακριβώς το ίδιο κλειδί -> Ενημέρωση τιμής in-place!
    if (lcp == remExist && lcp == remNew) {
      store<i32>(existLeafPtr, value);
      return curHandle;
    }

    const newNodeOff: u32 = allocNode4();
    if (lcp > 0) {
      setNodePrefix(newNodeOff, keyPtr + (depth as usize), lcp);
    }

    const newLeaf: u32 = allocLeaf(keyPtr, keyLen, value);
    const splitDepth: i32 = depth + lcp;
    let resNode: u32 = newNodeOff;

    if (splitDepth == existLen) {
      store<u32>(artArenaPtr + (resNode as usize) + 4, curHandle);
    } else {
      const bExist: u8 = load<u8>(existKeyPtr + (splitDepth as usize));
      resNode = addChild(resNode, bExist, curHandle);
    }

    if (splitDepth == keyLen) {
      store<u32>(artArenaPtr + (resNode as usize) + 4, newLeaf);
    } else {
      const bNew: u8 = load<u8>(keyPtr + (splitDepth as usize));
      resNode = addChild(resNode, bNew, newLeaf);
    }

    return resNode;
  }

  // 3. Εσωτερικός Κόμβος -> Έλεγχος συμπιεσμένου προθέματος (Path Compression)
  const nodeOff: u32 = curHandle;
  const nodePtr: usize = artArenaPtr + (nodeOff as usize);
  const pLen: i32 = load<i32>(nodePtr + 8);
  const pOff: u32 = load<u32>(nodePtr + 12);
  const pPtr: usize = artArenaPtr + (pOff as usize);

  const remKey: i32 = keyLen - depth;
  const maxCheck: i32 = pLen < remKey ? pLen : remKey;
  let mismatch: i32 = 0;

  while (mismatch < maxCheck) {
    if (
      load<u8>(pPtr + (mismatch as usize)) !=
      load<u8>(keyPtr + ((depth + mismatch) as usize))
    ) {
      break;
    }
    mismatch++;
  }

  // 3α. Ασυμφωνία μέσα στο συμπιεσμένο πρόθεμα -> Διάσπαση ακμής (Path Split)!
  if (mismatch < pLen) {
    let splitNodeOff: u32 = allocNode4();
    if (mismatch > 0) {
      setNodePrefix(splitNodeOff, pPtr, mismatch);
    }

    const oldEdgeByte: u8 = load<u8>(pPtr + (mismatch as usize));
    const shrunkLen: i32 = pLen - mismatch - 1;

    // Συρρίκνωση του προθέματος του παλιού κόμβου
    store<i32>(nodePtr + 8, shrunkLen);
    if (shrunkLen <= 0) {
      store<u32>(nodePtr + 12, nodeOff + 16);
    } else if (shrunkLen <= INLINE_PREFIX_CAP) {
      memory.copy(
        nodePtr + 16,
        pPtr + ((mismatch + 1) as usize),
        shrunkLen as usize
      );
      store<u32>(nodePtr + 12, nodeOff + 16);
    } else {
      store<u32>(nodePtr + 12, pOff + ((mismatch + 1) as u32));
    }

    splitNodeOff = addChild(splitNodeOff, oldEdgeByte, nodeOff);

    const newLeaf: u32 = allocLeaf(keyPtr, keyLen, value);
    if (depth + mismatch == keyLen) {
      store<u32>(artArenaPtr + (splitNodeOff as usize) + 4, newLeaf);
    } else {
      const newEdgeByte: u8 = load<u8>(keyPtr + ((depth + mismatch) as usize));
      splitNodeOff = addChild(splitNodeOff, newEdgeByte, newLeaf);
    }

    return splitNodeOff;
  }

  // 3β. Πλήρες ταίριασμα προθέματος!
  const nextDepth: i32 = depth + pLen;
  if (nextDepth == keyLen) {
    const term: u32 = load<u32>(nodePtr + 4);
    if (term != 0) {
      const termPtr: usize = artArenaPtr + ((term & OFFSET_MASK) as usize);
      store<i32>(termPtr, value);
    } else {
      store<u32>(nodePtr + 4, allocLeaf(keyPtr, keyLen, value));
    }
    return nodeOff;
  }

  const edgeByte: u8 = load<u8>(keyPtr + (nextDepth as usize));
  const child: u32 = findChild(nodePtr, edgeByte);

  if (child != 0) {
    const updatedChild: u32 = insertRecursive(
      child,
      keyPtr,
      keyLen,
      value,
      nextDepth + 1
    );
    if (updatedChild != child) {
      replaceChild(nodePtr, edgeByte, updatedChild);
    }
    return nodeOff;
  }

  const leaf: u32 = allocLeaf(keyPtr, keyLen, value);
  return addChild(nodeOff, edgeByte, leaf);
}

export function artInsertFromPtr(keyPtr: usize, keyLen: i32, value: i32): i32 {
  const safeLen: i32 = keyLen > 256 ? 256 : keyLen < 0 ? 0 : keyLen;
  rootHandle = insertRecursive(rootHandle, keyPtr, safeLen, value, 0);
  return countLeaves;
}

export function artInsertScratch(keyLen: i32, value: i32): i32 {
  return artInsertFromPtr(keyScratchPtr, keyLen, value);
}

// =====================================================================
// 2. ΕΠΑΝΑΛΗΠΤΙΚΗ ΑΝΑΖΗΤΗΣΗ O(k) (Zero-Allocation + SIMD Node16)
// =====================================================================

export function artLookupFromPtr(keyPtr: usize, keyLen: i32): i32 {
  let cur: u32 = rootHandle;
  let depth: i32 = 0;

  while (cur != 0) {
    if ((cur & LEAF_BIT) != 0) {
      const leafPtr: usize = artArenaPtr + ((cur & OFFSET_MASK) as usize);
      const lLen: i32 = load<i32>(leafPtr + 4);
      if (
        lLen == keyLen &&
        bytesEqual(
          leafPtr + 8 + (depth as usize),
          keyPtr + (depth as usize),
          keyLen - depth
        )
      ) {
        lastLookupFound = 1;
        return load<i32>(leafPtr);
      }
      lastLookupFound = 0;
      return 0;
    }

    const nodePtr: usize = artArenaPtr + (cur as usize);
    const pLen: i32 = load<i32>(nodePtr + 8);

    if (pLen > 0) {
      if (depth + pLen > keyLen) {
        lastLookupFound = 0;
        return 0;
      }
      const pPtr: usize = artArenaPtr + (load<u32>(nodePtr + 12) as usize);
      if (!bytesEqual(pPtr, keyPtr + (depth as usize), pLen)) {
        lastLookupFound = 0;
        return 0;
      }
      depth += pLen;
    }

    if (depth == keyLen) {
      const term: u32 = load<u32>(nodePtr + 4);
      if (term != 0) {
        const termPtr: usize = artArenaPtr + ((term & OFFSET_MASK) as usize);
        lastLookupFound = 1;
        return load<i32>(termPtr);
      }
      lastLookupFound = 0;
      return 0;
    }

    const edgeByte: u8 = load<u8>(keyPtr + (depth as usize));
    cur = findChild(nodePtr, edgeByte);
    depth++;
  }

  lastLookupFound = 0;
  return 0;
}

export function artLookupScratch(keyLen: i32): i32 {
  return artLookupFromPtr(keyScratchPtr, keyLen);
}

// =====================================================================
// 3. LEXICOGRAPHICAL PREFIX SCAN O(k + output)
// =====================================================================

function collectSubtreeLex(handle: u32, limit: i32): void {
  if (handle == 0 || scanCollected >= limit) return;

  if ((handle & LEAF_BIT) != 0) {
    store<u32>(
      outLeavesPtr + ((scanCollected as usize) << 2),
      handle & OFFSET_MASK
    );
    scanCollected++;
    return;
  }

  const nodePtr: usize = artArenaPtr + (handle as usize);
  const term: u32 = load<u32>(nodePtr + 4);
  if (term != 0) {
    store<u32>(
      outLeavesPtr + ((scanCollected as usize) << 2),
      term & OFFSET_MASK
    );
    scanCollected++;
    if (scanCollected >= limit) return;
  }

  const nType: u8 = load<u8>(nodePtr);
  const count: i32 = load<u16>(nodePtr + 2) as i32;

  if (nType == NODE_4 || nType == NODE_16) {
    for (let i: i32 = 0; i < count; i++) {
      collectSubtreeLex(load<u32>(nodePtr + 48 + ((i as usize) << 2)), limit);
      if (scanCollected >= limit) return;
    }
    return;
  }

  if (nType == NODE_48) {
    for (let b: i32 = 0; b < 256; b++) {
      const slotPlusOne: i32 = load<u8>(nodePtr + 32 + (b as usize)) as i32;
      if (slotPlusOne != 0) {
        const ch: u32 = load<u32>(
          nodePtr + 288 + (((slotPlusOne - 1) as usize) << 2)
        );
        collectSubtreeLex(ch, limit);
        if (scanCollected >= limit) return;
      }
    }
    return;
  }

  // NODE_256
  for (let b: i32 = 0; b < 256; b++) {
    const ch: u32 = load<u32>(nodePtr + 32 + ((b as usize) << 2));
    if (ch != 0) {
      collectSubtreeLex(ch, limit);
      if (scanCollected >= limit) return;
    }
  }
}

export function artPrefixScanScratch(prefixLen: i32, limit: i32): i32 {
  const cap: i32 = limit > maxScanCap ? maxScanCap : limit;
  if (cap <= 0 || rootHandle == 0) return 0;

  scanCollected = 0;
  let cur: u32 = rootHandle;
  let depth: i32 = 0;
  let rem: i32 = prefixLen;

  while (cur != 0 && rem > 0) {
    if ((cur & LEAF_BIT) != 0) {
      const leafOff: u32 = cur & OFFSET_MASK;
      const leafPtr: usize = artArenaPtr + (leafOff as usize);
      const lLen: i32 = load<i32>(leafPtr + 4);
      if (
        lLen >= prefixLen &&
        bytesEqual(
          leafPtr + 8 + (depth as usize),
          keyScratchPtr + (depth as usize),
          rem
        )
      ) {
        store<u32>(outLeavesPtr, leafOff);
        return 1;
      }
      return 0;
    }

    const nodePtr: usize = artArenaPtr + (cur as usize);
    const pLen: i32 = load<i32>(nodePtr + 8);

    if (pLen > 0) {
      const pPtr: usize = artArenaPtr + (load<u32>(nodePtr + 12) as usize);
      const checkLen: i32 = rem < pLen ? rem : pLen;
      if (!bytesEqual(pPtr, keyScratchPtr + (depth as usize), checkLen)) {
        return 0;
      }
      if (rem <= pLen) {
        // Το ζητούμενο πρόθεμα ολοκληρώθηκε μέσα στο συμπιεσμένο μονοπάτι!
        rem = 0;
        break;
      }
      depth += pLen;
      rem -= pLen;
    }

    const edgeByte: u8 = load<u8>(keyScratchPtr + (depth as usize));
    cur = findChild(nodePtr, edgeByte);
    depth++;
    rem--;
  }

  if (cur != 0) {
    collectSubtreeLex(cur, cap);
  }
  return scanCollected;
}

// =====================================================================
// 4. BATCH PACKED STREAM API (Για Zero-Overhead Wasm Benchmarks)
//    Format ανά εγγραφή: [keyLen: u16, value: i32 (μόνο στο insert), keyBytes...]
// =====================================================================

export function artInsertPackedBatch(streamPtr: usize, count: i32): i32 {
  let cursor: usize = streamPtr;
  for (let i: i32 = 0; i < count; i++) {
    const kLen: i32 = load<u16>(cursor) as i32;
    const val: i32 = load<i32>(cursor + 2);
    const kPtr: usize = cursor + 6;
    rootHandle = insertRecursive(rootHandle, kPtr, kLen, val, 0);
    cursor = kPtr + (kLen as usize);
  }
  return countLeaves;
}

export function artLookupPackedBatch(streamPtr: usize, count: i32): f64 {
  let cursor: usize = streamPtr;
  let sum: i64 = 0;
  for (let i: i32 = 0; i < count; i++) {
    const kLen: i32 = load<u16>(cursor) as i32;
    const kPtr: usize = cursor + 2;
    const v: i32 = artLookupFromPtr(kPtr, kLen);
    if (lastLookupFound != 0) {
      sum += v as i64;
    }
    cursor = kPtr + (kLen as usize);
  }
  return sum as f64;
}
