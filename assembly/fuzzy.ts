// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let fuzzyArena: ArrayBuffer = new ArrayBuffer(0);
let fuzzyArenaPtr: usize = 0;
let fuzzyArenaCap: i32 = 0;
let fuzzyArenaOffset: i32 = 0;

// Δείκτες πινάκων LCRS Trie (Struct-of-Arrays για μέγιστο cache locality)
let firstChildPtr: usize = 0;
let nextSiblingPtr: usize = 0;
let termIdPtr: usize = 0;
let termWeightPtr: usize = 0;
let maxSubWeightPtr: usize = 0;
let edgeCharPtr: usize = 0;

// Workspaces για Query, Automaton DP Matrix (65 x 64) & Αποτελέσματα
let wordScratchPtr: usize = 0;
let wordBScratchPtr: usize = 0;
let dpMatrixPtr: usize = 0;
let dfsNodeStackPtr: usize = 0;
let dfsCharStackPtr: usize = 0;

let outIdsPtr: usize = 0;
let outDistsPtr: usize = 0;
let outWeightsPtr: usize = 0;
let statsOutPtr: usize = 0; // [0]: nodeCount, [4]: statesVisited

let maxNodesCap: i32 = 0;
let maxResultsCap: i32 = 0;
let nodeCount: i32 = 0;

const MAX_WORD_LEN: i32 = 63;

function allocAligned(byteLength: i32): usize {
  const aligned = (byteLength + 15) & ~15;
  if (fuzzyArenaOffset + aligned > fuzzyArenaCap) {
    unreachable();
  }
  const ptr = fuzzyArenaPtr + (fuzzyArenaOffset as usize);
  memory.fill(ptr, 0, aligned as usize);
  fuzzyArenaOffset += aligned;
  return ptr;
}

@inline
function initNode(idx: i32, ch: u16): void {
  const off4 = (idx as usize) << 2;
  const off2 = (idx as usize) << 1;
  store<i32>(firstChildPtr + off4, -1);
  store<i32>(nextSiblingPtr + off4, -1);
  store<i32>(termIdPtr + off4, -1);
  store<i32>(termWeightPtr + off4, 0);
  store<i32>(maxSubWeightPtr + off4, -1);
  store<u16>(edgeCharPtr + off2, ch);
}

/**
 * Αρχικοποιεί το Wasm Arena για `maxNodes` κόμβους Trie και `maxResults` αποτελέσματα.
 */
export function fuzzyInitArena(maxNodes: i32 = 400000, maxResults: i32 = 16384): u32 {
  maxNodesCap = maxNodes;
  maxResultsCap = maxResults;

  // 22 bytes ανά κόμβο + buffers αποτελεσμάτων + 32 KB DP/DFS scratch
  const totalBytes = maxNodes * 24 + maxResults * 12 + 65536;
  const cap = (totalBytes + 15) & ~15;

  fuzzyArena = new ArrayBuffer(cap);
  fuzzyArenaPtr = changetype<usize>(fuzzyArena);
  fuzzyArenaCap = cap;
  fuzzyArenaOffset = 0;

  firstChildPtr = allocAligned(maxNodes << 2);
  nextSiblingPtr = allocAligned(maxNodes << 2);
  termIdPtr = allocAligned(maxNodes << 2);
  termWeightPtr = allocAligned(maxNodes << 2);
  maxSubWeightPtr = allocAligned(maxNodes << 2);
  edgeCharPtr = allocAligned(maxNodes << 1);

  wordScratchPtr = allocAligned(256);   // Έως 128 UTF-16 χαρακτήρες
  wordBScratchPtr = allocAligned(256);  // Δεύτερο buffer για standalone edit distance
  dpMatrixPtr = allocAligned(65 * 64 * 4);
  dfsNodeStackPtr = allocAligned(65 * 4);
  dfsCharStackPtr = allocAligned(65 * 2);

  outIdsPtr = allocAligned(maxResults << 2);
  outDistsPtr = allocAligned(maxResults << 2);
  outWeightsPtr = allocAligned(maxResults << 2);
  statsOutPtr = allocAligned(16);

  fuzzyResetTrie();
  return fuzzyArenaPtr as u32;
}

