// Πακετάρει key + value σε ένα ενιαίο byte array για εγγραφή στο WAL
export function encodeRecord(key: Uint8Array, value: Uint8Array): Uint8Array {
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
