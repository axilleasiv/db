// Encrypted Disk Manager & Buffer Pool
import crypto from "node:crypto";
import { open, stat, type FileHandle } from "node:fs/promises";

export const LOGICAL_PAGE_SIZE = 4096;
const CRYPTO_HEADER_SIZE = 32;
export const PHYSICAL_PAGE_SIZE = CRYPTO_HEADER_SIZE + LOGICAL_PAGE_SIZE; // 4128 bytes
const FILE_HEADER_SIZE = 4096;
const FILE_MAGIC = "WASM_TDE"; // 8 bytes ASCII

const PAGE_FLAG_UNINITIALIZED = 0;
const PAGE_FLAG_ENCRYPTED = 1;

export class PageTamperError extends Error {
  readonly pageId: number;

  constructor(pageId: number, reason: string) {
    super(`PAGE_TAMPER_DETECTED (pageId=${pageId}): ${reason}`);
    this.name = "PageTamperError";
    this.pageId = pageId;
  }
}

export class InvalidMasterKeyError extends Error {
  constructor() {
    super(
      "INVALID_MASTER_KEY: Αποτυχία ξεκλειδώματος του Data Encryption Key (DEK).",
    );
    this.name = "InvalidMasterKeyError";
  }
}

/**
 * Παράγει κρυπτογραφικό κλειδί 256-bit (KEK) από passphrase ή raw 32-byte Buffer.
 */
export function deriveKekFromSecret(
  secret: string | Buffer,
  salt: Buffer,
): Buffer {
  if (Buffer.isBuffer(secret) && secret.length === 32) {
    // HKDF-like δέσμευση με το salt του αρχείου
    return crypto.createHmac("sha256", salt).update(secret).digest();
  }
  return crypto.scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });
}

// =====================================================================
// 1. ENCRYPTED DISK MANAGER (AES-256-GCM + AAD + Envelope Encryption)
//    File Layout:
//      [0 .. 4095]: File Header (Magic, TablespaceId, KEK Salt, Wrapped DEK)
//      [4096 + pageId * 4128]: [flags:4B][iv:12B][authTag:16B][ciphertext:4096B]
// =====================================================================

export class EncryptedDiskManager {
  readonly filePath: string;
  readonly tablespaceId: number;

  private handle: FileHandle | null = null;
  private dek: Buffer | null = null;
  private kekSalt: Buffer = Buffer.alloc(16);
  private keyVersion = 1;
  private writeNonceCounter: bigint = 0n;
  private totalPages = 0;

  diskReads = 0;
  diskWrites = 0;
  encryptOps = 0;
  decryptOps = 0;

  constructor(filePath: string, tablespaceId = 1) {
    this.filePath = filePath;
    this.tablespaceId = tablespaceId >>> 0;
  }

  /**
   * Ανοίγει υπάρχον κρυπτογραφημένο αρχείο βάσης ή αρχικοποιεί νέο με τυχαίο DEK.
   */
  async open(masterSecret: string | Buffer): Promise<void> {
    // Αρχικοποίηση των υψηλών 48 bits του μετρητή nonce από CSPRNG ώστε ακόμα και μετά
    // από επανεκκινήσεις να μην επαναληφθεί ποτέ το ίδιο 96-bit IV!
    const randPrefix = crypto.randomBytes(6);
    let seed = 0n;
    for (let i = 0; i < 6; i++) {
      seed = (seed << 8n) | BigInt(randPrefix[i]);
    }
    this.writeNonceCounter = seed << 16n;

    let fileExists = false;
    try {
      const st = await stat(this.filePath);
      fileExists = st.size >= FILE_HEADER_SIZE;
    } catch {
      fileExists = false;
    }

    if (!fileExists) {
      this.handle = await open(this.filePath, "w+");
      this.kekSalt = crypto.randomBytes(16);
      this.dek = crypto.randomBytes(32); // 256-bit Data Encryption Key
      this.keyVersion = 1;
      this.totalPages = 0;
      await this.writeFileHeader(masterSecret);
    } else {
      this.handle = await open(this.filePath, "r+");
      await this.readAndUnwrapFileHeader(masterSecret);
      const st = await this.handle.stat();
      this.totalPages = Math.floor(
        (st.size - FILE_HEADER_SIZE) / PHYSICAL_PAGE_SIZE,
      );
    }
  }