export function fuzzyResetTrie(): void {
  nodeCount = 1; // Ο κόμβος 0 είναι η ρίζα (Root)
  initNode(0, 0);
  store<i32>(statsOutPtr, 1);
  store<i32>(statsOutPtr + 4, 0);
}

export function fuzzyGetWordScratchPtr(): u32 { return wordScratchPtr as u32; }
export function fuzzyGetWordBScratchPtr(): u32 { return wordBScratchPtr as u32; }
export function fuzzyGetOutIdsPtr(): u32 { return outIdsPtr as u32; }
export function fuzzyGetOutDistsPtr(): u32 { return outDistsPtr as u32; }
export function fuzzyGetOutWeightsPtr(): u32 { return outWeightsPtr as u32; }
export function fuzzyGetStatsPtr(): u32 { return statsOutPtr as u32; }

/** Μέγεθος ενεργών κόμβων του Trie σε bytes (22 bytes / κόμβο) */
export function fuzzyActiveTrieBytes(): i32 {
  return nodeCount * 22;
}

// =====================================================================
// 1. ΕΙΣΑΓΩΓΗ ΣΤΟ LCRS SORTED TRIE + SUBTREE MAX-WEIGHT INDEXING
// =====================================================================

/**
 * Εισάγει τη λέξη (μήκους `charLen` UTF-16 μονάδων στο `wordScratchPtr`)
 * με κωδικό `termId` και βάρος κατάταξης `weight`.
 */
export function trieInsert(charLen: i32, termId: i32, weight: i32): i32 {
  const len: i32 = charLen > MAX_WORD_LEN ? MAX_WORD_LEN : charLen;
  if (len <= 0) return nodeCount;

  if (weight > load<i32>(maxSubWeightPtr)) {
    store<i32>(maxSubWeightPtr, weight);
  }

  let curr: i32 = 0;

  for (let i: i32 = 0; i < len; i++) {
    const ch: u16 = load<u16>(wordScratchPtr + ((i as usize) << 1));
    const currOff4: usize = (curr as usize) << 2;

    let prev: i32 = -1;
    let child: i32 = load<i32>(firstChildPtr + currOff4);

    // Ταξινομημένη αναζήτηση στη λίστα αδελφών ως προς το UTF-16 code unit
    while (child != -1 && load<u16>(edgeCharPtr + ((child as usize) << 1)) < ch) {
      prev = child;
      child = load<i32>(nextSiblingPtr + ((child as usize) << 2));
    }

    if (child != -1 && load<u16>(edgeCharPtr + ((child as usize) << 1)) == ch) {
      curr = child;
    } else {
      if (nodeCount >= maxNodesCap) unreachable();
      const newNode: i32 = nodeCount++;
      initNode(newNode, ch);

      store<i32>(nextSiblingPtr + ((newNode as usize) << 2), child);
      if (prev == -1) {
        store<i32>(firstChildPtr + currOff4, newNode);
      } else {
        store<i32>(nextSiblingPtr + ((prev as usize) << 2), newNode);
      }
      curr = newNode;
    }

    const cMaxOff: usize = (curr as usize) << 2;
    if (weight > load<i32>(maxSubWeightPtr + cMaxOff)) {
      store<i32>(maxSubWeightPtr + cMaxOff, weight);
    }
  }

  const leafOff4: usize = (curr as usize) << 2;
  store<i32>(termIdPtr + leafOff4, termId);
  store<i32>(termWeightPtr + leafOff4, weight);
  store<i32>(statsOutPtr, nodeCount);

  return nodeCount;
}

// =====================================================================
// 2. TOP-K AUTOCOMPLETE ΜΕ SUBTREE WEIGHT PRUNING (O(L) + Min-Heap)
// =====================================================================

@inline
function isBetterAuto(wA: i32, idA: i32, wB: i32, idB: i32): bool {
  return wA != wB ? wA > wB : idA < idB;
}

/** Στη ρίζα [0] του Top-K Heap κάθεται το ΧΕΙΡΟΤΕΡΟ στοιχείο από τα K κορυφαία */
@inline
function isWorseAuto(wA: i32, idA: i32, wB: i32, idB: i32): bool {
  return isBetterAuto(wB, idB, wA, idA);
}

