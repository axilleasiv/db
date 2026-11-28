export const SLOTTED_PAGE_SIZE: i32 = 4096;
const HEADER_SIZE: i32 = 12;
const MAX_IO_BYTES: i32 = 2048;

// Global αναφορές (GC roots) ώστε να μένουν καρφιτσωμένες στη linear memory του Wasm
let poolMemory: ArrayBuffer = new ArrayBuffer(0);
let keyScratch: ArrayBuffer = new ArrayBuffer(MAX_IO_BYTES);
let valScratch: ArrayBuffer = new ArrayBuffer(MAX_IO_BYTES);

let poolBasePtr: usize = 0;
let keyPtr: usize = 0;
let valPtr: usize = 0;

/**
 * Δεσμεύει (maxFrames * 4096) bytes για το Zero-Copy Buffer Pool
 * + 2 scratch buffers (key/value) για επικοινωνία χωρίς allocations.
 * Επιστρέφει [poolBasePtr, keyPtr, valPtr].
 */
export function bptInitPool(maxFrames: i32): Uint32Array {
  poolMemory = new ArrayBuffer(maxFrames * SLOTTED_PAGE_SIZE);
  keyScratch = new ArrayBuffer(MAX_IO_BYTES);
  valScratch = new ArrayBuffer(MAX_IO_BYTES);

  poolBasePtr = changetype<usize>(poolMemory);
  keyPtr = changetype<usize>(keyScratch);
  valPtr = changetype<usize>(valScratch);

  const ptrs = new Uint32Array(3);
  ptrs[0] = poolBasePtr as u32;
  ptrs[1] = keyPtr as u32;
  ptrs[2] = valPtr as u32;
  return ptrs;
}

@inline
function frameBase(frameIdx: i32): usize {
  return poolBasePtr + <usize>(frameIdx * SLOTTED_PAGE_SIZE);
}

@inline
function getSlotOffset(base: usize, idx: i32): u16 {
  return load<u16>(base + HEADER_SIZE + (<usize>idx << 1));
}

@inline
function setSlotOffset(base: usize, idx: i32, offset: u16): void {
  store<u16>(base + HEADER_SIZE + (<usize>idx << 1), offset);
}

/** Αρχικοποιεί μια άδεια Slotted Page 4KB μέσα στο frameIdx */
export function bptFormatPage(frameIdx: i32, isLeaf: bool): void {
  const base = frameBase(frameIdx);
  memory.fill(base, 0, SLOTTED_PAGE_SIZE);
  store<u8>(base + 0, isLeaf ? 1 : 0);
  store<u16>(base + 2, 0);                         // numKeys = 0
  store<u16>(base + 4, SLOTTED_PAGE_SIZE as u16);  // freeEnd = 4096
  store<i32>(base + 8, -1);                        // rightOrNext = -1
}

export function bptIsLeaf(frameIdx: i32): bool {
  return load<u8>(frameBase(frameIdx)) == 1;
}

export function bptGetNumKeys(frameIdx: i32): i32 {
  return load<u16>(frameBase(frameIdx) + 2) as i32;
}

export function bptGetRightOrNext(frameIdx: i32): i32 {
  return load<i32>(frameBase(frameIdx) + 8);
}

export function bptSetRightOrNext(frameIdx: i32, pageId: i32): void {
  store<i32>(frameBase(frameIdx) + 8, pageId);
}

/** Λεξικογραφική σύγκριση κλειδιού στο slot `idx` με buffer `(qPtr, qLen)` */
function compareSlotKey(base: usize, isLeaf: bool, idx: i32, qPtr: usize, qLen: i32): i32 {
  const cellPtr = base + <usize>getSlotOffset(base, idx);
  let kLen: i32;
  let kPtr: usize;

  if (isLeaf) {
    kLen = load<u16>(cellPtr) as i32;
    kPtr = cellPtr + 4;
  } else {
    kLen = load<u16>(cellPtr + 4) as i32;
    kPtr = cellPtr + 6;
  }

  const minLen = kLen < qLen ? kLen : qLen;
  const cmp = memory.compare(kPtr, qPtr, <usize>minLen);
  if (cmp != 0) return cmp;
  return kLen - qLen;
}

/**
 * Binary Search πάνω στον πίνακα των u16 slots:
 * Αν βρεθεί ακριβές ταίριασμα επιστρέφει `mid >= 0`.
 * Αν ΔΕΝ βρεθεί, επιστρέφει `~(insertionIndex)` (αρνητικός αριθμός).
 */
function binarySearchSlots(base: usize, isLeaf: bool, qPtr: usize, qLen: i32): i32 {
  let low: i32 = 0;
  let high: i32 = (load<u16>(base + 2) as i32) - 1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const cmp = compareSlotKey(base, isLeaf, mid, qPtr, qLen);
    if (cmp < 0) {
      low = mid + 1;
    } else if (cmp > 0) {
      high = mid - 1;
    } else {
      return mid;
    }
  }
  return ~low;
}

