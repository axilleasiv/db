/**
 * Εκπαιδευτικό Bloom Filter σε AssemblyScript.
 * Χρησιμοποιεί 2 ανεξάρτητες hash συναρτήσεις (Double Hashing) για να
 * ανάβει k bits σε έναν πίνακα bytes (bitset).
 */

// 1η Hash συνάρτηση: FNV-1a (32-bit)
function hash1(data: Uint8Array): u32 {
  let hash: u32 = 2166136261;
  for (let i = 0; i < data.length; i++) {
    hash ^= <u32>data[i];
    hash = hash * 16777619;
  }
  return hash;
}

// 2η Hash συνάρτηση: DJB2 (32-bit)
function hash2(data: Uint8Array): u32 {
  let hash: u32 = 5381;
  for (let i = 0; i < data.length; i++) {
    hash = (hash << 5) + hash + <u32>data[i];
  }
  return hash;
}

/**
 * Προσθέτει ένα κλειδί στο bitset του Bloom Filter.
 * @param bitset Ο πίνακας bytes που αποθηκεύει τα bits
 * @param key    Το κλειδί σε bytes
 * @param k      Πόσα bits θα ανάψουν ανά κλειδί (π.χ. 3)
 */
export function bloomAdd(
  bitset: Uint8Array,
  key: Uint8Array,
  k: u32,
): Uint8Array {
  const numBits: u32 = (bitset.length as u32) * 8;
  const h1 = hash1(key);
  const h2 = hash2(key);

  for (let i: u32 = 0; i < k; i++) {
    const bitPos = (h1 + i * h2) % numBits;
    const byteIdx = bitPos >> 3;
    const shift: u8 = (bitPos & 7) as u8;
    const bitMask: u8 = (1 << shift) as u8;
    bitset[byteIdx] |= bitMask;
  }

  return bitset; // Επιστρέφουμε το ενημερωμένο bitset πίσω στο Host
}

/**
 * Ελέγχει αν ένα κλειδί ΠΙΘΑΝΟΝ υπάρχει στο Bloom Filter.
 * - false: ΣΙΓΟΥΡΑ δεν υπάρχει (0% false negatives)
 * - true:  Μάλλον υπάρχει (μικρή πιθανότητα false positive)
 */
export function bloomMayContain(
  bitset: Uint8Array,
  key: Uint8Array,
  k: u32,
): bool {
  const numBits: u32 = <u32>bitset.length * 8;
  const h1 = hash1(key);
  const h2 = hash2(key);

  for (let i: u32 = 0; i < k; i++) {
    const bitPos = (h1 + i * h2) % numBits;
    const byteIdx = bitPos >> 3;
    const bitMask: u8 = <u8>(1 << (<u8>(bitPos & 7)));

    // Αν έστω και ένα bit είναι 0, το κλειδί σίγουρα δεν έχει προστεθεί
    if ((bitset[byteIdx] & bitMask) == 0) {
      return false;
    }
  }
  return true;
}
