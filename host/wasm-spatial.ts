// Περιλαμβάνει:
// - Το WasmGeohashCodec για encoding, decoding, 9 - cell neighbors και δυναμική επιλογή
//   ακρίβειας με βάση το γεωγραφικό πλάτος.
// - Ένα πλήρες Leaf - Linked B + Tree(GeohashBPlusTree) με συνδεδεμένα φύλλα(next pointers)
//   που καταγράφει και πόσα φύλλα επισκέφθηκε κάθε range scan.
// - Έναν universal προσαρμογέα ώστε το WasmSpatialEngine να δουλεύει τόσο πάνω στο
//   GeohashBPlusTree όσο και πάνω στο LSMTreeDB ή οποιονδήποτε δικό σου B + Tree δείκτη
//   (set / insert + scan / rangeScan).

import {
  memory,
  geoInitArena,
  geoResetArena,
  geoAllocAligned,
  geohashEncode,
  geohashDecode,
  geohashNeighbors,
  geoHaversineMeters,
  geoFilterRadiusBatch,
} from "../build/release.js";

export interface GeohashBounds {
  centerLat: number;
  centerLon: number;
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

export interface SpatialPoint {
  id: string;
  name: string;
  lat: number;
  lon: number;
  category?: string;
}

export interface NearbyMatch extends SpatialPoint {
  geohash: string;
  distanceMeters: number;
}

export interface NearbySearchReport {
  precisionUsed: number;
  cellRangesScanned: number;
  btreeLeavesVisited: number;
  totalBtreeLeaves: number;
  candidatesEvaluated: number;
  results: NearbyMatch[];
}

/** Κοινό συμβόλαιο για οποιοδήποτε Ordered Range Index (B+ Tree ή LSM-Tree) */
export interface RangeScannableIndex {
  set?(key: string, value: string): Promise<void> | void;
  insert?(key: string, value: string): Promise<void> | void;
  scan?(
    startKey: string,
    endKey: string,
  ): Promise<[string, string][]> | [string, string][];
  rangeScan?(
    startKey: string,
    endKey: string,
  ): Promise<[string, string][]> | [string, string][];
  lastScanLeavesVisited?: number;
  getLeafCount?(): number;
}

// =====================================================================
// 1. LEAF-LINKED B+ TREE (Ιδανικό για 1D Geohash Prefix Range Scans)
// =====================================================================

interface BPTLeafNode {
  isLeaf: true;
  keys: string[];
  values: string[];
  next: BPTLeafNode | null;
}

interface BPTInternalNode {
  isLeaf: false;
  keys: string[];
  children: BPTNode[];
}

type BPTNode = BPTLeafNode | BPTInternalNode;

function upperBound(keys: string[], target: string): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBound(keys: string[], target: string): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Κλασικό B+ Tree με αλυσίδα φύλλων (`next` pointers) για O(log N + K) range scans.
 */
export class GeohashBPlusTree implements RangeScannableIndex {
  private root: BPTNode;
  private readonly maxKeys: number;
  private leafCount = 1;
  lastScanLeavesVisited = 0;

  constructor(maxKeys = 64) {
    this.maxKeys = maxKeys;
    this.root = { isLeaf: true, keys: [], values: [], next: null };
  }

  getLeafCount(): number {
    return this.leafCount;
  }

  insert(key: string, value: string): void {
    const split = this.insertRecursive(this.root, key, value);
    if (split) {
      this.root = {
        isLeaf: false,
        keys: [split.promotedKey],
        children: [this.root, split.rightNode],
      };
    }
  }

  private insertRecursive(
    node: BPTNode,
    key: string,
    value: string,
  ): { promotedKey: string; rightNode: BPTNode } | null {
    if (node.isLeaf) {
      const idx = lowerBound(node.keys, key);
      if (idx < node.keys.length && node.keys[idx] === key) {
        node.values[idx] = value;
        return null;
      }
      node.keys.splice(idx, 0, key);
      node.values.splice(idx, 0, value);

      if (node.keys.length <= this.maxKeys) return null;

      const mid = node.keys.length >>> 1;
      const rightLeaf: BPTLeafNode = {
        isLeaf: true,
        keys: node.keys.splice(mid),
        values: node.values.splice(mid),
        next: node.next,
      };
      node.next = rightLeaf;
      this.leafCount++;

      return { promotedKey: rightLeaf.keys[0], rightNode: rightLeaf };
    }

    const childIdx = upperBound(node.keys, key);
    const childSplit = this.insertRecursive(
      node.children[childIdx],
      key,
      value,
    );
    if (!childSplit) return null;

    node.keys.splice(childIdx, 0, childSplit.promotedKey);
    node.children.splice(childIdx + 1, 0, childSplit.rightNode);

    if (node.keys.length <= this.maxKeys) return null;

    const mid = node.keys.length >>> 1;
    const promotedKey = node.keys[mid];
    const rightInternal: BPTInternalNode = {
      isLeaf: false,
      keys: node.keys.splice(mid + 1),
      children: node.children.splice(mid + 1),
    };
    node.keys.length = mid;

    return { promotedKey, rightNode: rightInternal };
  }