function pushTopKAuto(id: i32, w: i32, heapSize: i32, cap: i32): i32 {
  if (heapSize < cap) {
    let idx: i32 = heapSize;
    store<i32>(outIdsPtr + ((idx as usize) << 2), id);
    store<i32>(outWeightsPtr + ((idx as usize) << 2), w);

    while (idx > 0) {
      const parent: i32 = (idx - 1) >>> 1;
      const pOff = (parent as usize) << 2;
      const iOff = (idx as usize) << 2;
      const pW = load<i32>(outWeightsPtr + pOff);
      const pId = load<i32>(outIdsPtr + pOff);

      if (isWorseAuto(w, id, pW, pId)) {
        store<i32>(outWeightsPtr + iOff, pW);
        store<i32>(outIdsPtr + iOff, pId);
        store<i32>(outWeightsPtr + pOff, w);
        store<i32>(outIdsPtr + pOff, id);
        idx = parent;
      } else {
        break;
      }
    }
    return heapSize + 1;
  }

  const rootW = load<i32>(outWeightsPtr);
  const rootId = load<i32>(outIdsPtr);
  if (!isBetterAuto(w, id, rootW, rootId)) return heapSize;

  // Αντικατάσταση ρίζας και sift-down
  store<i32>(outWeightsPtr, w);
  store<i32>(outIdsPtr, id);

  let idx: i32 = 0;
  while (true) {
    let worst: i32 = idx;
    const left: i32 = (idx << 1) + 1;
    const right: i32 = left + 1;

    if (left < heapSize) {
      const lOff = (left as usize) << 2;
      const wOff = (worst as usize) << 2;
      if (
        isWorseAuto(
          load<i32>(outWeightsPtr + lOff),
          load<i32>(outIdsPtr + lOff),
          load<i32>(outWeightsPtr + wOff),
          load<i32>(outIdsPtr + wOff)
        )
      ) {
        worst = left;
      }
    }
    if (right < heapSize) {
      const rOff = (right as usize) << 2;
      const wOff = (worst as usize) << 2;
      if (
        isWorseAuto(
          load<i32>(outWeightsPtr + rOff),
          load<i32>(outIdsPtr + rOff),
          load<i32>(outWeightsPtr + wOff),
          load<i32>(outIdsPtr + wOff)
        )
      ) {
        worst = right;
      }
    }
    if (worst == idx) break;

    const iOff = (idx as usize) << 2;
    const wOff = (worst as usize) << 2;
    const tmpW = load<i32>(outWeightsPtr + iOff);
    const tmpId = load<i32>(outIdsPtr + iOff);
    store<i32>(outWeightsPtr + iOff, load<i32>(outWeightsPtr + wOff));
    store<i32>(outIdsPtr + iOff, load<i32>(outIdsPtr + wOff));
    store<i32>(outWeightsPtr + wOff, tmpW);
    store<i32>(outIdsPtr + wOff, tmpId);
    idx = worst;
  }

  return heapSize;
}