  private async writeFileHeader(masterSecret: string | Buffer): Promise<void> {
    if (!this.handle || !this.dek)
      throw new Error("Το αρχείο δεν είναι ανοιχτό.");

    const kek = deriveKekFromSecret(masterSecret, this.kekSalt);
    const wrapIv = crypto.randomBytes(12);
    const headerAad = Buffer.alloc(12);
    headerAad.write(FILE_MAGIC, 0, "ascii");
    headerAad.writeUInt32LE(this.tablespaceId, 8);

    const cipher = crypto.createCipheriv("aes-256-gcm", kek, wrapIv);
    cipher.setAAD(headerAad);
    const wrappedDek = Buffer.concat([cipher.update(this.dek), cipher.final()]);
    const wrapTag = cipher.getAuthTag();

    const headerBuf = Buffer.alloc(FILE_HEADER_SIZE, 0);
    headerBuf.write(FILE_MAGIC, 0, "ascii"); // [0..7]   Magic
    headerBuf.writeUInt32LE(this.tablespaceId, 8); // [8..11]  Tablespace ID
    headerBuf.writeUInt32LE(this.keyVersion, 12); // [12..15] Key Rotation Version
    this.kekSalt.copy(headerBuf, 16); // [16..31] KEK Salt (16B)
    wrapIv.copy(headerBuf, 32); // [32..43] Wrap IV (12B)
    wrapTag.copy(headerBuf, 44); // [44..59] Wrap AuthTag (16B)
    wrappedDek.copy(headerBuf, 60); // [60..91] Wrapped 256-bit DEK (32B)

    await this.handle.write(headerBuf, 0, FILE_HEADER_SIZE, 0);
  }