  /**
   * Κατεβαίνει σε O(log N) στο πρώτο φύλλο >= startKey και διασχίζει σειριακά
   * τους δείκτες `leaf.next` μέχρι το endKey!
   */
  rangeScan(startKey: string, endKey: string): [string, string][] {
    let cur: BPTNode = this.root;
    while (!cur.isLeaf) {
      cur = cur.children[upperBound(cur.keys, startKey)];
    }

    const out: [string, string][] = [];
    let leaf: BPTLeafNode | null = cur;
    let leavesVisited = 0;
    let startIdx = lowerBound(leaf.keys, startKey);

    while (leaf !== null) {
      leavesVisited++;
      const keys = leaf.keys;
      const vals = leaf.values;
      for (let i = startIdx; i < keys.length; i++) {
        const k = keys[i];
        if (k > endKey) {
          this.lastScanLeavesVisited = leavesVisited;
          return out;
        }
        out.push([k, vals[i]]);
      }
      leaf = leaf.next;
      startIdx = 0;
    }

    this.lastScanLeavesVisited = leavesVisited;
    return out;
  }
}

// =====================================================================
// 2. WASM GEOHASH CODEC & SPATIAL NEARBY ENGINE
// =====================================================================

export class WasmSpatialEngine {
  private readonly index: RangeScannableIndex;
  private readonly maxCandidates: number;

  private readonly strPtr: number;
  private readonly boundsPtr: number;
  private readonly neighborsPtr: number;
  private readonly candLatsPtr: number;
  private readonly candLonsPtr: number;
  private readonly outIdxPtr: number;
  private readonly outDistPtr: number;

  constructor(index?: RangeScannableIndex, maxCandidates = 50_000) {
    this.index = index ?? new GeohashBPlusTree(64);
    this.maxCandidates = maxCandidates;

    const arenaBytes = maxCandidates * 32 + 4096;
    geoInitArena(arenaBytes);
    geoResetArena();

    this.strPtr = geoAllocAligned(64);
    this.boundsPtr = geoAllocAligned(48);
    this.neighborsPtr = geoAllocAligned(128);
    this.candLatsPtr = geoAllocAligned(maxCandidates * 8);
    this.candLonsPtr = geoAllocAligned(maxCandidates * 8);
    this.outIdxPtr = geoAllocAligned(maxCandidates * 4);
    this.outDistPtr = geoAllocAligned(maxCandidates * 8);
  }

  get underlyingIndex(): RangeScannableIndex {
    return this.index;
  }

  encode(lat: number, lon: number, precision = 12): string {
    const len = geohashEncode(lat, lon, precision, this.strPtr);
    return Buffer.from(memory.buffer, this.strPtr, len).toString("ascii");
  }

  decode(geohash: string): GeohashBounds {
    const bytes = Buffer.from(geohash, "ascii");
    new Uint8Array(memory.buffer, this.strPtr, bytes.length).set(bytes);
    const ok = geohashDecode(this.strPtr, bytes.length, this.boundsPtr);
    if (!ok) throw new Error(`Μη έγκυρο Geohash: "${geohash}"`);

    const v = new Float64Array(memory.buffer, this.boundsPtr, 6);
    return {
      centerLat: v[0],
      centerLon: v[1],
      minLat: v[2],
      maxLat: v[3],
      minLon: v[4],
      maxLon: v[5],
    };
  }

  /** Επιστρέφει τα μοναδικά ταξινομημένα prefixes του κεντρικού κελιού + 8 γειτόνων */
  neighbors(lat: number, lon: number, precision: number): string[] {
    const count = geohashNeighbors(lat, lon, precision, this.neighborsPtr);
    const unique = new Set<string>();
    for (let i = 0; i < count; i++) {
      const s = Buffer.from(
        memory.buffer,
        this.neighborsPtr + i * precision,
        precision,
      ).toString("ascii");
      unique.add(s);
    }
    return Array.from(unique).sort();
  }

  distanceMeters(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
    return geoHaversineMeters(lat1, lon1, lat2, lon2);
  }

