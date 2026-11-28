// 1. Wasm Core: Serialization & Deserialization

// Μέγεθος κεφαλίδας: 1 byte (flags) + 4 bytes (keyLen) + 4 bytes (valLen) = 9 bytes
export const HEADER_SIZE: i32 = 9;

/**
 * Κωδικοποιεί μια εγγραφή σε δυαδική μορφή για εγγραφή στο WAL.
 * Δομή: [flags (1B) | keyLen (4B) | valLen (4B) | keyBytes | valBytes]
 */
export function encodeRecord(
  key: Uint8Array,
  value: Uint8Array,
  isTombstone: bool,
): Uint8Array {
  const totalSize = HEADER_SIZE + key.length + value.length;
  const buffer = new Uint8Array(totalSize);
  const view = new DataView(buffer.buffer);

  // 1 byte flag: 1 αν είναι διαγραφή (tombstone), 0 αν είναι κανονική εγγραφή
  view.setUint8(0, isTombstone ? 1 : 0);

  // 4 bytes για το μήκος του κλειδιού και 4 bytes για το μήκος της τιμής (Little-Endian)
  view.setUint32(1, key.length, true);
  view.setUint32(5, value.length, true);

  // Αντιγραφή των raw bytes αμέσως μετά την κεφαλίδα
  buffer.set(key, HEADER_SIZE);
  buffer.set(value, HEADER_SIZE + key.length);

  return buffer;
}

// Πακετάρει key + value σε ένα ενιαίο byte array για εγγραφή στο WAL
export function encodeRecord2(key: Uint8Array, value: Uint8Array): Uint8Array {
  const headerSize = 8; // 4 bytes για keyLen + 4 bytes για valLen
  const totalSize = headerSize + key.length + value.length;
  const buffer = new Uint8Array(totalSize);
  const view = new DataView(buffer.buffer);

  // Γράφουμε τα μήκη σε Little-Endian μορφή
  view.setUint32(0, key.length, true);
  view.setUint32(4, value.length, true);

  // Αντιγράφουμε τα raw bytes του key και του value
  buffer.set(key, headerSize);
  buffer.set(value, headerSize + key.length);

  return buffer;
}

/**
 * Αποκωδικοποιεί τα πρώτα 9 bytes μιας εγγραφής (κεφαλίδα).
 * Επιστρέφει πίνακα 3 ακεραίων: [flags, keyLen, valLen].
 */
export function decodeHeader(header: Uint8Array): Uint32Array {
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  const result = new Uint32Array(3);

  result[0] = view.getUint8(0); // flags (0 ή 1)
  result[1] = view.getUint32(1, true); // keyLen
  result[2] = view.getUint32(5, true); // valLen

  return result;
}