export function trieAutocomplete(prefixLen: i32, limit: i32): i32 {
  const cap: i32 = limit > maxResultsCap ? maxResultsCap : limit;
  if (cap <= 0) return 0;

  const pLen: i32 = prefixLen > MAX_WORD_LEN ? MAX_WORD_LEN : prefixLen;
  let curr: i32 = 0;
  let statesVisited: i32 = 0;

  // Βήμα 1: Κάθοδος O(L) στο ακριβές prefix
  for (let i: i32 = 0; i < pLen; i++) {
    const ch: u16 = load<u16>(wordScratchPtr + ((i as usize) << 1));
    let child: i32 = load<i32>(firstChildPtr + ((curr as usize) << 2));

    while (child != -1 && load<u16>(edgeCharPtr + ((child as usize) << 1)) < ch) {
      statesVisited++;
      child = load<i32>(nextSiblingPtr + ((child as usize) << 2));
    }
    statesVisited++;

    if (child == -1 || load<u16>(edgeCharPtr + ((child as usize) << 1)) != ch) {
      store<i32>(statsOutPtr + 4, statesVisited);
      return 0;
    }
    curr = child;
  }

  // Βήμα 2: Συλλογή Top-K με Subtree Max-Weight Pruning!
  let heapSize: i32 = 0;
  const currOff4 = (curr as usize) << 2;
  const selfId = load<i32>(termIdPtr + currOff4);
  if (selfId >= 0) {
    heapSize = pushTopKAuto(selfId, load<i32>(termWeightPtr + currOff4), heapSize, cap);
  }

  let depth: i32 = 0;
  const firstChild = load<i32>(firstChildPtr + currOff4);
  if (firstChild != -1) {
    store<i32>(dfsNodeStackPtr, firstChild);
    depth = 1;
  }

  while (depth > 0) {
    const topOff = ((depth - 1) as usize) << 2;
    const u: i32 = load<i32>(dfsNodeStackPtr + topOff);
    if (u == -1) {
      depth--;
      continue;
    }

    const uOff4 = (u as usize) << 2;
    store<i32>(dfsNodeStackPtr + topOff, load<i32>(nextSiblingPtr + uOff4));
    statesVisited++;

    // Κλάδεμα: αν ολόκληρο το υποδέντρο του `u` έχει μικρότερο βάρος από το K-οστό αποτέλεσμα, το προσπερνάμε!
    if (heapSize == cap && load<i32>(maxSubWeightPtr + uOff4) < load<i32>(outWeightsPtr)) {
      continue;
    }

    const tId = load<i32>(termIdPtr + uOff4);
    if (tId >= 0) {
      heapSize = pushTopKAuto(tId, load<i32>(termWeightPtr + uOff4), heapSize, cap);
    }

    const chNode = load<i32>(firstChildPtr + uOff4);
    if (chNode != -1 && depth < 64) {
      store<i32>(dfsNodeStackPtr + ((depth as usize) << 2), chNode);
      depth++;
    }
  }

  // Βήμα 3: Ταξινόμηση των Top-K σε φθίνουσα σειρά βάρους
  for (let i: i32 = 1; i < heapSize; i++) {
    const iOff = (i as usize) << 2;
    const curW = load<i32>(outWeightsPtr + iOff);
    const curId = load<i32>(outIdsPtr + iOff);
    let j: i32 = i - 1;

    while (j >= 0) {
      const jOff = (j as usize) << 2;
      const prevW = load<i32>(outWeightsPtr + jOff);
      const prevId = load<i32>(outIdsPtr + jOff);
      if (isBetterAuto(curW, curId, prevW, prevId)) {
        store<i32>(outWeightsPtr + ((j + 1) as usize) * 4, prevW);
        store<i32>(outIdsPtr + ((j + 1) as usize) * 4, prevId);
        j--;
      } else {
        break;
      }
    }
    store<i32>(outWeightsPtr + ((j + 1) as usize) * 4, curW);
    store<i32>(outIdsPtr + ((j + 1) as usize) * 4, curId);
  }

  store<i32>(statsOutPtr + 4, statesVisited);
  return heapSize;
}

// =====================================================================
// 3. TRIE-GUIDED DAMERAU-LEVENSHTEIN AUTOMATON SEARCH
// =====================================================================

@inline
function isBetterFuzzy(
  dA: i32,
  wA: i32,
  idA: i32,
  dB: i32,
  wB: i32,
  idB: i32
): bool {
  if (dA != dB) return dA < dB;
  if (wA != wB) return wA > wB;
  return idA < idB;
}

@inline
function isWorseFuzzy(
  dA: i32,
  wA: i32,
  idA: i32,
  dB: i32,
  wB: i32,
  idB: i32
): bool {
  return isBetterFuzzy(dB, wB, idB, dA, wA, idA);
}

