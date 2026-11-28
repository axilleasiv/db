/**
 * FNV-1a (32-bit) hash συνάρτηση για τοποθέτηση κλειδιών και κόμβων
 * πάνω στον δακτύλιο [0 .. 2^32 - 1] του Consistent Hashing.
 */
export function fnv1a32(data: Uint8Array): u32 {
  let hash: u32 = 2166136261;
  for (let i = 0; i < data.length; i++) {
    hash ^= data[i] as u32;
    hash = hash * 16777619;
  }

  // MurmurHash3 finalizer (avalanche mixing) για ομοιόμορφη κατανομή στον δακτύλιο
  hash ^= hash >>> 16;
  hash = hash * 0x85ebca6b;
  hash ^= hash >>> 13;
  hash = hash * 0xc2b2ae35;
  hash ^= hash >>> 16;

  return hash;
}

/**
 * Δυαδική αναζήτηση (O(log N)) στον ταξινομημένο δακτύλιο hashes.
 * Επιστρέφει το index του πρώτου virtual node με hash >= targetHash.
 * Αν το targetHash είναι μεγαλύτερο από όλα, κάνει wrap-around στο index 0.
 */
export function findRingIndex(sortedHashes: Uint32Array, targetHash: u32): i32 {
  const n = sortedHashes.length;
  if (n == 0) return -1;

  let left: i32 = 0;
  let right: i32 = n - 1;
  let result: i32 = 0; // Wrap-around στον πρώτο κόμβο του κύκλου

  while (left <= right) {
    const mid: i32 = left + ((right - left) >> 1);
    if (sortedHashes[mid] >= targetHash) {
      result = mid;
      right = mid - 1;
    } else {
      left = mid + 1;
    }
  }

  return result;
}