  /**
   * Επιλέγει τη μέγιστη ακρίβεια Geohash p (1..9) ώστε οι διαστάσεις (πλάτος & ύψος)
   * κάθε κελιού στο δοθέν γεωγραφικό πλάτος να είναι >= radiusMeters.
   * Έτσι το πλέγμα 3x3 (9 κελιά) καλύπτει με 100% μαθηματική εγγύηση όλο τον κύκλο!
   */
  selectPrecisionForRadius(lat: number, radiusMeters: number): number {
    const cosLat = Math.max(0.05, Math.cos((lat * Math.PI) / 180));
    for (let p = 9; p >= 1; p--) {
      const totalBits = p * 5;
      const lonBits = (totalBits + 1) >> 1;
      const latBits = totalBits >> 1;

      const cellHeightM = (180 / (1 << latBits)) * 111_320;
      const cellWidthM = (360 / (1 << lonBits)) * 111_320 * cosLat;

      if (cellHeightM >= radiusMeters && cellWidthM >= radiusMeters) {
        return p;
      }
    }
    return 1;
  }

  private async putToIndex(key: string, val: string): Promise<void> {
    if (this.index.insert) {
      await this.index.insert(key, val);
    } else if (this.index.set) {
      await this.index.set(key, val);
    } else {
      throw new Error("Ο δείκτης δεν διαθέτει μέθοδο insert() ή set().");
    }
  }

  private async scanIndex(
    startKey: string,
    endKey: string,
  ): Promise<[string, string][]> {
    if (this.index.rangeScan) {
      return await this.index.rangeScan(startKey, endKey);
    }
    if (this.index.scan) {
      return await this.index.scan(startKey, endKey);
    }
    throw new Error("Ο δείκτης δεν διαθέτει μέθοδο rangeScan() ή scan().");
  }

  /**
   * Εισάγει ένα σημείο στο B+ Tree με composite κλειδί `<geohash12>:<id>`.
   * Η αποθήκευση σε πλήρη ακρίβεια 12 χαρακτήρων επιτρέπει αναζητήσεις οποιασδήποτε ακτίνας!
   */
  async insertPoint(point: SpatialPoint): Promise<string> {
    const gh12 = this.encode(point.lat, point.lon, 12);
    const compositeKey = `${gh12}:${point.id}`;
    await this.putToIndex(compositeKey, JSON.stringify(point));
    return gh12;
  }

  /**
   * Nearby Search (ακτίνα σε μέτρα) μέσω 9-Cell B+ Tree Prefix Scans + Wasm Haversine Filter.
   */
  async nearbySearch(
    lat: number,
    lon: number,
    radiusMeters: number,
    limit = Infinity,
  ): Promise<NearbySearchReport> {
    const p = this.selectPrecisionForRadius(lat, radiusMeters);
    const cellPrefixes = this.neighbors(lat, lon, p);

    const candidates: { gh12: string; point: SpatialPoint }[] = [];
    let totalLeavesVisited = 0;

    for (const prefix of cellPrefixes) {
      const rows = await this.scanIndex(prefix, prefix + "\uffff");
      totalLeavesVisited += this.index.lastScanLeavesVisited ?? 0;

      for (const [compKey, json] of rows) {
        const gh12 = compKey.slice(0, 12);
        candidates.push({ gh12, point: JSON.parse(json) as SpatialPoint });
      }
    }

    const candCount = Math.min(candidates.length, this.maxCandidates);
    const latsView = new Float64Array(
      memory.buffer,
      this.candLatsPtr,
      candCount,
    );
    const lonsView = new Float64Array(
      memory.buffer,
      this.candLonsPtr,
      candCount,
    );

    for (let i = 0; i < candCount; i++) {
      latsView[i] = candidates[i].point.lat;
      lonsView[i] = candidates[i].point.lon;
    }

    // Wasm Batch Haversine Filtering!
    const matchCount = geoFilterRadiusBatch(
      lat,
      lon,
      radiusMeters,
      this.candLatsPtr,
      this.candLonsPtr,
      candCount,
      this.outIdxPtr,
      this.outDistPtr,
    );

    const idxView = new Int32Array(memory.buffer, this.outIdxPtr, matchCount);
    const distView = new Float64Array(
      memory.buffer,
      this.outDistPtr,
      matchCount,
    );

    const results: NearbyMatch[] = new Array(matchCount);
    for (let m = 0; m < matchCount; m++) {
      const c = candidates[idxView[m]];
      results[m] = {
        ...c.point,
        geohash: c.gh12,
        distanceMeters: distView[m],
      };
    }

    results.sort((a, b) => a.distanceMeters - b.distanceMeters);

    return {
      precisionUsed: p,
      cellRangesScanned: cellPrefixes.length,
      btreeLeavesVisited: totalLeavesVisited,
      totalBtreeLeaves: this.index.getLeafCount ? this.index.getLeafCount() : 0,
      candidatesEvaluated: candCount,
      results: limit < results.length ? results.slice(0, limit) : results,
    };
  }
}