function pushTopKFuzzy(
  id: i32,
  dist: i32,
  w: i32,
  heapSize: i32,
  cap: i32
): i32 {
  if (heapSize < cap) {
    let idx: i32 = heapSize;
    const initOff = (idx as usize) << 2;
    store<i32>(outIdsPtr + initOff, id);
    store<i32>(outDistsPtr + initOff, dist);
    store<i32>(outWeightsPtr + initOff, w);

    while (idx > 0) {
      const parent: i32 = (idx - 1) >>> 1;
      const pOff = (parent as usize) << 2;
      const iOff = (idx as usize) << 2;
      const pD = load<i32>(outDistsPtr + pOff);
      const pW = load<i32>(outWeightsPtr + pOff);
      const pId = load<i32>(outIdsPtr + pOff);

      if (isWorseFuzzy(dist, w, id, pD, pW, pId)) {
        store<i32>(outDistsPtr + iOff, pD);
        store<i32>(outWeightsPtr + iOff, pW);
        store<i32>(outIdsPtr + iOff, pId);
        store<i32>(outDistsPtr + pOff, dist);
        store<i32>(outWeightsPtr + pOff, w);
        store<i32>(outIdsPtr + pOff, id);
        idx = parent;
      } else {
        break;
      }
    }
    return heapSize + 1;
  }

  const rD = load<i32>(outDistsPtr);
  const rW = load<i32>(outWeightsPtr);
  const rId = load<i32>(outIdsPtr);
  if (!isBetterFuzzy(dist, w, id, rD, rW, rId)) return heapSize;

  store<i32>(outDistsPtr, dist);
  store<i32>(outWeightsPtr, w);
  store<i32>(outIdsPtr, id);

  let idx: i32 = 0;
  while (true) {
    let worst: i32 = idx;
    const left: i32 = (idx << 1) + 1;
    const right: i32 = left + 1;

    if (left < heapSize) {
      const lOff = (left as usize) << 2;
      const wOff = (worst as usize) << 2;
      if (
        isWorseFuzzy(
          load<i32>(outDistsPtr + lOff),
          load<i32>(outWeightsPtr + lOff),
          load<i32>(outIdsPtr + lOff),
          load<i32>(outDistsPtr + wOff),
          load<i32>(outWeightsPtr + wOff),
          load<i32>(outIdsPtr + wOff)
        )
      ) {
        worst = left;
      }
    }
    if (right < heapSize) {
      const rOff = (right as usize) << 2;
      const wOff = (worst as usize) << 2;
      if (
        isWorseFuzzy(
          load<i32>(outDistsPtr + rOff),
          load<i32>(outWeightsPtr + rOff),
          load<i32>(outIdsPtr + rOff),
          load<i32>(outDistsPtr + wOff),
          load<i32>(outWeightsPtr + wOff),
          load<i32>(outIdsPtr + wOff)
        )
      ) {
        worst = right;
      }
    }
    if (worst == idx) break;

    const iOff = (idx as usize) << 2;
    const wOff = (worst as usize) << 2;
    const tmpD = load<i32>(outDistsPtr + iOff);
    const tmpW = load<i32>(outWeightsPtr + iOff);
    const tmpId = load<i32>(outIdsPtr + iOff);

    store<i32>(outDistsPtr + iOff, load<i32>(outDistsPtr + wOff));
    store<i32>(outWeightsPtr + iOff, load<i32>(outWeightsPtr + wOff));
    store<i32>(outIdsPtr + iOff, load<i32>(outIdsPtr + wOff));

    store<i32>(outDistsPtr + wOff, tmpD);
    store<i32>(outWeightsPtr + wOff, tmpW);
    store<i32>(outIdsPtr + wOff, tmpId);
    idx = worst;
  }

  return heapSize;
}

/**
 * Εκτελεί αναζήτηση Levenshtein / Damerau-Levenshtein Automaton πάνω στο Trie.
 * - `maxEdits`: μέγιστη επιτρεπτή απόσταση (π.χ. 1 ή 2).
 * - `useDamerau`: 1 για αντιμεταθέσεις γειτονικών χαρακτήρων (ab <-> ba), 0 για κλασικό Levenshtein.
 */