  private async readAndUnwrapFileHeader(
    masterSecret: string | Buffer,
  ): Promise<void> {
    if (!this.handle) throw new Error("Το αρχείο δεν είναι ανοιχτό.");

    const headerBuf = Buffer.allocUnsafe(FILE_HEADER_SIZE);
    const { bytesRead } = await this.handle.read(
      headerBuf,
      0,
      FILE_HEADER_SIZE,
      0,
    );
    if (bytesRead < FILE_HEADER_SIZE) {
      throw new Error("Κατεστραμμένο File Header κρυπτογραφημένης βάσης.");
    }

    const magic = headerBuf.subarray(0, 8).toString("ascii");
    if (magic !== FILE_MAGIC) {
      throw new Error(`Μη έγκυρο magic header: ${magic}`);
    }

    const storedTablespace = headerBuf.readUInt32LE(8);
    if (storedTablespace !== this.tablespaceId) {
      throw new Error("Ασυμφωνία tablespaceId στο File Header.");
    }

    this.keyVersion = headerBuf.readUInt32LE(12);
    this.kekSalt = Buffer.from(headerBuf.subarray(16, 32));
    const wrapIv = headerBuf.subarray(32, 44);
    const wrapTag = headerBuf.subarray(44, 60);
    const wrappedDek = headerBuf.subarray(60, 92);

    const kek = deriveKekFromSecret(masterSecret, this.kekSalt);
    const headerAad = Buffer.alloc(12);
    headerAad.write(FILE_MAGIC, 0, "ascii");
    headerAad.writeUInt32LE(this.tablespaceId, 8);

    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", kek, wrapIv);
      decipher.setAAD(headerAad);
      decipher.setAuthTag(wrapTag);
      this.dek = Buffer.concat([decipher.update(wrappedDek), decipher.final()]);
    } catch {
      throw new InvalidMasterKeyError();
    }
  }

  /**
   * O(1) Master Key Rotation (Envelope Re-wrapping):
   * Αλλάζει το Master Key χωρίς να αγγίξει καμία από τις σελίδες δεδομένων στον δίσκο!
   */
  async rotateMasterKey(
    currentSecret: string | Buffer,
    newSecret: string | Buffer,
  ): Promise<number> {
    // Επαλήθευση ότι ο καλών γνωρίζει το τρέχον Master Key
    await this.readAndUnwrapFileHeader(currentSecret);
    this.kekSalt = crypto.randomBytes(16);
    this.keyVersion++;
    await this.writeFileHeader(newSecret);
    return this.keyVersion;
  }

  getKeyVersion(): number {
    return this.keyVersion;
  }

  getNumPages(): number {
    return this.totalPages;
  }

  private buildPageAad(pageId: number): Buffer {
    const aad = Buffer.allocUnsafe(8);
    aad.writeUInt32LE(this.tablespaceId, 0);
    aad.writeUInt32LE(pageId >>> 0, 4);
    return aad;
  }

  private nextPageIv(pageId: number): Buffer {
    this.writeNonceCounter++;
    const iv = Buffer.allocUnsafe(12);
    iv.writeUInt32BE(pageId >>> 0, 0);
    iv.writeBigUInt64BE(this.writeNonceCounter, 4);
    return iv;
  }

  private physicalOffset(pageId: number): number {
    return FILE_HEADER_SIZE + pageId * PHYSICAL_PAGE_SIZE;
  }

  /** Δεσμεύει νέα λογική σελίδα 4KB και επιστρέφει το `pageId` της */
  allocatePageId(): number {
    return this.totalPages++;
  }

  /**
   * Κρυπτογραφεί μια σελίδα 4096 bytes με AES-256-GCM + AAD(tablespaceId, pageId)
   * και τη γράφει στη φυσική της θέση στον δίσκο.
   */
  async writePage(pageId: number, plaintextPage: Buffer): Promise<void> {
    if (!this.handle || !this.dek)
      throw new Error("Ο DiskManager είναι κλειστός.");
    if (plaintextPage.length !== LOGICAL_PAGE_SIZE) {
      throw new Error(
        `Το μέγεθος σελίδας πρέπει να είναι ${LOGICAL_PAGE_SIZE} bytes.`,
      );
    }

    const iv = this.nextPageIv(pageId);
    const aad = this.buildPageAad(pageId);

    const cipher = crypto.createCipheriv("aes-256-gcm", this.dek, iv);
    cipher.setAAD(aad);

    const encPart1 = cipher.update(plaintextPage);
    const encPart2 = cipher.final();
    const authTag = cipher.getAuthTag();
    this.encryptOps++;

    const physicalFrame = Buffer.allocUnsafe(PHYSICAL_PAGE_SIZE);
    physicalFrame.writeUInt32LE(PAGE_FLAG_ENCRYPTED, 0); // [0..3]   Flags
    iv.copy(physicalFrame, 4); // [4..15]  96-bit IV
    authTag.copy(physicalFrame, 16); // [16..31] 128-bit GCM Tag
    encPart1.copy(physicalFrame, 32); // [32..4127] Ciphertext
    if (encPart2.length > 0) {
      encPart2.copy(physicalFrame, 32 + encPart1.length);
    }

    await this.handle.write(
      physicalFrame,
      0,
      PHYSICAL_PAGE_SIZE,
      this.physicalOffset(pageId),
    );
    this.diskWrites++;

    if (pageId >= this.totalPages) {
      this.totalPages = pageId + 1;
    }
  }

  /**
   * Διαβάζει τη φυσική σελίδα `4128 bytes` από τον δίσκο, επαληθεύει το GCM AuthTag + AAD
   * και επιστρέφει την αποκρυπτογραφημένη σελίδα `4096 bytes`.
   */
  async readPage(pageId: number, outBuffer?: Buffer): Promise<Buffer> {
    if (!this.handle || !this.dek)
      throw new Error("Ο DiskManager είναι κλειστός.");

    const target = outBuffer ?? Buffer.allocUnsafe(LOGICAL_PAGE_SIZE);
    const physicalFrame = Buffer.allocUnsafe(PHYSICAL_PAGE_SIZE);

    const { bytesRead } = await this.handle.read(
      physicalFrame,
      0,
      PHYSICAL_PAGE_SIZE,
      this.physicalOffset(pageId),
    );
    this.diskReads++;

    // Νέα σελίδα που δεν έχει γραφτεί ακόμα στον δίσκο -> μηδενισμένη σελίδα 4KB
    if (bytesRead === 0) {
      target.fill(0);
      return target;
    }
    if (bytesRead < PHYSICAL_PAGE_SIZE) {
      throw new PageTamperError(
        pageId,
        `Ελλιπής φυσική σελίδα (${bytesRead} bytes)`,
      );
    }

    const flags = physicalFrame.readUInt32LE(0);
    if (flags === PAGE_FLAG_UNINITIALIZED) {
      target.fill(0);
      return target;
    }
    if (flags !== PAGE_FLAG_ENCRYPTED) {
      throw new PageTamperError(pageId, `Άγνωστα flags κεφαλίδας (${flags})`);
    }

    const iv = physicalFrame.subarray(4, 16);
    const authTag = physicalFrame.subarray(16, 32);
    const ciphertext = physicalFrame.subarray(32, PHYSICAL_PAGE_SIZE);
    const aad = this.buildPageAad(pageId);

    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.dek, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);

      const dec1 = decipher.update(ciphertext);
      const dec2 = decipher.final();
      this.decryptOps++;

      dec1.copy(target, 0);
      if (dec2.length > 0) {
        dec2.copy(target, dec1.length);
      }
      return target;
    } catch {
      throw new PageTamperError(
        pageId,
        "Αποτυχία επαλήθευσης AES-256-GCM AuthTag/AAD (αλλοίωση bytes ή Page-Swap επίθεση)!",
      );
    }
  }

  /** Βοηθητική μέθοδος (για tests) που επιστρέφει τη φυσική διεύθυνση μιας σελίδας στο αρχείο */
  getPhysicalPageOffset(pageId: number): number {
    return this.physicalOffset(pageId);
  }

  async close(): Promise<void> {
    if (this.dek) {
      // Μηδενισμός του κλειδιού DEK στη μνήμη RAM κατά το κλείσιμο!
      this.dek.fill(0);
      this.dek = null;
    }
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
  }
}