/**
 * Αναζήτηση σε Leaf Page (το κλειδί βρίσκεται ήδη στο `keyScratch`):
 * Αν βρεθεί, αντιγράφει την τιμή στο `valScratch` και επιστρέφει το μήκος της (`>= 0`).
 * Αν δεν βρεθεί, επιστρέφει `-1`.
 */
export function bptLeafSearch(frameIdx: i32, kLen: i32): i32 {
  const base = frameBase(frameIdx);
  const idx = binarySearchSlots(base, true, keyPtr, kLen);
  if (idx < 0) return -1;

  const cellPtr = base + <usize>getSlotOffset(base, idx);
  const storedKLen = load<u16>(cellPtr) as i32;
  const vLen = load<u16>(cellPtr + 2) as i32;
  memory.copy(valPtr, cellPtr + 4 + <usize>storedKLen, <usize>vLen);
  return vLen;
}

/**
 * Πλοήγηση σε Internal Page:
 * Επιστρέφει το `childPageId` στο οποίο πρέπει να κατέβουμε για το κλειδί στο `keyScratch`.
 */
export function bptInternalLookupChild(frameIdx: i32, kLen: i32): i32 {
  const base = frameBase(frameIdx);
  const numKeys = load<u16>(base + 2) as i32;
  const res = binarySearchSlots(base, false, keyPtr, kLen);

  // Αν res >= 0 (searchKey == keys[res]), πάμε δεξιά -> slot (res + 1)
  // Αν res < 0, το ~res είναι το πρώτο slot με key > searchKey -> το leftChild του είναι ο στόχος!
  const targetSlot = res >= 0 ? res + 1 : ~res;

  if (targetSlot >= numKeys) {
    return load<i32>(base + 8); // Δεξιότερο παιδί (rightChild)
  }
  const cellPtr = base + <usize>getSlotOffset(base, targetSlot);
  return load<i32>(cellPtr); // leftChild του targetSlot
}

/**
 * Ανασυγκρότηση (Compaction) της σελίδας αν κατακερματιστεί μετά από updates.
 */
function compactPage(base: usize): void {
  const isLeaf = load<u8>(base) == 1;
  const numKeys = load<u16>(base + 2) as i32;
  const temp = new ArrayBuffer(SLOTTED_PAGE_SIZE);
  const tBase = changetype<usize>(temp);

  memory.copy(tBase, base, HEADER_SIZE);
  let freeEnd: i32 = SLOTTED_PAGE_SIZE;

  for (let i = 0; i < numKeys; i++) {
    const oldCell = base + <usize>getSlotOffset(base, i);
    let cellSize: i32;
    if (isLeaf) {
      cellSize = 4 + (load<u16>(oldCell) as i32) + (load<u16>(oldCell + 2) as i32);
    } else {
      cellSize = 6 + (load<u16>(oldCell + 4) as i32);
    }
    freeEnd -= cellSize;
    memory.copy(tBase + <usize>freeEnd, oldCell, <usize>cellSize);
    setSlotOffset(tBase, i, freeEnd as u16);
  }

  store<u16>(tBase + 4, freeEnd as u16);
  memory.copy(base, tBase, SLOTTED_PAGE_SIZE);
}

/**
 * Εισαγωγή/Ενημέρωση σε Leaf Page (διαβάζει από `keyScratch` & `valScratch`):
 * Επιστρέφει `1` αν χώρεσε στη σελίδα, ή `0` αν η σελίδα γέμισε και χρειάζεται Split!
 */