export function trieFuzzySearch(
  queryLen: i32,
  maxEdits: i32,
  useDamerau: i32,
  limit: i32
): i32 {
  const cap: i32 = limit > maxResultsCap ? maxResultsCap : limit;
  if (cap <= 0 || maxEdits < 0) return 0;

  const m: i32 = queryLen > MAX_WORD_LEN ? MAX_WORD_LEN : queryLen;
  let effectiveMaxEdits: i32 = maxEdits;
  let statesVisited: i32 = 0;
  let heapSize: i32 = 0;

  // Αρχικοποίηση Γραμμής 0 του Automaton DP: dp[0][j] = j (stride = 64 i32s = 256 bytes)
  for (let j: i32 = 0; j <= m; j++) {
    store<i32>(dpMatrixPtr + ((j as usize) << 2), j);
  }

  const rootChild = load<i32>(firstChildPtr);
  if (rootChild == -1) {
    store<i32>(statsOutPtr + 4, 0);
    return 0;
  }

  store<i32>(dfsNodeStackPtr + 4, rootChild);
  let d: i32 = 1;

  while (d >= 1) {
    const dOff4 = (d as usize) << 2;
    const u: i32 = load<i32>(dfsNodeStackPtr + dOff4);
    if (u == -1) {
      d--;
      continue;
    }

    const uOff4 = (u as usize) << 2;
    store<i32>(dfsNodeStackPtr + dOff4, load<i32>(nextSiblingPtr + uOff4));
    statesVisited++;

    const ch: u16 = load<u16>(edgeCharPtr + ((u as usize) << 1));
    store<u16>(dfsCharStackPtr + ((d as usize) << 1), ch);

    // Υπολογισμός νέας κατάστασης Automaton dp[d][0..m] από dp[d-1] (και dp[d-2])
    const curRowPtr: usize = dpMatrixPtr + ((d as usize) << 8);
    const prevRowPtr: usize = dpMatrixPtr + (((d - 1) as usize) << 8);
    const prev2RowPtr: usize = d >= 2 ? dpMatrixPtr + (((d - 2) as usize) << 8) : 0;
    const prevTrieChar: u16 = d >= 2 ? load<u16>(dfsCharStackPtr + (((d - 1) as usize) << 1)) : 0;

    store<i32>(curRowPtr, d);
    let rowMin: i32 = d;

    for (let j: i32 = 1; j <= m; j++) {
      const jOff4 = (j as usize) << 2;
      const jm1Off4 = ((j - 1) as usize) << 2;
      const qCh: u16 = load<u16>(wordScratchPtr + ((j - 1) as usize) * 2);

      const cost: i32 = ch == qCh ? 0 : 1;
      const del: i32 = load<i32>(prevRowPtr + jOff4) + 1;
      const ins: i32 = load<i32>(curRowPtr + jm1Off4) + 1;
      const sub: i32 = load<i32>(prevRowPtr + jm1Off4) + cost;

      let best: i32 = del < ins ? del : ins;
      if (sub < best) best = sub;

      // Damerau Transposition: αντιμετάθεση γειτονικών γραμμάτων (π.χ. "θσ" <-> "σθ")
      if (useDamerau != 0 && d >= 2 && j >= 2) {
        const prevQueryChar: u16 = load<u16>(wordScratchPtr + ((j - 2) as usize) * 2);
        if (ch == prevQueryChar && prevTrieChar == qCh) {
          const trans: i32 = load<i32>(prev2RowPtr + (((j - 2) as usize) << 2)) + 1;
          if (trans < best) best = trans;
        }
      }

      store<i32>(curRowPtr + jOff4, best);
      if (best < rowMin) rowMin = best;
    }

    // Αν ο κόμβος ολοκληρώνει λέξη, ελέγχουμε την τελική στήλη dp[d][m]
    const tId: i32 = load<i32>(termIdPtr + uOff4);
    if (tId >= 0) {
      const dist: i32 = load<i32>(curRowPtr + ((m as usize) << 2));
      if (dist <= effectiveMaxEdits) {
        heapSize = pushTopKFuzzy(
          tId,
          dist,
          load<i32>(termWeightPtr + uOff4),
          heapSize,
          cap
        );
        // Δυναμική συρρίκνωση ακτίνας μόλις γεμίσει το Top-K με κοντινότερες λέξεις!
        if (heapSize == cap) {
          const worstDistInTopK = load<i32>(outDistsPtr);
          if (worstDistInTopK < effectiveMaxEdits) {
            effectiveMaxEdits = worstDistInTopK;
          }
        }
      }
    }

    // Κλάδεμα Υποδέντρου: αν rowMin > effectiveMaxEdits, ΚΑΜΙΑ λέξη κάτω από τον `u` δεν μπορεί να ταιριάξει!
    if (rowMin <= effectiveMaxEdits && d < MAX_WORD_LEN) {
      const child: i32 = load<i32>(firstChildPtr + uOff4);
      if (child != -1) {
        d++;
        store<i32>(dfsNodeStackPtr + ((d as usize) << 2), child);
      }
    }
  }

  // Ταξινόμηση αποτελεσμάτων (distance ASC, weight DESC, termId ASC)
  for (let i: i32 = 1; i < heapSize; i++) {
    const iOff = (i as usize) << 2;
    const curD = load<i32>(outDistsPtr + iOff);
    const curW = load<i32>(outWeightsPtr + iOff);
    const curId = load<i32>(outIdsPtr + iOff);
    let j: i32 = i - 1;

    while (j >= 0) {
      const jOff = (j as usize) << 2;
      const pD = load<i32>(outDistsPtr + jOff);
      const pW = load<i32>(outWeightsPtr + jOff);
      const pId = load<i32>(outIdsPtr + jOff);

      if (isBetterFuzzy(curD, curW, curId, pD, pW, pId)) {
        const nextOff = ((j + 1) as usize) << 2;
        store<i32>(outDistsPtr + nextOff, pD);
        store<i32>(outWeightsPtr + nextOff, pW);
        store<i32>(outIdsPtr + nextOff, pId);
        j--;
      } else {
        break;
      }
    }
    const insOff = ((j + 1) as usize) << 2;
    store<i32>(outDistsPtr + insOff, curD);
    store<i32>(outWeightsPtr + insOff, curW);
    store<i32>(outIdsPtr + insOff, curId);
  }

  store<i32>(statsOutPtr + 4, statesVisited);
  return heapSize;
}

