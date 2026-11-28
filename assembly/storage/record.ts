// Νέα κεφαλίδα: 4B (crc32) + 1B (flags) + 4B (keyLen) + 4B (valLen) = 13 bytes
export const HEADER_SIZE: i32 = 13;

/**
 * Υπολογίζει το CRC32 checksum ενός τμήματος bytes (από start έως το τέλος).
 */
export function computeCRC32(data: Uint8Array, start: i32 = 0): u32 {
  let crc: u32 = 0xffffffff;
  for (let i = start; i < data.length; i++) {
    crc ^= data[i] as u32;
    for (let j = 0; j < 8; j++) {
      const mask: u32 = (crc & 1) != 0 ? 0xedb88320 : 0;
      crc = (crc >>> 1) ^ mask;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Κωδικοποιεί μια εγγραφή με CRC32 checksum στην αρχή.
 */
export function encodeRecord(
  key: Uint8Array,
  value: Uint8Array,
  isTombstone: bool,
): Uint8Array {
  const totalSize = HEADER_SIZE + key.length + value.length;
  const buffer = new Uint8Array(totalSize);
  const view = new DataView(buffer.buffer);

  // Γράφουμε πρώτα τα metadata (από το byte 4 και μετά)
  view.setUint8(4, isTombstone ? 1 : 0);
  view.setUint32(5, key.length, true);
  view.setUint32(9, value.length, true);

  // Αντιγραφή των raw bytes του key και του value
  buffer.set(key, HEADER_SIZE);
  buffer.set(value, HEADER_SIZE + key.length);

  // Υπολογισμός CRC32 από το byte 4 έως το τέλος και εγγραφή στα bytes 0..3
  const crc = computeCRC32(buffer, 4);
  view.setUint32(0, crc, true);

  return buffer;
}

/**
 * Αποκωδικοποιεί τα 13 bytes της κεφαλίδας.
 * Επιστρέφει: [crc32, flags, keyLen, valLen]
 */
export function decodeHeader(header: Uint8Array): Uint32Array {
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  const result = new Uint32Array(4);

  result[0] = view.getUint32(0, true); // crc32
  result[1] = view.getUint8(4); // flags
  result[2] = view.getUint32(5, true); // keyLen
  result[3] = view.getUint32(9, true); // valLen

  return result;
}

/**
 * Επαληθεύει ότι η εγγραφή δεν έχει αλλοιωθεί (bit rot ή μισογραμμένη εγγραφή).
 */
export function verifyRecord(record: Uint8Array): bool {
  if (record.length < HEADER_SIZE) return false;
  const view = new DataView(
    record.buffer,
    record.byteOffset,
    record.byteLength,
  );
  const storedCrc = view.getUint32(0, true);
  const actualCrc = computeCRC32(record, 4);
  return storedCrc == actualCrc;
}