export function bptLeafInsert(frameIdx: i32, kLen: i32, vLen: i32): i32 {
  const base = frameBase(frameIdx);
  const numKeys = load<u16>(base + 2) as i32;
  let freeEnd = load<u16>(base + 4) as i32;

  const res = binarySearchSlots(base, true, keyPtr, kLen);

  // Update υπάρχοντος κλειδιού
  if (res >= 0) {
    const oldCell = base + <usize>getSlotOffset(base, res);
    const oldVLen = load<u16>(oldCell + 2) as i32;

    // Αν χωράει στη θέση της παλιάς τιμής, γράφουμε in-place!
    if (vLen <= oldVLen) {
      store<u16>(oldCell + 2, vLen as u16);
      memory.copy(oldCell + 4 + <usize>kLen, valPtr, <usize>vLen);
      return 1;
    }

    const cellSize = 4 + kLen + vLen;
    const slotsEnd = HEADER_SIZE + numKeys * 2;
    if (freeEnd - slotsEnd < cellSize) {
      compactPage(base);
      freeEnd = load<u16>(base + 4) as i32;
      if (freeEnd - slotsEnd < cellSize) return 0; // Χρειάζεται Split
    }

    freeEnd -= cellSize;
    const newCell = base + <usize>freeEnd;
    store<u16>(newCell, kLen as u16);
    store<u16>(newCell + 2, vLen as u16);
    memory.copy(newCell + 4, keyPtr, <usize>kLen);
    memory.copy(newCell + 4 + <usize>kLen, valPtr, <usize>vLen);

    setSlotOffset(base, res, freeEnd as u16);
    store<u16>(base + 4, freeEnd as u16);
    return 1;
  }

  // Νέο κλειδί
  const insPos = ~res;
  const cellSize = 4 + kLen + vLen;
  const newSlotsEnd = HEADER_SIZE + (numKeys + 1) * 2;

  if (freeEnd - newSlotsEnd < cellSize) {
    return 0; // Page Full -> σήμα στον Host να κάνει Split!
  }

  freeEnd -= cellSize;
  const cellPtr = base + <usize>freeEnd;
  store<u16>(cellPtr, kLen as u16);
  store<u16>(cellPtr + 2, vLen as u16);
  memory.copy(cellPtr + 4, keyPtr, <usize>kLen);
  memory.copy(cellPtr + 4 + <usize>kLen, valPtr, <usize>vLen);

  // Ολίσθηση των u16 slots κατά 2 bytes δεξιά για να μπει το νέο offset ταξινομημένα
  if (insPos < numKeys) {
    const src = base + HEADER_SIZE + (<usize>insPos << 1);
    memory.copy(src + 2, src, <usize>((numKeys - insPos) << 1));
  }

  setSlotOffset(base, insPos, freeEnd as u16);
  store<u16>(base + 2, (numKeys + 1) as u16);
  store<u16>(base + 4, freeEnd as u16);
  return 1;
}

/**
 * Εισαγωγή διαχωριστικού κλειδιού σε Internal Page μετά από Split παιδιού.
 * Το `keyScratch` περιέχει το `promotedKey`, το `rightChildPageId` είναι η νέα δεξιά σελίδα.
 * Επιστρέφει `1` αν χώρεσε, `0` αν χρειάζεται Internal Split.
 */
export function bptInternalInsert(frameIdx: i32, kLen: i32, rightChildPageId: i32): i32 {
  const base = frameBase(frameIdx);
  const numKeys = load<u16>(base + 2) as i32;
  let freeEnd = load<u16>(base + 4) as i32;

  const res = binarySearchSlots(base, false, keyPtr, kLen);
  const insPos = res >= 0 ? res : ~res;

  const cellSize = 6 + kLen;
  const newSlotsEnd = HEADER_SIZE + (numKeys + 1) * 2;
  if (freeEnd - newSlotsEnd < cellSize) {
    return 0; // Internal Page Full
  }

  // Το παλιό παιδί στη θέση insPos γίνεται leftChild του νέου κλειδιού,
  // και το επόμενο παιδί ενημερώνεται ώστε να δείχνει στο rightChildPageId!
  let oldChildAtPos: i32;
  if (insPos == numKeys) {
    oldChildAtPos = load<i32>(base + 8);
    store<i32>(base + 8, rightChildPageId);
  } else {
    const nextCell = base + <usize>getSlotOffset(base, insPos);
    oldChildAtPos = load<i32>(nextCell);
    store<i32>(nextCell, rightChildPageId);
  }

  freeEnd -= cellSize;
  const cellPtr = base + <usize>freeEnd;
  store<i32>(cellPtr, oldChildAtPos);
  store<u16>(cellPtr + 4, kLen as u16);
  memory.copy(cellPtr + 6, keyPtr, <usize>kLen);

  if (insPos < numKeys) {
    const src = base + HEADER_SIZE + (<usize>insPos << 1);
    memory.copy(src + 2, src, <usize>((numKeys - insPos) << 1));
  }

  setSlotOffset(base, insPos, freeEnd as u16);
  store<u16>(base + 2, (numKeys + 1) as u16);
  store<u16>(base + 4, freeEnd as u16);
  return 1;
}

/**
 * Leaf Split καθαρά μέσα στη μνήμη του Wasm (`leftFrame` -> `leftFrame` + `rightFrame`).
 * Αντιγράφει το promotedKey (πρώτο κλειδί του δεξιού φύλλου) στο `keyScratch`
 * και επιστρέφει το μήκος του (`promotedKeyLen`).
 */