/**
 * Standalone Damerau-Levenshtein απόσταση μεταξύ `wordScratchPtr` (lenA) και `wordBScratchPtr` (lenB).
 */
export function fuzzyEditDistanceU16(lenA: i32, lenB: i32, useDamerau: i32): i32 {
  const n: i32 = lenA > MAX_WORD_LEN ? MAX_WORD_LEN : lenA;
  const m: i32 = lenB > MAX_WORD_LEN ? MAX_WORD_LEN : lenB;

  for (let j: i32 = 0; j <= m; j++) {
    store<i32>(dpMatrixPtr + ((j as usize) << 2), j);
  }

  for (let i: i32 = 1; i <= n; i++) {
    const curRow = dpMatrixPtr + ((i as usize) << 8);
    const prevRow = dpMatrixPtr + (((i - 1) as usize) << 8);
    const prev2Row = i >= 2 ? dpMatrixPtr + (((i - 2) as usize) << 8) : 0;
    const chA: u16 = load<u16>(wordScratchPtr + ((i - 1) as usize) * 2);
    const prevA: u16 = i >= 2 ? load<u16>(wordScratchPtr + ((i - 2) as usize) * 2) : 0;

    store<i32>(curRow, i);

    for (let j: i32 = 1; j <= m; j++) {
      const chB: u16 = load<u16>(wordBScratchPtr + ((j - 1) as usize) * 2);
      const cost: i32 = chA == chB ? 0 : 1;

      const jOff = (j as usize) << 2;
      const jm1Off = ((j - 1) as usize) << 2;

      const del = load<i32>(prevRow + jOff) + 1;
      const ins = load<i32>(curRow + jm1Off) + 1;
      const sub = load<i32>(prevRow + jm1Off) + cost;

      let best = del < ins ? del : ins;
      if (sub < best) best = sub;

      if (useDamerau != 0 && i >= 2 && j >= 2) {
        const prevB: u16 = load<u16>(wordBScratchPtr + ((j - 2) as usize) * 2);
        if (chA == prevB && prevA == chB) {
          const trans = load<i32>(prev2Row + (((j - 2) as usize) << 2)) + 1;
          if (trans < best) best = trans;
        }
      }
      store<i32>(curRow + jOff, best);
    }
  }

  return load<i32>(dpMatrixPtr + ((n as usize) << 8) + ((m as usize) << 2));
}