// =====================================================================
// 2. TRANSPARENT ENCRYPTED BUFFER POOL MANAGER (RAM Plaintext, Disk AES-GCM)
// =====================================================================

interface BufferFrame {
  pageId: number;
  data: Buffer; // Plaintext 4096 bytes στη μνήμη RAM
  pinCount: number;
  isDirty: boolean;
}

export class EncryptedBufferPoolManager {
  readonly capacity: number;
  readonly disk: EncryptedDiskManager;

  private readonly frames = new Map<number, BufferFrame>();
  // Το Map της JS διατηρεί σειρά εισαγωγής: η αρχή είναι το LRU, το τέλος το MRU!
  private readonly lruOrder = new Set<number>();

  cacheHits = 0;
  cacheMisses = 0;

  constructor(capacity: number, disk: EncryptedDiskManager) {
    if (capacity < 1) throw new Error("Το capacity πρέπει να είναι >= 1.");
    this.capacity = capacity;
    this.disk = disk;
  }

  private touchLru(pageId: number): void {
    this.lruOrder.delete(pageId);
    this.lruOrder.add(pageId);
  }

  private async evictOneFrameIfNeeded(): Promise<void> {
    if (this.frames.size < this.capacity) return;

    for (const candidatePageId of this.lruOrder) {
      const frame = this.frames.get(candidatePageId)!;
      if (frame.pinCount === 0) {
        if (frame.isDirty) {
          await this.disk.writePage(frame.pageId, frame.data);
          frame.isDirty = false;
        }
        // Καθαρισμός ευαίσθητων plaintext δεδομένων πριν την αποδέσμευση του frame
        frame.data.fill(0);
        this.frames.delete(candidatePageId);
        this.lruOrder.delete(candidatePageId);
        return;
      }
    }

    throw new Error(
      "BUFFER_POOL_EXHAUSTED: Όλες οι σελίδες του Buffer Pool είναι καρφιτσωμένες (pinned)!",
    );
  }

  /**
   * Δημιουργεί νέα σελίδα 4KB στη μνήμη (pinned με pinCount = 1).
   */
  async newPage(): Promise<{ pageId: number; data: Buffer }> {
    await this.evictOneFrameIfNeeded();

    const pageId = this.disk.allocatePageId();
    const data = Buffer.alloc(LOGICAL_PAGE_SIZE, 0);
    const frame: BufferFrame = {
      pageId,
      data,
      pinCount: 1,
      isDirty: true,
    };

    this.frames.set(pageId, frame);
    this.touchLru(pageId);
    return { pageId, data };
  }

  /**
   * Φέρνει τη σελίδα `pageId` στη RAM (αποκρυπτογραφώντας την αν δεν βρίσκεται ήδη στο cache)
   * και αυξάνει το `pinCount`.
   */
  async fetchPage(pageId: number): Promise<Buffer> {
    const existing = this.frames.get(pageId);
    if (existing) {
      this.cacheHits++;
      existing.pinCount++;
      this.touchLru(pageId);
      return existing.data;
    }

    this.cacheMisses++;
    await this.evictOneFrameIfNeeded();

    const buf = Buffer.allocUnsafe(LOGICAL_PAGE_SIZE);
    await this.disk.readPage(pageId, buf);

    const frame: BufferFrame = {
      pageId,
      data: buf,
      pinCount: 1,
      isDirty: false,
    };

    this.frames.set(pageId, frame);
    this.touchLru(pageId);
    return buf;
  }

  /** Ξεκαρφιτσώνει μια σελίδα και προαιρετικά τη μαρκάρει ως τροποποιημένη (`isDirty`) */
  unpinPage(pageId: number, isDirty = false): void {
    const frame = this.frames.get(pageId);
    if (!frame) return;
    if (isDirty) frame.isDirty = true;
    if (frame.pinCount > 0) frame.pinCount--;
  }

  /** Κρυπτογραφεί και γράφει άμεσα μια συγκεκριμένη dirty σελίδα στον δίσκο */
  async flushPage(pageId: number): Promise<void> {
    const frame = this.frames.get(pageId);
    if (!frame || !frame.isDirty) return;
    await this.disk.writePage(pageId, frame.data);
    frame.isDirty = false;
  }

  /** Κρυπτογραφεί και γράφει όλες τις dirty σελίδες στον δίσκο */
  async flushAll(): Promise<void> {
    for (const frame of this.frames.values()) {
      if (frame.isDirty) {
        await this.disk.writePage(frame.pageId, frame.data);
        frame.isDirty = false;
      }
    }
  }
}