export function bptSplitLeaf(leftFrame: i32, rightFrame: i32, rightPageId: i32): i32 {
  const lBase = frameBase(leftFrame);
  const rBase = frameBase(rightFrame);
  const total = load<u16>(lBase + 2) as i32;
  const mid = total >>> 1;

  bptFormatPage(rightFrame, true);
  // Σύνδεση αλυσίδας φύλλων: left -> right -> oldNext
  store<i32>(rBase + 8, load<i32>(lBase + 8));
  store<i32>(lBase + 8, rightPageId);

  // Μεταφορά [mid .. total - 1] στη δεξιά σελίδα
  let rFreeEnd: i32 = SLOTTED_PAGE_SIZE;
  const rCount = total - mid;
  for (let i = 0; i < rCount; i++) {
    const srcCell = lBase + <usize>getSlotOffset(lBase, mid + i);
    const kLen = load<u16>(srcCell) as i32;
    const vLen = load<u16>(srcCell + 2) as i32;
    const sz = 4 + kLen + vLen;
    rFreeEnd -= sz;
    memory.copy(rBase + <usize>rFreeEnd, srcCell, <usize>sz);
    setSlotOffset(rBase, i, rFreeEnd as u16);
  }
  store<u16>(rBase + 2, rCount as u16);
  store<u16>(rBase + 4, rFreeEnd as u16);

  // Κράτημα [0 .. mid - 1] στην αριστερή σελίδα + compaction για απελευθέρωση χώρου
  store<u16>(lBase + 2, mid as u16);
  compactPage(lBase);

  // Αντιγραφή του πρώτου κλειδιού του δεξιού φύλλου στο keyScratch ως promotedKey
  const firstRightCell = rBase + <usize>getSlotOffset(rBase, 0);
  const promLen = load<u16>(firstRightCell) as i32;
  memory.copy(keyPtr, firstRightCell + 4, <usize>promLen);
  return promLen;
}

/**
 * Internal Split καθαρά στη μνήμη του Wasm (`leftFrame` -> `leftFrame` + `rightFrame`).
 * Το μεσαίο κλειδί ΑΝΕΒΑΙΝΕΙ στον γονέα (δεν μένει δεξιά) μέσω του `keyScratch`.
 * Επιστρέφει το `promotedKeyLen`.
 */
export function bptSplitInternal(leftFrame: i32, rightFrame: i32): i32 {
  const lBase = frameBase(leftFrame);
  const rBase = frameBase(rightFrame);
  const total = load<u16>(lBase + 2) as i32;
  const mid = total >>> 1;

  const midCell = lBase + <usize>getSlotOffset(lBase, mid);
  const midLeftChild = load<i32>(midCell);
  const promLen = load<u16>(midCell + 4) as i32;

  // Φύλαξη του promotedKey προσωρινά στο valScratch μέχρι να τελειώσουν οι αντιγραφές
  memory.copy(valPtr, midCell + 6, <usize>promLen);

  bptFormatPage(rightFrame, false);
  // Το δεξί internal κληρονομεί το παλιό rightChild του αριστερού
  store<i32>(rBase + 8, load<i32>(lBase + 8));

  // Μεταφορά [mid + 1 .. total - 1] στο δεξί internal
  let rFreeEnd: i32 = SLOTTED_PAGE_SIZE;
  const rCount = total - mid - 1;
  for (let i = 0; i < rCount; i++) {
    const srcCell = lBase + <usize>getSlotOffset(lBase, mid + 1 + i);
    const kLen = load<u16>(srcCell + 4) as i32;
    const sz = 6 + kLen;
    rFreeEnd -= sz;
    memory.copy(rBase + <usize>rFreeEnd, srcCell, <usize>sz);
    setSlotOffset(rBase, i, rFreeEnd as u16);
  }
  store<u16>(rBase + 2, rCount as u16);
  store<u16>(rBase + 4, rFreeEnd as u16);

  // Το αριστερό internal κρατά [0 .. mid - 1] και έχει νέο rightChild το midLeftChild
  store<i32>(lBase + 8, midLeftChild);
  store<u16>(lBase + 2, mid as u16);
  compactPage(lBase);

  // Επαναφορά του promotedKey στο keyScratch
  memory.copy(keyPtr, valPtr, <usize>promLen);
  return promLen;
}

/** Βοηθητικές συναρτήσεις ανάγνωσης κελιού κατά index (για Range Scan στο Host) */
export function bptLeafReadKeyAt(frameIdx: i32, idx: i32): i32 {
  const base = frameBase(frameIdx);
  const cellPtr = base + <usize>getSlotOffset(base, idx);
  const kLen = load<u16>(cellPtr) as i32;
  memory.copy(keyPtr, cellPtr + 4, <usize>kLen);
  return kLen;
}

export function bptLeafReadValAt(frameIdx: i32, idx: i32): i32 {
  const base = frameBase(frameIdx);
  const cellPtr = base + <usize>getSlotOffset(base, idx);
  const kLen = load<u16>(cellPtr) as i32;
  const vLen = load<u16>(cellPtr + 2) as i32;
  memory.copy(valPtr, cellPtr + 4 + <usize>kLen, <usize>vLen);
  return vLen;
}
